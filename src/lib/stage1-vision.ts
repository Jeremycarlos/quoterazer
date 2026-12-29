import { z } from "zod/v4";
import {
  STAGE1_OCR_SYSTEM_PROMPT, STAGE1_SYSTEM_PROMPT, buildStage1OcrUserPrompt, buildStage1UserPrompt,
} from "../prompts/stage1.ts";
import { AuditRequestSchema, Stage1LineItemSchema, Stage1OutputSchema, type AuditRequest, type Stage1Output } from "../types/audit.ts";
import {
  averageConfidence, detectPrivacyFromOcrTokens, hasAliyunOcrConfig, recognizePagesWithOcr, scrubOcrContacts, unionTokenBoxes,
} from "./ocr-provider.ts";
import { scrubPiiText } from "./guardrails.ts";
import { computeSumCheck } from "./pricing.ts";
import { generateValidated, type GenerateObjectImpl, type ResolvedModel } from "./providers.ts";

// Abort the work, not the SSE stream. Bound the wait even if a provider ignores cancellation.
export async function beforeDeadline<T>(
  deadline: number, parent: AbortSignal | undefined, run: (signal: AbortSignal, timeoutMs: number) => Promise<T>,
) {
  parent?.throwIfAborted();
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("审单超时");
  const timeout = new AbortController();
  const signal = parent ? AbortSignal.any([parent, timeout.signal]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(), remaining);
  try {
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const result = await Promise.race([cancelled, run(signal, remaining)]);
    if (Date.now() >= deadline) throw new Error("审单超时");
    return result;
  } finally {
    clearTimeout(timer);
  }
}

export function stripNulls(record: unknown): unknown {
  if (!record || typeof record !== "object" || Array.isArray(record)) return record;
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null));
}

function normalizeStage1Raw(raw: unknown, pageCount: number): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = stripNulls(raw) as Record<string, unknown>;
  const normalizeRow = (item: unknown, kind: "line" | "privacy", seq?: number) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const row = stripNulls(item) as Record<string, unknown>;
    if (pageCount === 1 && row.pageIndex === undefined) row.pageIndex = 0;
    if (seq !== undefined) row.seq = seq;
    for (const key of ["ocrConfidence", "boxConfidence"]) {
      const value = row[key];
      if (typeof value === "number" && Number.isFinite(value) && value > 1 && value <= 100) row[key] = value / 100;
    }
    if (Array.isArray(row.box2d) && row.box2d.length === 4 && row.box2d.every(Number.isFinite)) {
      const box = row.box2d.map(n => Math.max(0, Math.min(1000, n)));
      // Each minimum is two positions before its maximum in [yMin, xMin, yMax, xMax].
      for (const min of [0, 1]) {
        const max = min + 2;
        if (box[min] > box[max]) [box[min], box[max]] = [box[max], box[min]];
        if (box[min] === box[max]) {
          if (kind === "privacy") return row;
          box[min] = Math.min(box[min], 999);
          box[max] = box[min] + 1;
          if (typeof row.boxConfidence === "number" && row.boxConfidence > 0.4 && row.boxConfidence <= 1) {
            row.boxConfidence = 0.4;
          }
        }
      }
      row.box2d = box;
    }
    return row;
  };
  if (Array.isArray(obj.lineItems)) {
    const total = (obj.detectedMeta as Record<string, unknown> | undefined)?.totalQuotedOnSheet;
    const remaining = obj.lineItems.filter(row => !(Number.isFinite(row?.quotedPrice) && row.quotedPrice < 0 &&
      typeof row.rawName === "string" && /(?:代金券|抵用券|优惠券|折扣|减免|分担值)/.test(row.rawName)));
    // A group subtotal may already include the voucher. Otherwise keep negatives for validation.
    const netted = remaining.length > 0 && remaining.length < obj.lineItems.length &&
      typeof total === "number" && Number.isFinite(total) && total >= 0 &&
      remaining.every(row => Number.isFinite(row?.quotedPrice) && row.quotedPrice >= 0) &&
      !computeSumCheck(remaining, total, { toleranceCents: 2 }).sumMismatch;
    obj.lineItems = (netted ? remaining : obj.lineItems).map((row, index) =>
      normalizeRow(row, "line", netted ? index + 1 : undefined));
  }
  if (Array.isArray(obj.privacyBoxes)) obj.privacyBoxes = obj.privacyBoxes.map(row => normalizeRow(row, "privacy"));
  const meta = stripNulls(obj.detectedMeta);
  const detectedMeta = meta && typeof meta === "object" && !Array.isArray(meta) && obj.isValidAutoQuote === true
    ? { ...(meta as Record<string, unknown>), pageCount }
    : meta;
  return { ...obj, detectedMeta };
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

function validatedPages(images: VisionOptions["images"]) {
  const pages = AuditRequestSchema.shape.images.parse(images).sort((a, b) => a.pageIndex - b.pageIndex);
  if (pages.some(image => !validImageUrl(image.dataUrl))) {
    throw new Error("请上传 1 至 3 页有效图片");
  }
  return pages;
}

export async function runStage1Vision({
  images, vehicleContext, model, generateObjectImpl, timeoutMs, signal,
}: VisionOptions) {
  const start = Date.now();
  const pages = validatedPages(images);
  const wireSchema = z.preprocess(raw => normalizeStage1Raw(raw, pages.length), Stage1OutputSchema);
  const { value: stage1, inputTokens, outputTokens, retries } = await generateValidated(model, wireSchema, {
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
  const guardedStage1 = stage1.isValidAutoQuote ? guardLineBoxGeometry(stage1) : stage1;
  return { stage1: guardedStage1, latencyMs: Date.now() - start, inputTokens, outputTokens, modelId: model.modelId, retries };
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

function guardLineBoxGeometry(stage1: Stage1Output): Stage1Output {
  const unreliable = new Set<string>();
  for (const pageIndex of new Set(stage1.lineItems.map(item => item.pageIndex))) {
    const rows = stage1.lineItems.filter(item => item.pageIndex === pageIndex)
      .sort((a, b) => a.seq - b.seq)
      .map(({ id, box2d: [top, left, bottom, right] }) => ({
        id, top, left, bottom, right, height: bottom - top, width: right - left, yCenter: (top + bottom) / 2,
      }));

    // Dense tables can drift as a whole even when no two boxes touch.
    if (rows.length >= 8) {
      const span = Math.max(...rows.map(row => row.bottom)) - Math.min(...rows.map(row => row.top));
      if (median(rows.map(row => row.width)) < 420 || span < rows.length * 16) {
        for (const row of rows) unreliable.add(row.id);
        continue;
      }
    }
    if (rows.length >= 4) {
      const typical = median(rows.map(row => row.height));
      for (const { id, height } of rows) {
        if (height > 260 || height > typical * 2.8 || height < typical * 0.35) unreliable.add(id);
      }
    }
    for (let i = 0; i < rows.length; i++) {
      const a = rows[i];
      for (let j = i + 1; j < rows.length; j++) {
        const b = rows[j];
        const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const overlapRatio = h * w / Math.min(a.height * a.width, b.height * b.width);
        const badOrder = j === i + 1 && (b.yCenter < a.yCenter - 5 ||
          (w > 0 && h / Math.min(a.height, b.height) > 0.45));
        if (overlapRatio > 0.35 || badOrder) {
          unreliable.add(a.id);
          unreliable.add(b.id);
        }
      }
    }
  }
  if (!unreliable.size) return stage1;
  return {
    ...stage1,
    lineItems: stage1.lineItems.map(item => unreliable.has(item.id)
      ? { ...item, boxConfidence: Math.min(item.boxConfidence, 0.45) } : item),
  };
}

export type OcrImpl = typeof recognizePagesWithOcr;
type OcrResult = Awaited<ReturnType<OcrImpl>>;

export type VisionResult = Awaited<ReturnType<typeof runStage1Vision>> & {
  ocrFastPath?: boolean;
  ocrLatencyMs?: number;
  ocrCalls?: number;
  ocrCostRmb?: number;
};

export const configuredOcr = () => hasAliyunOcrConfig() ? recognizePagesWithOcr : null;

export async function tryOcr(
  images: AuditRequest["images"], deadline: number, signal?: AbortSignal,
  ocrImpl: OcrImpl | null = configuredOcr(),
) {
  if (!ocrImpl) return;
  const start = Date.now();
  let calls = 0, estimatedCostRmb = 0;
  try {
    return await beforeDeadline(Math.min(deadline, start + 10_000), signal, (ocrSignal, timeoutMs) =>
      ocrImpl({
        images, signal: ocrSignal, timeoutMs,
        onPageCost(cost) { calls++; estimatedCostRmb += cost; },
      }));
  } catch (error) {
    if (process.env.VERCEL || process.env.NODE_ENV === "production") {
      const err = error as Error | undefined;
      console.error("[QuoteRazor][tryOcr] failed", {
        latencyMs: Date.now() - start,
        aborted: Boolean(signal?.aborted),
        error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
      });
    }
    signal?.throwIfAborted();
    // The hard deadline can win before allSettled returns, even if a page was already billed.
    return calls ? { pages: [], complete: false, latencyMs: Date.now() - start, calls, estimatedCostRmb } : undefined;
  }
}

export function ocrMetrics(ocr: OcrResult | undefined, ocrFastPath: boolean) {
  return ocr ? {
    ocrFastPath, ocrCalls: ocr.calls, ocrLatencyMs: ocr.latencyMs, ocrCostRmb: ocr.estimatedCostRmb,
  } : {};
}

function hasUsablePages(ocr: OcrResult, pageCount: number) {
  return ocr.complete !== false && ocr.pages.length === pageCount && ocr.pages.every(({ pageIndex, tokens }, index) =>
    pageIndex === index && tokens.length >= 2 && tokens.every(token => token.pageIndex === index) &&
    averageConfidence(tokens) >= 0.72);
}

const Stage1OcrGroupingSchema = z.object({
  ...Stage1OutputSchema.shape,
  lineItems: z.array(Stage1LineItemSchema.omit({ box2d: true, boxConfidence: true, ocrConfidence: true }).extend({
    sourceTokenIds: z.array(z.string()).min(1),
  })),
}).omit({ privacyBoxes: true });

export async function runStage1WithOcrOrVision({
  images, vehicleContext, visionModel, textModel, ocrImpl = configuredOcr(), generateObjectImpl, timeoutMs = 30_000, signal,
}: Omit<VisionOptions, "model"> & {
  visionModel: ResolvedModel; textModel?: ResolvedModel; ocrImpl?: OcrImpl | null;
}): Promise<VisionResult> {
  const start = Date.now(), deadline = start + timeoutMs;
  const ocr = ocrImpl ? await tryOcr(validatedPages(images), deadline, signal, ocrImpl) : undefined;
  const tokens = ocr?.pages.flatMap(page => page.tokens) ?? [];
  const remaining = () => Math.max(0, deadline - Date.now());
  if (!ocr || tokens.length < 3 || !hasUsablePages(ocr, images.length)) {
    // Trace failed attempts too, but only charge pages with reported usage.
    const metrics = ocrImpl && !ocr ? { ocrCalls: images.length, ocrLatencyMs: Date.now() - start } : ocrMetrics(ocr, false);
    const vision = await runStage1Vision({
      images, vehicleContext, model: visionModel, generateObjectImpl, timeoutMs: remaining(), signal,
    });
    return { ...vision, ...metrics, latencyMs: Date.now() - start, modelId: visionModel.displayModel };
  }

  const { privacyBoxes, scrubbedTokens } = detectPrivacyFromOcrTokens(tokens);
  const lookup = new Map(scrubbedTokens.map(token => [token.id, token]));
  const byPage = images.map((_, index) => scrubbedTokens.filter(token => token.pageIndex === index));
  // Check the model's grouping inside generateValidated so it can correct invalid references on retry.
  const grouping = Stage1OcrGroupingSchema.superRefine(({ lineItems, detectedMeta }, ctx) => {
    const pageCount = detectedMeta.pageCount ?? images.length;
    const ids = new Set<string>(), usedTokens = new Set<string>();
    lineItems.forEach(({ id, seq, pageIndex, sourceTokenIds }, index) => {
      const issue = (field: string, message: string) =>
        ctx.addIssue({ code: "custom", path: ["lineItems", index, field], message });
      if (ids.has(id)) issue("id", "Line item IDs must be unique");
      ids.add(id);
      if (seq !== index + 1) issue("seq", "Line numbers must be contiguous from 1");
      if (pageIndex >= pageCount) issue("pageIndex", "Page exceeds upload count");
      for (const tokenId of sourceTokenIds) {
        if (lookup.get(tokenId)?.pageIndex !== pageIndex || usedTokens.has(tokenId)) {
          issue("sourceTokenIds", "OCR IDs must be unique and belong to this page");
          break;
        }
        usedTokens.add(tokenId);
      }
    });
  });
  const schema = z.preprocess(raw => normalizeStage1Raw(raw, images.length), grouping);
  const model = textModel ?? visionModel;
  const { value, inputTokens, outputTokens, retries } = await generateValidated(model, schema, {
    system: STAGE1_OCR_SYSTEM_PROMPT,
    prompt: buildStage1OcrUserPrompt(byPage, {
      ...vehicleContext,
      vehicleModelHint: vehicleContext.vehicleModelHint && scrubPiiText(
        scrubOcrContacts(vehicleContext.vehicleModelHint), { allowPartNumber: false },
      ).scrubbed,
    }),
  }, generateObjectImpl, remaining(), signal, { maxRetries: 1 });
  if (value.isValidAutoQuote && !value.lineItems.length) throw new EmptyQuoteError();
  const stage1 = Stage1OutputSchema.parse({
    ...value, privacyBoxes,
    lineItems: value.lineItems.map(({ sourceTokenIds, ...item }) => ({
      ...item, ...unionTokenBoxes(sourceTokenIds, lookup, item.pageIndex), boxConfidence: 0.96,
    })),
  });
  return {
    stage1: guardLineBoxGeometry(stage1), latencyMs: Date.now() - start, inputTokens, outputTokens, retries,
    modelId: model.displayModel, ...ocrMetrics(ocr, true),
  };
}
