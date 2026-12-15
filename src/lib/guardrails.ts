import regulations from "../../data/regulations.json" with { type: "json" };
import { buildStage2UserPrompt } from "../prompts/stage2.ts";
import {
  diagnosticClauseAffectsItem, diagnosticClauses, diagnosticNotesAffectItem, isDiagnosticAlert,
  isSafetyCriticalRawName, normalizeSafetyText, SAFETY_CRITICAL_STANDARD_IDS,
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

const faultCode = /[PCBU]\s*[0-3](?:\s*[\dA-F]){3}(?![A-Z0-9])/;
const measurement = /\d+(?:[.．]\d+|\s*(?:%|％|mm|毫米|厘米|米|度|℃))/;
const evidenceStart = [faultCode.source, measurement.source].join("|");

// A newline may wrap the payload or start a new diagnostic field.
const imageHeader = /d\s*a\s*t\s*a\s*:\s*i\s*m\s*a\s*g\s*e\s*\/[\w.+-]+(?:;[\w.+/=-]+)*,\s*/;
const imagePayload = String.raw`[a-z0-9+/%_-]*(?:[ \t]*[\r\n]+\s*(?!${evidenceStart})[a-z0-9+/%_-]+)*(?:\s*=){0,2}`;
const imageUrl = new RegExp(imageHeader.source + imagePayload, "gi");
const rawPayload = /(?:base64,[a-z0-9+/%_-]*|[a-z0-9+/]{80,})={0,2}/gi;
const labeledVin = /(?:V\s*I\s*N(?:\s*No\.?)?|车架号|底盘号|(?:车辆)?识别(?:代号|代码|号码?|码))\s*(?:\(\s*V\s*I\s*N\s*[码号]?\s*\))?\s*[码号]?\s*[:：#=-]?\s*[A-HJ-NPR-Z0-9](?:[\s-]*[A-HJ-NPR-Z0-9]){16}/gi;
const vin = /(?<![A-Z0-9])(?=[A-HJ-NPR-Z0-9]{0,16}\d)[A-HJ-NPR-Z0-9]{17}(?![A-Z0-9])/gi;
const platePrefix = /(?:(?:车牌号码?|车牌|牌号|号牌|牌照)\s*[:：#]?\s*)?[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼]\s*[-·.]?\s*[A-HJ-NP-Z]\s*[-·.]?\s*/;
// A sixth character can be contiguous or part of a spaced EV serial.
// Keep adjacent measurements and trouble codes intact even without a space.
const plateSerial = /(?:[A-Z0-9][\s-]*){4}[A-Z0-9学警港澳挂试领使]/;
const sixthCharacter = String.raw`([\s-]*)(?!${evidenceStart})([A-Z0-9])(?=${faultCode.source}|[^A-Z0-9]|$)`;
const plate = new RegExp(platePrefix.source + "(" + plateSerial.source + ")(?:" + sixthCharacter + ")?", "gi");
const landline = /(?:联系电话|电话|座机|固话|热线|tel)\s*[:：=-]?\s*(?:(?:\+|00)?86[\s.-]*)?(?:\(?\s*(?:0\d{2,3}|[12]\d)\s*\)?[\s.-]?)?\d{3,4}[\s.-]?\d{4}(?!\d)/gi;
const groupedPhone = /(?<!\d)1\d{2}[-. ]\d{4}[-. ]\d{4}(?!\d)/g;
const standalonePhone = /(?<!\d)(?:(?:\+|00)?86[\s.-]*)?(?:\(0\d{2,3}\)|0\d{2,3}|400|800)[\s.-]*\d{3,4}[\s.-]*\d{4}(?!\d)/g;
const mobile = /(?<!\d)(?:(?:\+|00)?86[\s.·_/-]*)?1[\s.·_/-]*[3-9](?:[\s.·_/-]*\d){9}(?!\d)/g;
const partPrefix = /(?:OEM|零件号|配件号|件号|料号|配件|零件|空滤|机滤|滤芯|滤清器|火花塞|刹车片)\s*[:：#-]?\s*$/i;
const contactCue = /微信|同号|WX|热线|咨询|联系|拨打|客服|电话|手机|致电|找.+(?:先生|女士)|Tel|Phone/i;

const contactLabel = /(?:(?:车\s*主|客\s*户|驾\s*驶\s*[员人]|联\s*[系络]\s*人|送\s*修\s*人)(?:\s*(?:姓\s*名|名(?:\s*称)?|签\s*[字名]))?|姓\s*名|owner(?:name)?)/i;
const contactValue = /\([^()\n]{1,24}\)|\p{Script=Han}[\p{Script=Han}·]*(?:\s+\p{Script=Han}(?!\p{Script=Han})){0,3}|\p{Script=Latin}[\p{Script=Latin}.'’ -]*\p{Script=Latin}\d*/u;
const contact = new RegExp(contactLabel.source + /\s*[:：=/-]?\s*/.source + "(" + contactValue.source + ")", "giu");
const symptomTerms = [
  "火花塞", "节气门", "发动机", "引擎", "冷却液", "防冻液", "变速箱", "变速器", "轮胎",
  "三电", "电池", "电机", "高压", "绝缘", "悬架", "转向", "异响", "抖动", "故障", "失火", "缺火", "亮灯", "报警",
];
const afterName = new RegExp([
  /胎侧|胎壁|胎面|胎肩|胎冠|胎圈|胎压|爆胎|[前后左右备]胎|鼓包|开裂|裂纹|系统报警|动力电池|安全气囊|气囊|防抱死|轮速|悬挂|减震|方向机/.source,
  ...symptomTerms.map(term => term.split("").join("\\s*")),
  /先生|女士|师傅|反馈|表示|反映|自述|自带|要求|更换|检查|保养|刹车|制动|空调|机油|机滤|空滤|车辆|车主|客户|电话|手机|联系/.source,
  /\s+(?:ABS|ESP|SRS|OBD|DTC)\b|\s*[PBCU]\d[0-9A-F]{3}\b/.source,
].join("|"), "i");

function scrubField(text: string, allowPartNumber: boolean, replacement = mask) {
  const found = new Set<PiiType>();
  function redact(type: PiiType) {
    found.add(type);
    return replacement;
  }

  let value = text.replace(/[Ａ-Ｚａ-ｚ０-９]/g, char => char.normalize("NFKC"))
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[•‧・]/g, "·")
    .replace(/[（【「]/g, "(").replace(/[）】」]/g, ")")
    .replace(imageUrl, () => redact("data_url"))
    .replace(rawPayload, () => redact("data_url"))
    .replace(labeledVin, () => redact("vin"))
    .replace(vin, () => redact("vin"));

  const allowOEM = allowPartNumber && !contactCue.test(value);
  // A local landline or a preceding plate can otherwise consume part of a mobile.
  value = value.replace(mobile, (number, index: number) => {
    if (allowOEM && /^\d{11}$/.test(number) && partPrefix.test(value.slice(0, index))) return number;
    return redact("phone");
  });
  value = value.replace(groupedPhone, () => redact("phone"));
  value = value.replace(landline, () => redact("phone")).replace(standalonePhone, () => redact("phone"));

  value = value.replace(plate, (match, serial: string, gap: string, last: string, index: number) => {
    if (!/\d/.test(match)) return match;
    // 新 is also a common adjective before model and part numbers.
    if (match.startsWith("新") && passesPrompt(value.slice(Math.max(0, index - 2), index + match.length + 4), true)) {
      return match;
    }
    const plateMask = redact("plate");
    if (gap && !/^[DF]/i.test(serial) && !/[DF]/i.test(last)) return plateMask + gap + last;
    return plateMask;
  });
  value = value.replace(contact, (match, candidate: string, index: number) => {
    const owner = /^owner/i.test(match);
    if (candidate.startsWith("(")) return !owner && passesPrompt(match, false) ? match : redact("name");
    // The candidate can end inside an OCR-split term or code (e.g. P0 in
    // P0A80). Look past it for the boundary, but replace only the match.
    const end = index + match.length;
    const boundary = value.slice(end - candidate.length + 2, end + 16).search(afterName);
    const suffix = boundary < 0 ? "" : candidate.slice(boundary + 2);
    // Check the owner prefix separately: a joined phone label or warning can
    // hide the name boundary from the prompt's residual detector.
    const prefix = match.slice(0, match.length - suffix.length);
    if (!owner && passesPrompt(prefix, false) && (!suffix || passesPrompt(match, false))) return match;
    return redact("name") + suffix;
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

export function scrubPiiText(text: string, { allowPartNumber = true, replacement = mask } = {}) {
  return scrubField(text, allowPartNumber, replacement);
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

interface SafetyContext {
  hasAbnormalSymptom: boolean;
  diagnosticNotes?: readonly string[];
  hasFaultOrSafetyAlert?: boolean;
  isBenchmarkSafetyCritical?: boolean;
}

const symptomSensitiveIds = new Set([
  "spark_plug", "throttle_clean", "engine_carbon_clean", "engine_internal_flush",
  "coolant", "transmission_fluid", "ev_deep_diagnostic",
]);

export function applySafetyGuardrail(
  item: AuditedItem, context: SafetyContext,
): { item: AuditedItem; triggered: boolean; reason?: string } {
  const name = normalizeSafetyText(item.rawName);
  const needsSymptomCheck = context.hasAbnormalSymptom && (
    item.isSafetyRelated || symptomSensitiveIds.has(item.matchedStandardId ?? "") ||
    symptomTerms.some(term => name.includes(term))
  );
  const alertWithoutNotes = context.hasFaultOrSafetyAlert && !context.diagnosticNotes?.some(note => note.trim());
  const triggered = alertWithoutNotes || needsSymptomCheck || context.isBenchmarkSafetyCritical === true ||
    SAFETY_CRITICAL_STANDARD_IDS.some(id => id === item.matchedStandardId) ||
    isSafetyCriticalRawName(item.rawName) ||
    diagnosticNotesAffectItem(context.diagnosticNotes, item) ||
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

export function applySafetyGuardrailsToItems(items: readonly AuditedItem[], context: SafetyContext): AuditedItem[] {
  const guarded = items.map(item => applySafetyGuardrail(item, context).item);
  if (context.hasFaultOrSafetyAlert && !guarded.some(item => item.safetyGuardTriggered)) {
    const fallback = { ...context, diagnosticNotes: undefined };
    return items.map(item => applySafetyGuardrail(item, fallback).item);
  }
  return guarded;
}

export function diagnosticAttribution(
  items: readonly Pick<AuditedItem, "rawName" | "matchedStandardId">[],
  context: Pick<SafetyContext, "diagnosticNotes" | "hasFaultOrSafetyAlert">,
) {
  const clauses = context.diagnosticNotes?.flatMap(diagnosticClauses) ?? [];
  const alerts = context.hasFaultOrSafetyAlert ? clauses : clauses.filter(isDiagnosticAlert);
  if (!alerts.length) return context.hasFaultOrSafetyAlert ? "unattributed" : "none";
  return alerts.every(clause => items.some(item => diagnosticClauseAffectsItem(clause, item)))
    ? "attributed" : "unattributed";
}

export function applySafetyGuardrails(items: readonly AuditedItem[], context: SafetyContext): AuditedItem[] {
  // A guard on one system cannot explain an unrelated warning.
  const unattributed = diagnosticAttribution(items, context) === "unattributed";
  const effectiveContext = unattributed ? { ...context, hasFaultOrSafetyAlert: true, diagnosticNotes: undefined } : context;
  return applySafetyGuardrailsToItems(items, effectiveContext);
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

// Check a complete reference at once. A whitelisted article or standard
// does not authorize a more specific paragraph, item, part or edition.
const ordinal = /[〇零一二两三四五六七八九十百千万0-9０-９]+/.source;
const clause = String.raw`(?:第\s*[（(]?|[（(])${ordinal}(?:[.．]${ordinal})*[）)]?\s*[编章节条款项目](?:之\s*${ordinal})?`;
const title = /《[^《》\n]+》/.source;
const standard = /(?:GB|JT|QC|DB(?:\s*[0-9０-９]{2,6}(?=\s*[/／]|\s+[0-9０-９]))?)(?:\s*[/／]\s*[TZ])?\s*[0-9０-９]+(?:\s*[.．—–－-]\s*[0-9０-９]+)*/.source;
const identifier = /\b[A-Z]{2,}(?:[_-][A-Z]+)*[_-]\d+/.source;
const citation = new RegExp(String.raw`(?:${title}|${standard}|${identifier}|${clause})(?:\s*${clause})*`, "gi");
const removedCitation = "[未核实引用已移除]";

function cleanCitations(text: string, extraRejectedCodes: Iterable<string>, stripped: Set<string>, replacement = removedCitation) {
  // Match recognized references first so a rejected title cannot split an
  // approved article or leave a fabricated paragraph behind.
  const extras = [...new Set(extraRejectedCodes)]
    .filter(code => code.trim() && !allowedCodes.has(code) && code !== "《保养手册》")
    .sort((a, b) => b.length - a.length)
    .map(code => code.replace(/[.*+?^$()|[\]\\]/g, "\\$&"));
  const pattern = extras.length ? new RegExp([citation.source, ...extras].join("|"), "gi") : citation;
  return text.replace(pattern, code => {
    if (allowedCodes.has(code) || code === "《保养手册》") return code;
    stripped.add(code);
    return replacement;
  });
}

export function sanitizeLawCitationsInText(
  text: string, extraRejectedCodes: Iterable<string> = [], replacement = removedCitation,
): string {
  return cleanCitations(text, extraRejectedCodes, new Set(), replacement);
}

export function sanitizeAuditLawCitations(item: AuditedItem) {
  const { validCodes, strippedCodes } = validateLawCodes(item.lawCodes);
  const stripped = new Set(strippedCodes);
  const cleaned = { ...item, lawCodes: validCodes };
  for (const key of [
    "citationNote", "plainReason", "symptomReason", "shortTag", "confidenceReason", "evWarrantyTip",
  ] as const) {
    const text = item[key];
    if (text === undefined) continue;
    cleaned[key] = cleanCitations(text, strippedCodes, stripped);
  }
  return { item: cleaned, strippedCodes: [...stripped] };
}
