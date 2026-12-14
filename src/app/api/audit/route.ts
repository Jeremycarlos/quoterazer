import { AuditRequestSchema, type AuditRequest } from "../../../types/audit.ts";
import {
  hasConfiguredModelKeys, resolveStage1Model, resolveStage2Model, type GenerateObjectImpl,
} from "../../../lib/providers.ts";
import { runStage1Vision, validImageUrl } from "../../../lib/stage1-vision.ts";
import {
  auditStream, defaultEngine, runStage2Audit, shortCircuitTrace, type AuditEngineDeps,
} from "../../../lib/stage2-audit.ts";
import type { searchMaintenancePrice } from "../../../lib/search-tool.ts";

export const runtime = "nodejs";
const limit = 3_670_016;
const invalid = () => Response.json({ code: "INVALID_REQUEST", message: "请检查车况信息并上传 1 至 3 页有效图片。" }, { status: 400 });
const tooLarge = () => Response.json({ code: "PAYLOAD_TOO_LARGE", message: "图片总量过大，请压缩至 3.5 MB 以内。" }, { status: 413 });

async function readBody(request: Request) {
  if (Number(request.headers.get("content-length")) > limit) return tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return invalid();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => {});
        return tooLarge();
      }
      chunks.push(value);
    }
    const parsed = AuditRequestSchema.safeParse(JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")));
    if (!parsed.success || parsed.data.images.some(image => !validImageUrl(image.dataUrl))) return invalid();
    return parsed.data;
  } catch {
    return invalid();
  } finally {
    reader.releaseLock();
  }
}

interface AuditDeps {
  engineDeps?: AuditEngineDeps;
  hasConfiguredModelKeys?: typeof hasConfiguredModelKeys;
  resolveStage1Model?: typeof resolveStage1Model;
  resolveStage2Model?: typeof resolveStage2Model;
  stage1GenerateObjectImpl?: GenerateObjectImpl;
  stage2GenerateObjectImpl?: GenerateObjectImpl;
  searchImpl?: typeof searchMaintenancePrice;
  gitSha?: string;
}

function overrides(headers: Headers, body: AuditRequest["modelOverride"]) {
  return {
    stage1Provider: headers.get("x-stage1-provider") ?? body?.stage1Provider,
    stage1Model: headers.get("x-stage1-model") ?? body?.stage1Model,
    stage2Provider: headers.get("x-stage2-provider") ?? body?.stage2Provider,
    stage2Model: headers.get("x-stage2-model") ?? body?.stage2Model,
  };
}

export async function handleAuditRequest(request: Request, deps: AuditDeps = {}) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0].trim() || request.headers.get("x-real-ip") || "local";
  const { allowed, retryAfter } = (deps.engineDeps?.rateLimit ?? defaultEngine.rateLimit)(ip);
  if (!allowed) return Response.json({ code: "RATE_LIMITED", message: "请求过于频繁，请稍后重试。" },
    { status: 429, headers: { "Retry-After": String(retryAfter) } });
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const { images, vehicleContext } = body;
  const override = overrides(request.headers, body.modelOverride);
  if (!(deps.hasConfiguredModelKeys ?? hasConfiguredModelKeys)(override)) {
    return Response.json({ code: "NO_API_KEY", message: "未配置可用的审单模型，请先体验样单。", fallback: "/api/audit/sample" },
      { status: 503 });
  }

  return auditStream(request, async (emit, step, signal) => {
    step(1);
    const model = (deps.resolveStage1Model ?? resolveStage1Model)(override);
    const vision = await runStage1Vision({ images, vehicleContext, model, signal, generateObjectImpl: deps.stage1GenerateObjectImpl });
    const { stage1 } = vision;
    if (!stage1.isValidAutoQuote) {
      emit({
        type: "short_circuit", reason: "未识别到汽车维保工单，请上传清晰完整的汽车保养或常规维修报价单。",
        stage1, trace: shortCircuitTrace(vision, model.displayModel, "skipped", deps.gitSha),
      });
      return;
    }
    emit({ type: "stage1", stage1 });
    step(2);
    const result = await runStage2Audit({
      stage1, vision, stage1Model: model.displayModel, vehicleContext,
      model: (deps.resolveStage2Model ?? resolveStage2Model)(override), signal,
      generateObjectImpl: deps.stage2GenerateObjectImpl, searchImpl: deps.searchImpl,
      engineDeps: deps.engineDeps, gitSha: deps.gitSha, onGuardrails: () => step(3),
    });
    emit({ type: "complete", result });
  });
}

export function POST(request: Request) {
  return handleAuditRequest(request);
}
