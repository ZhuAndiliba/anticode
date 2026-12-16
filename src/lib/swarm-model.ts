export type SwarmStatus = "running" | "stopping" | "idle" | "killed" | "unknown";
export type SwarmMember = {
  id: string;
  name: string | null;
  status: SwarmStatus;
  model?: string | null;
  brief?: string | null;
  lastPostSeq?: number | null;
  lastPostPreview?: string | null;
};
export type SwarmMessage = { seq: number; agent: string; text: string; time?: string | null };
export type BeeState = "running" | "waiting" | "done" | "error" | "ended" | "unknown";

// Idle is not completion or approval. Only explicit board markers carry those meanings.
export function beeState(member: SwarmMember, messages: readonly SwarmMessage[]): BeeState {
  if (member.status === "killed") return "ended";
  if (member.status === "running") return "running";
  if (member.status === "stopping") return "waiting";
  const last = messages.filter((message) => message.agent === (member.name ?? "coordinator"))
    .reduce<SwarmMessage | undefined>((a, b) => !a || b.seq > a.seq ? b : a, undefined);
  const text = last?.text ?? member.lastPostPreview ?? "";
  if (/\[(failed|error)\]/i.test(text)) return "error";
  if (/\[(done|verified)\]/i.test(text)) return "done";
  if (/\[(approval|blocked|stall)\]/i.test(text)) return "waiting";
  return member.status === "unknown" ? "unknown" : "waiting";
}

export function messageRoutes(message: SwarmMessage, members: readonly SwarmMember[]) {
  const byName = new Map(members.map((member) => [member.name ?? "coordinator", member.id]));
  const from = byName.get(message.agent);
  if (!from) return [];
  const targets = new Set(Array.from(message.text.matchAll(/@([a-zA-Z0-9_-]+)/g), (m) => m[1]));
  return [...targets].flatMap((name) => {
    const to = byName.get(name);
    return to && to !== from ? [{ from, to, text: message.text, seq: message.seq }] : [];
  });
}
