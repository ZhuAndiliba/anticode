import type { HistorySegment } from "../components/AssistantTimeline";

type SearchMessage = { role: string; stepIndex?: number; text: string; segments?: readonly HistorySegment[]; activities?: readonly { text: string }[] };
export type ConversationBodyHit = { messageId: string; query: string; snippet: string };

function searchableParts(message: SearchMessage): string[] {
  if (!message.segments?.length) return [message.text, ...(message.activities?.map((item) => item.text) ?? [])];
  return message.segments.flatMap((segment) => {
    switch (segment.kind) {
      case "text": return [segment.text];
      case "tools": return [segment.summary, ...segment.items];
      case "event": return [segment.label, segment.detail ?? ""];
      case "task": return [segment.title, segment.command ?? "", segment.output ?? ""];
    }
  });
}

export function findConversationBodyHit(
  messages: readonly SearchMessage[],
  ids: readonly string[],
  rawQuery: string,
  preferredId?: string,
): (ConversationBodyHit & { index: number }) | undefined {
  const query = rawQuery.trim();
  if (!query) return;
  const needle = query.toLowerCase();
  const preferred = preferredId === undefined ? -1 : ids.indexOf(preferredId);
  const hitAt = (index: number) => {
    for (const part of searchableParts(messages[index])) {
      const at = part.toLowerCase().indexOf(needle);
      if (at < 0) continue;
      const start = Math.max(0, at - 60);
      const end = Math.min(part.length, at + query.length + 90);
      return {
        messageId: ids[index], query, index,
        snippet: `${start ? "…" : ""}${part.slice(start, end)}${end < part.length ? "…" : ""}`,
      };
    }
  };
  if (preferred >= 0) {
    const hit = hitAt(preferred);
    if (hit) return hit;
  }
  for (let index = 0; index < messages.length; index++) {
    if (index === preferred) continue;
    const hit = hitAt(index);
    if (hit) return hit;
  }
}
