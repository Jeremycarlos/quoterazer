import { z } from "zod/v4";
import { STAGE1_SYSTEM_PROMPT, buildStage1UserPrompt } from "../prompts/stage1.ts";
import { AuditRequestSchema, Stage1OutputSchema, type AuditRequest } from "../types/audit.ts";
import { generateValidated, type GenerateObjectImpl, type ResolvedModel } from "./providers.ts";

function stripNulls(record: unknown): unknown {
  if (!record || typeof record !== "object" || Array.isArray(record)) return record;
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null));
}

function normalizeStage1Raw(raw: unknown, pageCount: number): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = stripNulls(raw) as Record<string, unknown>;
  const fillPage = (item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const row = stripNulls(item) as Record<string, unknown>;
    return pageCount === 1 && row.pageIndex === undefined ? { ...row, pageIndex: 0 } : row;
  };
  const meta = stripNulls(obj.detectedMeta);
  const detectedMeta = meta && typeof meta === "object" && !Array.isArray(meta) && obj.isValidAutoQuote === true
    ? { ...(meta as Record<string, unknown>), pageCount }
    : meta;
  return {
    ...obj,
    detectedMeta,
    privacyBoxes: Array.isArray(obj.privacyBoxes) ? obj.privacyBoxes.map(fillPage) : obj.privacyBoxes,
    lineItems: Array.isArray(obj.lineItems) ? obj.lineItems.map(fillPage) : obj.lineItems,
  };
}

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
  const wireSchema = z.preprocess(raw => normalizeStage1Raw(raw, pages.length), Stage1OutputSchema);
  const { value: stage1, inputTokens, outputTokens } = await generateValidated(model, wireSchema, {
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
  const guardedStage1 = stage1.isValidAutoQuote ? downgradeOverlappingLineBoxes(stage1) : stage1;
  return { stage1: guardedStage1, latencyMs: Date.now() - start, inputTokens, outputTokens, modelId: model.modelId, retries: 0 };
}

function overlapRatio(a: readonly [number, number, number, number], b: readonly [number, number, number, number]): number {
  const ih = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const iw = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = ih * iw;
  if (inter <= 0) return 0;
  const areaA = (a[2] - a[0]) * (a[3] - a[1]);
  const areaB = (b[2] - b[0]) * (b[3] - b[1]);
  const minArea = Math.min(areaA, areaB);
  return minArea > 0 ? inter / minArea : 0;
}

// Downgrade implausibly overlapping row boxes so SpatialReceiptCanvas activates its fallback.
function downgradeOverlappingLineBoxes(stage1: z.infer<typeof Stage1OutputSchema>) {
  const colliding = new Set<number>();
  const items = stage1.lineItems;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (items[i].pageIndex === items[j].pageIndex && overlapRatio(items[i].box2d, items[j].box2d) > 0.5) {
        colliding.add(i);
        colliding.add(j);
      }
    }
  }
  if (!colliding.size) return stage1;
  return {
    ...stage1,
    lineItems: items.map((item, i) => colliding.has(i) ? { ...item, boxConfidence: Math.min(item.boxConfidence, 0.45) } : item),
  };
}

export type VisionResult = Awaited<ReturnType<typeof runStage1Vision>>;
