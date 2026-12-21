import { handleDetectVehicleRequest } from "../../../../lib/stage2-audit.ts";

export const runtime = "nodejs";
export const maxDuration = 20;

export function POST(request: Request) {
  return handleDetectVehicleRequest(request);
}
