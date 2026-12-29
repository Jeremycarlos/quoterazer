import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  isDiagnosticAlert, isSafetyCriticalRawName, SAFETY_CRITICAL_RAW_PATTERN, type Box2D, type PrivacyBox,
} from "../types/audit.ts";
import { inferVehicleTierFromModel, type DetectedVehicle } from "./audit-review.ts";
import { scrubPiiText } from "./guardrails.ts";

const ALIYUN_OCR_ENDPOINT = "ocr-api.cn-hangzhou.aliyuncs.com";
const ALIYUN_OCR_ACTION = "RecognizeGeneral";
const ALIYUN_OCR_VERSION = "2021-07-07";
export const ALIYUN_OCR_COST_PER_PAGE_RMB = 0.002;

function credentials() {
  return {
    accessKeyId: process.env.ALIYUN_OCR_ACCESS_KEY_ID?.trim() || process.env.ALIBABA_CLOUD_ACCESS_KEY_ID?.trim(),
    accessKeySecret: process.env.ALIYUN_OCR_ACCESS_KEY_SECRET?.trim() || process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET?.trim(),
  };
}

export function hasAliyunOcrConfig() {
  const { accessKeyId, accessKeySecret } = credentials();
  return Boolean(accessKeyId && accessKeySecret);
}

const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const encode = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, c =>
  "%" + c.charCodeAt(0).toString(16).toUpperCase());

export function signAliyunAcs3Request({
  host, accessKeyId, accessKeySecret, body, action = ALIYUN_OCR_ACTION, query = {}, date = new Date(), nonce = randomUUID(),
}: {
  host: string; accessKeyId: string; accessKeySecret: string; body: Uint8Array;
  action?: string; query?: Record<string, string>; date?: Date; nonce?: string;
}) {
  const canonicalQuery = Object.keys(query).sort().map(key => encode(key) + "=" + encode(query[key])).join("&");
  const bodyHash = sha256(body);
  const headers = {
    "content-type": "application/octet-stream", host,
    "x-acs-action": action, "x-acs-content-sha256": bodyHash,
    "x-acs-date": date.toISOString().replace(/\.\d{3}Z$/, "Z"),
    "x-acs-signature-nonce": nonce, "x-acs-version": ALIYUN_OCR_VERSION,
  };
  const names = (Object.keys(headers) as (keyof typeof headers)[]).sort();
  const canonicalHeaders = names.map(name => name + ":" + headers[name] + "\n").join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = ["POST", "/", canonicalQuery, canonicalHeaders, signedHeaders, bodyHash].join("\n");
  const stringToSign = "ACS3-HMAC-SHA256\n" + sha256(canonicalRequest);
  const signature = createHmac("sha256", accessKeySecret).update(stringToSign).digest("hex");
  const Authorization = "ACS3-HMAC-SHA256 Credential=" + accessKeyId +
    ",SignedHeaders=" + signedHeaders + ",Signature=" + signature;
  return { headers: { ...headers, Authorization }, canonicalQuery };
}

export interface OcrToken {
  id: string;
  pageIndex: number;
  text: string;
  box2d: Box2D;
  confidence: number;
  rowIndex?: number;
}
export interface OcrPageResult {
  pageIndex: number;
  width: number;
  height: number;
  tokens: OcrToken[];
}

const center = ({ box2d: b }: OcrToken) => (b[0] + b[2]) / 2;
const xCenter = ({ box2d: b }: OcrToken) => (b[1] + b[3]) / 2;

function estimateSkewSlope(words: readonly Word[], width: number, height: number) {
  const slopes: number[] = [];
  for (const entry of words) {
    if (entry.pos?.length !== 4) continue;
    const [tl, tr, , bl] = entry.pos;
    const dx = tr.x - tl.x, dy = tr.y - tl.y, h = Math.hypot(bl.x - tl.x, bl.y - tl.y);
    if (dx > 20 && h > 0 && dx >= h * 2.5 && Math.abs(dy) / dx < 0.25) {
      slopes.push((dy * 1000 / height) / (dx * 1000 / width));
    }
  }
  if (slopes.length < 3) return 0;
  slopes.sort((a, b) => a - b);
  return slopes[Math.floor(slopes.length / 2)];
}

export function groupOcrRows(tokens: readonly OcrToken[], slope = 0) {
  const yAligned = (token: OcrToken) => center(token) - slope * (xCenter(token) - 500);
  const rows: OcrToken[][] = [];
  for (const token of [...tokens].sort((a, b) => a.pageIndex - b.pageIndex || yAligned(a) - yAligned(b))) {
    const row = rows.at(-1);
    const anchor = row?.[0]; // Keep the first center fixed so skew cannot chain into the next row.
    if (row && anchor && anchor.pageIndex === token.pageIndex) {
      const [top, , bottom] = token.box2d, [y1, , y2] = anchor.box2d;
      const minHeight = Math.min(bottom - top, y2 - y1);
      if (yAligned(token) - yAligned(anchor) <= minHeight * 0.48) {
        row.push(token);
        continue;
      }
    }
    rows.push([token]);
  }
  return rows.map(row => row.sort((a, b) => a.box2d[1] - b.box2d[1]));
}

function rowsInOrder(tokens: readonly OcrToken[], slope = 0) {
  return groupOcrRows(tokens, slope);
}

interface Word {
  word: string;
  prob?: number;
  pos?: { x: number; y: number }[];
  x: number; y: number; width: number; height: number;
}

// Round outwards so normalization cannot shave a pixel off either edge.
function bounds(start: number, end: number, size: number) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error("Invalid OCR coordinates");
  const low = Math.min(999, Math.max(0, Math.floor(start * 1000 / size)));
  return [low, Math.max(low + 1, Math.min(1000, Math.ceil(end * 1000 / size)))];
}

export function parseAliyunOcrResponse(response: { Data?: unknown; RequestId?: string }, pageIndex = 0): OcrPageResult {
  const data = typeof response.Data === "string" ? JSON.parse(response.Data) : response.Data;
  const width = data?.width || data?.orgWidth, height = data?.height || data?.orgHeight;
  if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 &&
    Array.isArray(data.prism_wordsInfo))) throw new Error("Invalid OCR result");
  const words = data.prism_wordsInfo as Word[];
  const slope = estimateSkewSlope(words, width, height);
  const tokens: OcrToken[] = [];
  for (const entry of words) {
    if (typeof entry?.word !== "string" || !entry.word.trim()) continue;
    const { x, y, pos, prob } = entry;
    const xs = pos?.length === 4 ? pos.map(p => p.x) : [x, x + entry.width];
    const ys = pos?.length === 4 ? pos.map(p => p.y) : [y, y + entry.height];
    const [left, right] = bounds(Math.min(...xs), Math.max(...xs), width);
    const [top, bottom] = bounds(Math.min(...ys), Math.max(...ys), height);
    const confidence = typeof prob === "number" && Number.isFinite(prob) ? Math.max(0, Math.min(1, prob / 100)) : 0.85;
    tokens.push({ id: "", pageIndex, text: entry.word.trim(), box2d: [top, left, bottom, right], confidence });
  }
  const grouped = rowsInOrder(tokens, slope);
  const sorted: OcrToken[] = [];
  grouped.forEach((row, rowIndex) => {
    for (const token of row) {
      token.id = "p" + pageIndex + "_" + sorted.length;
      token.rowIndex = rowIndex;
      sorted.push(token);
    }
  });
  return { pageIndex, width, height, tokens: sorted };
}

function pad([top, left, bottom, right]: Box2D, delta: number): Box2D {
  return [Math.max(0, top - delta), Math.max(0, left - delta), Math.min(1000, bottom + delta), Math.min(1000, right + delta)];
}

export function averageConfidence(tokens: readonly OcrToken[]) {
  // Avoid rounding below the inclusive 0.72 threshold when adding repeated percentages.
  const mean = tokens.length ? tokens.reduce((sum, t) => sum + t.confidence, 0) / tokens.length : 0;
  return Number(mean.toFixed(12));
}

export function unionTokenBoxes(sourceTokenIds: string[], lookup: ReadonlyMap<string, OcrToken>, pageIndex: number) {
  const tokens = [...new Set(sourceTokenIds)].map(id => lookup.get(id))
    .filter((t): t is OcrToken => t?.pageIndex === pageIndex);
  if (!tokens.length) return null;
  const box: Box2D = [1000, 1000, 0, 0];
  for (const { box2d: [top, left, bottom, right] } of tokens) {
    box[0] = Math.min(box[0], top);
    box[1] = Math.min(box[1], left);
    box[2] = Math.max(box[2], bottom);
    box[3] = Math.max(box[3], right);
  }
  return { box2d: pad(box, 2), ocrConfidence: averageConfidence(tokens) };
}

export async function recognizePagesWithOcr({
  images, timeoutMs = 10_000, signal, fetchImpl = fetch, onPageCost,
}: {
  images: readonly { dataUrl: string; pageIndex?: number }[];
  timeoutMs?: number; signal?: AbortSignal; fetchImpl?: typeof fetch;
  onPageCost?: (costRmb: number) => void;
}) {
  const start = Date.now();
  const { accessKeyId, accessKeySecret } = credentials();
  if (!accessKeyId || !accessKeySecret) throw new Error("Missing OCR credentials");
  const host = process.env.ALIYUN_OCR_ENDPOINT?.trim() || ALIYUN_OCR_ENDPOINT;
  const action = process.env.ALIYUN_OCR_ACTION?.trim() || ALIYUN_OCR_ACTION;
  const timeout = AbortSignal.timeout(timeoutMs);
  const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  abortSignal.throwIfAborted();
  const results = await Promise.allSettled(images.map(async ({ dataUrl, pageIndex }, index) => {
    const body = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
    const { headers } = signAliyunAcs3Request({ host, action, accessKeyId, accessKeySecret, body });
    const response = await fetchImpl("https://" + host + "/", {
      method: "POST", headers, body, signal: abortSignal, redirect: "error", cache: "no-store",
    });
    if (!response.ok) {
      let code = "HTTP_" + response.status;
      try {
        const errJson = await response.json() as { Code?: unknown; code?: unknown };
        if (typeof errJson?.Code === "string") code = errJson.Code;
        else if (typeof errJson?.code === "string") code = errJson.code;
      } catch { /* ignore unparseable error body */ }
      if (process.env.VERCEL || process.env.NODE_ENV === "production") {
        console.error("[QuoteRazor][OCR] upstream error", { host, action, status: response.status, code, latencyMs: Date.now() - start });
      }
      throw new Error("OCR request failed: " + code);
    }
    const page = parseAliyunOcrResponse(await response.json(), pageIndex ?? index);
    onPageCost?.(ALIYUN_OCR_COST_PER_PAGE_RMB);
    return page;
  }));
  signal?.throwIfAborted();
  const pages = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  if (!pages.length) {
    if (process.env.VERCEL || process.env.NODE_ENV === "production") {
      const firstErr = results.find((r): r is PromiseRejectedResult => r.status === "rejected")?.reason;
      const errObj = firstErr instanceof Error ? firstErr as Error & { cause?: { code?: string; name?: string; message?: string } } : undefined;
      const cause = errObj?.cause;
      console.error("[QuoteRazor][OCR] all pages failed", {
        host,
        action,
        latencyMs: Date.now() - start,
        error: errObj ? `${errObj.name}: ${errObj.message}` : "unknown",
        causeCode: cause?.code,
        causeName: cause?.name,
        causeMessage: cause?.message?.slice(0, 120),
      });
    }
    throw new Error("OCR request failed");
  }
  return {
    pages, complete: pages.length === images.length, latencyMs: Date.now() - start,
    calls: pages.length, estimatedCostRmb: pages.length * ALIYUN_OCR_COST_PER_PAGE_RMB,
  };
}

const mask = "[已脱敏]";
const nameLabel = /客户(?:姓名|名称)?|车主(?:姓名)?|送修人|驾驶[员人]|联[系络]人|经办人|服务顾问|主修人|姓名|owner(?:name)?/i;
const isNameLabel = new RegExp("^(?:" + nameLabel.source + ")$", "i");
const nameField = new RegExp("^(?:" + nameLabel.source + ")[ :#=-]+(.+)$", "i");
const identifierLabel = /^(车牌(?:号码?)?|牌号|底盘号|车架号|VIN|(?:我的)?(?:联系|移动)?电话|手机号?|传真|(?:tel|phone|wx)(?=[\d\s:#=-]|$))\s*[:#=-]?\s*/i;
const nonPerson = /公司|^(?:一般客户|普通客户|单位|企业|电话|手机|车牌|车型|车架号|联系人|服务顾问|主修人)/;
const tableLabel = /序号|维修项目编号|维修项目名称|项目号|物料号|每工时收费|标准工时|备注|金额|单价|数量|工时费?|材料费|折扣率?|小计|总价|合计|颜色|日期|时间|方式|编号|名称|类型|标识|客户签字|收银员签字|服务顾问签字/;
const modelLabel = /车型描述|品牌车型|车型/;
const startDateLabel = /保修起始日(?:期)?|购车日期/;
const endDateLabel = /进厂时间|进厂日期|出单日期/;
const mileageLabel = /(?:进厂|行驶|当前|表显)?里程数?|公里数/;
const vehicleLabel = [modelLabel, startDateLabel, endDateLabel, mileageLabel].map(re => re.source).join("|");
const isVehicleLabel = new RegExp("^(?:" + vehicleLabel + ")[ :]*$");
const fieldLabel = [
  vehicleLabel, tableLabel.source, nameLabel.source,
  /车牌(?:号码?)?|牌号|底盘号|车架号|VIN|车身颜色|车辆颜色|单号|车龄|电话|手机|传真/.source,
].join("|");
const isFieldLabel = new RegExp("^(?:" + fieldLabel + ")[ :#=-]*$", "i");

function startsWithSymptom(text: string) {
  return isDiagnosticAlert(text.slice(0, 2)) || /^(?:失火|缺火|亮灯|渗油)/.test(text);
}

function scrubName(candidate: string, redact: (type: "name") => string) {
  // A real name can run directly into a safety term, as in 张三卡钳.
  const boundary = candidate.search(SAFETY_CRITICAL_RAW_PATTERN);
  const name = boundary < 0 ? candidate : candidate.slice(0, boundary);
  if (name.length < 2 || nonPerson.test(name) || startsWithSymptom(name)) return candidate;
  // Treat split fields and staff labels like owner fields to keep the same diagnostic boundaries.
  const result = scrubPiiText("车主:" + name);
  if (!result.matchedTypes.includes("name")) return candidate;
  return result.scrubbed.replace(mask, () => redact("name")) + candidate.slice(name.length);
}

// Keep the existing prompt scrubber's OEM and diagnostic handling for all other text.
export function scrubOcrContacts(value: string, redact: (type: "phone" | "name") => string = () => " ") {
  return value.normalize("NFKC").replace(/1[3-9]\d\s*\*{3,4}\s*\d{4}/g, () => redact("phone"))
    .replace(/[一-龥]{1,4}\s*(?:先生|女士|小姐)/g, () => redact("name"))
    .replace(/((?:经办人|服务顾问|主修人)[ :#=-]+)([一-龥]{2,})/g, (_, label, name) => label + scrubName(name, redact));
}

function scrubOcrField(input: string, previous = "", next = "") {
  const text = input.normalize("NFKC").trim();
  const types = new Set<PrivacyBox["type"]>();
  function redact(type: PrivacyBox["type"]) {
    types.add(type);
    return mask;
  }

  // A bare label is useful for layout and must not get the value's privacy box.
  if (isFieldLabel.test(text) || /^车主电话[: ]*$/.test(text) ||
    /^(?:客户名称|车主)[ :]*(?:一般客户|普通客户|[一-龥]*公司)$/.test(text)) return { types, scrubbed: input };

  const field = identifierLabel.exec(text);
  const label = field?.[1] ?? previous.normalize("NFKC").replace(/[\s:#=-]/g, "");
  let value = field ? text.slice(field[0].length) : text.replace(/^[:\s]+/, "");
  if (/^(车牌(?:号码?)?|牌号)$/.test(label) && /[A-Z0-9*]{3}/i.test(value)) return { types, scrubbed: redact("plate") };
  if (/^(底盘号|车架号|VIN)$/i.test(label) && /[A-Z0-9*]{4}/i.test(value)) return { types, scrubbed: redact("vin") };
  if (/(电话|手机号?|传真|tel|phone|wx)$/i.test(label) && /[\d*]{3}/.test(value)) return { types, scrubbed: redact("phone") };
  if (/^(零件|配件|项目号|编号|物料号)$/.test(label) && /^1[3-9]\d{9}$/.test(value)) return { types, scrubbed: input };

  const adjacentName = isNameLabel.test(label) || /^(先生|女士|小姐)$/.test(next);
  // Let scrubPiiText handle ordinary inline labels. Separate safety terms that
  // would otherwise look like labeled names, still checking the rest for PII.
  const inline = nameField.exec(value)?.[1];
  if (adjacentName || (inline && (isSafetyCriticalRawName(inline) || startsWithSymptom(inline)))) {
    value = (inline ?? value).replace(/^(?:[一-龥·]{2,}|(?:[一-龥]\s+){1,3}[一-龥]|[a-z][a-z.'’ -]*[a-z]\b)/i,
      name => scrubName(name, redact));
  }
  const extra = scrubOcrContacts(value, redact);
  const result = scrubPiiText(extra, { allowPartNumber: !field && !adjacentName && !nameLabel.test(text) });
  for (const type of result.matchedTypes) {
    if (type !== "data_url") types.add(type);
  }
  return { types, scrubbed: types.size || result.piiFound ? result.scrubbed : input };
}

// OCR sometimes splits identifiers at separators. Only match complete shapes within a single row.
function splitIdentifier(row: OcrToken[], start: number): { type: PrivacyBox["type"]; end: number } | undefined {
  let joined = "";
  for (let i = start; i < row.length; i++) {
    const text = row[i].text.normalize("NFKC");
    const fragment = (i === start ? text.replace(identifierLabel, "") : text).replace(/[\s·-]/g, "");
    if (!fragment && i === start) break;
    joined += fragment;
    if (joined.length > 17) break;
    const type = /^1[3-9]\d(?:\d{4}|\*{3,4})\d{4}$/.test(joined) ? "phone"
      : /^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼][A-Z][A-Z0-9]{5,6}$/i.test(joined) ? "plate"
      : /^(?=.*[A-Z])(?=.*\d)[A-HJ-NPR-Z0-9]{17}$/i.test(joined) ? "vin" : undefined;
    // A D/F electric vehicle plate may have one more digit than a conventional plate.
    if (type === "plate" && joined.length === 7 && /[DF]/i.test(joined[2]) && /^\d$/.test(row[i + 1]?.text)) {
      return { type, end: i + 1 };
    }
    if (type) return i === start ? undefined : { type, end: i };
  }
}

export function detectPrivacyFromOcrTokens(tokens: readonly OcrToken[]) {
  const privacyBoxes: PrivacyBox[] = [];
  const scrubbedTokens: OcrToken[] = [];
  for (const row of rowsInOrder(tokens)) {
    let split: ReturnType<typeof splitIdentifier>;
    row.forEach((token, i) => {
      if (!split || split.end < i) split = splitIdentifier(row, i);
      const previous = row[i - 1]?.text;
      const label = /^[:：]$/.test(previous) ? row[i - 2]?.text : previous;
      const { types, scrubbed } = scrubOcrField(token.text, label, row[i + 1]?.text);
      if (split) types.add(split.type);
      for (const type of types) privacyBoxes.push({ type, pageIndex: token.pageIndex, box2d: pad(token.box2d, 4) });
      scrubbedTokens.push({ ...token, text: split ? mask : scrubbed });
    });
  }
  return { privacyBoxes, scrubbedTokens };
}

function dateAfter(text: string, label: RegExp) {
  const match = new RegExp("(?:" + label.source + ")[ :]*(\\d{4})[-./年](\\d{1,2})[-./月](\\d{1,2})").exec(text);
  if (!match) return;
  const [, year, month, day] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() === month - 1 && date.getUTCDate() === day) return date.getTime();
}

const mileageValue = /(\d[\d,]*(?:\.\d+)?)\s*(万)?/;
const odometer = new RegExp("(?:" + mileageLabel.source + ")[ :]*" + mileageValue.source, "g");
const distance = new RegExp(mileageValue.source + /\s*(?:km\b|公里)/.source, "gi");
const modelField = new RegExp("(?:" + modelLabel.source + ")[ :]*([^\\n]*)");
const modelBoundary = new RegExp([
  fieldLabel, distance.source,
  /\[已脱敏\]|先生|女士|小姐|车架|保修|购车|进厂|出单/.source,
].join("|"), "i");

// In the first row beneath a header, prefer the closest column center when boxes overlap.
function valueBelow(label: OcrToken, rows: OcrToken[][]) {
  const [, left, bottom, right] = label.box2d;
  for (const row of rows) {
    let best: OcrToken | undefined, nearest = Infinity;
    for (const token of row) {
      const [top, x1, , x2] = token.box2d;
      if (token.pageIndex !== label.pageIndex || top <= bottom || top - bottom > 55) continue;
      const offset = Math.abs(x1 + x2 - left - right) / 2;
      const overlap = x1 < right && x2 > left;
      if (offset < nearest && (overlap || offset <= Math.max(right - left, x2 - x1) * 0.65)) {
        best = token;
        nearest = offset;
      }
    }
    if (best) return best.text;
  }
}

function currentMileage(rows: string[]) {
  const toKm = ([, value, unit]: RegExpMatchArray) =>
    Math.round(Number(value.replaceAll(",", "")) * (unit ? 10_000 : 1));
  const unlabelled = new Set<number>();
  for (const row of rows) {
    for (const match of row.matchAll(odometer)) {
      if (/(?:下次|保养|建议|间隔|每)[ :]*$/.test(row.slice(0, match.index))) continue;
      const km = toKm(match);
      if (km <= 9_999_999) return km;
    }
    // Leave schedules and competing unlabelled readings to vision.
    if (!/下次|保养|建议|间隔|每|周期|更换/.test(row)) {
      for (const reading of row.matchAll(distance)) unlabelled.add(toKm(reading));
    }
  }
  const [km] = unlabelled;
  if (unlabelled.size === 1 && km <= 9_999_999) return km;
}

export function extractVehicleFromOcrTokens(tokens: readonly OcrToken[]): DetectedVehicle {
  const { scrubbedTokens } = detectPrivacyFromOcrTokens(tokens);
  const bands = rowsInOrder(scrubbedTokens);
  const rows = bands.map((row, i) => row.map((token, j) => {
    const text = token.text.normalize("NFKC");
    if (!isVehicleLabel.test(text)) return text;
    const right = row[j + 1]?.text.normalize("NFKC");
    if (right && !isFieldLabel.test(right)) return text;
    const below = valueBelow(token, bands.slice(i + 1))?.normalize("NFKC");
    return below && !isFieldLabel.test(below) ? text + " " + below : text;
  }).join(" "));
  const text = rows.join("\n");
  const vehicle: DetectedVehicle = {};
  const mileage = currentMileage(rows);
  if (mileage !== undefined) vehicle.mileageKm = mileage;
  const age = /车龄\s*:?\s*(\d+(?:\.\d+)?)\s*年/.exec(text);
  if (age && Number(age[1]) <= 200) {
    vehicle.vehicleAgeYears = Number(age[1]);
  } else {
    const start = dateAfter(text, startDateLabel);
    const end = dateAfter(text, endDateLabel);
    if (start !== undefined && end !== undefined && end >= start) {
      const years = Math.round((end - start) / (365.25 * 86_400_000));
      if (years <= 200) vehicle.vehicleAgeYears = years;
    }
  }
  const model = modelField.exec(text)?.[1].split(modelBoundary, 1)[0].trim();
  if (model && model.length <= 120 && /[一-龥a-z]/i.test(model)) {
    vehicle.vehicleModelHint = model;
    const tier = inferVehicleTierFromModel(model);
    if (tier) vehicle.vehicleTier = tier;
  }
  return vehicle;
}
