import { AuditStreamEventSchema, type AuditStreamEvent } from "../types/audit.ts";
import type { DetectionUsage } from "./audit-review.ts";

export const MAX_CHAT_TURNS = 10;
export const MAX_CHAT_MESSAGE_LENGTH = 500;

export type CopilotChatStreamEvent =
  | { type: "delta"; text: string }
  | { type: "done"; text: string; replaced?: boolean; model?: string; usage?: DetectionUsage }
  | { type: "error"; code?: string; message: string; model?: string; usage?: DetectionUsage };

export async function* readAuditStream(response: Response, signal: AbortSignal): AsyncGenerator<AuditStreamEvent> {
  if (!response.body) throw new Error("Missing audit stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let completed = false;
  let cancelled = false;
  const cancel = () => {
    if (completed || cancelled) return;
    cancelled = true;
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      buffer = (buffer + decoder.decode(value, { stream: !done })).replace(/\r\n/g, "\n");
      const frames = buffer.split("\n\n");
      buffer = done ? "" : frames.pop()!;
      for (const frame of frames) {
        const data = frame.split("\n").filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const parsed = AuditStreamEventSchema.safeParse(JSON.parse(data));
        if (!parsed.success) throw new Error("Invalid audit event");
        // The consumer returns during the terminal yield, before the next read.
        completed = ["complete", "short_circuit", "error"].includes(parsed.data.type);
        yield parsed.data;
        if (completed) return;
      }
      if (done) { completed = true; return; }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!completed) cancel();
    reader.releaseLock();
  }
}

export async function* readCopilotChatStream(
  response: Response, signal: AbortSignal,
): AsyncGenerator<CopilotChatStreamEvent> {
  if (!response.body) throw new Error("Missing chat stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let completed = false;
  let cancelled = false;
  const cancel = () => {
    if (completed || cancelled) return;
    cancelled = true;
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      buffer = (buffer + decoder.decode(value, { stream: !done })).replace(/\r\n/g, "\n");
      const frames = buffer.split("\n\n");
      buffer = done ? "" : frames.pop()!;
      for (const frame of frames) {
        const data = frame.split("\n").filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const event = JSON.parse(data) as CopilotChatStreamEvent;
        if (!event || typeof event !== "object" || !("type" in event)) continue;
        completed = event.type === "done" || event.type === "error";
        yield event;
        if (completed) return;
      }
      if (done) { completed = true; return; }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!completed) cancel();
    reader.releaseLock();
  }
}
