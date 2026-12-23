import type { AuditedItem, Stage2Output } from "../types/audit.ts";

function cents(amount: number): number {
  return Math.round(amount * 100);
}

// Preserve every decimal place supplied by OCR, including exponent notation.
function decimal(amount: number) {
  const [mantissa, exponent = "0"] = String(amount).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return { coefficient: BigInt(whole + fraction), places: fraction.length - Number(exponent) };
}

export function computeSumCheck(
  lineItems: ReadonlyArray<{ quotedPrice: number }>, printedTotal: number | null = null,
  { toleranceCents = 1 }: { toleranceCents?: number } = {},
) {
  if (!Number.isSafeInteger(toleranceCents) || toleranceCents < 0) throw new RangeError("Invalid cent tolerance");
  const rows = lineItems.map(item => decimal(item.quotedPrice));
  const printed = decimal(printedTotal ?? 0);
  const scale = rows.reduce((max, row) => Math.max(max, row.places), Math.max(2, printed.places));
  const units = (value: ReturnType<typeof decimal>) => value.coefficient * 10n ** BigInt(scale - value.places);
  const cent = 10n ** BigInt(scale - 2);
  const total = rows.reduce((sum, row) => sum + units(row), 0n);
  const difference = total - units(printed);
  const tolerance = BigInt(toleranceCents) * cent;
  return {
    extractedTotal: Number((total + cent / 2n) / cent) / 100,
    printedTotal,
    sumMismatch: printedTotal !== null && (difference > tolerance || difference < -tolerance),
  };
}

export function computeSavingsSummary(
  auditedItems: ReadonlyArray<AuditedItem>, checkedIds?: ReadonlySet<string>,
): Stage2Output["summary"] & { rawCut: number; storePay: number } {
  let total = 0;
  let cut = 0;
  let diyMin = 0;
  let diyMax = 0;
  let flagged = false;
  for (const item of auditedItems) {
    const quote = cents(item.quotedPrice);
    total += quote;
    if (item.verdict !== "standard_keep") flagged = true;
    if (!(checkedIds?.has(item.itemId) ?? item.defaultCheckedToCut)) continue;
    cut += quote;
    if (item.verdict === "negotiate_or_diy") {
      diyMin += cents(item.fairPriceMin);
      diyMax += cents(item.fairPriceMax);
    }
  }

  const high = cut >= cents(500) || (total > 0 && cut / total >= 0.35);
  return {
    totalQuoted: total / 100,
    rawCut: cut / 100,
    storePay: (total - cut) / 100,
    estimatedSavingsMin: Math.max(0, cut - diyMax) / 100,
    estimatedSavingsMax: Math.max(0, cut - diyMin) / 100,
    overallRiskLevel: high ? "high" : flagged ? "medium" : "low",
  };
}

// Estimated RMB per million uncached input/output tokens. USD rates use a fixed
// 7.2 RMB/USD for reproducible comparisons. Sonnet uses the 4.x price.
const rates = [
  { model: /gemini-2\.5-flash/i, input: 2.16, output: 18 },
  { model: /qwen2\.5-vl-72b/i, input: 16, output: 48 },
  { model: /qwen3\.8-flash/i, input: 0.8, output: 2.7 },
  { model: /qwen3\.6-flash/i, input: 1.44, output: 8.64 },
  { model: /qwen3\.5-plus/i, input: 0.96, output: 5.76 },
  { model: /qwen3-vl-plus/i, input: 1, output: 10 },
  { model: /gpt-4o-mini/i, input: 1.08, output: 4.32 },
  { model: /deepseek-(?:v3|v4\.1-flash|flash|chat)/i, input: 2, output: 8 },
  { model: /qwen-vl-max/i, input: 3, output: 9 },
  { model: /qwen-plus/i, input: 0.8, output: 2 },
  { model: /claude-.*sonnet/i, input: 21.6, output: 108 },
];

function modelRate(name: string) {
  return rates.find(rate => rate.model.test(name)) ?? { input: 2, output: 8 };
}

// Infer a missing stage from the aggregate. Split evenly only when both are unknown.
function splitTokens(total: number, first?: number, second?: number): [number, number] {
  const stage1 = first ?? (second === undefined ? total / 2 : Math.max(0, total - second));
  return [stage1, second ?? Math.max(0, total - stage1)];
}

export function estimateCostRmb(params: {
  stage1Model: string;
  stage2Model: string;
  inputTokens: number;
  outputTokens: number;
  liveSearchCalls?: number;
  ocrCostRmb?: number;
  stage1InputTokens?: number;
  stage1OutputTokens?: number;
  stage2InputTokens?: number;
  stage2OutputTokens?: number;
}): number {
  const first = modelRate(params.stage1Model);
  const second = modelRate(params.stage2Model);
  const [in1, in2] = splitTokens(params.inputTokens, params.stage1InputTokens, params.stage2InputTokens);
  const [out1, out2] = splitTokens(params.outputTokens, params.stage1OutputTokens, params.stage2OutputTokens);
  const tokenCost = (in1 * first.input + in2 * second.input + out1 * first.output + out2 * second.output) / 1_000_000;
  const total = tokenCost + (params.liveSearchCalls ?? 0) * 0.02 + (params.ocrCostRmb ?? 0);
  return Math.round(total * 10_000) / 10_000;
}
