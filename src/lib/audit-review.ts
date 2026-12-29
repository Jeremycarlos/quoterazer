import { z } from "zod/v4";
import {
  AuditRequestSchema, diagnosticClauses, type AuditedItem, type AuditRequest, type Stage1Output, type Stage2Output, type VehicleTier,
} from "../types/audit.ts";
import { sanitizeLawCitationsInText, scrubPiiText } from "./guardrails.ts";
import { computeSumCheck } from "./pricing.ts";
import { scrubText } from "./search-tool.ts";

const vehicleFields = AuditRequestSchema.shape.vehicleContext.shape;
export const DetectedVehicleSchema = z.object({
  vehicleModelHint: vehicleFields.vehicleModelHint,
  mileageKm: vehicleFields.mileageKm.int().max(9_999_999).optional(),
  vehicleAgeYears: vehicleFields.vehicleAgeYears.max(200).optional(),
  vehicleTier: vehicleFields.vehicleTier.optional(),
  usage: z.object({
    calls: z.number().int().positive(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    estimatedCostRmb: z.number().nonnegative(),
  }).optional(),
});
export type DetectedVehicle = z.infer<typeof DetectedVehicleSchema>;
export type DetectionUsage = NonNullable<DetectedVehicle["usage"]>;

export function inferVehicleTierFromModel(modelHint: string): VehicleTier | null {
  const model = modelHint.normalize("NFKC");
  const hybrid = /DM-[ip]|插混|插电混动|增程|PHEV|EREV|Hi4|DHT|混动|油混|轻混/i.test(model);
  if (!hybrid && (
    /特斯拉|Tesla|蔚来|\bNIO\b|极氪|Zeekr|小鹏|XPeng|埃安|AION|极狐|小米\s*(?:SU7|YU7)/i.test(model) ||
    /纯电|\bBEV\b|EQM5|元\s*PLUS|海豚|海鸥|海豹\s*EV|(?:汉|唐|秦|宋)\s*EV/i.test(model) ||
    /Model\s*[3YSX]|(?:ET5|ES6|ID\.[34567])(?!\d)|e-tron|EQ[ABCES]\b|(?:BMW|宝马)\s*i(?:[3457]|X[13]?)(?![a-z0-9])/i.test(model)
  )) return "new_energy_ev";
  if (/宝马|奔驰|奥迪|雷克萨斯|保时捷|路虎|捷豹|沃尔沃|凯迪拉克|林肯|英菲尼迪|讴歌|玛莎拉蒂|阿尔法罗密欧/.test(model) ||
      /BMW|Mercedes|Benz|Audi|Lexus|Porsche|Volvo/i.test(model)) return "luxury_bba";
  return null;
}

export function reportVehicle(
  context: AuditRequest["vehicleContext"] | undefined, meta: Stage1Output["detectedMeta"],
  mode: "report" | "livePoster" = "report",
) {
  return {
    model: mode === "livePoster" ? "实拍脱敏维保单" :
      scrubText(context?.vehicleModelHint?.trim() || meta.vehicleModelHint || "", false) || "车辆维保",
    mileageKm: context?.mileageKm ?? meta.mileageKm,
    vehicleAgeYears: context?.vehicleAgeYears ?? meta.vehicleAgeYears,
  };
}

export function reviewSumCheck(items: readonly { price: number }[], printedTotal: number | null) {
  return computeSumCheck(items.map(({ price }) => ({ quotedPrice: price })), printedTotal, { toleranceCents: 0 });
}

export const formatMoney = (amount: number) => `¥${amount.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;

export interface TeleprompterItem extends Pick<AuditedItem,
  "rawName" | "verdict" | "isSafetyRelated" | "safetyGuardTriggered" | "evWarrantyTip" | "matchedStandardId"> {
  price: number;
}

export interface TeleprompterSummary {
  items: readonly TeleprompterItem[];
  checked: readonly TeleprompterItem[];
  kept: readonly TeleprompterItem[];
  symptomActive: boolean;
  extractedTotal: number;
  sumMismatch?: boolean;
  printedTotal?: number | null;
  storeSavings: number;
  storePay: number;
}

export type TeleprompterTone = keyof Stage2Output["negotiationScripts"];
export type RebuttalCard = Stage2Output["rebuttalCards"][number];

const warrantyBasis = "《家用汽车产品修理更换退货责任规定》第三十二条和《机动车维修管理规定》第五条";
export const evidenceHold = "在出示实测数据、故障码截图或检测照片前暂不授权施工";
const cutAdvice = /删|去掉|取消|跳过|(?:不|不用|不必|无需|不需要)(?:做|更?换)|免做|省掉|砍掉|划掉|移除|略过|放弃|自购|自行更换|skip|remove|delete|cancel/i;
const diyAdvice = /自购|自行(?:更换|购买)|自己买|网购|只收安装费|单列安装费/i;

function reviewAction(item: TeleprompterItem, checked: boolean, symptomActive = false) {
  if (symptomActive || item.isSafetyRelated || item.safetyGuardTriggered) return "safety";
  if (!checked) return item.verdict === "verify_evidence" ? "verify" : "keep";
  if (item.verdict === "suggest_cut") return "cancel";
  if (item.verdict === "negotiate_or_diy") return "diy";
  return "hold";
}

export function teleprompterStatus({ symptomActive, items, checked, storeSavings, sumMismatch }: TeleprompterSummary) {
  if (sumMismatch) return symptomActive ? "异常症状索证模式 · 合计待核对" : "合计待核对";
  if (symptomActive) return "异常症状索证模式";
  if (checked.length) {
    const count = checked.filter(item => ["safety", "hold"].includes(reviewAction(item, true))).length;
    const detail = count ? `其中 ${count} 项待核实` : `店内少付 ${formatMoney(storeSavings)}`;
    return `已勾选调整 ${checked.length} 项 · ${detail}`;
  }
  const count = items.filter(item => reviewAction(item, false) !== "keep").length;
  return `${count && count === items.length ? "当前全项索证核实" : "未勾选调整"} · 待核实 ${count} 项`;
}

function reviewActions(summary: TeleprompterSummary) {
  function line(item: TeleprompterItem, checked: boolean) {
    const action = reviewAction(item, checked, summary.symptomActive);
    const scrubbed = scrubPiiText(item.rawName, { replacement: " " }).scrubbed.replace(/[。！？!?\s]+/g, " ");
    const current = item.price > 0 ? scrubbed.replace(/[（(]?(?:原单)?(?:金额|价格)?留白[）)]?\s*$/, "") : scrubbed;
    const clean = sanitizeLawCitationsInText(current, [], " ").trim();
    const name = cutAdvice.test(clean.replace(/\s/g, "")) ? "" : clean;
    const focus = action === "safety" && checked ? "，重点核实" : "";
    const label = `「${name || "待核实项目"}」（${formatMoney(item.price)}${focus}）`;
    return { item, name, label, action, checked };
  }
  const rows = [...summary.checked.map(item => line(item, true)), ...summary.kept.map(item => line(item, false))];
  const describe = (action: ReturnType<typeof reviewAction>) =>
    rows.filter(row => row.action === action).map(row => row.label).join("、");
  const names = rows.map(row => row.name).join("、");
  const bodywork = /拆装|钣金|喷漆|烤漆|补漆|整形/.test(names);
  const repair = rows.filter(row => row.action === "verify" || row.action === "hold").map(row => row.name).join("、");
  const parts = /原厂件|副厂|配件|零件|总成|车灯|大灯|尾灯|保险杠|前保|后保|OEM|aftermarket/i.test(names) || /原厂/.test(repair);
  return {
    rows, safety: describe("safety"), hold: describe("hold"), verify: describe("verify"),
    cancel: describe("cancel"), diy: describe("diy"), keep: describe("keep"),
    blank: rows.filter(row => row.item.price === 0).map(row => row.label).join("、"),
    parts, bodywork, labor: bodywork || /工时|安装费|人工费|labou?r/i.test(parts ? names : repair),
    ev: /三电|高压|新能源|动力电池/.test(names) || rows.some(row => row.item.evWarrantyTip),
  };
}

export function buildTeleprompterScript(summary: TeleprompterSummary, tone: TeleprompterTone): string {
  const { rows, safety, hold, verify, cancel, diy, keep, blank, labor, parts } = reviewActions(summary);
  const opening = {
    gentle: "师傅您好，麻烦帮我核对一下这张单。",
    insider: "请对照《保养手册》和实车检测记录逐项核实。",
    firmLegal: "请提供书面报价，施工须经我逐项授权。",
  }[tone];
  const printed = summary.printedTotal == null ? "" : ` ${formatMoney(summary.printedTotal)}`;
  const mismatch = summary.sumMismatch
    ? `识别明细合计 ${formatMoney(summary.extractedTotal)} 与印刷合计${printed}不一致，请先逐项核对金额，再确认实付金额。` : "";
  if (summary.symptomActive) return `${opening}车辆有异常，请说明${safety}与症状的关联，${evidenceHold}。${mismatch}`;

  const lines = [opening];
  if (safety) lines.push(`请先核实${safety}，${evidenceHold}。`);
  if (hold) lines.push(`请暂缓${hold}，核实依据后我再确认。`);
  if (verify) lines.push(`请核实${verify}的检测依据和费用明细。`);
  if (blank) lines.push("金额留白或为零的项目，请在施工前书面确认单价。");
  if (parts) lines.push("请说明原厂或副厂来源，提供原厂编码和拆检照片。");
  if (labor) lines.push("请分列工时，核实有无重复计费。");
  if (keep) lines.push(`请保留${keep}。`);
  if (cancel) lines.push(`请取消${cancel}。`);
  if (diy) lines.push(`${diy}我会核对规格后自购，请单列安装费。`);
  if (tone === "firmLegal" && (cancel || diy)) lines.push(`如有质保争议，请对照${warrantyBasis}说明依据。`);
  if (mismatch) return lines.join("") + mismatch;
  const original = `原单 ${formatMoney(summary.extractedTotal)}`;
  lines.push(rows.some(row => row.checked && row.action === "safety")
    ? `${original}，安全项目核实后再确认实付金额。`
    : `${original}，拟调整减少 ${formatMoney(summary.storeSavings)}，店内实付 ${formatMoney(summary.storePay)}。`);
  return lines.join("");
}

export function buildDynamicRebuttals(
  summary: TeleprompterSummary, suggestions: readonly RebuttalCard[] = [],
): RebuttalCard[] {
  const { rows, safety, hold, verify, cancel, diy, keep, blank, bodywork, labor, parts, ev } = reviewActions(summary);
  const cards: RebuttalCard[] = [];
  function add(advisorClaim: string, userReply: string, legalOrTechBasis: string) {
    if (cards.length < 5 && !cards.some(c => c.advisorClaim === advisorClaim || c.userReply === userReply)) {
      cards.push({ advisorClaim, userReply, legalOrTechBasis });
    }
  }
  if (summary.symptomActive) {
    add("有异常就得全部修一遍。", `请说明${safety}与异常的关联，在出示故障码截图、实测数据或检测照片前暂不授权施工。`, "故障诊断记录");
    add("直接做套餐，省得逐项检查。", "请先排查异常原因，把诊断费、配件费和工时费分列，核实前我不授权打包施工。", "分项检测和报价");
    return cards;
  }
  if (safety) {
    const checks = new Set<string>();
    for (const { action, item, name } of rows) {
      if (action !== "safety") continue;
      const pads = item.matchedStandardId === "brake_pads" || /刹车片|制动片|摩擦片/.test(name);
      const fluid = item.matchedStandardId === "brake_fluid" || /制动液|刹车油/.test(name);
      const plugs = item.matchedStandardId === "spark_plug" || /火花塞/.test(name);
      if (pads) checks.add("请标明刹车片剩余厚度和磨损极限");
      if (fluid) checks.add("请用专业数字含水量检测仪实测制动液含水量并对照手册周期");
      if (plugs) checks.add("请展示火花塞旧件电极烧蚀情况并核对手册周期");
      if (!pads && !fluid && !plugs) checks.add("请提供对应检测结果和厂家标准");
    }
    add("涉及安全，马上换就行了。", `${safety}，${[...checks].join("，")}，${evidenceHold}。`, "厂家标准和实车检测记录");
  }
  if (hold) add("先开工，细节稍后再说。", `请暂缓${hold}，先给我看检测记录和分项报价，核实后再施工。`, "施工授权和报价明细");
  if (cancel) {
    const basis = /清洗|积碳|除碳/.test(cancel) ? "《保养手册》和 GB/T 18344" : "《保养手册》";
    const basisGap = basis.endsWith("18344") ? " " : "";
    add("这些附加项目必须一起做。", `请取消${cancel}，如确有必要请对照${basis}${basisGap}提供检测依据。`, basis);
  }
  if (diy) add("配件必须在本店买才有质保。", `${diy}我会核对规格后自购，如有质保限制请对照${warrantyBasis}说明依据。`, "法定三包与维修企业选择");
  if (ev) add("这项不办就没有终身质保。", "请区分法定三包和商业终身质保，指出协议中要求的点检项目、周期和回店条件。", "商业质保协议");
  if (blank) add("金额留白的项目完工再算。", `${blank}请在施工前书面列明单价、数量和总价，免费项目也请注明。`, "报价单留白或零金额");
  if (labor) add("各道工序都得单独收费。", bodywork
    ? "请把拆装、钣金和喷漆工时分列，核实与套餐内工时有无重复计费。"
    : "请逐项列明工时和费率，核实与套餐内工时有无重复计费。", "工时清单");
  if (parts) add("配件来源都一样。", "请标明原厂或副厂，列出品牌、OEM 编码及单价，并提供拆检照片。", "配件来源与损伤记录");

  // Free-form replies can refer to a safety item indirectly, even without naming it.
  if (!safety) {
    const ranked = suggestions.flatMap(card => {
      const fields = [card.advisorClaim, card.userReply, card.legalOrTechBasis];
      if (fields.some(text => !text.trim() || sanitizeLawCitationsInText(text) !== text ||
        scrubPiiText(text, { allowPartNumber: false }).piiFound)) return [];
      const text = fields.join(" ");
      const reply = card.userReply.trim().replace(/[。！？!?”」]+$/, "");
      if (!reply || /[。！？!?\n]|\.\s/.test(reply) || /[¥￥]|\d\s*元|未核实引用已移除/.test(text)) return [];
      const matches = rows.filter(row => row.name && text.includes(row.name));
      if (matches.length !== 1) return [];
      const [row] = matches;
      const advisesCut = cutAdvice.test(text);
      const advisesDiy = diyAdvice.test(text);
      if (["keep", "verify", "hold"].includes(row.action) && (advisesCut || advisesDiy)) return [];
      if (row.action === "diy" && advisesCut && !advisesDiy) return [];
      return [{ card, checked: row.checked }];
    });
    for (const { card } of ranked.sort((a, b) => Number(b.checked) - Number(a.checked))) {
      add(card.advisorClaim, card.userReply, card.legalOrTechBasis);
    }
  }
  if (verify) add("这些项目都已经确认过了。", `请逐项核实${verify}，给我看检测记录和费用明细。`, "检测记录和分项报价");
  if (keep) add("清单就这样定了吧？", `请保留${keep}，并在施工单上写明项目和价格。`, "确认后的施工单");
  if (cards.length) {
    const total = summary.sumMismatch ? "合计待核对" : `原单 ${formatMoney(summary.extractedTotal)}`;
    cards[0].legalOrTechBasis += ` · ${total} · 已勾选 ${summary.checked.length} 项`;
  }
  return cards;
}

const VEHICLE_SYSTEM_TERM = /发动机|引擎|变速箱|变速器|刹车|制动|转向|方向盘|悬架|悬挂|减震|轮胎|胎压|电池|电瓶|三电|高压|绝缘|冷却液|防冻液|水温|油压|气囊|ABS|ESP|SRS|仪表盘|车底|底盘|车轮|轮毂|轴承|怠速|加速|换挡|行驶|车身/i;
const CHAT_SYMPTOM_NOUN = /(?:异常|故障灯|故障码|故障|异响|抖动|发抖|抖(?:得|的)?(?:厉害|严重|明显)|怠速不稳|转速不稳|失火|缺火|熄火|打不着|启动困难|启动不了|无法启动|不能启动|报警灯|告警灯|报警|告警|亮灯|爆胎|漏油|漏水|漏液|渗漏|鼓包|裂纹|开裂|断裂|冒烟|焦糊味|烧焦味|跑偏|拉偏|刹不住|刹车软|制动软|刹车失灵|制动失灵|转向沉|方向盘抖|动力受限|失速|顿挫|打滑|过热|高温|水温高|机油灯|胎压报警|绝缘故障|高压故障|失效|损坏|超标|问题)/.source;
const NEGATED_CHAT_SYMPTOM = new RegExp(
  String.raw`(?:没有|没|并无|并未|无|未|不曾|不存在|未见|未发现|未报|未出现)(?:有|出现|发生|发现|看到|听到|感到|感觉|亮起?|报(?:告)?|提示|显示|产生|存在|检查出|检测到|测出)?过?(?:任何|什么|明显|一点)?(?:${VEHICLE_SYSTEM_TERM.source})?${CHAT_SYMPTOM_NOUN}(?:\s*[、和及与或跟]\s*(?:也没有|也没|也无|或者|以及|任何|什么|明显|一点)?(?:${VEHICLE_SYSTEM_TERM.source})?${CHAT_SYMPTOM_NOUN})*`,
  "gi",
);
const POSTPOSED_NEGATED_SYMPTOM = /(?:故障灯|报警灯|告警灯|机油灯|仪表盘|胎压灯?)\s*(?:都|也|均)?\s*(?:没有?|并?未|从?未|无|不)\s*(?:亮起?|闪烁|报警|告警|提示|报错)(?![止停断消灭])|(?:故障码?|异响|抖动|失火|缺火|熄火|启动困难|报警|告警|漏油|漏水|渗漏|鼓包|裂纹|顿挫|打滑|跑偏|过热|绝缘故障|高压故障)\s*(?:都|也|均)?\s*(?:(?:没有|没|并?未|从?未|无)\s*(?:出现|发生|存在|亮起?)|(?:没有|并无|无)(?=[\s,，。！？!?；;]|$))|(?:含水量|磨损)\s*(?:都|也|均)?\s*(?:没有|没|并?未|不|无)\s*(?:超标|异常|超限|到极限)|(?:发动机|引擎|底盘|刹车|制动|变速箱|轮胎|车身|方向盘|怠速)\s*(?:都|也)?\s*(?:并?不|没有?)\s*(?:抖动?|发抖|抖得厉害|异响|漏油|漏水|渗漏|跑偏|顿挫|打滑|过热|异常|报警|失火|熄火|不稳)/g;
const PRICING_ANOMALY_PHRASE = /(?:报价|价格|费用|收费|金额|单价|总价|工时费?|配件费?|材料费?|账单|预估单|结算单)\s*(?:明显|严重|非常|太|有点|略|偏)?\s*(?:异常|偏高|过高|虚高|高于|低于|不正常|不合理|有问题|超标|翻倍)/g;
const EXPLICIT_CHAT_SYMPTOM = /[PCBU][0-3][0-9A-F]{3}(?![A-Z0-9])|异响|抖动|失火|缺火|熄火|打不着|启动不了|启动困难|无法启动|不能启动|亮灯|故障灯|报警灯|告警灯|报警|告警|故障码|报故障|爆胎|鼓包|裂纹|开裂|渗漏|漏油|漏水|漏液|断裂|冒烟|焦糊味|烧焦味|跑偏|拉偏|刹不住|刹车软|制动软|制动失灵|刹车失灵|转向沉|方向盘抖|动力受限|失速|顿挫|打滑|过热|高温|水温高|机油灯|胎压报警|绝缘故障|高压故障|怠速不稳|转速不稳/i;
const VEHICLE_DEFECT_TERM = /异常|超标|失效|损坏|故障|不正常|不稳|低于(?:标准|极限|下限|正常)|高于(?:标准|极限|上限|正常)|磨损(?:严重|到极限|超限)|含水量(?:高|超标)|亏电|偏磨|变形|松旷|(?:有点|发|略|轻微|明显|一直|老是|经常|剧烈)抖|抖(?:得|的)(?:厉害|严重|明显|不行|很|太|不停|不止)|发软|偏软|变软|发沉|变沉|发飘/;

// Detect actual vehicle symptoms or faults disclosed in free-form chat while ignoring
// negated symptom lists (e.g. "没有异响、抖动", "故障灯没亮") and price complaints ("报价异常").
export function hasChatDisclosedSymptom(text: string): boolean {
  const normalized = text
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, char => char.normalize("NFKC"))
    .replace(PRICING_ANOMALY_PHRASE, "价格待核")
    .replace(POSTPOSED_NEGATED_SYMPTOM, "正常")
    .replace(NEGATED_CHAT_SYMPTOM, "正常");
  return diagnosticClauses(normalized).some(clause => {
    const cleaned = clause
      .replace(PRICING_ANOMALY_PHRASE, "价格待核")
      .replace(POSTPOSED_NEGATED_SYMPTOM, "正常")
      .replace(NEGATED_CHAT_SYMPTOM, "正常");
    if (EXPLICIT_CHAT_SYMPTOM.test(cleaned)) return true;
    return VEHICLE_SYSTEM_TERM.test(cleaned) && VEHICLE_DEFECT_TERM.test(cleaned);
  });
}

// Only the two formatting tags in the cycle guide are recognized. Everything else stays text.
export function cycleGuideParts(guide: string) {
  return guide.split(/(<br\/>|<strong>[^<]*<\/strong>)/).filter(Boolean).map(part => {
    if (part === "<br/>") return { kind: "break" as const };
    if (/^<strong>[^<]*<\/strong>$/.test(part)) return { kind: "strong" as const, text: part.slice(8, -9) };
    return { kind: "text" as const, text: part };
  });
}
