import benchmarks from "../../data/benchmarks.json" with { type: "json" };
import type { AuditRequest, MaintenanceStage, Stage1LineItem, VehicleTier } from "../types/audit.ts";

export type BenchmarkItem = (typeof benchmarks.items)[number];
export type TierPriceRange = BenchmarkItem["priceRanges"][VehicleTier];
export interface BenchmarkMatchResult {
  matched: boolean;
  standardId?: string;
  item?: BenchmarkItem;
  tierRange?: TierPriceRange;
  matchType: "exact_alias" | "fuzzy_alias" | "none";
}

export function getBenchmarkKB() {
  return benchmarks;
}

export function determineMaintenanceStage(
  { vehicleTier, mileageKm, vehicleAgeYears }: AuditRequest["vehicleContext"],
): MaintenanceStage {
  if (vehicleTier === "new_energy_ev") return "ev_regular";
  return mileageKm >= 40_000 || vehicleAgeYears >= 3 ? "major" : "minor";
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

// Longer package names must win over the names of their individual components.
const aliases = benchmarks.items.flatMap(item =>
  [item.displayName, ...item.aliases].map(name => ({ name: normalize(name), item }))
).sort((a, b) => b.name.length - a.name.length);

const keywords: Record<string, RegExp> = {
  throttle_clean: /节气门.*(?:雾化|清洗|清洁|除碳|除胶)/,
  engine_carbon_clean: /(?:缸内|燃烧室|发动机|引擎|进气道|油路).*(?:spa|除碳|除积碳|积碳清洗)/,
  engine_internal_flush: /(?:发动机|引擎)(?:内部|润滑系统)?(?:深度)?(?:清洗|清洁|冲洗)/,
  ev_deep_diagnostic: /三电.*(?:高压|深度|高级).*(?:调试|检测|诊断)/,
  ac_deodorize: /(?:空调|蒸发箱).*(?:除味|杀菌|消毒)/,
  catalytic_clean: /三元催化.*(?:清洗|清洁|养护)/,
  fuel_additive: /燃油添加剂/,
  cabin_filter: /空调滤/,
  coolant: /冷却液/,
};

export function matchBenchmarkItem(rawName: string, vehicleTier: VehicleTier): BenchmarkMatchResult {
  const name = normalize(rawName);
  const alias = aliases.find(entry => name.includes(entry.name));
  const item = alias?.item ?? benchmarks.items.find(row => keywords[row.standardId]?.test(name));
  const powertrain = vehicleTier === "new_energy_ev" ? "ev" : "ice";
  if (!item?.applicablePowertrains.includes(powertrain)) {
    return { matched: false, matchType: "none" };
  }
  return {
    matched: true, standardId: item.standardId, item, tierRange: item.priceRanges[vehicleTier],
    matchType: alias?.name === name ? "exact_alias" : "fuzzy_alias",
  };
}

export function shouldTriggerLiveSearch(
  { quotedPrice }: Pick<Stage1LineItem, "quotedPrice">, match: BenchmarkMatchResult,
): { shouldSearch: boolean; reason?: string } {
  if (!match.matched) return { shouldSearch: true, reason: "未命中本地基准库（长尾/冷门项目）" };
  const fairMax = match.tierRange?.fairMax ?? 0;
  if (quotedPrice > 500 && fairMax > 0 && quotedPrice > fairMax * 1.5) {
    return {
      shouldSearch: true,
      reason: `报价 ${quotedPrice} 元超过 500 元且高于基准上限 ${fairMax} 元的 1.5 倍`,
    };
  }
  return { shouldSearch: false };
}
