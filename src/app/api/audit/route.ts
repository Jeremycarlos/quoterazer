import { handleAuditRequest } from "../../../lib/stage2-audit.ts";

export const runtime = "nodejs";
// The live pipeline stops at 55s so the terminal SSE frame can flush.
export const maxDuration = 60;

export function POST(request: Request) {
  return handleAuditRequest(request);
}
