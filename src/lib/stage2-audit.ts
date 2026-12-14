import { z } from "zod/v4";
import benchmarks from "../../data/benchmarks.json" with { type: "json" };
import regulations from "../../data/regulations.json" with { type: "json" };
import { buildStage2UserPrompt, PROMPT_VERSION, STAGE2_SYSTEM_PROMPT, type Stage2PromptInput } from "../prompts/stage2.ts";
import {
  AgentTraceSchema, AuditedItemSchema, FinalAuditResultSchema, Stage2OutputSchema,
  SAFETY_CRITICAL_STANDARD_IDS, SCHEMA_VERSION, diagnosticNotesAffectItem, isSafetyCriticalRawName,
  type AgentTrace, type AgentTraceEvent, type AuditRequest, type AuditStreamEvent, type AuditedItem, type MaintenanceStage,
  type Stage1Output, type Stage2Output, type VehicleTier,
} from "../types/audit.ts";
import { generateValidated, type GenerateObjectImpl, type ResolvedModel } from "./providers.ts";
import { scrubText, searchMaintenancePrice, type SearchResult } from "./search-tool.ts";
import type { VisionResult } from "./stage1-vision.ts";

const versions = { schemaVersion: SCHEMA_VERSION, promptVersion: PROMPT_VERSION, kbVersion: benchmarks.kbVersion };
const laws = new Set(regulations.whitelistLawCodes);
type Context = AuditRequest["vehicleContext"];
type Benchmark = typeof benchmarks.items[number];
type Line = Stage1Output["lineItems"][number];

// Validate model decisions before applying the stricter post-guard schema.
// Original names, totals, checkbox state, confidence and evidence provenance are server-owned.
const fields = AuditedItemSchema.shape;
const decisionSchema = z.object({
  itemId: fields.itemId, verdict: fields.verdict, shortTag: fields.shortTag, plainReason: fields.plainReason,
  isSafetyRelated: fields.isSafetyRelated.optional(), safetyGuardTriggered: fields.safetyGuardTriggered.optional(),
  matchedStandardId: fields.matchedStandardId, symptomReason: fields.symptomReason,
  fairPriceMin: fields.fairPriceMin, fairPriceMax: fields.fairPriceMax,
  evidenceSource: fields.evidenceSource, citationNote: fields.citationNote,
  lawCodes: fields.lawCodes.default([]), evWarrantyTip: fields.evWarrantyTip,
});
export const Stage2DecisionSchema = z.object({
  auditedItems: z.array(decisionSchema),
  negotiationScripts: Stage2OutputSchema.shape.negotiationScripts,
  rebuttalCards: Stage2OutputSchema.shape.rebuttalCards,
});
type Decision = z.infer<typeof decisionSchema>;

function maintenanceStage({ mileageKm, vehicleAgeYears, vehicleTier }: Context): MaintenanceStage {
  if (mileageKm >= 40_000 || vehicleAgeYears >= 3) return "major";
  return vehicleTier === "new_energy_ev" ? "ev_regular" : "minor";
}

const normalize = (name: string) => name.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
const aliases = benchmarks.items.flatMap(item =>
  [item.standardId, item.displayName, ...item.aliases].map(name => ({ key: normalize(name), item }))
).sort((a, b) => b.key.length - a.key.length);

function matchBenchmark(rawName: string, tier: VehicleTier) {
  const text = normalize(rawName);
  const power = tier === "new_energy_ev" ? "ev" : "ice";
  return aliases.find(({ key, item }) => text.includes(key) && item.applicablePowertrains.includes(power))?.item;
}

function shouldSearch(quotedPrice: number, fairMax?: number) {
  return fairMax === undefined || (quotedPrice > 500 && fairMax > 0 && quotedPrice > fairMax * 1.5);
}

const symptomSensitive = new Set([
  "spark_plug", "engine_internal_flush", "engine_carbon_clean", "throttle_clean",
  "coolant", "transmission_fluid", "ev_deep_diagnostic",
]);

function requiresGuard(line: Line, match: Benchmark | undefined, decision: Decision, context: Context, meta: Stage1Output["detectedMeta"]) {
  const matchedStandardId = match?.standardId;
  return !!(match?.isSafetyCritical || decision.safetyGuardTriggered ||
    SAFETY_CRITICAL_STANDARD_IDS.some(id => id === matchedStandardId || id === decision.matchedStandardId) ||
    isSafetyCriticalRawName(line.rawName) ||
    diagnosticNotesAffectItem(meta.diagnosticNotes, { rawName: line.rawName, matchedStandardId }) ||
    (context.hasAbnormalSymptom && (decision.isSafetyRelated || symptomSensitive.has(matchedStandardId ?? "") ||
      /发动机|引擎|节气门|轮胎|三电|冷却液|变速箱|火花塞/.test(line.rawName))));
}

const citation = /《[^《》\n]+》(?:\s*第[零〇一二三四五六七八九十百千万两\d]+条)?|第[零〇一二三四五六七八九十百千万两\d]+条|(?:GB|JT|QC|DB\d*)(?:\s*\/\s*[TZ])?\s*\d+(?:[.\-—]\d+)*|\b[A-Z]{2,}(?:[_-][A-Z]+)*[_-]\d+/gi;
function filterLegalText(text: string) {
  return text.replace(citation, code => laws.has(code) || code === "《保养手册》" ? code : "");
}

function legalTextCleaner(decisions: Decision[], filter: typeof filterLegalText) {
  // A model can repeat arbitrary invented identifiers in prose outside lawCodes.
  const rejected = new Set(decisions.flatMap(row => row.lawCodes).filter(code => code && !laws.has(code)));
  return (text: string) => {
    for (const code of rejected) text = text.replaceAll(code, "");
    return filter(text);
  };
}

// Count priced results, not just snippets. Require two distinct quotes within
// the PRD's regional 20% tolerance before treating web evidence as consistent.
function searchEvidence(snippets: string[]) {
  const prices = [...new Set(snippets)].flatMap(snippet => {
    const match = /[¥￥]\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*元/.exec(snippet);
    const price = Number((match?.[1] ?? match?.[2])?.replaceAll(",", ""));
    return price > 0 ? [price] : [];
  });
  const consistent = prices.some((a, i) => prices.slice(i + 1).some(b => Math.max(a, b) <= 1.2 * Math.min(a, b)));
  return { count: prices.length, consistent };
}

function confidence(ocr: number, hit: boolean, evidence: ReturnType<typeof searchEvidence>, context: Context):
  Pick<AuditedItem, "confidence" | "confidenceReason"> {
  if (ocr < 0.85 || (!hit && !evidence.count)) {
    return { confidence: "low", confidenceReason: ocr < 0.85
      ? "原图识别置信度偏低，请先核实明细和金额"
      : "暂无精准公开行情，建议对比周边修理厂报价" };
  }
  if ((hit || evidence.consistent) && context.mileageKm != null && context.vehicleAgeYears != null && context.vehicleTier) {
    return { confidence: "high", confidenceReason: `OCR ${ocr}，${hit ? "命中基准库" : "多条公开报价一致"}，里程、车龄和车系齐全` };
  }
  return { confidence: "medium", confidenceReason: "报价或车型信息有限，不同城市工时存在约 ±20% 浮动" };
}

const cents = (price: number) => Math.round(price * 100);
function sumCheck({ lineItems, detectedMeta }: Stage1Output) {
  const total = lineItems.reduce((sum, row) => sum + cents(row.quotedPrice), 0);
  const printedTotal = detectedMeta.totalQuotedOnSheet ?? null;
  return { extractedTotal: total / 100, printedTotal, sumMismatch: printedTotal !== null && total !== cents(printedTotal) };
}

function summarize(items: AuditedItem[], totalQuoted: number): Stage2Output["summary"] {
  const checked = items.filter(item => item.defaultCheckedToCut);
  const savings = (price: "fairPriceMin" | "fairPriceMax") => Math.max(0, checked.reduce((sum, item) =>
    sum + cents(item.quotedPrice) - (item.verdict === "negotiate_or_diy" ? cents(item[price]) : 0), 0)) / 100;
  const estimatedSavingsMax = savings("fairPriceMin");
  return {
    totalQuoted, estimatedSavingsMin: savings("fairPriceMax"), estimatedSavingsMax,
    overallRiskLevel: estimatedSavingsMax > totalQuoted * 0.3 ? "high" :
      checked.length || items.some(i => i.verdict === "verify_evidence") ? "medium" : "low",
  };
}

// Planning estimates in RMB per million input/output tokens. Replace through
// AuditEngineDeps when the shared pricing table is available.
function tokenCost(modelId: string, input: number, output: number) {
  const [inRate, outRate] = /deepseek/i.test(modelId) ? [2, 8] :
    /qwen-plus/i.test(modelId) ? [0.8, 2] : /qwen/i.test(modelId) ? [3, 9] :
    /gpt-4o-mini/i.test(modelId) ? [1.08, 4.32] : /sonnet/i.test(modelId) ? [21.6, 108] : [2.16, 18];
  return (input * inRate + output * outRate) / 1_000_000;
}

export function createRateLimiter() {
  const windows = new Map<string, number[]>();
  let nextSweep = 0;
  return (ip: string, now = Date.now()) => {
    const start = now - 60_000;
    if (now >= nextSweep) {
      for (const [key, times] of windows) if (times[times.length - 1] <= start) windows.delete(key);
      nextSweep = now + 60_000;
    }
    const times = (windows.get(ip) ?? []).filter(t => t > start);
    if (times.length >= 5) return { allowed: false, retryAfter: Math.ceil((times[0] - start) / 1000) };
    windows.set(ip, [...times, now]);
    return { allowed: true, retryAfter: 0 };
  };
}

export const defaultEngine = {
  maintenanceStage, matchBenchmark, shouldSearch, scrubText, requiresGuard, filterLegalText,
  confidence, sumCheck, summarize, tokenCost, rateLimit: createRateLimiter(),
};
export type AuditEngineDeps = Partial<typeof defaultEngine>;

function initTrace(vision: VisionResult, stage1Model: string, stage2Model: string, gitSha?: string) {
  const { stage1, latencyMs, retries } = vision;
  const events: AgentTraceEvent[] = [
    { step: "stage1_vision", timestampMs: 0, durationMs: latencyMs, status: "ok",
      detail: { pageCount: stage1.detectedMeta.pageCount, lineCount: stage1.lineItems.length,
        inputTokens: vision.inputTokens, outputTokens: vision.outputTokens } },
    { step: "non_quote_short_circuit", timestampMs: latencyMs, status: stage1.isValidAutoQuote ? "skipped" : "triggered",
      detail: { isValidAutoQuote: stage1.isValidAutoQuote } },
  ];
  return {
    ...versions, gitSha: gitSha ?? process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.GIT_SHA ?? "unknown",
    stage1Model, stage2Model, retries, events,
    piiScrubbed: false, stage2PromptContextRedacted: false, safetyCircuitPassed: false, liveSearchTriggered: false,
  };
}

export function shortCircuitTrace(vision: VisionResult, stage1Model: string, stage2Model: string, gitSha?: string) {
  return AgentTraceSchema.parse(initTrace(vision, stage1Model, stage2Model, gitSha));
}

interface AuditOptions {
  stage1: Stage1Output;
  vehicleContext: Context;
  model: ResolvedModel;
  vision?: Omit<VisionResult, "stage1">;
  stage1Model?: string;
  searchImpl?: typeof searchMaintenancePrice;
  generateObjectImpl?: GenerateObjectImpl;
  engineDeps?: AuditEngineDeps;
  gitSha?: string;
  signal?: AbortSignal;
  onGuardrails?: () => void;
}

export async function runStage2Audit({
  stage1, vehicleContext, model, searchImpl = searchMaintenancePrice, generateObjectImpl,
  engineDeps, gitSha, onGuardrails, signal, stage1Model,
  vision = { modelId: "unknown", latencyMs: 0, inputTokens: 0, outputTokens: 0, retries: 0 },
}: AuditOptions) {
  if (!stage1.isValidAutoQuote) throw new Error("非工单不能进入审计");
  const start = Date.now();
  const engine = { ...defaultEngine, ...engineDeps };
  const trace = initTrace({ ...vision, stage1 }, stage1Model ?? vision.modelId, model.displayModel, gitSha);
  let offset = vision.latencyMs;
  function record(step: AgentTraceEvent["step"], status: AgentTraceEvent["status"], detail: AgentTraceEvent["detail"]) {
    const end = vision.latencyMs + Date.now() - start;
    trace.events.push({ step, timestampMs: offset, durationMs: end - offset, status, detail });
    offset = end;
  }

  const { diagnosticNotes, hasFaultOrSafetyAlert } = stage1.detectedMeta;
  const vehicleModelHint = engine.scrubText(vehicleContext.vehicleModelHint ?? stage1.detectedMeta.vehicleModelHint ?? "");
  const context = { ...vehicleContext, vehicleModelHint };
  const { vehicleTier } = context;
  const maintenanceStage = engine.maintenanceStage(context);
  // Only positional identifiers may cross the privacy boundary. Reconcile the
  // decisions back to the original receipt IDs after validating the response.
  const safeLines = stage1.lineItems.map(({ id, seq, rawName, category, quotedPrice, ocrConfidence }) => ({
    id: /^(?:[a-z]|line|item|row)[_-]?\d{1,5}$/i.test(id) ? id : `audit-${seq}`,
    seq, rawName: engine.scrubText(rawName) || "待核实项目", category, quotedPrice, ocrConfidence,
  }));
  const input: Stage2PromptInput = {
    lineItems: safeLines, vehicleContext: context, maintenanceStage,
    diagnosticContext: { hasFaultOrSafetyAlert, diagnosticNotes: diagnosticNotes?.map(engine.scrubText).filter(Boolean) },
    matchedBenchmarks: [], liveSearchSnippets: [], allowedLawCodes: [...laws],
  };
  // Fail closed before any external search, using the very same guard as the model prompt.
  buildStage2UserPrompt(input);
  trace.piiScrubbed = true;
  record("pii_scrub", "ok", { privacyBoxCount: stage1.privacyBoxes.length, piiScrubbed: true });

  const matches = safeLines.map(row => engine.matchBenchmark(row.rawName, vehicleTier));
  record("alias_match", "ok", { standardIds: matches.map(m => m?.standardId ?? null) });
  matches.forEach((match, i) => {
    if (!match) return;
    const { standardId, displayName, isSafetyCritical, recommendedCycleKm, recommendedCycleYears, evidenceNote, sourceAnchor } = match;
    const { fairMin, fairMax } = match.priceRanges[vehicleTier];
    input.matchedBenchmarks.push({
      itemId: safeLines[i].id, standardId, displayName, isSafetyCritical, recommendedCycleKm,
      recommendedCycleYears, evidenceNote, sourceAnchor, fairMin, fairMax,
    });
  });
  const kbHits = input.matchedBenchmarks.length;
  record("kb_lookup", "ok", { kbHits });

  const routed = safeLines.filter((row, i) =>
    engine.shouldSearch(row.quotedPrice, matches[i]?.priceRanges[vehicleTier].fairMax));
  const itemIds = routed.map(row => row.id);
  trace.liveSearchTriggered = routed.length > 0;
  const liveSearchReason = routed.map(row => matches[row.seq - 1]
    ? `${row.id} 报价超过 500 元且超过基准上限的 1.5 倍` : `${row.id} 未命中基准库`).join("。");
  record("search_router", routed.length ? "triggered" : "skipped", { itemIds, liveSearchReason });
  const results = await Promise.all(routed.map(async (row): Promise<SearchResult> => {
    try {
      return await searchImpl({ itemName: row.rawName, vehicleModelHint, vehicleTier, signal });
    } catch {
      return { snippets: [], degraded: true };
    }
  }));
  signal?.throwIfAborted();
  const liveSearchCalls = searchImpl === searchMaintenancePrice && !process.env.TAVILY_API_KEY?.trim() ? 0 : routed.length;
  let degraded = results.some(r => r.degraded);
  results.forEach(({ snippets }, i) => {
    for (const text of snippets.slice(0, 3)) {
      const snippet = engine.scrubText(text).slice(0, 400);
      if (snippet) input.liveSearchSnippets.push({ itemId: itemIds[i], snippet });
    }
  });
  let prompt: string;
  try {
    prompt = buildStage2UserPrompt(input);
  } catch {
    // A residual contact in an untrusted search result must not take down the audit.
    input.liveSearchSnippets = [];
    degraded = true;
    prompt = buildStage2UserPrompt(input);
  }
  trace.stage2PromptContextRedacted = true;
  record("live_search", degraded ? "fallback" : routed.length ? "ok" : "skipped", {
    itemIds, liveSearchCalls, snippetCount: input.liveSearchSnippets.length,
  });

  const { value, inputTokens, outputTokens } = await generateValidated(model, Stage2DecisionSchema,
    { system: STAGE2_SYSTEM_PROMPT, prompt }, generateObjectImpl, undefined, signal);
  const byId = new Map(value.auditedItems.map(item => [item.itemId, item]));
  if (byId.size !== safeLines.length || value.auditedItems.length !== byId.size || safeLines.some(row => !byId.has(row.id))) {
    throw new Error("审计明细与识别行不一致");
  }
  record("stage2_audit", "ok", { itemCount: byId.size, inputTokens, outputTokens, stage2PromptContextRedacted: true });
  onGuardrails?.();

  const rows = stage1.lineItems.map((line, i) => {
    const id = safeLines[i].id;
    const decision = byId.get(id)!;
    const match = matches[i];
    const evidence = searchEvidence(input.liveSearchSnippets.filter(s => s.itemId === id).map(s => s.snippet));
    const guard = engine.requiresGuard(line, match, decision, context, stage1.detectedMeta);
    return { line, id, match, decision, evidence, guard };
  });
  // If an alert cannot be attributed to a specific repair, require evidence
  // before authorizing any of the candidate lines.
  if (hasFaultOrSafetyAlert && !rows.some(row => row.guard)) rows.forEach(row => { row.guard = true; });
  const guarded = rows.filter(row => row.guard);
  const overridden = guarded.some(row => row.decision.verdict !== "verify_evidence");
  record("safety_guardrail", guarded.length ? "triggered" : "ok", { itemIds: guarded.map(row => row.id), overridden });

  const clean = legalTextCleaner(value.auditedItems, engine.filterLegalText);
  const auditedItems = rows.map(({ line, match, decision, evidence, guard }): AuditedItem => {
    const { id, rawName, quotedPrice, seq, ocrConfidence } = line;
    const verdict = guard ? "verify_evidence" : decision.verdict;
    const lawCodes = decision.lawCodes.filter(code => laws.has(code));
    const range = match?.priceRanges[vehicleTier];
    const reason = match?.isSafetyCritical ? match.evidenceNote : "请先核对手册周期，索取实测数据、故障码或检测照片后再决定。";
    const evidenceSource = match ? "benchmark_kb" : evidence.count ? "live_search" : "llm_estimate";
    const citationNote = match?.evidenceNote ?? (evidence.count ? clean(decision.citationNote) : "暂无可靠公开行情，仅作估算");
    return {
      itemId: id, seq, rawName, quotedPrice, matchedStandardId: match?.standardId,
      verdict, safetyGuardTriggered: guard, isSafetyRelated: guard || !!decision.isSafetyRelated,
      defaultCheckedToCut: verdict === "suggest_cut" || verdict === "negotiate_or_diy",
      shortTag: guard ? "需索证核实" : clean(decision.shortTag),
      plainReason: guard ? reason : clean(decision.plainReason),
      symptomReason: guard ? reason : decision.symptomReason && clean(decision.symptomReason),
      evWarrantyTip: decision.evWarrantyTip && clean(decision.evWarrantyTip),
      fairPriceMin: range?.fairMin ?? decision.fairPriceMin,
      fairPriceMax: range?.fairMax ?? decision.fairPriceMax,
      evidenceSource, lawCodes,
      citationNote: guard ? reason : citationNote,
      ...engine.confidence(ocrConfidence, !!match, evidence, context),
    };
  });
  trace.safetyCircuitPassed = auditedItems.every(item => !item.safetyGuardTriggered ||
    (item.verdict === "verify_evidence" && !item.defaultCheckedToCut));
  record("confidence_calc", "ok", { levels: auditedItems.map(i => i.confidence) });
  const sumCheck = engine.sumCheck(stage1);
  record("sum_check", sumCheck.sumMismatch ? "triggered" : "ok", sumCheck);

  const { gentle, insider, firmLegal } = value.negotiationScripts;
  const negotiationScripts = overridden ? {
    gentle: "麻烦先给我看涉及安全项目的检测结果，确认后再做，谢谢。",
    insider: "请逐项列出实测数据、手册依据和工时费，安全项目先核实再确认。",
    firmLegal: "请提供书面检测依据和分项报价，核实后由我逐项确认授权。",
  } : { gentle: clean(gentle), insider: clean(insider), firmLegal: clean(firmLegal) };
  const rebuttalCards = overridden ? [] : value.rebuttalCards.map(card => ({
    advisorClaim: clean(card.advisorClaim), userReply: clean(card.userReply), legalOrTechBasis: clean(card.legalOrTechBasis),
  }));
  const cost = engine.tokenCost(vision.modelId, vision.inputTokens, vision.outputTokens) +
    engine.tokenCost(model.modelId, inputTokens, outputTokens);
  const stage2 = Stage2OutputSchema.parse({
    ...versions, maintenanceStage, auditedItems, negotiationScripts, rebuttalCards,
    summary: engine.summarize(auditedItems, sumCheck.extractedTotal), sumCheck,
    telemetry: {
      stage1Model: trace.stage1Model, stage2Model: trace.stage2Model,
      stage1LatencyMs: vision.latencyMs, stage2LatencyMs: Date.now() - start,
      inputTokens: vision.inputTokens + inputTokens, outputTokens: vision.outputTokens + outputTokens,
      estimatedCostRmb: Number(cost.toFixed(6)), kbHits, liveSearchCalls,
      guardrailChecks: { piiScrubbed: trace.piiScrubbed, safetyCircuitPassed: trace.safetyCircuitPassed },
    },
    trace: { ...trace, liveSearchReason: liveSearchReason || undefined },
  });
  return FinalAuditResultSchema.parse({ ...versions, stage1, stage2, isSampleFallback: false });
}

// Live and sample routes share one event sequence and framing. The contract's
// short_circuit variant strips unknown keys, so attach its validated trace last.
type Emit = (event: AuditStreamEvent & { trace?: AgentTrace }) => void;
const messages = {
  1: "正在视觉定位工单明细并识别脱敏区域...",
  2: "正在匹配基准行情库与按需联网核价...",
  3: "正在执行安全熔断校验与合计金额自检...",
};

export function auditStream(
  request: Request,
  pipeline: (emit: Emit, step: (n: 1 | 2 | 3) => void, signal: AbortSignal) => Promise<void>,
) {
  const encoder = new TextEncoder();
  const cancellation = new AbortController();
  const signal = AbortSignal.any([request.signal, cancellation.signal]);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit: Emit = event => {
        signal.throwIfAborted();
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      try {
        await pipeline(emit, step => emit({ type: "step", step, message: messages[step] }), signal);
      } catch {
        if (!signal.aborted) emit({ type: "error", code: "AUDIT_FAILED", message: "审单未完成，请稍后重试或体验样单。" });
      } finally {
        if (!cancellation.signal.aborted) controller.close();
      }
    },
    cancel() { cancellation.abort(); },
  });
  return new Response(stream, { headers: {
    "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no",
  } });
}
