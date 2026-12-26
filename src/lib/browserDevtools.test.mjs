import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_CITATION_CHARS,
  appendConsoleEntry,
  filterConsoleEntries,
  filterNetworkEntries,
  formatConsoleCitation,
  formatNetworkCitation,
  formatRecentErrorsCitation,
  networkStatusTone,
  redactSensitiveHeaders,
  upsertNetworkEntry,
} from "./browserDevtools.ts";

test("appendConsoleEntry folds consecutive duplicates and enforces ring buffer limit", () => {
  let list = [];
  list = appendConsoleEntry(
    list,
    { id: "1", seq: 1, level: "error", text: "TypeError: x", sourceUrl: "app.ts", lineNumber: 12, timestampMs: 1000 },
    3,
  );
  list = appendConsoleEntry(
    list,
    { id: "2", seq: 2, level: "error", text: "TypeError: x", sourceUrl: "app.ts", lineNumber: 12, timestampMs: 1100 },
    3,
  );
  assert.equal(list.length, 1);
  assert.equal(list[0].repeatCount, 2);

  for (let i = 3; i <= 6; i += 1) {
    list = appendConsoleEntry(
      list,
      { id: String(i), seq: i, level: "log", text: `msg-${i}`, timestampMs: 1000 + i },
      3,
    );
  }
  assert.equal(list.length, 3);
  assert.deepEqual(
    list.map((x) => x.text),
    ["msg-4", "msg-5", "msg-6"],
  );
});

test("upsertNetworkEntry merges responses and filters by kind/query/status", () => {
  let list = [];
  list = upsertNetworkEntry(list, {
    requestId: "r1",
    method: "POST",
    url: "http://localhost:3000/api/orders",
    resourceType: "Fetch",
    startedAtMs: 1000,
  });
  list = upsertNetworkEntry(list, {
    requestId: "r1",
    status: 500,
    statusText: "Internal Server Error",
    durationMs: 42,
    responseHeaders: { "Set-Cookie": "sid=secret", "Content-Type": "application/json" },
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 500);
  assert.equal(networkStatusTone(500, false), "danger");
  assert.equal(networkStatusTone(404, false), "warn");
  assert.equal(networkStatusTone(200, false), "success");
  assert.equal(filterNetworkEntries(list, { kind: "failed" }).length, 1);
  assert.equal(filterNetworkEntries(list, { kind: "fetch", query: "orders" }).length, 1);
  assert.equal(filterNetworkEntries(list, { kind: "doc" }).length, 0);
});

test("redactSensitiveHeaders and citation formatters redact secrets and clamp output length", () => {
  const redacted = redactSensitiveHeaders({
    Authorization: "Bearer super-secret-token-12345",
    Cookie: "session=abc",
    "X-Api-Key": "k_live_999",
    Accept: "application/json",
  });
  assert.equal(redacted.Authorization, "[REDACTED]");
  assert.equal(redacted.Cookie, "[REDACTED]");
  assert.equal(redacted["X-Api-Key"], "[REDACTED]");
  assert.equal(redacted.Accept, "application/json");

  const netCite = formatNetworkCitation(
    {
      requestId: "r1",
      method: "POST",
      url: "http://localhost:3000/api/login",
      resourceType: "Fetch",
      status: 401,
      statusText: "Unauthorized",
      requestHeaders: { Authorization: "Bearer secret_abc123456" },
      responseBody: "x".repeat(6000),
      startedAtMs: 1000,
    },
    "http://localhost:3000/login",
  );
  assert.match(netCite.label, /^Network \[401\] POST \/api\/login/);
  assert.ok(!netCite.markdownBody.includes("secret_abc123456"));
  assert.ok(netCite.markdownBody.includes("Authorization: [REDACTED]"));
  assert.ok(netCite.markdownBody.length <= MAX_CITATION_CHARS);

  const consoleCite = formatConsoleCitation(
    {
      id: "c1",
      seq: 1,
      level: "error",
      text: "Failed with Bearer my_token_value_999",
      stack: "at submit (src/app.tsx:42:10)",
      sourceUrl: "src/app.tsx",
      lineNumber: 42,
      timestampMs: 1700000000000,
      repeatCount: 3,
    },
    "http://localhost:3000/",
  );
  assert.ok(!consoleCite.markdownBody.includes("my_token_value_999"));
  assert.ok(consoleCite.markdownBody.includes("Bearer [REDACTED]"));

  const batch = formatRecentErrorsCitation(
    [
      {
        id: "c1",
        seq: 1,
        level: "error",
        text: "Boom",
        timestampMs: 1000,
        repeatCount: 1,
      },
    ],
    [
      {
        requestId: "r2",
        method: "GET",
        url: "http://localhost:3000/fail",
        resourceType: "Fetch",
        status: 502,
        startedAtMs: 1000,
      },
    ],
    "http://localhost:3000/",
  );
  assert.ok(batch);
  assert.match(batch.label, /1 控制台 \/ 1 网络/);
  assert.equal(filterConsoleEntries([{ id: "1", seq: 1, level: "warn", text: "hello", timestampMs: 1, repeatCount: 1 }], { level: "warn", query: "hel" }).length, 1);
});
