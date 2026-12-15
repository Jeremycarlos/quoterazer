import { STAGE1_SYSTEM_PROMPT, buildStage1UserPrompt } from "../prompts/stage1.ts";
import type { z } from "zod/v4";
import { AuditRequestSchema, Stage1OutputSchema, type AuditRequest } from "../types/audit.ts";
import { generateValidated, type GenerateObjectImpl, type ResolvedModel } from "./providers.ts";

export function validImageUrl(url: string): boolean {
  const data = /^data:image\/(?:jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url)?.[1];
  return !!data && data.length % 4 === 0 && Buffer.from(data, "base64").toString("base64") === data;
}

export class EmptyQuoteError extends Error {
  constructor() {
    super("未识别到报价明细，请重新清晰拍摄完整工单。");
  }
}

interface VisionOptions {
  images: z.input<typeof AuditRequestSchema>["images"];
  vehicleContext: AuditRequest["vehicleContext"];
  model: ResolvedModel;
  generateObjectImpl?: GenerateObjectImpl;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function runStage1Vision({
  images, vehicleContext, model, generateObjectImpl, timeoutMs, signal,
}: VisionOptions) {
  const start = Date.now();
  const pages = AuditRequestSchema.shape.images.parse(images).sort((a, b) => a.pageIndex - b.pageIndex);
  if (pages.some(image => !validImageUrl(image.dataUrl))) {
    throw new Error("请上传 1 至 3 页有效图片");
  }
  const { value: stage1, inputTokens, outputTokens } = await generateValidated(model, Stage1OutputSchema, {
    system: STAGE1_SYSTEM_PROMPT,
    messages: [{
      role: "user",
      content: [
        { type: "text", text: buildStage1UserPrompt(vehicleContext) },
        ...pages.map(({ dataUrl }) => ({
          type: "file" as const,
          mediaType: dataUrl.slice(5, dataUrl.indexOf(";")).toLowerCase(),
          data: dataUrl.slice(dataUrl.indexOf(",") + 1),
        })),
      ],
    }],
  }, generateObjectImpl, timeoutMs, signal);
  if (stage1.isValidAutoQuote && !stage1.lineItems.length) throw new EmptyQuoteError();
  if (stage1.isValidAutoQuote && [...stage1.privacyBoxes, ...stage1.lineItems].some(row => row.pageIndex >= pages.length)) {
    throw new Error("识别页码超出上传页数");
  }
  return { stage1, latencyMs: Date.now() - start, inputTokens, outputTokens, modelId: model.modelId, retries: 0 };
}

export type VisionResult = Awaited<ReturnType<typeof runStage1Vision>>;
