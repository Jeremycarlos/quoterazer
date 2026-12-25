import { handleRecheckItemRequest } from "../../../../lib/stage2-audit.ts";

export const runtime = "nodejs";
export const maxDuration = 30;

export function POST(request: Request) {
  return handleRecheckItemRequest(request);
}
