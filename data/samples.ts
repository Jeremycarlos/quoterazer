import {
  SCHEMA_VERSION, Stage1OutputSchema, Stage2OutputSchema, FinalAuditResultSchema,
  type AgentTrace, type AuditRequest, type AuditSampleKey, type AuditedItem,
  type FinalAuditResult, type MaintenanceStage, type Stage1LineItem,
  type Stage2Output, type VehicleTier, type Verdict,
} from "../src/types/audit.ts";
import { PROMPT_VERSION } from "../src/prompts/stage2.ts";
import benchmarks from "./benchmarks.json" with { type: "json" };

export const KB_VERSION = benchmarks.kbVersion;
const versions = { schemaVersion: SCHEMA_VERSION, promptVersion: PROMPT_VERSION, kbVersion: KB_VERSION };

// Prototype display fixtures only. Keep the receipt header out of both audit stages.
interface SampleMeta {
  dealer: string;
  docNo: string;
  date: string;
  pages: number;
  plate: string;
  owner: string;
  phone: string;
  vehicle: string;
  mileageText: string;
  stageChip: string;
  tierChip: string;
  printedTotal: number;
  vehicleContext: AuditRequest["vehicleContext"];
  maintenanceStage: MaintenanceStage;
}

export const SAMPLE_META: Record<AuditSampleKey, SampleMeta> = {
  corolla: {
    dealer: "广汽丰田授权经销店 · 保养预估单",
    docNo: "WO-20261204-0819",
    date: "2026/12/04",
    pages: 1,
    plate: "沪A·69K2E",
    owner: "林思远",
    phone: "139-1842-7731",
    vehicle: "丰田卡罗拉 1.2T",
    mileageText: "20,410 km · 1.5年",
    stageChip: "小保养节点",
    tierChip: "普通合资燃油",
    printedTotal: 1860,
    vehicleContext: {
      mileageKm: 20410, vehicleAgeYears: 1.5, vehicleTier: "mainstream_ice",
      vehicleModelHint: "丰田卡罗拉 1.2T", hasAbnormalSymptom: false,
    },
    maintenanceStage: "minor",
  },
  bmw: {
    dealer: "华晨宝马授权 4S 中心 · 维保报价单",
    docNo: "BM-20261202-4412",
    date: "2026/12/02",
    pages: 2,
    plate: "京N·3B81M",
    owner: "周明轩",
    phone: "186-0091-4520",
    vehicle: "宝马 325Li",
    mileageText: "42,300 km · 3年",
    stageChip: "大保养窗口",
    tierChip: "豪华品牌 BBA",
    printedTotal: 4680,
    vehicleContext: {
      mileageKm: 42300, vehicleAgeYears: 3, vehicleTier: "luxury_bba",
      vehicleModelHint: "宝马 325Li", hasAbnormalSymptom: false,
    },
    maintenanceStage: "major",
  },
  byd: {
    dealer: "比亚迪王朝授权服务店 · 新能源预估单",
    docNo: "EV-20261205-1103",
    date: "2026/12/05",
    pages: 1,
    plate: "粤B·D8829F",
    owner: "何嘉宁",
    phone: "135-9021-6648",
    vehicle: "比亚迪元 PLUS 纯电",
    mileageText: "31,200 km · 2年",
    stageChip: "纯电常规",
    tierChip: "新能源纯电",
    printedTotal: 1420,
    vehicleContext: {
      mileageKm: 31200, vehicleAgeYears: 2, vehicleTier: "new_energy_ev",
      vehicleModelHint: "比亚迪元 PLUS 纯电", hasAbnormalSymptom: false,
    },
    maintenanceStage: "ev_regular",
  },
};

export const CYCLE_GUIDES: Record<"mainstream" | "luxury" | "ev", string> = {
  mainstream: "<strong>普通合资/国产燃油（10–25万）</strong><br/>· <strong>小保养（每 5k–1万km 或 1年）</strong>：只需换机油 + 机滤，合理价 <strong>400–800 元</strong>。<br/>· <strong>大保养（4–6万km 或 3–4年）</strong>：增核空滤/空调滤（可自购）、刹车油（核对手册周期，用专业数字含水量检测仪复核，3% 仅作参考，以厂家标准为准）、火花塞（铱金 6万km+）。合理价 <strong>1,500–3,000 元</strong>。<br/>· <strong>高频必砍</strong>：发动机内部清洗、节气门雾化除碳、空调臭氧杀菌。",
  luxury: "<strong>豪华品牌 BBA 等（30万+）</strong><br/>· <strong>小保养（每 1万km 或 1年）</strong>：机油(6–7L) + 机滤，4S 合理价 <strong>1,000–1,800 元</strong>。<br/>· <strong>大保养（4–6万km 或 3–4年）</strong>：合理价 <strong>5,000–8,000 元</strong>。空滤/空调滤可自购曼牌/马勒省下 60%。<br/>· <strong>防坑重点</strong>：刹车油先核对手册周期，再用专业数字含水量检测仪复核。3% 仅作参考，以厂家标准为准。勿仅凭发黑提前换铱金火花塞。",
  ev: "<strong>新能源纯电车型</strong><br/>· <strong>常规保养（每 1–2万km 或 1年）</strong>：彻底无机油机滤，仅常规三电点检 + 空调滤芯，合理价 <strong>200–500 元</strong>。<br/>· <strong>大保养（4–6万km）</strong>：减速器齿轮油 + 制动液 + 冷却液核查，合理价 <strong>800–1,500 元</strong>。制动液核对手册周期，用专业数字含水量检测仪复核，3% 仅作参考，以厂家标准为准。<br/>· <strong>重要权衡</strong>：基础点检建议按时回店以保商业「三电终身质保」，但坚决拒绝高价三电调试费与底盘护甲。",
};

type Rebuttal = Stage2Output["rebuttalCards"][number];
export const STANDALONE_REBUTTALS: Array<Rebuttal & { cat: string; lawCodes: string[] }> = [
  {
    cat: "warranty",
    advisorClaim: "“不在店里做/不做附加养护套餐，以后出故障算脱保！”",
    userReply: "“《家用汽车产品修理更换退货责任规定》第三十二条和《机动车维修管理规定》第五条明确禁止限制车主自主保养。如果您坚持说不做非手册加项就脱保，请出具盖公章的书面拒保说明，我直接打 12315 核实。”",
    legalOrTechBasis: "《家用汽车产品修理更换退货责任规定》第三十二条、《机动车维修管理规定》第五条",
    lawCodes: ["《家用汽车产品修理更换退货责任规定》第三十二条", "《机动车维修管理规定》第五条"],
  },
  {
    cat: "clean",
    advisorClaim: "“2万公里必须做发动机内部清洗和油路除碳，不然直喷车会拉缸！”",
    userReply: "“麻烦翻一下随车《保养手册》哪一页强制要求 2 万公里洗油路和进气道？或者把内窥镜照片和故障码拿给我看，没实测证据我只按手册做基础项。”",
    legalOrTechBasis: "国标 GB/T 18344 · 结合随车《保养手册》及实车检测核实清洗必要性",
    lawCodes: ["GB/T 18344"],
  },
  {
    cat: "parts",
    advisorClaim: "拿变红检测笔：“满 2 年刹车油含水量严重超标，不换高速刹不住！”",
    userReply: "“请给我看这款车保养手册的更换周期，再用专业数字含水量检测仪当面测一下。请按厂家标准说明是否需要换。”",
    legalOrTechBasis: "制动液属安全项。含水量 3% 仅为常见参考值，不能替代厂家更换标准，也不能只看检测笔颜色。",
    lawCodes: [],
  },
  {
    cat: "parts",
    advisorClaim: "“才跑 3 万公里火花塞发黑，必须一套全换！”",
    userReply: "“有些铂金或铱金火花塞能用 6–10 万公里。请给我看本车型的手册周期和旧件电极有没有烧蚀，再确认是否需要更换。”",
    legalOrTechBasis: "核对火花塞型号、手册周期、旧件磨损及故障记录",
    lawCodes: [],
  },
  {
    cat: "ev",
    advisorClaim: "“新能源不做 480 元三电高压深度诊断，电池衰减不给终身质保！”",
    userReply: "“请把商业终身质保协议中要求这项深度诊断的条款给我看一下，再确认基础点检是否已含读码。没有依据的额外费用请取消。”",
    legalOrTechBasis: "区分法定三包与商业终身质保手册约定边界",
    lawCodes: [],
  },
];

interface PriceBenchmark {
  name: string;
  shop: string;
  fair: string;
  tag: string;
  verdict: Verdict;
  tip: string;
}
export const PRICE_BENCHMARKS: PriceBenchmark[] = [
  {
    name: "小保养（全合成机油+机滤+工时）", shop: "¥600–1,500", fair: "¥300–600",
    tag: "手册常规", verdict: "standard_keep",
    tip: "合资 4S 约 400–800 元、豪华 BBA 约 1,000–1,800 元属正常，出保后外店性价比高。",
  },
  {
    name: "空调滤芯（含更换工时）", shop: "¥150–400", fair: "¥25–50",
    tag: "可自购", verdict: "negotiate_or_diy",
    tip: "副驾手套箱徒手 3 分钟即可自换，4S 店工时+配件普遍溢价 4–8 倍。",
  },
  {
    name: "空气滤芯（含更换工时）", shop: "¥100–300", fair: "¥20–45",
    tag: "可自购", verdict: "negotiate_or_diy",
    tip: "机舱卡扣开盖即可自行替换，常规无需在 4S 付高额工时。",
  },
  {
    name: "发动机内部 / 进气道积碳清洗", shop: "¥500–1,500", fair: "¥0（免做）",
    tag: "建议删减", verdict: "suggest_cut",
    tip: "6 万公里内无怠速抖动或故障码无需清洗，强药水反有伤油封风险。",
  },
  {
    name: "空调蒸发箱臭氧杀菌除味", shop: "¥300–800", fair: "¥30（换滤芯）",
    tag: "建议删减", verdict: "suggest_cut",
    tip: "90% 异味仅需 30 元自换活性炭滤芯解决，店内杀菌喷雾治标不治本。",
  },
  {
    name: "制动液（刹车油）更换", shop: "¥400–800", fair: "¥200–450",
    tag: "需索证核实", verdict: "verify_evidence",
    tip: "核对保养手册周期，请技师用专业数字含水量检测仪复核。3% 仅为常见参考值，不能替代厂家更换标准。",
  },
  {
    name: "原厂铱金火花塞一套（4支）", shop: "¥900–1,600", fair: "¥350–680",
    tag: "需索证核实", verdict: "verify_evidence",
    tip: "铱金塞正常可用 6–10 万公里，微黑属正常，要求看旧件是否真烧蚀。",
  },
  {
    name: "新能源三电深度调试 / 底盘护甲", shop: "¥480–2,000", fair: "¥0（免做）",
    tag: "建议删减", verdict: "suggest_cut",
    tip: "基础点检已含常规读码，原厂已有防撞护板，警惕额外包覆影响电池散热。",
  },
];

type SampleRow = Stage1LineItem & Pick<AuditedItem,
  "matchedStandardId" | "verdict" | "fairPriceMin" | "fairPriceMax" | "plainReason" |
  "citationNote" | "isSafetyRelated" | "symptomReason" | "evWarrantyTip"
>;

const rows: Record<AuditSampleKey, SampleRow[]> = {
  corolla: [
    {
      id: "c1", seq: 1, rawName: "原厂 0W-20 全合成机油+机滤（含工时）",
      category: "package", quotedPrice: 480, pageIndex: 0,
      box2d: [323, 46, 396, 953], ocrConfidence: 0.98, boxConfidence: 0.97,
      matchedStandardId: "oil_filter_service", verdict: "standard_keep",
      fairPriceMin: 400, fairPriceMax: 600, isSafetyRelated: false,
      plainReason: "2万公里小保养核心必做项，报价处于合理区间。",
      citationNote: "依据：保养手册周期 · 市场基准库（合资 4S 常规 400–600 元）· 高置信（OCR 0.98）",
    },
    {
      id: "c2", seq: 2, rawName: "发动机内部深度清洗套餐",
      category: "package", quotedPrice: 520, pageIndex: 0,
      box2d: [421, 46, 494, 953], ocrConfidence: 0.97, boxConfidence: 0.96,
      matchedStandardId: "engine_internal_flush", verdict: "suggest_cut",
      fairPriceMin: 0, fairPriceMax: 0, isSafetyRelated: false,
      plainReason: "2万公里常规免做，非手册项且强清洗剂反有伤油封风险。",
      citationNote: "依据：国标 GB/T 18344 · 按需联网核价 [engine_internal_flush] · 中置信（无症状时常规免做）",
      symptomReason: "已触发安全熔断：存在抖动/故障灯时，请先索要故障码或内窥镜照片核实（合理价 150–300 元）。",
    },
    {
      id: "c3", seq: 3, rawName: "节气门及进气道雾化除碳",
      category: "labor", quotedPrice: 420, pageIndex: 0,
      box2d: [519, 46, 592, 953], ocrConfidence: 0.96, boxConfidence: 0.95,
      matchedStandardId: "throttle_clean", verdict: "suggest_cut",
      fairPriceMin: 0, fairPriceMax: 0, isSafetyRelated: false,
      plainReason: "怠速平稳、无加速无力时无需清洗，外店清洗仅 80–120 元。",
      citationNote: "依据：行业实证 · 市场基准库 [throttle_clean] · 高置信",
      symptomReason: "已触发安全熔断：请让技师展示节气门脏污实拍照片后再决定（合理工时 80–150 元）。",
    },
    {
      id: "c4", seq: 4, rawName: "三元催化免拆深度养护剂",
      category: "package", quotedPrice: 260, pageIndex: 0,
      box2d: [617, 46, 690, 953], ocrConfidence: 0.98, boxConfidence: 0.94,
      matchedStandardId: "catalytic_clean", verdict: "suggest_cut",
      fairPriceMin: 0, fairPriceMax: 0, isSafetyRelated: false,
      plainReason: "无排放故障灯报警无需添加剂，劣质药水易堵颗粒捕捉器。",
      citationNote: "依据：保养手册周期 · 基准库 [catalytic_clean] · 高置信",
    },
    {
      id: "c5", seq: 5, rawName: "空调管路臭氧杀菌 + 空调滤芯",
      category: "parts", quotedPrice: 180, pageIndex: 0,
      box2d: [715, 46, 788, 953], ocrConfidence: 0.95, boxConfidence: 0.96,
      matchedStandardId: "cabin_filter", verdict: "negotiate_or_diy",
      fairPriceMin: 25, fairPriceMax: 50, isSafetyRelated: false,
      plainReason: "90% 异味换滤芯即可解决，自购活性炭滤芯仅 25–50 元。",
      citationNote: "依据：市场基准库（电商/途虎公开价）· 高置信",
    },
  ],
  bmw: [
    {
      id: "b1", seq: 1, rawName: "原厂 0W-30 机油+机滤+工时",
      category: "package", quotedPrice: 1280, pageIndex: 0,
      box2d: [323, 46, 396, 953], ocrConfidence: 0.98, boxConfidence: 0.97,
      matchedStandardId: "oil_filter_service", verdict: "standard_keep",
      fairPriceMin: 1000, fairPriceMax: 1500, isSafetyRelated: false,
      plainReason: "豪华品牌 4S 常规小保养合理区间，建议保留。",
      citationNote: "依据：保养手册 · 豪华档基准库（1,000–1,500 元）· 高置信",
    },
    {
      id: "b2", seq: 2, rawName: "制动液（刹车油）更换含工时",
      category: "package", quotedPrice: 680, pageIndex: 0,
      box2d: [421, 46, 494, 953], ocrConfidence: 0.97, boxConfidence: 0.96,
      matchedStandardId: "brake_fluid", verdict: "verify_evidence",
      fairPriceMin: 260, fairPriceMax: 480, isSafetyRelated: true,
      plainReason: "核对保养手册周期，用专业数字含水量检测仪复核。3% 仅作参考，以厂家标准为准（专修 260–480 元）。",
      citationNote: "依据：安全件强制熔断 · 3% 仅作参考，须按车型手册和专业检测结果判断 · 价格高置信",
    },
    {
      id: "b3", seq: 3, rawName: "原厂铱金火花塞一套（4支）",
      category: "parts", quotedPrice: 1460, pageIndex: 0,
      box2d: [519, 46, 592, 953], ocrConfidence: 0.96, boxConfidence: 0.95,
      matchedStandardId: "spark_plug", verdict: "verify_evidence",
      fairPriceMin: 400, fairPriceMax: 680, isSafetyRelated: true,
      plainReason: "铱金塞寿命 6–10 万公里，电极微黑正常，要求看旧件是否真烧蚀。",
      citationNote: "依据：按需联网核价（博世/NGK 专修 400–680 元）· 中置信（工时浮动 ±15%）",
    },
    {
      id: "b4", seq: 4, rawName: "原厂空调滤 + 空气滤芯含工时",
      category: "package", quotedPrice: 780, pageIndex: 1,
      box2d: [215, 46, 288, 953], ocrConfidence: 0.98, boxConfidence: 0.94,
      matchedStandardId: "dual_filter", verdict: "negotiate_or_diy",
      fairPriceMin: 140, fairPriceMax: 240, isSafetyRelated: false,
      plainReason: "4S 溢价超 3 倍，网购曼牌/马勒同规格双滤仅 140–240 元。",
      citationNote: "依据：按需联网核价（曼牌/马勒同规格双滤 140–240 元）· 中置信（自购价不含工时）",
    },
    {
      id: "b5", seq: 5, rawName: "原厂快乐跑(2瓶)+润滑保护剂",
      category: "parts", quotedPrice: 480, pageIndex: 1,
      box2d: [325, 46, 398, 953], ocrConfidence: 0.95, boxConfidence: 0.96,
      matchedStandardId: "fuel_additive", verdict: "suggest_cut",
      fairPriceMin: 60, fairPriceMax: 120, isSafetyRelated: false,
      plainReason: "店内售价为电商巴斯夫原液 4 倍，润滑保护剂非手册项。",
      citationNote: "依据：市场基准库 · 高置信",
    },
  ],
  byd: [
    {
      id: "e1", seq: 1, rawName: "新能源常规安全点检工时",
      category: "labor", quotedPrice: 180, pageIndex: 0,
      box2d: [323, 46, 396, 953], ocrConfidence: 0.98, boxConfidence: 0.97,
      matchedStandardId: "ev_inspection", verdict: "standard_keep",
      fairPriceMin: 120, fairPriceMax: 240, isSafetyRelated: false,
      plainReason: "基础点检合理，强烈建议保留以确保商业「三电终身质保」无争议。",
      citationNote: "依据：保养手册 · 提醒区分法定三包与商业终身质保回店协议 · 高置信",
      evWarrantyTip: "法定三包与商业三电终身质保分开核对。确认协议的回店要求、保养周期和必做清单，留存凭证。",
    },
    {
      id: "e2", seq: 2, rawName: "三电高压深度诊断 + 车机调试",
      category: "labor", quotedPrice: 480, pageIndex: 0,
      box2d: [437, 46, 510, 953], ocrConfidence: 0.97, boxConfidence: 0.96,
      matchedStandardId: "ev_deep_diagnostic", verdict: "suggest_cut",
      fairPriceMin: 0, fairPriceMax: 0, isSafetyRelated: false,
      plainReason: "基础点检已含读码与常规检测，属巧立名目高额工时。",
      citationNote: "依据：新能源规则库 · 高置信",
      evWarrantyTip: "法定三包与商业三电终身质保分开核对。确认协议的回店要求、保养周期和必做清单，留存凭证。",
    },
    {
      id: "e3", seq: 3, rawName: "空调蒸发箱可视化深度除味",
      category: "labor", quotedPrice: 420, pageIndex: 0,
      box2d: [551, 46, 624, 953], ocrConfidence: 0.96, boxConfidence: 0.95,
      matchedStandardId: "ac_deodorize", verdict: "suggest_cut",
      fairPriceMin: 30, fairPriceMax: 50, isSafetyRelated: false,
      plainReason: "无霉味无需深度除味，自行 35 元换 HEPA 空调滤芯即可。",
      citationNote: "依据：市场基准库 · 高置信",
    },
    {
      id: "e4", seq: 4, rawName: "提前更换电池/电机专用冷却液",
      category: "package", quotedPrice: 340, pageIndex: 0,
      box2d: [665, 46, 738, 953], ocrConfidence: 0.98, boxConfidence: 0.94,
      matchedStandardId: "coolant", verdict: "verify_evidence",
      fairPriceMin: 200, fairPriceMax: 350, isSafetyRelated: true,
      plainReason: "主流纯电周期多为 4 年/8 万公里，请核对随车手册再定。",
      citationNote: "依据：手册周期核验 · 中置信（各品牌周期 2–4 年有差异）",
    },
  ],
};

const rebuttals: Record<AuditSampleKey, Rebuttal[]> = {
  corolla: [
    {
      advisorClaim: "“2万公里不洗油路积碳，直喷车会拉缸！”",
      userReply: "“麻烦翻下《保养手册》哪页强制规定 2 万公里洗油路？或者拿出内窥镜照片，没实测证据只换机油机滤。”",
      legalOrTechBasis: "国标 GB/T 18344 · 结合随车《保养手册》及实车检测核实清洗必要性",
    },
    {
      advisorClaim: "“不做店里养护套餐，后面出问题算脱保！”",
      userReply: "“《家用汽车产品修理更换退货责任规定》第三十二条明确禁止限制自主保养。如果您坚持不做附加项就脱保，请出具盖章书面说明。”",
      legalOrTechBasis: "《家用汽车产品修理更换退货责任规定》第三十二条、《机动车维修管理规定》第五条",
    },
  ],
  bmw: [
    {
      advisorClaim: "变红检测笔：“刹车油含水量超标，不换刹不住！”",
      userReply: "“请给我看这款车保养手册的更换周期，再用专业数字含水量检测仪当面测一下。请按厂家标准说明是否需要换。”",
      legalOrTechBasis: "制动液属安全项。含水量 3% 仅为常见参考值，不能替代厂家更换标准，也不能只看检测笔颜色。",
    },
    {
      advisorClaim: "“宝马 4 万公里火花塞发黑必须全换！”",
      userReply: "“铱金火花塞正常能跑 6 万公里以上，无烧蚀抖动不急着提前报废。”",
      legalOrTechBasis: "铱金火花塞寿命规律 · 三包因果原则",
    },
  ],
  byd: [
    {
      advisorClaim: "“不做 480 元三电深度诊断，电池不给终身质保！”",
      userReply: "“我按随车《保养手册》做 180 元常规点检，请标明协议中要求 480 元加项的条款，没有依据就取消。”",
      legalOrTechBasis: "商业终身质保回店和保养要求以具体协议为准",
    },
  ],
};

const shortTags: Record<Verdict, string> = {
  suggest_cut: "建议删减",
  negotiate_or_diy: "可自购",
  verify_evidence: "需索证核实",
  standard_keep: "手册常规",
};

// Route on the matched service price before the audit decides whether to skip it.
const standards = new Map(benchmarks.items.map(item => [item.standardId, item]));

function routeSearch(lines: Pick<SampleRow, "id" | "matchedStandardId" | "quotedPrice">[], tier: VehicleTier) {
  const reasons = new Map<string, string>();
  let kbHits = 0;
  for (const { id, matchedStandardId, quotedPrice } of lines) {
    const matched = matchedStandardId && standards.get(matchedStandardId);
    if (!matched) {
      reasons.set(id, `${id} 未命中基准库`);
      continue;
    }
    kbHits++;
    const { fairMax } = matched.priceRanges[tier];
    if (quotedPrice > 500 && quotedPrice > fairMax * 1.5) {
      reasons.set(id, `${id} 报价 ${quotedPrice} 元超过 500 元且高于基准上限 ${fairMax} 元的 1.5 倍`);
    }
  }
  return { reasons, kbHits };
}

function auditRow(row: SampleRow, searched: boolean): AuditedItem {
  const { id, seq, rawName, quotedPrice, verdict, matchedStandardId, fairPriceMin, fairPriceMax,
    plainReason, citationNote, isSafetyRelated, symptomReason, evWarrantyTip } = row;
  return {
    itemId: id, seq, rawName, quotedPrice, matchedStandardId, verdict,
    defaultCheckedToCut: verdict === "suggest_cut" || verdict === "negotiate_or_diy",
    safetyGuardTriggered: standards.get(matchedStandardId ?? "")?.isSafetyCritical ?? false,
    isSafetyRelated, shortTag: shortTags[verdict], plainReason,
    ...(symptomReason && { symptomReason }),
    ...(evWarrantyTip && { evWarrantyTip }),
    fairPriceMin, fairPriceMax,
    evidenceSource: searched ? "live_search" : id === "e4" ? "regulation_manual" : "benchmark_kb",
    confidence: searched || id === "e4" ? "medium" : "high",
    confidenceReason: searched ? "单次联网核价，实际工时和服务范围需向门店核实"
      : id === "e4" ? "各品牌冷却液周期相差较大，需查手册"
      : `OCR ${row.ocrConfidence}，命中基准库，里程、车龄和车系齐全`,
    citationNote,
    lawCodes: id === "c2" ? ["GB/T 18344"] : [],
  };
}

const models = { stage1Model: "gemini-2.5-flash", stage2Model: "deepseek-v3" };
const guardrailChecks = { piiScrubbed: true, safetyCircuitPassed: true };
const metrics = {
  corolla: { stage1LatencyMs: 1380, stage2LatencyMs: 2140, inputTokens: 3420, outputTokens: 1680, estimatedCostRmb: 0.036 },
  bmw: { stage1LatencyMs: 1520, stage2LatencyMs: 2410, inputTokens: 3890, outputTokens: 1920, estimatedCostRmb: 0.058 },
  byd: { stage1LatencyMs: 1290, stage2LatencyMs: 1980, inputTokens: 3180, outputTokens: 1640, estimatedCostRmb: 0.034 },
};

// Replay timings are offsets from start, including the simulated search in stage 2.
function sampleTrace(
  key: AuditSampleKey, items: AuditedItem[], sumCheck: Stage2Output["sumCheck"],
  telemetry: Stage2Output["telemetry"], searchReasons: ReadonlyMap<string, string>,
): AgentTrace {
  const { stage1LatencyMs: t, stage2LatencyMs, liveSearchCalls, kbHits } = telemetry;
  const end = t + stage2LatencyMs;
  const itemIds = [...searchReasons.keys()];
  const searched = liveSearchCalls > 0;
  const searchMs = liveSearchCalls * 320;
  const reason = [...searchReasons.values()].join("。");
  const guarded = items.filter(i => i.safetyGuardTriggered).map(i => i.itemId);
  return {
    ...versions, ...models, ...guardrailChecks,
    stage2PromptContextRedacted: true, retries: 0, liveSearchTriggered: searched,
    ...(searched && { liveSearchReason: reason }),
    events: [
      { step: "stage1_vision", timestampMs: 0, durationMs: t, status: "ok", detail: { pageCount: SAMPLE_META[key].pages, lineCount: items.length } },
      { step: "non_quote_short_circuit", timestampMs: t, status: "skipped", detail: { isValidAutoQuote: true } },
      { step: "pii_scrub", timestampMs: t, durationMs: 3, status: "ok", detail: { privacyBoxCount: 3, stage2PromptContextRedacted: true } },
      { step: "alias_match", timestampMs: t + 3, durationMs: 4, status: "ok", detail: { standardIds: items.map(i => i.matchedStandardId) } },
      { step: "kb_lookup", timestampMs: t + 7, durationMs: 2, status: "ok", detail: { kbHits } },
      { step: "search_router", timestampMs: t + 9, status: searched ? "triggered" : "skipped", detail: { itemIds } },
      { step: "live_search", timestampMs: t + 9, durationMs: searchMs, status: searched ? "ok" : "skipped", detail: { itemIds, liveSearchCalls } },
      { step: "stage2_audit", timestampMs: t + 9 + searchMs, durationMs: stage2LatencyMs - 15 - searchMs, status: "ok", detail: { itemCount: items.length } },
      { step: "safety_guardrail", timestampMs: end - 6, durationMs: 3, status: guarded.length ? "triggered" : "ok", detail: { itemIds: guarded } },
      { step: "confidence_calc", timestampMs: end - 3, durationMs: 2, status: "ok", detail: { levels: items.map(i => i.confidence) } },
      { step: "sum_check", timestampMs: end - 1, durationMs: 1, status: "ok", detail: sumCheck },
    ],
  };
}

function makeSample(key: AuditSampleKey): FinalAuditResult {
  const meta = SAMPLE_META[key];
  const { mileageKm, vehicleAgeYears, vehicleModelHint } = meta.vehicleContext;
  const stage1 = Stage1OutputSchema.parse({
    isValidAutoQuote: true,
    detectedMeta: {
      mileageKm, vehicleAgeYears, vehicleModelHint, dealerName: meta.dealer, docNo: meta.docNo,
      docDate: meta.date, pageCount: meta.pages, totalQuotedOnSheet: meta.printedTotal,
    },
    privacyBoxes: [
      { type: "plate", pageIndex: 0, box2d: [152, 154, 201, 399] },
      { type: "name", pageIndex: 0, box2d: [215, 154, 265, 327] },
      { type: "phone", pageIndex: 0, box2d: [215, 618, 265, 949] },
    ],
    lineItems: rows[key],
  });
  const { reasons, kbHits } = routeSearch(rows[key], meta.vehicleContext.vehicleTier);
  const auditedItems = rows[key].map(row => auditRow(row, reasons.has(row.id)));
  const telemetry = {
    ...models, ...metrics[key], guardrailChecks,
    kbHits, liveSearchCalls: reasons.size,
  };
  const extractedTotal = stage1.lineItems.reduce((sum, item) => sum + item.quotedPrice, 0);
  const sumCheck = { extractedTotal, printedTotal: meta.printedTotal, sumMismatch: extractedTotal !== meta.printedTotal };
  const checked = auditedItems.filter(i => i.defaultCheckedToCut);
  const savings = (price: "fairPriceMin" | "fairPriceMax") => Math.max(0, checked.reduce(
    (sum, i) => sum + i.quotedPrice - (i.verdict === "negotiate_or_diy" ? i[price] : 0), 0,
  ));
  const cut = checked.map(i => `「${i.rawName.split("（")[0]}」`).join("、");
  const keep = auditedItems.filter(i => i.verdict === "standard_keep").map(i => i.rawName).join("、");
  const verify = auditedItems.filter(i => i.verdict === "verify_evidence").map(i => i.rawName).join("、");
  const evidence = verify ? `${verify}请先给我看手册要求和检测结果，确认后再做。` : "";
  const stage2 = Stage2OutputSchema.parse({
    ...versions, maintenanceStage: meta.maintenanceStage,
    summary: {
      totalQuoted: extractedTotal, estimatedSavingsMin: savings("fairPriceMax"),
      estimatedSavingsMax: savings("fairPriceMin"), overallRiskLevel: key === "bmw" ? "medium" : "high",
    },
    auditedItems, sumCheck,
    negotiationScripts: {
      gentle: `师傅您好，今天先做${keep}。${cut}这次先不做了，麻烦帮我划掉，谢谢！${evidence}`,
      insider: `请按手册保留${keep}，去掉${cut}，${checked.some(i => i.verdict === "negotiate_or_diy") ? "滤芯我自己买同规格的，" : ""}麻烦重打确认单。${evidence}`,
      firmLegal: `我只授权${keep}，请取消${cut}。${evidence}如有质保争议，请按《家用汽车产品修理更换退货责任规定》第三十二条和《机动车维修管理规定》第五条说明依据，商业质保请出示协议。`,
    },
    rebuttalCards: rebuttals[key],
    telemetry,
    trace: sampleTrace(key, auditedItems, sumCheck, telemetry, reasons),
  });
  return FinalAuditResultSchema.parse({ ...versions, isSampleFallback: true, sampleKey: key, stage1, stage2 });
}

export const SAMPLES: Record<AuditSampleKey, FinalAuditResult> = {
  corolla: makeSample("corolla"),
  bmw: makeSample("bmw"),
  byd: makeSample("byd"),
};
