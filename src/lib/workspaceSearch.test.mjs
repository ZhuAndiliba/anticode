import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceSearchRequests, workspaceReplaceSnapshot, workspaceSearchColumns, workspaceSearchLiteral } from "./workspaceSearch.ts";

test("only single-line case-sensitive literal queries verify selection ranges", () => {
  assert.equal(workspaceSearchLiteral({ query: "foo", caseSensitive: true, isRegex: false }), "foo");
  assert.equal(workspaceSearchLiteral({ query: "foo", caseSensitive: false, isRegex: false }), undefined);
  assert.equal(workspaceSearchLiteral({ query: "foo", caseSensitive: true, isRegex: true }), undefined);
  assert.equal(workspaceSearchLiteral({ query: "a\nb", caseSensitive: true, isRegex: false }), undefined);
  assert.equal(workspaceSearchLiteral({ query: "a b", caseSensitive: true, isRegex: false }), undefined);
});

test("scalar columns translate to UTF-16 columns and verify the literal at that offset", () => {
  // 🙂 is two UTF-16 units; 中 one. Scalars: 1=🙂 2=中 3..5=foo 6=space 7..9=foo.
  const line = "🙂中foo foo";
  assert.deepEqual(workspaceSearchColumns(line, 3, "foo"), { column: 4, endColumn: 7 });
  assert.deepEqual(workspaceSearchColumns(line, 7, "foo"), { column: 8, endColumn: 11 });
  assert.deepEqual(workspaceSearchColumns(line, 5, "foo"), { column: 6 });
  assert.deepEqual(workspaceSearchColumns(line, 1, "foo"), { column: 1 });
  assert.deepEqual(workspaceSearchColumns(line, 99, "foo"), { column: 11 });
  assert.deepEqual(workspaceSearchColumns(line, 0), { column: 1 });
  assert.deepEqual(workspaceSearchColumns("abc", 2), { column: 2 });
  assert.deepEqual(workspaceSearchColumns("abc", 2, "x"), { column: 2 });
});

test("request tokens reject superseded and mismatched responses", () => {
  const requests = createWorkspaceSearchRequests();
  const one = { id: 1 };
  const two = { id: 2 };
  const first = requests.start(one);
  assert.equal(first(one), true);
  const second = requests.start(two);
  assert.equal(first(one), false, "a newer request supersedes the old one");
  assert.equal(second(one), false, "changed state invalidates even the newest token");
  assert.equal(second(two), true);
  requests.invalidate();
  assert.equal(second(two), false);
});

test("hidden searches defer new work but keep the dispatched search on same-state reopen", () => {
  const requests = createWorkspaceSearchRequests();
  const submitted = { query: "needle" };
  assert.equal(requests.shouldSchedule(submitted, true), true);
  assert.equal(requests.shouldSchedule(submitted, false), false, "hide before debounce dispatch");
  assert.equal(requests.shouldSchedule(submitted, true), true, "reopen with work still pending");
  const isCurrent = requests.start(submitted);
  assert.equal(requests.shouldSchedule(submitted, false), false);
  assert.equal(isCurrent(submitted), true, "a response arriving while hidden is still valid");
  assert.equal(requests.shouldSchedule(submitted, true), false, "reopen does not repeat a dispatched search");

  const changed = { query: "pin" };
  requests.invalidate();
  assert.equal(isCurrent(changed), false);
  assert.equal(requests.shouldSchedule(changed, false), false);
  assert.equal(requests.shouldSchedule(changed, true), true);
});

test("a replacement invalidates displayed results and a successful write can queue a refresh", () => {
  const requests = createWorkspaceSearchRequests();
  const submitted = { query: "needle" };
  const isCurrent = requests.start(submitted);
  requests.invalidate();
  assert.equal(isCurrent(submitted), false);
  assert.equal(requests.shouldSchedule(submitted, true), false, "no automatic retry after a failed write");
  requests.markRefreshNeeded();
  assert.equal(requests.shouldSchedule(submitted, false), false);
  assert.equal(requests.shouldSchedule(submitted, true), true, "refresh when visible again");
});

const submitted = {
  scope: { host: "test-host", project: "/test-project" },
  query: "needle",
  connected: true,
  caseSensitive: true,
  isRegex: false,
  maxResults: 3,
};

test("replace-all captures only distinct paths from the displayed result and copies the replacement inputs", () => {
  const requests = createWorkspaceSearchRequests();
  const matches = [{ path: "src/example.txt" }, { path: "src/example.txt" }, { path: "test/example.txt" }];
  const result = { submitted, matches, isCurrent: requests.start(submitted) };
  const snapshot = workspaceReplaceSnapshot(result, submitted, "");
  matches.push({ path: "not-confirmed.txt" });
  assert.deepEqual(snapshot, {
    ...submitted.scope,
    query: "needle",
    caseSensitive: true,
    replacement: "",
    paths: ["src/example.txt", "test/example.txt"],
  });
});

test("no replacement snapshot is available for missing, empty, or stale results", () => {
  const requests = createWorkspaceSearchRequests();
  const result = { submitted, matches: [{ path: "example.txt" }], isCurrent: requests.start(submitted) };
  assert.equal(workspaceReplaceSnapshot(undefined, submitted, "pin"), undefined);
  assert.equal(workspaceReplaceSnapshot({ ...result, matches: [] }, submitted, "pin"), undefined);
  for (const changes of [
    { query: "other" }, { caseSensitive: false }, { isRegex: true }, { maxResults: 10 }, { connected: false },
    { scope: { ...submitted.scope, host: "other-host" } }, { scope: { ...submitted.scope, project: "/other-project" } },
  ]) {
    assert.equal(workspaceReplaceSnapshot(result, { ...submitted, ...changes }, "pin"), undefined);
  }
  requests.start(submitted);
  assert.equal(workspaceReplaceSnapshot(result, submitted, "pin"), undefined, "a newer search for the same state invalidates the result");
});

test("even a current result cannot authorize a regex, blank, or disconnected replacement", () => {
  const requests = createWorkspaceSearchRequests();
  for (const changes of [{ isRegex: true }, { query: " " }, { connected: false }]) {
    const current = { ...submitted, ...changes };
    const result = { submitted: current, matches: [{ path: "example.txt" }], isCurrent: requests.start(current) };
    assert.equal(workspaceReplaceSnapshot(result, current, "pin"), undefined);
  }
});
