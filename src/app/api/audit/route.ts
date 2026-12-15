import { handleAuditRequest } from "../../../lib/stage2-audit.ts";

export const runtime = "nodejs";
export const maxDuration = 60;

export function POST(request: Request) {
  return handleAuditRequest(request);
}
