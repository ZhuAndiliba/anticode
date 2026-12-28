import type {
  SshAuthPromptClosedEvent,
  SshAuthPromptEvent,
  SshAuthPromptField,
} from "../types";

export const SSH_AUTH_PROMPT_EVENT = "ssh:auth-prompt";
export const SSH_AUTH_PROMPT_CLOSED_EVENT = "ssh:auth-prompt-closed";
export const SSH_AUTH_CANCELLED_TEXT = "已取消 SSH 交互式认证";

export type SshAuthQueueState = {
  current: SshAuthPromptEvent | null;
  queue: SshAuthPromptEvent[];
};

export function createEmptySshAuthQueue(): SshAuthQueueState {
  return { current: null, queue: [] };
}

export function parseSshAuthPromptEvent(raw: unknown): SshAuthPromptEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const requestId = typeof obj.requestId === "string" ? obj.requestId.trim() : "";
  const hostAlias = typeof obj.hostAlias === "string" ? obj.hostAlias : "";
  const hostname = typeof obj.hostname === "string" ? obj.hostname : "";
  const user = typeof obj.user === "string" ? obj.user : "";
  const port = typeof obj.port === "number" && Number.isFinite(obj.port) ? obj.port : 22;
  const round =
    typeof obj.round === "number" && Number.isInteger(obj.round) && obj.round > 0
      ? obj.round
      : 1;
  const name = typeof obj.name === "string" ? obj.name : "";
  const instructions = typeof obj.instructions === "string" ? obj.instructions : "";
  if (!requestId || !Array.isArray(obj.prompts)) return null;

  const prompts: SshAuthPromptField[] = [];
  for (const entry of obj.prompts) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    prompts.push({
      prompt: typeof rec.prompt === "string" ? rec.prompt : "",
      echo: Boolean(rec.echo),
    });
  }
  if (prompts.length === 0) return null;

  return {
    requestId,
    hostAlias,
    hostname,
    port,
    user,
    round,
    name,
    instructions,
    prompts,
  };
}

export function parseSshAuthPromptClosedEvent(raw: unknown): SshAuthPromptClosedEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const requestId = typeof obj.requestId === "string" ? obj.requestId.trim() : "";
  if (!requestId) return null;
  return {
    requestId,
    reason: typeof obj.reason === "string" ? obj.reason : "",
  };
}

export function enqueueSshAuthPrompt(
  state: SshAuthQueueState,
  incoming: SshAuthPromptEvent,
): SshAuthQueueState {
  if (state.current?.requestId === incoming.requestId) {
    return state;
  }
  if (state.queue.some((item) => item.requestId === incoming.requestId)) {
    return state;
  }
  if (!state.current) {
    return { current: incoming, queue: state.queue };
  }
  return {
    current: state.current,
    queue: [...state.queue, incoming],
  };
}

export function dismissSshAuthPromptById(
  state: SshAuthQueueState,
  requestId: string,
): SshAuthQueueState {
  const id = requestId.trim();
  if (!id) return state;
  if (state.current?.requestId === id) {
    const [next = null, ...rest] = state.queue;
    return { current: next, queue: rest };
  }
  const filtered = state.queue.filter((item) => item.requestId !== id);
  if (filtered.length === state.queue.length) {
    return state;
  }
  return { current: state.current, queue: filtered };
}

export function shiftSshAuthQueue(state: SshAuthQueueState): SshAuthQueueState {
  if (!state.current) return state;
  const [next = null, ...rest] = state.queue;
  return { current: next, queue: rest };
}

export function normalizePromptLabel(rawPrompt: string, fallback: string): string {
  const cleaned = rawPrompt.trim().replace(/[:：]\s*$/, "").trim();
  return cleaned || fallback;
}

export function isOtpLikePrompt(promptText: string, instructions = ""): boolean {
  const combined = `${promptText}\n${instructions}`.toLowerCase();
  const markers = [
    "otp",
    "one-time",
    "one time",
    "verification",
    "authenticator",
    "totp",
    "hotp",
    "2fa",
    "mfa",
    "token",
    "code",
    "passcode",
    "验证码",
    "动态",
    "令牌",
    "口令",
  ];
  return markers.some((marker) => combined.includes(marker));
}

export function buildInitialAnswers(prompts: readonly SshAuthPromptField[]): string[] {
  return prompts.map(() => "");
}

export function isSshAuthCancelledError(err: unknown): boolean {
  const text =
    typeof err === "string" ? err : err instanceof Error ? err.message : String(err ?? "");
  return text.includes(SSH_AUTH_CANCELLED_TEXT);
}
