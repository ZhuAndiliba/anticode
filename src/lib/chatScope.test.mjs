import assert from "node:assert/strict";
import test from "node:test";
import {
  canChatInScope,
  canDispatchToTarget,
  canStartNewChatOnHost,
  resolveNewChatProjectPath,
} from "./chatScope.ts";

test("resolveNewChatProjectPath keeps configured projects and falls back to standalone chat", () => {
  const configured = ["/work/a", "/work/b"];
  // Configured project selected -> new chat in that project
  assert.equal(resolveNewChatProjectPath("/work/a", configured), "/work/a");
  // Empty selection (e.g. viewing project-less 「其他会话」 or host with 0 projects) -> standalone ""
  assert.equal(resolveNewChatProjectPath("", configured), "");
  assert.equal(resolveNewChatProjectPath("", []), "");
  // Unconfigured/hidden project path in 「其他会话」 -> standalone ""
  assert.equal(resolveNewChatProjectPath("/old/unconfigured", configured), "");
  // Explicit path overrides current selection (both project "+" and unmapped "+" buttons)
  assert.equal(resolveNewChatProjectPath("/work/a", configured, ""), "");
  assert.equal(resolveNewChatProjectPath("", configured, "/work/b"), "/work/b");
});

test("canStartNewChatOnHost depends only on host online status and selected model", () => {
  assert.equal(canStartNewChatOnHost({ host: "local", phase: "online", model: "m1" }), true);
  assert.equal(canStartNewChatOnHost({ host: "", phase: "online", model: "m1" }), false);
  assert.equal(canStartNewChatOnHost({ host: "local", phase: "offline", model: "m1" }), false);
  assert.equal(canStartNewChatOnHost({ host: "local", phase: "online", model: "" }), false);
});

test("canChatInScope allows configured projects, persisted cascades, and standalone drafts", () => {
  const configured = ["/work/a"];
  // Configured project
  assert.equal(canChatInScope({
    host: "local",
    project: "/work/a",
    configuredProjects: configured,
    persistedCascadeId: "",
    hasActiveCascade: true,
  }), true);
  // Standalone project-less draft chat
  assert.equal(canChatInScope({
    host: "local",
    project: "",
    configuredProjects: [],
    persistedCascadeId: "",
    hasActiveCascade: true,
  }), true);
  // Host overview with no project and no active cascade yet
  assert.equal(canChatInScope({
    host: "local",
    project: "",
    configuredProjects: [],
    persistedCascadeId: "",
    hasActiveCascade: false,
  }), false);
  // Existing persisted cascade in unconfigured/project-less 「其他会话」
  assert.equal(canChatInScope({
    host: "local",
    project: "/old/unconfigured",
    configuredProjects: configured,
    persistedCascadeId: "cid-1",
    hasActiveCascade: true,
  }), true);
  // New chat on an unconfigured non-empty project path remains blocked
  assert.equal(canChatInScope({
    host: "local",
    project: "/old/unconfigured",
    configuredProjects: configured,
    persistedCascadeId: "",
    hasActiveCascade: true,
  }), false);
});

test("canDispatchToTarget allows first message in standalone project-less chat while guarding unconfigured paths", () => {
  const configured = ["/work/a"];
  // Standalone project-less first message on host with 0 projects
  assert.equal(canDispatchToTarget({
    host: "local",
    project: "",
    configuredProjects: [],
    backendCascadeId: "",
    phase: "online",
    model: "m1",
  }), true);
  // Configured project first message
  assert.equal(canDispatchToTarget({
    host: "local",
    project: "/work/a",
    configuredProjects: configured,
    backendCascadeId: "",
    phase: "online",
    model: "m1",
  }), true);
  // Unconfigured non-empty project without persisted cascade -> blocked
  assert.equal(canDispatchToTarget({
    host: "local",
    project: "/old/unconfigured",
    configuredProjects: configured,
    backendCascadeId: "",
    phase: "online",
    model: "m1",
  }), false);
  // Persisted unmapped conversation -> allowed
  assert.equal(canDispatchToTarget({
    host: "local",
    project: "/old/unconfigured",
    configuredProjects: configured,
    backendCascadeId: "cid-1",
    phase: "online",
    model: "m1",
  }), true);
  // Offline host -> blocked
  assert.equal(canDispatchToTarget({
    host: "local",
    project: "",
    configuredProjects: [],
    backendCascadeId: "",
    phase: "offline",
    model: "m1",
  }), false);
});
