import assert from "node:assert/strict";
import test from "node:test";
import { beeState, messageRoutes } from "./swarm-model.ts";

const worker = { id: "worker-id", name: "worker", status: "idle" };
const coordinator = { id: "root-id", name: null, status: "running" };
const message = (seq, text, agent = "worker") => ({ seq, text, agent });

test("idle and unknown are not silently reported as successful completion", () => {
  assert.equal(beeState(worker, []), "waiting");
  assert.equal(beeState({ ...worker, status: "unknown" }, []), "unknown");
  assert.equal(beeState({ ...worker, status: "stopping" }, []), "waiting");
});

test("current native running and killed statuses beat stale completion/error posts", () => {
  for (const text of ["[done]", "[failed]", "[approval]"]) {
    assert.equal(beeState({ ...worker, status: "running" }, [message(1, text)]), "running");
    assert.equal(beeState({ ...worker, status: "killed" }, [message(1, text)]), "ended");
  }
});

test("latest post by sequence wins even when snapshots arrive in a different order", () => {
  assert.equal(beeState(worker, [message(4, "[failed]"), message(1, "[done]")]), "error");
  assert.equal(beeState(worker, [message(3, "[done]"), message(5, "[approval]")]), "waiting");
  assert.equal(beeState(worker, [message(8, "[VERIFIED]"), message(10, "[failed]", "other")]), "done");
});

test("explicit tags work with preview fallback, without treating natural language as state", () => {
  assert.equal(beeState({ ...worker, lastPostPreview: "[done]" }, []), "done");
  assert.equal(beeState(worker, [message(1, "not done, checking error handling")]), "waiting");
  assert.equal(beeState(worker, [message(1, "[blocked]")]), "waiting");
});

test("coordinator aliases route correctly and duplicate/self/unknown mentions do not create flights", () => {
  const routes = messageRoutes(message(1, "@coordinator @coordinator @worker @missing hi"), [worker, coordinator]);
  assert.deepEqual(routes, [{ from: "worker-id", to: "root-id", text: "@coordinator @coordinator @worker @missing hi", seq: 1 }]);
  assert.equal(messageRoutes(message(2, "@worker", "ghost"), [worker, coordinator]).length, 0);
  assert.deepEqual(messageRoutes(message(3, "@worker go", "coordinator"), [worker, coordinator]).map(({ from, to }) => ({ from, to })), [{ from: "root-id", to: "worker-id" }]);
});

test("unaddressed board messages are not invented as coordinator-directed flights", () => {
  assert.deepEqual(messageRoutes(message(1, "public update"), [worker, coordinator]), []);
});
