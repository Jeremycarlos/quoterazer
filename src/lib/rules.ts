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
  if (mileageKm >= 40_000 || vehicleAgeYears >= 3) return "major";
  return vehicleTier === "new_energy_ev" ? "ev_regular" : "minor";
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

// Longer package names must win over the names of their individual components.
const aliases = benchmarks.items.flatMap(item =>
  [item.standardId, item.displayName, ...item.aliases].map(name => ({ name: normalize(name), item }))
).sort((a, b) => b.name.length - a.name.length);

const keywords: Record<string, RegExp> = {
  throttle_clean: /节气门.*(?:雾化|清洗|清洁|除碳|除胶)$/,
  engine_carbon_clean: /(?:(?:缸内|燃烧室|发动机|引擎|进气道|油路|核桃砂).*(?:spa|除碳|除积碳|积碳清洗|清洗积碳)$|核桃砂(?:清洗|清洁|除碳)$|干冰(?:除碳|除积碳|积碳清洗)$|^(?:干冰|机舱|燃烧室)(?:机舱)?清洗(?:\d+缸)?(?:[a-z]{1,4}\d{0,4}|q[1-4]活动|活动|集采|\d+元)*$|^燃油系统(?:深度)?(?:养护|清洗)(?:[a-z]{1,4}\d{0,4}|q[1-4]活动|活动|集采|\d+元)*$)/,
  engine_internal_flush: /(?:(?:发动机|引擎)(?:内部|润滑系统)?|^润滑系统)(?:深度)?(?:清洗|清洁|冲洗)$/,
  ev_deep_diagnostic: /三电.*(?:高压|深度|高级).*(?:调试|检测|诊断)$/,
  ac_deodorize: /(?:空调|蒸发箱).*(?:除味|杀菌|消毒)$/,
  catalytic_clean: /三元催化.*(?:清洗|清洁|养护)$/,
  fuel_additive: /燃油添加剂$/,
  cabin_filter: /空调滤$/,
  coolant: /冷却液$/,
  membership_card: /(?:(?:保养|养护|维保|贵宾|vip|尊享|无忧|店面|门店).*(?:会员卡|储值卡|权益卡|权益套餐|年卡|次卡)|^(?:会员卡|储值卡|储值权益|权益套餐|保养年卡))$/,
};

// A part may be followed by service, quantity or labor details. Other
// suffixes can change its identity (e.g. 变速箱油底壳).
const serviceSuffix = /(?:更换|置换|换新|加注|补充|(?:基础)?保养|服务|套餐|套装|全套|(?:含(?:更换)?)?工时费?|[一二三四五六七八九十\d]+(?:支|个|片|套|瓶|升|l))+$/;
const partNumberSuffix = /(?:oem|件号|料号)?\d{8,13}$/;
// Component descriptions often include the fluid or service they support.
const separateComponent = new RegExp([
  /传感器|感应器|探头|泵|阀|软管|胶管|水管|油管|管路(?!臭氧杀菌)/.source,
  /模块|控制器|开关|继电器|线束|线缆|插头|接头|底座|壳体|外壳|底壳|储液罐|盖板|总成|套筒/.source,
  /sensor|pump|valve|hose|module|switch|relay|harness/.source,
].join("|"));

const plugSet = /(?:火花塞|点火塞)(?:一套|全套)?(?:x?[4四][支只个枚]|一套|全套)(?:更换)?(?:含工时费?)?$/;
const splitService = /(?:仅|纯|只计|单计|不含)(?:更换)?(?:工时|配件|材料)/;

export function matchBenchmarkItem(
  rawName: string, vehicleTier: VehicleTier, category?: Stage1LineItem["category"],
): BenchmarkMatchResult {
  const name = normalize(rawName);
  const miss: BenchmarkMatchResult = { matched: false, matchType: "none" };
  if (splitService.test(name)) return miss;
  const base = name.replace(serviceSuffix, "").replace(partNumberSuffix, "");
  // Cleaning can decorate an alias (深度 SPA 清洁) or be essential to a
  // keyword match (发动机深度清洗). Keep it for the latter.
  const aliasBase = base.replace(/清[洁洗]$/, "");
  const alias = aliases.find(entry =>
    name.endsWith(entry.name) || base.endsWith(entry.name) || aliasBase.endsWith(entry.name)
  );
  // Allow labor annotations, but never price a bundle from its last component.
  const description = rawName.normalize("NFKC").replace(/\s+/g, "")
    .replace(/[+/、及与含](?:更换)?工时费?/g, "")
    .replace(/[（(][^()（）]*(?:活动|集采)[^()（）]*[）)]/g, "")
    .replace(/干冰[+＋]机舱清洗/g, "干冰机舱清洗");
  if (/[+/、及与含]/.test(description) && alias?.name !== name && alias?.name !== base.replace(/^更换/, "")) {
    return miss;
  }
  if (alias?.name !== name && separateComponent.test(name)) {
    return miss;
  }
  const isPlugSet = plugSet.test(name);
  const item = alias?.item ?? benchmarks.items.find(row =>
    row.standardId === "spark_plug" ? isPlugSet : keywords[row.standardId]?.test(base));
  const powertrain = vehicleTier === "new_energy_ev" ? "ev" : "ice";
  if (!item?.applicablePowertrains.includes(powertrain)) return miss;
  if ((category === "parts" || category === "labor") && category !== item.category) return miss;
  // A catalog alias can identify the part, but an invoice needs evidence of a full set.
  if (item.standardId === "spark_plug" && !isPlugSet && (category || alias?.name !== name)) return miss;
  if (item.standardId === "brake_fluid" && category === "labor") return miss;
  if ((item.category !== "labor" || item.standardId === "brake_fluid") &&
      /工时费?$/.test(name) && !/含(?:更换)?工时费?$/.test(name) && alias?.name !== name) return miss;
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
  if (quotedPrice > 500 && quotedPrice > fairMax * 1.5) {
    return {
      shouldSearch: true,
      reason: `报价 ${quotedPrice} 元超过 500 元且高于基准上限 ${fairMax} 元的 1.5 倍`,
    };
  }
  return { shouldSearch: false };
}
