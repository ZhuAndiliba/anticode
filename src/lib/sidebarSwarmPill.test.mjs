import assert from "node:assert/strict";
import test from "node:test";
import { resolveSidebarSwarmPill } from "./sidebarSwarmPill.ts";

test("resolveSidebarSwarmPill hides pill badge for standby/idle/finished swarms", () => {
  assert.equal(
    resolveSidebarSwarmPill(true, { state: "standby", workingCount: 0, standbyCount: 3 }),
    null,
  );
  assert.equal(
    resolveSidebarSwarmPill(true, { state: "finished", workingCount: 0, standbyCount: 0 }),
    null,
  );
  assert.equal(resolveSidebarSwarmPill(true, undefined), null);
  assert.equal(resolveSidebarSwarmPill(true, null), null);
});

test("resolveSidebarSwarmPill returns active pill only when host is online and swarm is working", () => {
  assert.equal(
    resolveSidebarSwarmPill(false, { state: "working", workingCount: 2, standbyCount: 1 }),
    null,
  );
  assert.deepEqual(
    resolveSidebarSwarmPill(true, { state: "working", workingCount: 2, standbyCount: 1 }),
    {
      label: "蜂群 2/3",
      title: "蜂群工作中：2 工作中，1 待机",
    },
  );
});
