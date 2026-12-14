import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod/v4";
import { SAMPLES } from "../../../../../data/samples.ts";
import { auditStream } from "../../../../lib/stage2-audit.ts";
import { AuditSampleKeySchema, FinalAuditResultSchema } from "../../../../types/audit.ts";

export const runtime = "nodejs";
const options = z.object({ sampleKey: AuditSampleKeySchema, fast: z.boolean().optional() });

function replay(request: Request, body: unknown) {
  const parsed = options.safeParse(body);
  if (!parsed.success) {
    return Response.json({ code: "INVALID_SAMPLE", message: "请选择 corolla、bmw 或 byd 样单。" }, { status: 400 });
  }
  const { sampleKey, fast } = parsed.data;
  const result = FinalAuditResultSchema.parse(SAMPLES[sampleKey]);
  const { stage1LatencyMs, stage2LatencyMs } = result.stage2.telemetry;
  return auditStream(request, async (emit, step, signal) => {
    step(1);
    if (!fast) await delay(stage1LatencyMs, undefined, { signal });
    emit({ type: "stage1", stage1: result.stage1 });
    step(2);
    if (!fast) await delay(stage2LatencyMs - 350, undefined, { signal });
    step(3);
    if (!fast) await delay(350, undefined, { signal });
    emit({ type: "complete", result });
  });
}

export function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  return replay(request, { sampleKey: params.get("key"), fast: params.get("fast") === "1" });
}

export async function POST(request: Request) {
  return replay(request, await request.json().catch(() => null));
}
