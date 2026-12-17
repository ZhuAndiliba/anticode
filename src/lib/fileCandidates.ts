import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";

export type FileCandidate = { path: string; directory: boolean };
export type FileCandidateScope = { host: string; project: string };
export type FileCandidateRequest = FileCandidateScope & { query: string };

type CandidateList = readonly FileCandidate[];
type FetchCandidates = (request: FileCandidateRequest, refresh: boolean) => Promise<CandidateList>;
const EMPTY: CandidateList = [];
const CACHE_SIZE = 128;
const QUERY_DELAY_MS = 120;

const scopeKey = ({ host, project }: FileCandidateScope) => JSON.stringify([host, project]);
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
      if (force) scope.refreshing = response;
      try {
        const items = await response;
        if (scope.revision() !== revision) return EMPTY;
        if (force) scope.refreshNeeded = false;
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
    revision: (request: FileCandidateScope) => getScope(request).revision(),
  };
}

export type FileCandidateService = ReturnType<typeof createFileCandidateService>;

type LookupState = { items: CandidateList; loading: boolean; error?: string };
const INACTIVE: LookupState = { items: EMPTY, loading: false };

export function scheduleFileCandidateRequest(
  service: FileCandidateService,
  request: FileCandidateRequest,
  publish: (state: LookupState) => void,
  delay = QUERY_DELAY_MS,
): () => void {
  const revision = service.revision(request);
  const items = service.peek(request);
  let cancelled = false;
  const current = () => !cancelled && revision === service.revision(request);
  publish({ items, loading: true });
  const timer = setTimeout(() => {
    if (!current()) return;
    void service.load(request).then(
      (results) => { if (current()) publish({ items: results, loading: false }); },
      (error) => { if (current()) publish({ items, loading: false, error: String(error) }); },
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
    const key = JSON.stringify([queryKey(request), service.revision(request), request.consumer ?? ""]);
    return { service, request, key };
  }, undefined, { equals: (a, b) => a?.service === b?.service && a?.key === b?.key });
  const [snapshot, setSnapshot] = createSignal<{
    target: NonNullable<ReturnType<typeof active>>;
    state: LookupState;
  }>();
  createEffect(() => {
    const target = active();
    if (!target) return;
    onCleanup(scheduleFileCandidateRequest(target.service, target.request, (state) => {
      setSnapshot({ target, state });
    }));
  });
  return () => {
    const target = active();
    if (!target) return INACTIVE;
    const result = snapshot();
    return result?.target === target
      ? result.state
      : { items: target.service.peek(target.request), loading: true };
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
