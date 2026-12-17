import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";

export type FileCandidate = {
  path: string;
  directory: boolean;
  rootPath?: string;
  rootLabel?: string;
  relativePath?: string;
};
export type FileCandidateScope = { host: string; project: string; roots?: readonly string[] };
export type FileCandidateRequest = FileCandidateScope & { query: string };

type CandidateList = readonly FileCandidate[];
type FetchCandidates = (request: FileCandidateRequest, refresh: boolean) => Promise<CandidateList>;
const EMPTY: CandidateList = [];
const CACHE_SIZE = 128;
const QUERY_DELAY_MS = 120;

export function shortlistMentions<T extends { opt: { kind: string }; score: number }>(
  scored: T[], limit: number,
): T["opt"][] {
  scored.sort((a, b) => b.score - a.score);
  const minimum = Math.min(2, Math.floor(limit / 2));
  const reserved = new Set(["conversation", "mention"].flatMap(kind =>
    scored.filter(({ opt }) => opt.kind === kind).slice(0, minimum)
  ));
  for (const candidate of scored) {
    if (reserved.size >= limit) break;
    reserved.add(candidate);
  }
  return scored.filter(candidate => reserved.has(candidate)).map(({ opt }) => opt);
}

const scopeKey = ({ host, project, roots }: FileCandidateScope) =>
  roots && roots.length > 1 ? JSON.stringify([host, project, ...roots]) : JSON.stringify([host, project]);
const queryKey = (request: FileCandidateRequest) => JSON.stringify([
  scopeKey(request), request.query.trim().replace(/\\/g, "/"),
]);

export function createFileCandidateService(fetch: FetchCandidates) {
  const cache = new Map<string, { scope: string; items: CandidateList }>();
  const scopes = new Map<string, ReturnType<typeof newScope>>();

  function newScope() {
    const [revision, setRevision] = createSignal(0);
    return {
      revision, setRevision, refreshNeeded: false, refreshing: undefined as Promise<CandidateList> | undefined,
      pending: new Map<string, Promise<CandidateList>>(),
    };
  }

  function getScope(request: FileCandidateScope) {
    const key = scopeKey(request);
    let scope = scopes.get(key);
    if (!scope) scopes.set(key, scope = newScope());
    return scope;
  }

  function peek(request: FileCandidateRequest): CandidateList {
    return cache.get(queryKey(request))?.items ?? EMPTY;
  }

  function invalidate(request: FileCandidateScope) {
    const key = scopeKey(request);
    const scope = getScope(request);
    for (const [query, item] of cache) {
      if (item.scope === key) cache.delete(query);
    }
    scope.refreshNeeded = true;
    scope.refreshing = undefined;
    scope.pending.clear();
    scope.setRevision((revision) => revision + 1);
  }

  function load(request: FileCandidateRequest): Promise<CandidateList> {
    const scope = getScope(request);
    const key = queryKey(request);
    const pending = scope.pending.get(key);
    if (pending) return pending;
    const revision = scope.revision();
    async function search() {
      if (scope.refreshing) await scope.refreshing;
      if (scope.revision() !== revision) return EMPTY;
      const force = scope.refreshNeeded;
      const response = fetch(request, force);
      if (force) {
        scope.refreshNeeded = false;
        scope.refreshing = response;
      }
      try {
        const items = await response;
        if (scope.revision() !== revision) return EMPTY;
        cache.delete(key);
        cache.set(key, { scope: scopeKey(request), items });
        if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
        return items;
      } finally {
        if (scope.refreshing === response) scope.refreshing = undefined;
      }
    }
    const result = search().finally(() => {
      if (scope.pending.get(key) === result) scope.pending.delete(key);
    });
    scope.pending.set(key, result);
    return result;
  }

  return {
    peek, invalidate, load,
    cached: (request: FileCandidateRequest) => cache.get(queryKey(request))?.items,
    revision: (request: FileCandidateScope) => getScope(request).revision(),
  };
}

export type FileCandidateService = ReturnType<typeof createFileCandidateService>;

type LookupState = { items: CandidateList; loading: boolean; retained?: boolean; error?: string };
const INACTIVE: LookupState = { items: EMPTY, loading: false };

function pendingLookup(service: FileCandidateService, request: FileCandidateRequest, previous: CandidateList): LookupState {
  const cached = service.cached(request);
  return { items: cached ?? previous, loading: true, retained: cached === undefined && previous.length > 0 };
}

export function scheduleFileCandidateRequest(
  service: FileCandidateService,
  request: FileCandidateRequest,
  publish: (state: LookupState) => void,
  delay = QUERY_DELAY_MS,
  previous: CandidateList = EMPTY,
): () => void {
  const revision = service.revision(request);
  let cancelled = false;
  const current = () => !cancelled && revision === service.revision(request);
  publish(pendingLookup(service, request, previous));
  const timer = setTimeout(() => {
    if (!current()) return;
    void service.load(request).then(
      (results) => { if (current()) publish({ items: results, loading: false }); },
      (error) => { if (current()) publish({ items: service.peek(request), loading: false, error: String(error) }); },
    );
  }, delay);
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}

export function createFileCandidateLookup(
  getService: () => FileCandidateService | undefined,
  getRequest: () => (FileCandidateRequest & { consumer?: string }) | undefined,
) {
  const active = createMemo(() => {
    const service = getService();
    const request = getRequest();
    if (!service || !request?.host || !request.project) return;
    const scope = JSON.stringify([scopeKey(request), service.revision(request), request.consumer ?? ""]);
    const key = JSON.stringify([queryKey(request), scope]);
    return { service, request, key, scope };
  }, undefined, { equals: (a, b) => a?.service === b?.service && a?.key === b?.key });
  const [snapshot, setSnapshot] = createSignal<{
    target: NonNullable<ReturnType<typeof active>>;
    state: LookupState;
  }>();
  const retained = (target: NonNullable<ReturnType<typeof active>>, previous = snapshot()) =>
    previous?.target.service === target.service && previous.target.scope === target.scope
      ? previous.state.items : EMPTY;
  createEffect(() => {
    const target = active();
    if (!target) {
      setSnapshot(undefined);
      return;
    }
    const previous = untrack(() => retained(target));
    onCleanup(scheduleFileCandidateRequest(target.service, target.request, (state) => {
      setSnapshot({ target, state });
    }, QUERY_DELAY_MS, previous));
  });
  return () => {
    const target = active();
    if (!target) return INACTIVE;
    const result = snapshot();
    return result?.target === target
      ? result.state
      : pendingLookup(target.service, target.request, retained(target, result));
  };
}

export function fileMentionAtCaret(before: string): { query: string; replaceStart: number } | undefined {
  const match = before.match(/(?:^|\s)@"([^"\r\n]*)$/) ?? before.match(/(?:^|\s)@([^\s@"]*)$/);
  if (!match) return;
  return { query: match[1], replaceStart: before.length - match[1].length - (match[0].includes('@"') ? 2 : 1) };
}

export function fileMentionFolder(path: string): string {
  return `@"${path}/`;
}
