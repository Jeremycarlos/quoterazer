import regulations from "../../data/regulations.json" with { type: "json" };
import { buildStage2UserPrompt, isOemPartNumber } from "../prompts/stage2.ts";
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

const contactLabel = /(?:(?:车\s*主|客\s*户|驾\s*驶\s*[员人]|联\s*[系络]\s*人|送\s*修\s*人)(?:\s*(?:姓\s*名|名(?:\s*[称字])?|签\s*[字名]|本\s*人))?|姓\s*名|owner(?:name)?)/i;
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

  // A local landline or a preceding plate can otherwise consume part of a mobile.
  value = value.replace(/1[3-9]\d\s*\*{3,4}\s*\d{4}/g, () => redact("phone"));
  value = value.replace(mobile, (number, index: number) => {
    if (allowPartNumber && isOemPartNumber(value, number, index)) return number;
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

const cutActionPattern = /删[除掉减]?|去掉|取消|跳过|免做|省[掉下](?!约|大约|大概|将近|近|至少|超过|多达|上?[百千]|几[百千]|\d|¥|￥|钱|费用|预算|工时费|不少|一笔)|砍掉|砍去|砍了|砍项|砍单|直接砍(?!价)|全砍|划掉|移除|略过|放弃|拒做|拒绝(?:施工|更?换|保养|维修|加项|附加|套餐|做|买|付款)|(?:自行|自己|亲自|徒手|手动|动手).{0,4}(?:处理|处置|更?换|拆装|安装|买|购|维修|修|保养|养护|搞定|解决)|自购|自备|网购|diy|skip|remove|delete|cancel/g;
const unnecessaryActionPattern = /(?:暂时(?:不用|不必|无需|不需要|不换|不做|不修|不处理|不急)|暂(?:不用|不必|无需|不需要)|先(?:不用|不必|无需|不需要)|不用|不必|无需|不需要|暂不|先不|先不要|不要|别|切勿|可不|没必要|没有必要|用不着|不必要|无须|不建议|不推荐|暂缓|推迟|推后|延迟|延期|延后|缓一缓|拖延|滞后|不用急|不急着|不必急)(?:[急着于马上立刻立即当场现在这次今天本次草率去先再考虑安排打算计划忙着就才太很这么那么暂且仍还早进行实施开展执行提前过]{0,6})(?:做|更?换|买|装|修|维修|处理|施工)|没有?(?:啥|什么)?(?:(?:更?换|做|维?修|处理|施工|保留|进行|实施|安排|开展|立刻|马上|现在|当场|当前|这次|本次|今天|提前|继续|草率|盲目|这|该|此|项|它|其|的){1,8})?必要|(?<![不非未])不(?:更?换|做|维?修|处理|施工|买|装)(?![得能可])/g;
const unnecessaryPrepActionPattern = /(?:暂时(?:不用|不必|无需|不需要)|暂(?:不用|不必|无需|不需要)|先(?:不用|不必|无需|不需要)|不用|不必|无需|不需要|暂不|先不|先不要|不要|别|切勿|没必要|没有必要|用不着|不必要|无须|不建议|不推荐)(?:对|把|将|给|为|针对)[\p{Script=Han}a-z0-9]{1,12}(?:进行|实施|开展|做|予以|加以|安排|立刻|马上|现在|直接|提前)?(?:做|更?换|换掉|拆换|买|装|维?修|处理|施工)/gu;
const deferralActionPattern = /(?:(?:下次|下回|下个?月|下周|下礼拜|下半年|明年|后天|改天|回头|日后|以后|之后|往后|晚点|晚些|稍后|稍晚|(?<!超)过(?:几|两|三|四|五|六|七|八|九|十|\d+|一两|两三|半|些|一?段|一?阵)?(?:天|日|周|星期|礼拜|个?月|半年|年|时间|子|会儿)|等(?:下[次回个]|一等|(?:几|两|三|四|五|六|七|八|九|十|\d+|一两|两三|半|些|一?段|一?阵)(?:天|日|周|星期|礼拜|个?月|半年|年|公里|km|时间|子))|再跑|先跑|多跑|再开|再等|先开(?!具|单|口|票|发|清单|报价|明细|证明|收据|工单)|继续开|继续跑|凑合|撑到|留到|拖到|放到|等到).{0,10}(?:再?(?:更?换|做|维?修|处理|安排|弄|解决)|再考虑|再看|再说))|(?:等到?|留到?|撑到?|拖到?|放到?|推到?|延到?|改到?)(?:下次|下回|下个?月|下周|明年|以后|回头|大保养|过几天|过阵子|过段时间)|(?:下次|下回|以后|改天|回头|晚点|稍后|过几天|过阵子|过段时间)再说|(?:\d+|几|两|三|半|一两|两三)(?:天|日|周|星期|礼拜|个?月|半年|年|千?万?公里|km)后?.{0,4}(?:再|才)(?:更?换|做|维?修|处理|考虑|看|说)|(?:暂缓|推迟|推后|延迟|延期|延后|拖延|缓一缓|滞后)|(?:(?:继续|还能|还可以|可以再|可再)(?:开|跑|行|驶|用|使用|撑|坚持|凑合|观望)|(?:再|多)(?:开|跑|撑|坚持|凑合|用(?=\d|几|两|三|一|半|些|段|阵|天|周|个?月|年|公里|km|万|千|百|着|吧|就行|即可|$))|先(?:开着|开车|开走|开回|开(?:几|两|三|一|半|\d+)(?:天|周|个?月|年|公里|km|段|阵)|跑|撑|顶着?|拖着?|用着|放着?|放一放|观察看看|不管|凑合)|别管|不用管|放着不管)/g;
const safetyNegated = /(?:不要|不得|(?<!能)不能|严禁|禁止|不可|不许|不应|不建议|不推荐|绝不(?:建议|推荐)?|别|切勿|不)(?:直接|随意|擅自|盲目)?(?:(?:删[除掉减]?|取消|跳过|去掉|免做|自行处理|自行处置|暂缓|推迟|推后|延迟|延期|延后)[或及与和、]?){0,3}$/;
const conditionalVerificationHold = /^(?:该项|这项|此项|施工|更换|操作|处理)?(?:待|先)?(?:核实|核对|复核|复测|查看|出示|确认|检测).{0,10}后再(?:决定|施工|确认|更换|处理)/;
const SAFETY_REASON_PREFIX = "安全件请先核实检测数据：";
const SAFETY_AFFIRMATIVE_GUIDANCE = /(?:请|先|(?<!不)建议|(?<![无不])需|必须|要求|让技师|当面|现场|对照).{0,12}(?:核实|核对|复核|复测|实测|测量|出示|索取|索要|查看|提供|开具|检测仪|保养手册|分项报价|厚度|含水量|故障码|照片|旧件)|(?:核实|核对|复核|复测|检测|实测|测量|查看|确认)后再/;
const SAFETY_DISALLOWED_CUE = /(?<!并非|不是|绝非)没有?(?:啥|什么)?[^，,。！？!?；;\s]{0,6}必要|用不着|不必要|不划算|智商税|非手册|(?:不用|不必|无需|不需要|无须|省去|免去|省略|跳过).{0,4}(?:核实|核对|复核|复测|实测|测量|检测|检查|出示|索取|索要|看|证据|数据|厚度|含水量|手册)|直接授权施工|盲目授权/i;
const SAFETY_CLAUSE_NEGATIVE_END = /(?<!并非|不是|绝非|不能|不可|不得|不要)(?:不用|不必|无需|不需要|无须|用不着|不必要|不建议|不推荐|不用了|算了)(?:了)?$/;
const PAGE_NUM = String.raw`(?:[0-9０-９]+(?![0-9０-９])|[〇零一二两三四五六七八九十百千万]+)`;
const PAGE_UNIT_GUARD = String.raw`(?!\s*(?:年|个?月|周|天|日|小时|分钟|km|公里|万|千|百|元|块|%|％|mm|毫米|升|ml|l\b|瓶|支|片|套|个|次|折|倍))`;
const PAGE_RANGE = String.raw`${PAGE_NUM}(?:\s*(?:[-–—－~～至到、]|到第|至第)\s*(?:第\s*)?${PAGE_NUM}${PAGE_UNIT_GUARD})*`;
const DOTLESS_PAGE_NUM = String.raw`[1-9１-９][0-9０-９]{0,3}(?![0-9０-９A-Za-z])${PAGE_UNIT_GUARD}`;
const DOTLESS_PAGE_RANGE = String.raw`${DOTLESS_PAGE_NUM}(?:\s*(?:[-–—－~～至到、]|到第|至第)\s*${DOTLESS_PAGE_NUM})*`;
const MANUAL_PAGE_REF = new RegExp(
  String.raw`《保养手册》\s*(?:的\s*)?(?:(?:第\s*${PAGE_RANGE}\s*[页章节条款](?:\s*第\s*${PAGE_RANGE}\s*[页章节条款])*)|(?:(?:pp?\.\s*|page\s+)${PAGE_RANGE})|(?:p\s*${DOTLESS_PAGE_RANGE})|(?:${PAGE_RANGE}\s*页))`,
  "gi",
);
const BARE_PAGE_REF = new RegExp(
  String.raw`(?:第\s*${PAGE_RANGE}\s*页|(?<![A-Za-z0-9])pp?\.\s*[1-9１-９][0-9０-９]*(?![0-9０-９])(?:\s*[-–—－~～]\s*[0-9０-９]+(?![0-9０-９])${PAGE_UNIT_GUARD})?(?![A-Za-z0-9]))`,
  "gi",
);

export function stripFabricatedManualPages(text: string): string {
  return text.replace(MANUAL_PAGE_REF, "《保养手册》").replace(BARE_PAGE_REF, "");
}

export function containsUnsafeCutAdvice(text: string): boolean {
  const compact = text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  if ([...compact.matchAll(cutActionPattern)].some(match => !safetyNegated.test(compact.slice(0, match.index)))) {
    return true;
  }
  if ([...compact.matchAll(deferralActionPattern)].some(match => {
    const before = compact.slice(0, match.index);
    if (safetyNegated.test(before)) return false;
    // Allow conditional verification holds ("可先暂缓该项，核实后再决定") that require evidence before authorizing.
    if (match[0] === "暂缓" && conditionalVerificationHold.test(compact.slice((match.index ?? 0) + match[0].length))) {
      return false;
    }
    return true;
  })) {
    return true;
  }
  if ([...compact.matchAll(unnecessaryActionPattern)].some(match => {
    const before = compact.slice(0, match.index);
    // Only exempt genuine double negation like "不可不换" / "不能不做" / "不得不换" / "并非没有必要", NOT "能不能不换".
    return !/(?:不可|(?<!能)不能|不得|严禁|禁止|并非|不是|绝非)$/.test(before);
  })) {
    return true;
  }
  // Check prepositional intervening objects ("无需对刹车片进行更换") clause-by-clause so unrelated commas never cross-match.
  return text.split(/[，,。！？!?；;\r\n]+/).some(clause => {
    const cCompact = clause.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
    return [...cCompact.matchAll(unnecessaryPrepActionPattern)].some(match => {
      const before = cCompact.slice(0, match.index);
      return !/(?:不可|(?<!能)不能|不得|严禁|禁止|并非|不是|绝非)$/.test(before);
    });
  });
}

function buildGuardedPlainReason(
  verdict: AuditedItem["verdict"], rawReason: string | undefined, fallbackReason: string,
): string {
  // Only preserve rationale when the model already classified the safety item for verification.
  if (verdict !== "verify_evidence") return fallbackReason;
  const raw = rawReason?.trim();
  if (!raw) return fallbackReason;
  const scrubbed = scrubField(raw, false, " ").scrubbed.trim();
  const sanitized = sanitizeLawCitationsInText(stripFabricatedManualPages(scrubbed), [], "").trim();
  const hasClauseNegativeEnd = sanitized
    .split(/[，,。！？!?；;]+/)
    .some(clause => SAFETY_CLAUSE_NEGATIVE_END.test(clause.trim()));
  if (!sanitized || containsUnsafeCutAdvice(sanitized) || SAFETY_DISALLOWED_CUE.test(sanitized) ||
      hasClauseNegativeEnd || !SAFETY_AFFIRMATIVE_GUIDANCE.test(sanitized)) {
    return fallbackReason;
  }
  if (sanitized.startsWith(SAFETY_REASON_PREFIX) || sanitized.startsWith("涉及行车安全或异常症状")) {
    return sanitized;
  }
  return `${SAFETY_REASON_PREFIX}${sanitized}`;
}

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
  const fallbackReason = "涉及行车安全或异常症状，请先核实客观证据，再按检测结果和厂家要求处理。";
  const plainReason = buildGuardedPlainReason(item.verdict, item.plainReason, fallbackReason);
  return {
    triggered: true, reason: fallbackReason,
    item: {
      ...item, verdict: "verify_evidence", safetyGuardTriggered: true, isSafetyRelated: true,
      defaultCheckedToCut: false, shortTag: "安全必核",
      plainReason, symptomReason: "请向技师索取并核实" + evidence + "。",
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
const identifier = /\b[A-Z]{2,}(?:[_＿—–－-][A-Z]+)*[_＿—–－-]\d+/.source;
const citation = new RegExp(String.raw`(?:${title}|${standard}|${identifier}|${clause})(?:\s*${clause})*`, "gi");
const removedCitation = "[未核实引用已移除]";

function normalizeCitationAlnum(text: string): string {
  return text.replace(/[Ａ-Ｚａ-ｚ０-９]/g, char => char.normalize("NFKC"));
}

function cleanCitations(text: string, extraRejectedCodes: Iterable<string>, stripped: Set<string>, replacement = removedCitation) {
  // Match recognized references first so a rejected title cannot split an
  // approved article or leave a fabricated paragraph behind.
  const extras = [...new Set(extraRejectedCodes)]
    .filter(code => code.trim() && !allowedCodes.has(code) && code !== "《保养手册》")
    .sort((a, b) => b.length - a.length)
    .map(code => normalizeCitationAlnum(code).replace(/[.*+?^$()|[\]\\]/g, "\\$&"));
  const pattern = extras.length ? new RegExp([citation.source, ...extras].join("|"), "gi") : citation;
  const normalized = normalizeCitationAlnum(text);
  let changed = false;
  const cleaned = normalized.replace(pattern, code => {
    if (allowedCodes.has(code) || code === "《保养手册》") return code;
    stripped.add(code);
    changed = true;
    return replacement;
  });
  return changed ? cleaned : text;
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
