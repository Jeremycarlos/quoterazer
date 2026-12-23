import { z } from "zod/v4";
import { STAGE1_SYSTEM_PROMPT, buildStage1UserPrompt } from "../prompts/stage1.ts";
import { AuditRequestSchema, Stage1OutputSchema, type AuditRequest, type Stage1Output } from "../types/audit.ts";
import { computeSumCheck } from "./pricing.ts";
import { generateValidated, type GenerateObjectImpl, type ResolvedModel } from "./providers.ts";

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

export async function runStage1Vision({
  images, vehicleContext, model, generateObjectImpl, timeoutMs, signal,
}: VisionOptions) {
  const start = Date.now();
  const pages = AuditRequestSchema.shape.images.parse(images).sort((a, b) => a.pageIndex - b.pageIndex);
  if (pages.some(image => !validImageUrl(image.dataUrl))) {
    throw new Error("请上传 1 至 3 页有效图片");
  }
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

export type VisionResult = Awaited<ReturnType<typeof runStage1Vision>>;
