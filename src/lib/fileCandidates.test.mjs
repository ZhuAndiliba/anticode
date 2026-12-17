import assert from "node:assert/strict";
import test from "node:test";
import { createFileCandidateService, fileMentionAtCaret, fileMentionFolder, scheduleFileCandidateRequest, shortlistMentions } from "./fileCandidates.ts";

const scope = { host: "ssh", project: "/workspace" };
const candidate = (path) => ({ path, directory: false });

test("mention ranking reserves two slots for either result kind without sacrificing order", () => {
  const group = (kind, highScore) => Array.from({ length: 12 }, (_, i) => ({
    opt: { kind, i }, score: highScore - i,
  }));
  for (const [dominant, other] of [["conversation", "mention"], ["mention", "conversation"]]) {
    const top = group(dominant, 100);
    const low = group(other, 60);
    assert.deepEqual(shortlistMentions([...low, ...top], 12), [...top.slice(0, 10), ...low.slice(0, 2)].map(item => item.opt));
    assert.deepEqual(shortlistMentions([...top], 12), top.map(item => item.opt));
  }
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("matching consumers share a pending query and cached results without mixing hosts or projects", async () => {
  const calls = [];
  const service = createFileCandidateService(async (request, refresh) => {
    calls.push({ request, refresh });
    return [candidate(`${request.host}${request.project}/target.txt`)];
  });
  const first = { ...scope, query: "src\\target" };
  const second = { ...scope, query: "src/target" };
  const result = service.load(first);
  assert.equal(result, service.load(second));
  assert.deepEqual(await result, service.peek(second));
  for (const other of [{ ...second, host: "local" }, { ...second, project: "/other" }]) {
    assert.deepEqual(service.peek(other), []);
    assert.notDeepEqual(await service.load(other), service.peek(second));
  }
  assert.equal(calls.length, 3);
});

test("refresh clears only its scope and suppresses the completed old revision", async () => {
  const old = deferred();
  const fresh = deferred();
  const flags = [];
  const second = { ...scope, query: "other" };
  const first = { ...scope, query: "target" };
  const service = createFileCandidateService(async (request, refresh) => {
    if (request.host === "local") return [candidate("local.txt")];
    flags.push(refresh);
    if (request.query === "other") return [candidate("other.txt")];
    return refresh ? fresh.promise : old.promise;
  });
  const local = { ...first, host: "local" };
  await service.load(local);
  const outdated = service.load(first);
  service.invalidate(scope);
  const refreshed = service.load(first);
  const waiting = service.load(second);
  assert.deepEqual(flags, [false, true]);
  fresh.resolve([candidate("new.txt")]);
  assert.deepEqual(await refreshed, [candidate("new.txt")]);
  assert.deepEqual(await waiting, [candidate("other.txt")]);
  old.resolve([candidate("old.txt")]);
  assert.deepEqual(await outdated, []);
  assert.deepEqual(service.peek(first), [candidate("new.txt")]);
  assert.deepEqual(service.peek(local), [candidate("local.txt")]);
  assert.deepEqual(flags, [false, true, false]);
});

test("replaced debounced queries never start and a slow old query cannot publish after switching scopes", async () => {
  const old = deferred();
  const started = deferred();
  const requests = [];
  const service = createFileCandidateService((request) => {
    requests.push(request.query);
    if (request.query === "old") {
      started.resolve();
      return old.promise;
    }
    return Promise.resolve([candidate("唯一目标.ts")]);
  });
  const published = [];
  const schedule = (request, delay) => scheduleFileCandidateRequest(service, request, (state) => {
    if (!state.loading) published.push(state.items);
  }, delay);
  schedule({ ...scope, query: "intermediate" }, 0)();
  const oldRequest = { ...scope, query: "old" };
  const cancel = schedule(oldRequest, 0);
  await started.promise;
  const outstanding = service.load(oldRequest);
  cancel();
  const done = deferred();
  scheduleFileCandidateRequest(service, { ...scope, host: "wsl", query: "唯一目标" }, (state) => {
    if (!state.loading) {
      published.push(state.items);
      done.resolve();
    }
  }, 0);
  await done.promise;
  old.resolve([candidate("outdated.ts")]);
  await outstanding;
  assert.deepEqual(published, [[candidate("唯一目标.ts")]]);
  assert.deepEqual(requests, ["old", "唯一目标"]);
});

test("mentions preserve the query and replace just the active token when browsing a spaced folder", () => {
  const prefix = "compare ";
  const folder = fileMentionFolder("含 空格");
  assert.deepEqual(fileMentionAtCaret(prefix + folder + "目标"), {
    replaceStart: prefix.length,
    query: "含 空格/目标",
  });
  assert.deepEqual(fileMentionAtCaret(prefix + "@src/"), { replaceStart: prefix.length, query: "src/" });
  assert.equal(fileMentionAtCaret('compare @"含 空格/" '), undefined);
  assert.equal(fileMentionAtCaret("a@b"), undefined);
});

test("a new query retains the previous results until its own results arrive, preferring an exact cache entry", async () => {
  const initial = [candidate("src/previous.ts")];
  const fresh = [candidate("src/current.ts")];
  const result = deferred();
  const request = { ...scope, query: "current" };
  const service = createFileCandidateService(() => result.promise);
  const published = [];
  const done = deferred();
  scheduleFileCandidateRequest(service, request, (state) => {
    published.push(state.items);
    assert.equal(Boolean(state.retained), state.loading);
    if (!state.loading) done.resolve();
  }, 0, initial);
  assert.deepEqual(published, [initial]);
  result.resolve(fresh);
  await done.promise;
  assert.deepEqual(published, [initial, fresh]);
  const cancel = scheduleFileCandidateRequest(service, request, ({ items, retained }) => {
    assert.deepEqual(items, fresh);
    assert.equal(retained, false);
  }, 0, initial);
  cancel();
});

test("a failed explicit refresh does not force a new index on every query", async () => {
  const flags = [];
  const service = createFileCandidateService(async (_request, refresh) => {
    flags.push(refresh);
    throw new Error("scan timed out");
  });
  service.invalidate(scope);
  await assert.rejects(service.load({ ...scope, query: "first" }), /timed out/);
  await assert.rejects(service.load({ ...scope, query: "second" }), /timed out/);
  service.invalidate(scope);
  await assert.rejects(service.load({ ...scope, query: "third" }), /timed out/);
  assert.deepEqual(flags, [true, false, true]);
});
