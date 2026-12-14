import { z } from "zod/v4";
import benchmarks from "../../data/benchmarks.json" with { type: "json" };
import regulations from "../../data/regulations.json" with { type: "json" };
import { buildStage2UserPrompt, PROMPT_VERSION, STAGE2_SYSTEM_PROMPT, type Stage2PromptInput } from "../prompts/stage2.ts";
import {
  AgentTraceSchema, AuditRequestSchema, AuditedItemSchema, FinalAuditResultSchema, Stage2OutputSchema,
  SAFETY_CRITICAL_STANDARD_IDS, SCHEMA_VERSION, diagnosticNotesAffectItem, isSafetyCriticalRawName,
  type AgentTrace, type AgentTraceEvent, type AuditRequest, type AuditStreamEvent, type AuditedItem, type MaintenanceStage,
  type Stage1Output, type Stage2Output, type VehicleTier,
} from "../types/audit.ts";
import {
  generateValidated, hasConfiguredModelKeys, resolveStage1Model, resolveStage2Model,
  type GenerateObjectImpl, type ResolvedModel,
} from "./providers.ts";
import { scrubText, searchMaintenancePrice, type SearchResult } from "./search-tool.ts";
import { runStage1Vision, validImageUrl, type VisionResult } from "./stage1-vision.ts";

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
  if (vehicleTier === "new_energy_ev") return "ev_regular";
  return mileageKm >= 40_000 || vehicleAgeYears >= 3 ? "major" : "minor";
}

const normalize = (name: string) => name.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
const aliases = benchmarks.items.flatMap(item =>
  [item.standardId, item.displayName, ...item.aliases].map(name => ({ key: normalize(name), item }))
).sort((a, b) => b.key.length - a.key.length);

function matchBenchmark(rawName: string, tier: VehicleTier, category?: Line["category"]) {
  const text = normalize(rawName);
  const power = tier === "new_energy_ev" ? "ev" : "ice";
  // Strip only known service qualifiers. A part containing an alias (e.g.
  // 变速箱油底壳) must never inherit the price of the shorter name.
  const base = text.replace(/^(?:常规|原厂|更换|前轮?|后轮?)+/, "").replace(/更换(?:含工时)?$|含工时$/, "");
  const plugSet = /^(?:原厂)?(?:铱金|铂金)?(?:火花塞|点火塞)(?:一套|全套)?(?:x?[4四][支只个枚]|一套|全套)$/.test(base);
  const match = aliases.find(({ key, item }) => item.applicablePowertrains.includes(power) &&
    (text === key || base === key || (plugSet && item.standardId === "spark_plug")))?.item;
  if (!match) return;
  if (match.standardId === "spark_plug" && !plugSet) return;
  if (category === "labor" && match.category !== "labor") return;
  if (category === "parts" && match.category !== "parts") return;
  if (match.standardId === "brake_fluid" && category === "labor") return;
  return match;
}

function shouldSearch(quotedPrice: number, fairMax?: number) {
  return fairMax === undefined || (quotedPrice > 500 && quotedPrice > fairMax * 1.5);
}

function requiresGuard(line: Line, match: Benchmark | undefined, decision: Decision, context: Context) {
  // The symptom flag carries no location or line ID. No item can be ruled out.
  return !!(context.hasAbnormalSymptom || match?.isSafetyCritical || decision.safetyGuardTriggered ||
    SAFETY_CRITICAL_STANDARD_IDS.some(id => id === match?.standardId || id === decision.matchedStandardId) ||
    isSafetyCriticalRawName(line.rawName));
}

const verificationScripts = {
  gentle: "麻烦先给我看涉及安全项目的检测结果，确认后再做，谢谢。",
  insider: "请逐项列出实测数据、手册依据和工时费，安全项目先核实再确认。",
  firmLegal: "请提供书面检测依据和分项报价，核实后由我逐项确认授权。",
};

function protectAdvice(
  value: z.infer<typeof Stage2DecisionSchema>, clean: (text: string) => string,
  rows: { line: Line; match?: Benchmark; guard: boolean; decision: Decision }[], overridden: boolean,
) {
  const { gentle, insider, firmLegal } = value.negotiationScripts;
  const negotiationScripts = { gentle: clean(gentle), insider: clean(insider), firmLegal: clean(firmLegal) };
  const rebuttalCards = value.rebuttalCards.map(card => ({
    advisorClaim: clean(card.advisorClaim), userReply: clean(card.userReply), legalOrTechBasis: clean(card.legalOrTechBasis),
  }));
  if (!rows.some(row => row.guard)) return { negotiationScripts, rebuttalCards };

  const guardedNames: string[] = [], optionalNames: string[] = [];
  for (const { line, match, guard, decision } of rows) {
    if (!guard && decision.verdict !== "suggest_cut" && decision.verdict !== "negotiate_or_diy") continue;
    const names = [line.rawName, ...(match ? [match.displayName, match.standardId, ...match.aliases] : [])];
    (guard ? guardedNames : optionalNames).push(...names.map(normalize).filter(Boolean));
  }
  // With a protected line present, allow cuts only when the target is explicit.
  // Treat each card as a unit: a reply can refer back to the advisor's question.
  function conflicts(advice: string) {
    const text = normalize(advice);
    if (!/删|去掉|取消|不做|不换|不用做|不用换|无需做|无需换|跳过|免做|省掉|砍|划掉|移除|略过|放弃|skip|remove|cancel/.test(text)) return false;
    return guardedNames.some(name => text.includes(name)) || isSafetyCriticalRawName(text) ||
      /安全项|全部|所有|这项|该项|这些/.test(text) || !optionalNames.some(name => text.includes(name));
  }
  const conflict = overridden || Object.values(negotiationScripts).some(script =>
    script.split(/[。！？!?；;\n]/).some(conflicts)) ||
    rebuttalCards.some(card => conflicts(Object.values(card).join(" ")));
  return conflict ? { negotiationScripts: verificationScripts, rebuttalCards: [] } : { negotiationScripts, rebuttalCards };
}

// Match a reference as a unit. A whitelisted title or standard cannot
// authorize an extra article, paragraph, subclause or edition.
const reference = /《[^《》\n]+》|(?:GB|JT|QC|DB\d*)(?:\s*\/\s*[TZ])?\s*\d+(?:\s*[.\-–—]\s*\d+)*|\b[A-Z]{2,}(?:[_-][A-Z]+)*[_-]\d+/;
const clause = /(?:第\s*\(?|\()[零〇一二三四五六七八九十百千万两\d]+(?:\.\d+)*\)?\s*[编章节条款项目](?:之[一二三四五六七八九十\d]+)?/;
const citation = new RegExp(`(?:${reference.source}|${clause.source})(?:\\s*${clause.source})*`, "gi");
function filterLegalText(text: string) {
  return text.normalize("NFKC").replace(citation, code => laws.has(code) || code === "《保养手册》" ? code : "");
}

function legalTextCleaner(decisions: Decision[], filter: typeof filterLegalText) {
  // A model can repeat arbitrary invented identifiers in prose outside lawCodes.
  const rejected = new Set(decisions.flatMap(row => row.lawCodes)
    .map(code => code.normalize("NFKC").trim()).filter(code => code && !laws.has(code)));
  return (text: string) => {
    text = filter(text);
    for (const code of rejected) text = text.replaceAll(code, "");
    return text;
  };
}

// One snippet counts as one quote even if it gives a range. Keep the
// corroborating prices separate from unrelated outliers.
function searchEvidence(snippets: string[], { fairPriceMin, fairPriceMax }: Decision) {
  const quotes = [...new Set(snippets)].flatMap(snippet => {
    const text = snippet.replace(/(\d),(?=\d{3}\b)/g, "$1");
    const match = /([¥￥])?\s*(\d+(?:\.\d+)?)(?:\s*[-–—~至]\s*[¥￥]?(\d+(?:\.\d+)?))?\s*(元)?/g;
    for (const [, currency, low, high, yuan] of text.matchAll(match)) {
      if (!currency && !yuan) continue;
      const min = Number(low), max = Number(high ?? low);
      if (min > 0 && Number.isFinite(max) && max >= min) return [{ min, max }];
    }
    return [];
  });
  const cluster = quotes.map(({ min }) => quotes.filter(q => q.min >= min && q.max <= min * 1.2))
    .sort((a, b) => b.length - a.length)[0] ?? [];
  // A corroborated cluster takes precedence over isolated outliers. Never
  // bridge a gap between two unrelated prices to justify a model estimate.
  const prices = (cluster.length >= 2 ? cluster : quotes).filter(({ min, max }) =>
    min <= fairPriceMax && max >= fairPriceMin);
  const consistent = cluster.length >= 2 && prices.length >= 2;
  const range = prices.length ? {
    fairMin: Math.min(...prices.map(p => p.min)), fairMax: Math.max(...prices.map(p => p.max)),
  } : undefined;
  return { count: prices.length, consistent, range };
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

  const matches = safeLines.map(row => engine.matchBenchmark(row.rawName, vehicleTier, row.category));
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

  const routed = safeLines.flatMap((row, i) => {
    const match = matches[i];
    return engine.shouldSearch(row.quotedPrice, match?.priceRanges[vehicleTier].fairMax)
      ? [{ ...row, matched: !!match }] : [];
  });
  const itemIds = routed.map(row => row.id);
  trace.liveSearchTriggered = routed.length > 0;
  const liveSearchReason = routed.map(row => row.matched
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
    const evidence = searchEvidence(input.liveSearchSnippets.filter(s => s.itemId === id).map(s => s.snippet), decision);
    const affectedByNotes = diagnosticNotesAffectItem(diagnosticNotes, {
      rawName: line.rawName, matchedStandardId: match?.standardId,
    });
    const guard = affectedByNotes || engine.requiresGuard(line, match, decision, context);
    return { line, id, match, decision, evidence, guard, affectedByNotes };
  });
  // If an alert cannot be attributed to a specific repair, require evidence
  // before authorizing any of the candidate lines.
  const alertAttributed = rows.some(row => row.affectedByNotes);
  if (hasFaultOrSafetyAlert && !alertAttributed) rows.forEach(row => { row.guard = true; });
  const guarded = rows.filter(row => row.guard);
  const overridden = guarded.some(row => row.decision.verdict !== "verify_evidence");
  const clean = legalTextCleaner(value.auditedItems, engine.filterLegalText);
  const { negotiationScripts, rebuttalCards } = protectAdvice(value, clean, rows, overridden);
  record("safety_guardrail", guarded.length ? "triggered" : "ok", {
    itemIds: guarded.map(row => row.id), overridden, alertAttributed,
  });
  const auditedItems = rows.map(({ line, match, decision, evidence, guard }): AuditedItem => {
    const { id, rawName, quotedPrice, seq, ocrConfidence } = line;
    const verdict = guard ? "verify_evidence" : decision.verdict;
    const lawCodes = decision.lawCodes.map(code => code.normalize("NFKC").trim()).filter(code => laws.has(code));
    const range = match?.priceRanges[vehicleTier] ?? evidence.range;
    const reason = match?.isSafetyCritical ? match.evidenceNote : "请先核对手册周期，索取实测数据、故障码或检测照片后再决定。";
    const evidenceSource = match ? "benchmark_kb" : evidence.count ? "live_search" : "llm_estimate";
    const citationNote = match?.evidenceNote ?? (evidence.range
      ? `联网核价（${evidence.count} 条报价）：${evidence.range.fairMin}–${evidence.range.fairMax} 元`
      : "暂无可靠公开行情，仅作估算");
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

export interface AuditDeps {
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
