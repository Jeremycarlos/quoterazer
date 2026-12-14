import regulations from "../../data/regulations.json" with { type: "json" };
import { buildStage2UserPrompt } from "../prompts/stage2.ts";
import {
  diagnosticNotesAffectItem, isSafetyCriticalRawName, SAFETY_CRITICAL_STANDARD_IDS,
  type AuditedItem, type AuditRequest, type Stage1Output,
} from "../types/audit.ts";

export function getRegulationsKB() {
  return regulations;
}

type PiiType = "plate" | "vin" | "phone" | "name" | "data_url";
const mask = "[已脱敏]";

// The prompt's residual check is private and field-sensitive. Use its actual
// serialization boundary as a final check, including the rawName OEM exception.
function passesPrompt(value: string, allowPartNumber: boolean): boolean {
  try {
    buildStage2UserPrompt({
      lineItems: [{
        id: allowPartNumber ? "1" : value, rawName: allowPartNumber ? value : "",
        seq: 1, category: "other", quotedPrice: 0, ocrConfidence: 1,
      }],
      vehicleContext: { mileageKm: 0, vehicleAgeYears: 0, vehicleTier: "mainstream_ice" },
      maintenanceStage: "minor", matchedBenchmarks: [], liveSearchSnippets: [], allowedLawCodes: [],
    });
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === "Stage 2 仅允许已脱敏的文本输入") return false;
    throw error;
  }
}

const imageUrl = /d\s*a\s*t\s*a\s*:\s*i\s*m\s*a\s*g\s*e\s*\/[\w.+-]+(?:;[\w.+/=-]+)*,[a-z0-9+/=%_-]*/gi;
const labeledVin = /(?:V\s*I\s*N(?:\s*No\.?)?|车架号|底盘号|(?:车辆)?识别(?:代号|代码|号码?|码))\s*(?:\(\s*V\s*I\s*N\s*[码号]?\s*\))?\s*[码号]?\s*[:：#=-]?\s*[A-HJ-NPR-Z0-9](?:[\s-]*[A-HJ-NPR-Z0-9]){16}/gi;
const vin = /(?<![A-Z0-9])(?=[A-HJ-NPR-Z0-9]{0,16}\d)[A-HJ-NPR-Z0-9]{17}(?![A-Z0-9])/gi;
const plate = /(?:(?:车牌号码?|车牌|牌号|号牌|牌照)\s*[:：#]?\s*)?[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼]\s*[-·.]?\s*[A-HJ-NP-Z]\s*[-·.]?\s*(?:[A-Z0-9][\s-]*){4}[A-Z0-9学警港澳挂试领使](?:[\s-]*[A-Z0-9](?![A-Z0-9]))?/gi;
const landline = /(?:联系电话|电话|座机|固话|热线|tel)\s*[:：=-]?\s*(?:(?:\+|00)?86[\s.-]*)?(?:\(?\s*(?:0\d{2,3}|[12]\d)\s*\)?[\s.-]?)?\d{3,4}[\s.-]?\d{4}(?!\d)/gi;
const mobile = /(?<!\d)(?:(?:\+|00)?86[\s.·_/-]*)?1[\s.·_/-]*[3-9](?:[\s.·_/-]*\d){9}(?!\d)/g;
const partPrefix = /(?:OEM|零件号|配件号|件号|料号|配件|零件|空滤|机滤|滤芯|滤清器|火花塞|刹车片)\s*[:：#-]?\s*$/i;
const contactCue = /微信|同号|WX|热线|咨询|联系|拨打|客服|电话|手机|致电|找.+(?:先生|女士)|Tel|Phone/i;

const contact = /(?:(?:车\s*主|客\s*户|驾\s*驶\s*[员人])(?:姓名|名称?|签字|签名)?|姓名|联系人|联络人|送修人)\s*[:：=/-]?\s*(\([^()\n]{1,24}\)|\p{Script=Han}[\p{Script=Han}·]*(?:\s+\p{Script=Han}(?!\p{Script=Han})){0,3}|\p{Script=Latin}[\p{Script=Latin}.'’ -]*\p{Script=Latin}\d*)/gu;
const afterName = /先生|女士|师傅|反馈|表示|反映|自述|自带|要求|更换|检查|保养|刹车|制动|转向|悬架|发动机|异响|故障|轮胎|空调|机油|机滤|空滤|抖动|车辆|车主|客户|电话|手机|联系|\s+(?:ABS|ESP|SRS|OBD|DTC)\b/i;

function scrubField(text: string, allowPartNumber: boolean) {
  const found = new Set<PiiType>();
  function redact(type: PiiType) {
    found.add(type);
    return mask;
  }

  let value = text.replace(/[Ａ-Ｚａ-ｚ０-９]/g, char => char.normalize("NFKC"))
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[•‧・]/g, "·")
    .replace(/[（【「]/g, "(").replace(/[）】」]/g, ")")
    .replace(imageUrl, () => redact("data_url"))
    .replace(labeledVin, () => redact("vin"))
    .replace(vin, () => redact("vin"));

  const allowOEM = allowPartNumber && !contactCue.test(value);
  // A local landline or a preceding plate can otherwise consume part of a mobile.
  value = value.replace(mobile, (number, index: number) => {
    if (allowOEM && /^\d{11}$/.test(number) && partPrefix.test(value.slice(0, index))) return number;
    return redact("phone");
  });
  value = value.replace(landline, () => redact("phone"));

  value = value.replace(plate, (match, index: number) => {
    if (!/\d/.test(match)) return match;
    // 新 is also a common adjective before model and part numbers.
    if (match.startsWith("新") && passesPrompt(value.slice(Math.max(0, index - 2), index + match.length + 4), true)) {
      return match;
    }
    return redact("plate");
  });
  value = value.replace(contact, (match, candidate: string) => {
    // Delegate ambiguous role descriptions (车主手册, 客户：刹车异响) to Stage 2.
    if (passesPrompt(match, false)) return match;
    if (candidate.startsWith("(")) return redact("name");
    const boundary = candidate.slice(2).search(afterName);
    return redact("name") + (boundary < 0 ? "" : candidate.slice(boundary + 2));
  });

  const scrubbed = found.size ? value : text;
  // Fail closed on unusual OCR groupings or future changes in prompt policy.
  if (!passesPrompt(scrubbed, allowPartNumber)) {
    const kind = /车主|客户|姓名|联系人|驾驶|送修人|联络人/.test(value) ? "name"
      : /VIN|车架|识别|底盘号/i.test(value) ? "vin"
      : /电话|手机|座机|固话|热线|\d{7}/.test(value) ? "phone" : "plate";
    return { scrubbed: redact(kind), piiFound: true, matchedTypes: [...found] };
  }
  return { scrubbed, piiFound: found.size > 0, matchedTypes: [...found] };
}

export function scrubPiiText(text: string) {
  return scrubField(text, true);
}

export function scrubStage1ForStage2(stage1: Stage1Output, vehicleContext: AuditRequest["vehicleContext"]) {
  let scrubbedCount = 0;
  function clean(text: string, allowPartNumber = false) {
    const result = scrubField(text, allowPartNumber);
    if (result.piiFound) scrubbedCount++;
    return result.scrubbed;
  }

  // Two private IDs can both collapse to the same mask. Reserve all original
  // IDs so a generated replacement cannot collide with a later clean line.
  const reserved = new Set(stage1.lineItems.map(line => line.id));
  const lineItems = stage1.lineItems.map(({ id, seq, rawName, category, quotedPrice, ocrConfidence }) => {
    if (clean(id) !== id) {
      id = mask + "-" + seq;
      while (reserved.has(id)) id += "-";
      reserved.add(id);
    }
    return { id, seq, rawName: clean(rawName, true), category, quotedPrice, ocrConfidence };
  });
  const { hasFaultOrSafetyAlert, diagnosticNotes } = stage1.detectedMeta;
  const { mileageKm, vehicleAgeYears, vehicleTier, vehicleModelHint, hasAbnormalSymptom } = vehicleContext;
  return {
    lineItems,
    diagnosticContext: {
      hasFaultOrSafetyAlert,
      diagnosticNotes: diagnosticNotes?.map(note => clean(note)),
    },
    vehicleContext: {
      mileageKm, vehicleAgeYears, vehicleTier, hasAbnormalSymptom,
      ...(vehicleModelHint !== undefined && { vehicleModelHint: clean(vehicleModelHint) }),
    },
    piiScrubbed: true as const,
    stage2PromptContextRedacted: true as const,
    scrubbedCount,
  };
}

export function applySafetyGuardrail(item: AuditedItem, context: {
  hasAbnormalSymptom: boolean;
  diagnosticNotes?: string[];
  hasFaultOrSafetyAlert?: boolean;
  isBenchmarkSafetyCritical?: boolean;
}): { item: AuditedItem; triggered: boolean; reason?: string } {
  const triggered = context.isBenchmarkSafetyCritical === true ||
    SAFETY_CRITICAL_STANDARD_IDS.some(id => id === item.matchedStandardId) ||
    isSafetyCriticalRawName(item.rawName) ||
    diagnosticNotesAffectItem(context.diagnosticNotes, item) ||
    (context.hasAbnormalSymptom && item.isSafetyRelated) ||
    item.safetyGuardTriggered;

  if (!triggered) {
    const defaultCheckedToCut = item.verdict === "suggest_cut" || item.verdict === "negotiate_or_diy";
    return { item: { ...item, defaultCheckedToCut }, triggered: false };
  }

  let evidence = "实车检测记录、异常照片或故障码截图";
  if (item.matchedStandardId === "brake_pads" || /刹车片|摩擦片|制动片/.test(item.rawName)) {
    evidence = "各刹车片的剩余厚度、厂家磨损极限及磨损照片";
  } else if (item.matchedStandardId === "brake_fluid" || /制动液|刹车油/.test(item.rawName)) {
    evidence = "保养手册更换周期和专业数字含水量检测仪的实测读数";
  }
  const reason = "涉及行车安全或异常症状，请先核实客观证据，再按检测结果和厂家要求处理。";
  return {
    triggered: true, reason,
    item: {
      ...item, verdict: "verify_evidence", safetyGuardTriggered: true, isSafetyRelated: true,
      defaultCheckedToCut: false, shortTag: "需索证核实",
      plainReason: reason, symptomReason: "请向技师索取并核实" + evidence + "。",
    },
  };
}

const allowedCodes = new Set(regulations.whitelistLawCodes);

export function validateLawCodes(lawCodes: readonly string[]) {
  const validCodes: string[] = [];
  const strippedCodes: string[] = [];
  for (const code of lawCodes) {
    (allowedCodes.has(code) ? validCodes : strippedCodes).push(code);
  }
  return { validCodes, strippedCodes, allValid: strippedCodes.length === 0 };
}

const citation = /(?:《[^《》\n]+》\s*)?第[\s〇零一二两三四五六七八九十百千万0-9０-９]+条(?:之[一二三四五六七八九十0-9]+)?|GB\s*[/／]\s*T\s*[0-9０-９]+(?:[.．—–-][0-9０-９]+)*/gi;

export function sanitizeAuditLawCitations(item: AuditedItem) {
  const { validCodes, strippedCodes } = validateLawCodes(item.lawCodes);
  const stripped = new Set(strippedCodes);
  const cleaned = { ...item, lawCodes: validCodes };
  for (const key of [
    "citationNote", "plainReason", "symptomReason", "shortTag", "confidenceReason", "evWarrantyTip",
  ] as const) {
    const text = item[key];
    if (text === undefined) continue;
    cleaned[key] = text.replace(citation, code => {
      if (allowedCodes.has(code)) return code;
      stripped.add(code);
      return "[未核实引用已移除]";
    });
  }
  return { item: cleaned, strippedCodes: [...stripped] };
}
