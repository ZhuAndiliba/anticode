import test from "node:test";
import assert from "node:assert/strict";
import {
  buildInitialAnswers,
  createEmptySshAuthQueue,
  dismissSshAuthPromptById,
  enqueueSshAuthPrompt,
  isOtpLikePrompt,
  isSshAuthCancelledError,
  normalizePromptLabel,
  parseSshAuthPromptClosedEvent,
  parseSshAuthPromptEvent,
  shiftSshAuthQueue,
} from "./sshAuth.ts";

function makePrompt(id, overrides = {}) {
  return {
    requestId: id,
    hostAlias: "prod-bastion",
    hostname: "10.0.0.8",
    port: 22,
    user: "deploy",
    round: 1,
    name: "",
    instructions: "Enter code from Authenticator",
    prompts: [{ prompt: "Verification code: ", echo: false }],
    ...overrides,
  };
}

test("parseSshAuthPromptEvent validates payloads and rejects malformed or empty prompts", () => {
  assert.equal(parseSshAuthPromptEvent(null), null);
  assert.equal(parseSshAuthPromptEvent({ requestId: "", prompts: [{ prompt: "OTP:", echo: false }] }), null);
  assert.equal(parseSshAuthPromptEvent({ requestId: "req-1", prompts: [] }), null);

  const parsed = parseSshAuthPromptEvent({
    requestId: " req-1 ",
    hostAlias: "bastion",
    hostname: "example.com",
    port: 2222,
    user: "ops",
    round: 2,
    name: "Duo",
    instructions: "Enter OTP",
    prompts: [{ prompt: "Passcode: ", echo: false }],
  });
  assert.deepEqual(parsed, {
    requestId: "req-1",
    hostAlias: "bastion",
    hostname: "example.com",
    port: 2222,
    user: "ops",
    round: 2,
    name: "Duo",
    instructions: "Enter OTP",
    prompts: [{ prompt: "Passcode: ", echo: false }],
  });
});

test("parseSshAuthPromptClosedEvent validates closed events", () => {
  assert.equal(parseSshAuthPromptClosedEvent(undefined), null);
  assert.equal(parseSshAuthPromptClosedEvent({ requestId: "  " }), null);
  assert.deepEqual(
    parseSshAuthPromptClosedEvent({ requestId: "req-2", reason: "timeout" }),
    { requestId: "req-2", reason: "timeout" },
  );
});

test("SSH auth queue deduplicates, advances on dismiss, and removes queued entries", () => {
  let state = createEmptySshAuthQueue();
  const r1 = makePrompt("r1");
  const r2 = makePrompt("r2", { round: 2 });
  const r3 = makePrompt("r3", { round: 3 });

  state = enqueueSshAuthPrompt(state, r1);
  state = enqueueSshAuthPrompt(state, r1);
  state = enqueueSshAuthPrompt(state, r2);
  state = enqueueSshAuthPrompt(state, r2);
  state = enqueueSshAuthPrompt(state, r3);
  assert.equal(state.current?.requestId, "r1");
  assert.deepEqual(state.queue.map((i) => i.requestId), ["r2", "r3"]);

  // Dismissing a queued item keeps current intact
  state = dismissSshAuthPromptById(state, "r2");
  assert.equal(state.current?.requestId, "r1");
  assert.deepEqual(state.queue.map((i) => i.requestId), ["r3"]);

  // Dismissing current advances to r3
  state = dismissSshAuthPromptById(state, "r1");
  assert.equal(state.current?.requestId, "r3");
  assert.deepEqual(state.queue, []);

  // Shifting empties the queue
  state = shiftSshAuthQueue(state);
  assert.equal(state.current, null);
  assert.deepEqual(state.queue, []);
});

test("prompt helpers classify OTP prompts, clean labels, and detect cancellation", () => {
  assert.equal(normalizePromptLabel("Verification code: ", "fallback"), "Verification code");
  assert.equal(normalizePromptLabel("请输入验证码： ", "fallback"), "请输入验证码");
  assert.equal(normalizePromptLabel("   ", "fallback"), "fallback");

  assert.equal(isOtpLikePrompt("Verification code: "), true);
  assert.equal(isOtpLikePrompt("Google Authenticator OTP:"), true);
  assert.equal(isOtpLikePrompt("请输入动态验证码："), true);
  assert.equal(isOtpLikePrompt("Password: "), false);
  assert.equal(isOtpLikePrompt("Code:", "2FA required"), true);

  assert.deepEqual(buildInitialAnswers([{ prompt: "A", echo: false }, { prompt: "B", echo: true }]), ["", ""]);
  assert.equal(isSshAuthCancelledError("已取消 SSH 交互式认证。"), true);
  assert.equal(isSshAuthCancelledError(new Error("已取消 SSH 交互式认证。")), true);
  assert.equal(isSshAuthCancelledError("Connection refused"), false);
});
