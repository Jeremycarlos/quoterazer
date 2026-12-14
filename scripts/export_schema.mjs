import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod/v4";
import {
  SCHEMA_VERSION, SAFETY_CRITICAL_STANDARD_IDS, SAFETY_CRITICAL_RAW_PATTERN,
  diagnosticNotesAffectItem, isSafetyCriticalRawName,
  AgentTraceSchema, AuditedItemSchema, AuditRequestSchema,
  AuditSampleKeySchema, AuditStreamEventSchema, Box2DSchema, FinalAuditResultSchema,
  Stage1OutputSchema, Stage2OutputSchema, VehicleTierSchema, VerdictSchema,
} from "../src/types/audit.ts";
import { PROMPT_VERSION as visionVersion } from "../src/prompts/stage1.ts";
import { buildStage2UserPrompt, PROMPT_VERSION } from "../src/prompts/stage2.ts";

const target = new URL("../docs/audit.schema.json", import.meta.url);

const invariants = {
  validator: "After structural validation, call semanticValidator(value, definition) from scripts/export_schema.mjs. The default definition is FinalAuditResult. Require a true result.",
  Box2D: "Every privacyBoxes[].box2d and lineItems[].box2d must have ymin < ymax and xmin < xmax.",
  SafetyText: "For safety matching, semanticValidator checks original and NFKC-normalized text, including OCR-spaced OBD-II codes. Explicit P, C, B or U codes with a digit from 0 to 3 and three hexadecimal digits require a guard in rawName. Preserve original values for display and exact Stage 1 correspondence.",
  DiagnosticNotes: "Match clauses separately across punctuation, newlines and contrast words such as 但 and 然而. Retain inability to operate normally, abnormal findings and comparisons with normal limits. P0Axx and P0Bxx affect high-voltage diagnostics. P0300–P0309 affect ignition items. Accessory motors do not imply EV drive faults. A wheel position alone does not establish tire damage. Engine braking alone does not indicate an engine or brake fault.",
  Stage1Output: "lineItems[].id must be unique across all pages. lineItems[index].seq must equal index + 1 in reading order without restarting on a new page.",
  AuditedItem: `Prices must satisfy 0 <= fairPriceMin <= fairPriceMax. defaultCheckedToCut must be true exactly for suggest_cut and negotiate_or_diy. A matchedStandardId in [${SAFETY_CRITICAL_STANDARD_IDS.join(", ")}], a rawName matching the safety pattern in AuditedItem.allOf (even without a standard ID), or an active safety guard requires safetyGuardTriggered = true, verdict = verify_evidence and defaultCheckedToCut = false.`,
  FinalAuditResult: "stage1.isValidAutoQuote must be true. stage2.auditedItems and stage1.lineItems must correspond one-to-one by itemId = id, with identical seq, rawName and quotedPrice. Order is immaterial. If stage1.detectedMeta.hasFaultOrSafetyAlert is true, at least one item must be guarded. Regardless of that flag, every item matched by diagnosticNotesAffectItem(stage1.detectedMeta.diagnosticNotes, item) must be guarded. Guarded means safetyGuardTriggered = true, verdict = verify_evidence and defaultCheckedToCut = false.",
  AuditStreamEvent: "stage1 and complete require a valid quote. For short_circuit, stage1 is optional and its isValidAutoQuote must be false if present.",
};

function isGuarded(item) {
  return item.safetyGuardTriggered === true && item.verdict === "verify_evidence" && item.defaultCheckedToCut === false;
}

// Independent of Zod. The caller first validates the structure against the named
// definition, then applies the same semantic checks to nested objects and SSE payloads.
export function semanticValidator(value, definition = "FinalAuditResult") {
  switch (definition) {
    case "Box2D":
      return value[0] < value[2] && value[1] < value[3];
    case "Stage1Output":
      return new Set(value.lineItems.map(line => line.id)).size === value.lineItems.length &&
        value.lineItems.every((line, index) => line.seq === index + 1) &&
        [...value.privacyBoxes, ...value.lineItems].every(row => semanticValidator(row.box2d, "Box2D"));
    case "AuditedItem": {
      const checked = value.verdict === "suggest_cut" || value.verdict === "negotiate_or_diy";
      const requiresGuard = SAFETY_CRITICAL_STANDARD_IDS.includes(value.matchedStandardId) ||
        isSafetyCriticalRawName(value.rawName) || value.safetyGuardTriggered;
      return value.fairPriceMin >= 0 && value.fairPriceMin <= value.fairPriceMax &&
        value.defaultCheckedToCut === checked &&
        (!requiresGuard || isGuarded(value));
    }
    case "Stage2Output":
      return value.auditedItems.every(item => semanticValidator(item, "AuditedItem"));
    case "FinalAuditResult": {
      const { stage1, stage2 } = value;
      if (stage1.isValidAutoQuote !== true) return false;
      if (!semanticValidator(stage1, "Stage1Output") || !semanticValidator(stage2, "Stage2Output")) return false;
      const { hasFaultOrSafetyAlert, diagnosticNotes } = stage1.detectedMeta;
      if (hasFaultOrSafetyAlert && !stage2.auditedItems.some(isGuarded)) return false;
      if (stage2.auditedItems.some(item => !isGuarded(item) && diagnosticNotesAffectItem(diagnosticNotes, item))) {
        return false;
      }
      const audits = new Map(stage2.auditedItems.map(item => [item.itemId, item]));
      return audits.size === stage2.auditedItems.length && audits.size === stage1.lineItems.length &&
        stage1.lineItems.every(line => {
          const item = audits.get(line.id);
          return item?.seq === line.seq && item.rawName === line.rawName && item.quotedPrice === line.quotedPrice;
        });
    }
    case "AuditStreamEvent":
      if (value.type === "complete") return semanticValidator(value.result);
      if (value.type !== "stage1" && value.type !== "short_circuit") return true;
      if (!value.stage1) return value.type === "short_circuit";
      return value.stage1.isValidAutoQuote === (value.type === "stage1") &&
        semanticValidator(value.stage1, "Stage1Output");
    case "AuditRequest":
    case "AgentTrace":
      return true; // All constraints on these definitions are structural.
    default:
      throw new Error(`Unknown audit definition: ${definition}`);
  }
}

// Exactly N images containing each of the N indices implies a permutation.
// The other branch permits only images without a pageIndex property.
function imageNumbering(count) {
  return {
    minItems: count,
    maxItems: count,
    oneOf: [
      { items: { not: { required: ["pageIndex"] } } },
      {
        allOf: Array.from({ length: count }, (_, index) => ({
          contains: { required: ["pageIndex"], properties: { pageIndex: { const: index } } },
        })),
      },
    ],
  };
}

function generateSchema() {
  const registry = z.registry();
  registry.add(Stage1OutputSchema, { id: "Stage1Output" });
  registry.add(Stage2OutputSchema, { id: "Stage2Output" });
  registry.add(FinalAuditResultSchema, { id: "FinalAuditResult" });
  registry.add(AgentTraceSchema, { id: "AgentTrace" });
  registry.add(AuditStreamEventSchema, { id: "AuditStreamEvent" });
  registry.add(AuditedItemSchema, { id: "AuditedItem" });

  const { schemas } = z.toJSONSchema(registry, {
    uri: id => `#/$defs/${id}`,
    override({ zodSchema, jsonSchema }) {
      if (zodSchema === Box2DSchema) {
        // Draft-07 ignores prefixItems and validates every coordinate with items.
        jsonSchema.items = { type: "number", minimum: 0, maximum: 1000 };
        jsonSchema.minItems = jsonSchema.maxItems = jsonSchema.prefixItems.length;
        jsonSchema.description = "[ymin, xmin, ymax, xmax] with ymin < ymax and xmin < xmax";
      }
    },
  });
  // Requests arrive before Zod fills pageIndex and hasAbnormalSymptom.
  schemas.AuditRequest = z.toJSONSchema(AuditRequestSchema, { io: "input" });
  const images = schemas.AuditRequest.properties.images;
  images.description = "Omit all pageIndex values to use array order, or provide a permutation of 0..length-1.";
  images.oneOf = [1, 2, 3].map(imageNumbering);

  const guardedItem = {
    properties: {
      safetyGuardTriggered: { const: true },
      verdict: { const: "verify_evidence" },
      defaultCheckedToCut: { const: false },
    },
  };
  schemas.AuditedItem.allOf = [
    {
      if: {
        anyOf: [
          { properties: { safetyGuardTriggered: { const: true } } },
          { properties: { rawName: { pattern: SAFETY_CRITICAL_RAW_PATTERN.source } } },
          { required: ["matchedStandardId"], properties: { matchedStandardId: { enum: SAFETY_CRITICAL_STANDARD_IDS } } },
        ],
      },
      then: guardedItem,
    },
    {
      if: { properties: { verdict: { enum: ["suggest_cut", "negotiate_or_diy"] } } },
      then: { properties: { defaultCheckedToCut: { const: true } } },
      else: { properties: { defaultCheckedToCut: { const: false } } },
    },
  ];
  schemas.AuditedItem.properties.fairPriceMax.description =
    "Must be at least fairPriceMin. The companion semanticValidator checks this comparison.";
  schemas.Stage1Output.properties.lineItems.items.properties.seq.description =
    "One-based position in the full lineItems array across all pages. Enforced by semanticValidator.";
  schemas.Stage1Output.properties.detectedMeta.properties.diagnosticNotes.description =
    "PII-free diagnostic warnings and measurements printed outside the charge rows.";

  // Wrap the reference so Draft-07 validators also apply the classification.
  const classifiedStage1 = valid => ({
    allOf: [
      { $ref: "#/$defs/Stage1Output" },
      { properties: { isValidAutoQuote: { const: valid } } },
    ],
  });
  schemas.FinalAuditResult.properties.stage1 = classifiedStage1(true);
  // JSON Schema can require a guard for an alert. The companion additionally
  // links the diagnostic text to each affected item, even without the flag.
  const activeAlert = {
    required: ["hasFaultOrSafetyAlert"],
    properties: { hasFaultOrSafetyAlert: { const: true } },
  };
  schemas.FinalAuditResult.if = {
    properties: { stage1: { properties: { detectedMeta: activeAlert } } },
  };
  schemas.FinalAuditResult.then = {
    properties: { stage2: { properties: { auditedItems: { contains: guardedItem } } } },
  };
  for (const branch of schemas.AuditStreamEvent.anyOf) {
    const type = branch.properties.type.const;
    if (type === "stage1" || type === "short_circuit") {
      branch.properties.stage1 = classifiedStage1(type === "stage1");
    }
  }

  // Mirror Stage1Output.superRefine. The default three-page cap is already
  // present on both pageIndex fields, so only shorter documents need a rule.
  schemas.Stage1Output.allOf = [1, 2].map(count => {
    const bounds = { items: { properties: { pageIndex: { maximum: count - 1 } } } };
    return {
      if: { properties: { detectedMeta: { required: ["pageCount"], properties: { pageCount: { const: count } } } } },
      then: { properties: { privacyBoxes: bounds, lineItems: bounds } },
    };
  });
  const $schema = schemas.FinalAuditResult.$schema;
  for (const definition of Object.values(schemas)) {
    delete definition.$schema;
    delete definition.$id; // Definitions share the document's base URI.
  }
  return {
    $schema, version: SCHEMA_VERSION, $ref: "#/$defs/FinalAuditResult",
    "x-semantic-invariants": invariants, $defs: schemas,
  };
}

function readData(name) {
  return JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), "utf8"));
}

function checkGeometry(defs, validator) {
  for (const box of [[700, 100, 200, 100], [700, 0, 200, 50], [0, 50, 200, 10],
    [0, 0, 0, 50], [0, 50, 200, 50]]) {
    assert(!Box2DSchema.safeParse(box).success, `accepted invalid box ${box}`);
  }
  function checkBoth(schema, definition, input, valid) {
    const result = schema.safeParse(input);
    assert.equal(result.success, valid, JSON.stringify(input));
    if (valid) validator.validate(definition, input);
    else assert.throws(() => validator.validate(definition, input), validator.ValidationError);
    return result.data;
  }

  function checkRequest(indices, valid) {
    const input = {
      images: indices.map(pageIndex => pageIndex === undefined ? { dataUrl: "img" } : { dataUrl: "img", pageIndex }),
      vehicleContext: { mileageKm: 0, vehicleAgeYears: 0, vehicleTier: "mainstream_ice" },
    };
    const parsed = checkBoth(AuditRequestSchema, defs.AuditRequest, input, valid);
    if (valid) {
      assert.deepEqual(parsed.images.map(image => image.pageIndex), indices.map((index, i) => index ?? i));
    }
  }
  for (const indices of [[undefined], [undefined, undefined], [undefined, undefined, undefined],
    [0], [0, 1], [1, 0], [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    checkRequest(indices, true);
  }
  for (const indices of [[], [0, 0], [undefined, 1], [0, undefined], [1], [0, 2], [0, 1, 3],
    [1, 0, 1], [0, 1, undefined], [0, 1, 2, 3]]) {
    checkRequest(indices, false);
  }

  const box2d = [0, 0, 10, 10];
  const entries = {
    privacyBoxes: { type: "plate", box2d },
    lineItems: { id: "L1", seq: 1, rawName: "机油", category: "parts", quotedPrice: 100,
      ocrConfidence: 1, boxConfidence: 1, box2d },
  };
  for (const [field, entry] of Object.entries(entries)) {
    // Validate the enclosing object because schema-utils treats a root array as
    // a list of configurations to validate separately.
    for (const [coordinates, valid] of [
      [[0, 0, 1000, 1000], true], [[1, 2, 3, 4000], false], [["a", 3, 4, 7], false],
      [[-1, 0, 10, 10], false], [[1, 2, 3], false], [[1, 2, 3, 4, 5], false],
    ]) {
      assert.equal(Box2DSchema.safeParse(coordinates).success, valid);
      checkBoth(Stage1OutputSchema, defs.Stage1Output, {
        isValidAutoQuote: true, detectedMeta: { pageCount: 1 }, privacyBoxes: [], lineItems: [],
        [field]: [{ ...entry, pageIndex: 0, box2d: coordinates }],
      }, valid);
    }
    for (const [pageCount, pageIndex, valid] of [
      [1, 0, true], [2, 1, true], [3, 2, true], [undefined, 2, true],
      [0, 0, false], [1.5, 0, false], [4, 0, false], [1, 1, false], [2, 2, false],
      [2, 700, false], [2, undefined, false], [undefined, 3, false], [undefined, undefined, false],
    ]) {
      const input = {
        isValidAutoQuote: true, detectedMeta: pageCount === undefined ? {} : { pageCount },
        privacyBoxes: [], lineItems: [],
        [field]: [pageIndex === undefined ? entry : { ...entry, pageIndex }],
      };
      checkBoth(Stage1OutputSchema, defs.Stage1Output, input, valid);
    }
  }

  for (const pageIndex of [0, 1]) {
    const duplicate = Stage1OutputSchema.safeParse({
      isValidAutoQuote: true, detectedMeta: { pageCount: 2 }, privacyBoxes: [],
      lineItems: [{ ...entries.lineItems, pageIndex: 0 }, { ...entries.lineItems, seq: 2, pageIndex }],
    });
    assert.equal(duplicate.success, false);
    assert.deepEqual(duplicate.error.issues.map(({ code, path }) => ({ code, path })), [
      { code: "custom", path: ["lineItems", 1, "id"] },
    ]);
  }
}

function checkPromptPrivacy(input) {
  const line = input.lineItems[0];
  const withName = rawName => ({ ...input, lineItems: [{ ...line, rawName }] });
  const withSnippet = snippet => ({ ...input, liveSearchSnippets: [{ itemId: line.id, snippet }] });
  const withHint = vehicleModelHint => ({ ...input, vehicleContext: { ...input.vehicleContext, vehicleModelHint } });
  const withNote = note => ({ ...input, diagnosticContext: { diagnosticNotes: ["ABS 报警", note] } });
  const withMetaNote = note => ({
    ...input, detectedMeta: { ...input.detectedMeta, diagnosticNotes: ["ABS 报警", note] },
  });
  const fields = [withName, withSnippet, withHint, withNote, withMetaNote];
  // Exercise the full BMW Stage 1 handoff, including unrelated receipt metadata.
  const alert = { hasFaultOrSafetyAlert: true, diagnosticNotes: ["ABS故障码 C0031"] };
  const detectedMeta = { ...input.detectedMeta, ...alert, plate: input.plate };
  const handoff = buildStage2UserPrompt({ ...input, detectedMeta });
  assert.deepEqual(JSON.parse(handoff.slice(handoff.indexOf("{"))).diagnosticContext, alert);
  for (const field of ["detectedMeta", "dealerName", "docNo", "plate", detectedMeta.dealerName, detectedMeta.docNo, input.plate]) {
    assert(!handoff.includes(field), "receipt metadata leaked into Stage 2");
  }
  const extra = { hasFaultOrSafetyAlert: false, diagnosticNotes: ["ABS故障码 C0031", "制动液含水量异常"] };
  for (const sources of [{ detectedMeta, diagnosticContext: extra }, { detectedMeta: extra, diagnosticContext: alert }]) {
    const merged = buildStage2UserPrompt({ ...input, ...sources });
    assert.deepEqual(JSON.parse(merged.slice(merged.indexOf("{"))).diagnosticContext,
      { hasFaultOrSafetyAlert: true, diagnosticNotes: extra.diagnosticNotes });
  }
  assert.throws(() => buildStage2UserPrompt({ ...withMetaNote(input.plate), diagnosticContext: alert }), /脱敏/);
  assert.throws(() => buildStage2UserPrompt({ ...withNote(input.phone), detectedMeta }), /脱敏/);
  const notes = ["故障码 C1234", "前刹车片剩余厚度 2 mm", "制动液含水量 4.2% 报警"];
  for (const context of [
    { hasFaultOrSafetyAlert: true, diagnosticNotes: notes },
    { hasFaultOrSafetyAlert: true }, { diagnosticNotes: notes },
    { hasFaultOrSafetyAlert: false, diagnosticNotes: notes },
  ]) {
    const { detectedMeta } = Stage1OutputSchema.parse({
      ...input, detectedMeta: { ...input.detectedMeta, ...context },
    });
    const prompt = buildStage2UserPrompt({ ...input, diagnosticContext: detectedMeta });
    const payload = JSON.parse(prompt.slice(prompt.indexOf("{")));
    assert.deepEqual(payload.diagnosticContext, context);
  }
  for (const makeInput of [withName, withSnippet]) {
    assert(buildStage2UserPrompt(makeInput("宝马 空滤 13717590597")).includes("宝马 空滤 13717590597"));
  }
  for (const text of ["配件条形码 6913800138006", "车主自带机油", "车主自备配件", "车主要求检查刹车",
    "零件号：010-88888888", "车主：刹车失灵", "客户：制动系统故障", "客户: 高压绝缘异常", "客户：车门异响",
    "车主：水温过高", "客户：启动时异响", "客户：油温过高", "车主：胎温偏高", "客户：温度异常",
    "零件号：01088888888", "配件号：021 55556666",
    "客户发现刹车异响", "车主 / 自带机油", "驾驶员气囊更换",
    "车主手册", "根据车主手册，建议每年保养", "请参照《车主手册》", "车主手册: 制动液更换周期",
    "车主：行车时异响", "客户：车子抖动", "车主：驻车制动失效", "客户：失效报警", "客户：失灵",
    "车主之家", "车主论坛", "车主社区", "车主网", "车主平台", "车主车友会", "车主俱乐部",
    "客户：变速器漏油", "客户：无法挂挡", "车主：右转时异响", "车主：左转异响",
    "客户：挂挡困难", "客户：挂档困难", "客户：换挡顿挫", "客户：换档顿挫",
    "客户：不能启动", "车主：难以点火", "客户：容易熄火", "车主：突然熄火",
    "客户：偶尔异响", "客户：一直抖动", "车主：每次转弯都响",
    "客户服务", "车主权益", "客户须知", "车主指南", "客户协议", "客户条款", "车主说明书",
    "驾驶员侧雨刮片", "驾驶员侧车窗升降开关", "更换驾驶员侧安全带", "客户 自备配件", "机油(车主 自带)",
    "驾驶人侧雨刮片", "驾驶人侧车窗升降开关", "驾驶人安全气囊", "驾驶人腰部支撑",
    "驾驶人-座椅", "车主-自带机油", "客户-提供配件", "驾驶人-方向盘抖动",
    "更换驾驶员安全气囊", "驾驶员安全气囊", "驾驶员腰部支撑", "驾驶员膝部气囊",
    "驾驶员席脚垫", "驾驶员座扶手", "驾驶员门", "驾驶员窗", "驾驶员气囊", "驾驶员腿部支撑",
    "驾驶员脚部照明", "驾驶员视野", "驾驶员安全带", "驾驶员扶手", "驾驶员脚垫",
    "客户提供配件", "车主提供材料", "客户自供配件", "客户来料", "机油（客户提供）",
    "车主采购配件", "客户供应材料", "车主【自带】", "客户=[自供]", "车主：「自购」",
    "车主：前刹片2mm", "车主：前胎鼓包", "客户：ABS C0031", "客户：C0031", "车主：P0300",
    "客户【P0300】", "客户：含水量4%", "客户：ESP报警", "车主：DTC P0300",
    "客户：后刹盘磨损", "客户：刹片磨损", "客户：刹盘异响", "客户：后胎裂纹", "客户：左胎鼓包",
    "客户：右胎裂纹", "客户：鼓包", "客户：裂纹",
    "驾驶员座椅", "驾驶员位", "客户：车辆抖动", "车主：刹车异响", "客户：发动机抖动",
    "车主：方向盘抖动", "客户：左前轮异响", "客户：仪表故障灯", "驾驶员：方向盘抖动",
    "客户：怠速不稳", "客户：无法启动", "车主：无法启动", "客户：高温", "车主：漏油",
    "客户：动力电池故障报警", "客户：高压绝缘异常", "客户：电机故障", "客户：轮速传感器报警",
    "客户：胎侧鼓包", "客户：胎壁裂纹", "车主：胎面开裂", "客户：电池故障", "客户自述刹车异响",
    "客户：行驶中异响", "客户：踩刹车有异响", "客户：冷车抖动", "车主：热车熄火",
    "客户：加速抖动", "客户：减速异响", "客户：低速异响", "客户：高速抖动", "客户：起步顿挫",
    "客户：倒车异响", "客户：颠簸时异响", "客户：转弯异响", "客户：打方向有异响",
    "客户主诉怠速不稳", "客户诉称轮胎鼓包", "车主投诉刹车异响", "车主提及电池故障",
    "客户：加速无力", "车主：空调不制冷", "驾驶员：底盘异响", "客户：电控异常",
    "客户：跑偏", "车主：怠速不稳", "客户：噪音大",
    "客户：制动液渗漏", "车主：异响抖动", "客户车辆抖动反馈", "车主刹车异响要求检查",
    "客户：自费", "客户：更换机油", "车主 自行购买空滤", "车主（自带）", "客户(自费)", "车主(自备)",
    "车主（自购）", "客户（自费）", "客户（要求检查刹车）", "车主(自行购买空滤)", "客户：DIY",
    "客户：自带材料", "车主：暂不维修", "客户：取消清洗", "客户 付款开票",
    ...["自费", "自行", "自带", "自备", "自购", "更换", "换", "做", "检查", "保养", "维修", "清洗",
      "加注", "升级", "到店", "进店", "要求", "反馈", "反映", "表示", "确认", "授权", "拒绝", "同意",
      "询问", "怀疑", "提到", "需要", "需", "想要", "想", "希望", "暂不", "不换", "不做", "取消",
      "保留", "核实", "索证", "委托", "签字", "结算", "付款", "买单", "开票", "选择", "指定", "使用",
    ].map(action => `客户：${action}保养`),
    "车主 自购", "客户 要求检查", "车主 反馈异响", "客户 授权维修", "全新奔驰 E300L",
    "Mercedes Benz E300L", "Mercedes Benz C200L", "全新 BMW 325Li", "全新 Model 3", "全新 Toyota",
    "更新 BMW 325Li", "最新 Toyota", "新 Toyota", "新 GLC300L", "新 AAB123", "新 Model 3", "更换新CR2032电池",
    "原厂新CR2032", "新CR2032电池", "新CR2032款", "全新CR2032", "沪A123456", "沪A ABCDE",
    "沪A D123456", "沪A DABCDE", "沪A 12345I"]) {
    for (const makeInput of fields) {
      assert(buildStage2UserPrompt(makeInput(text)).includes(text));
    }
  }
  assert.throws(() => buildStage2UserPrompt(withHint("宝马 空滤 13717590597")), /脱敏/);
  assert.throws(() => buildStage2UserPrompt(withNote("宝马 空滤 13717590597")), /脱敏/);
  for (const text of [
    "沪A69K2EABS报警", "粤BD8829FABS报警",
    "沪A69K2EP0301", "沪A69K2EToyota", "沪A69K2EC0031", "沪A69K2EB0001", "沪A69K2EU0121",
    "车主王小明先生反映刹车异响", "车主王小明的车刹车异响",
    ...["女士", "小姐", "师傅", "经理", "老板"].map(title => "客户李明" + title + "反映异响"),
    ...["的车辆", "的爱车", "之车"].map(phrase => "车主李明" + phrase + "刹车异响"),
    ...["ESP", "EPS", "SRS", "DTC", "OBD", "BMW", "BYD", "AUDI"].map(token => "沪A69K2E" + token),
    "车主：张三", "车主张三手册", "客户李四服务",
    "车牌号:沪-A·69K2E", "车牌号码：沪 - A·69K2E", "车牌：沪－A 69K2E",
    "沪-A·69K2E", "京-N3B81M", "车辆：京-N3B81M", "客户车辆：京-A12345",
    "车主/周明轩", "车主 / 周明轩", "联系人 / 周明轩", "客户姓名/周明轩", "车主 / (周明轩)",
    "车主签字：张三", "客户签字：周明轩", "车主签名：张三", "客户签名/周明轩",
    "客户周明轩发现刹车异响", "车主张三说车有抖动", "客户周明轩称有异响", "车主张三讲车有抖动",
    "联系电话：010-88888888", "电话：+86-10-88888888", "座机 021 88888888",
    "电话：+86 10 8888 8888", "电话：021 55556666", "座机：01088888888", "联系电话：01088888888",
    "固话=0755.8888888", "热线：0086-010-88888888",
    "VIN=LSV AB12 3456 789012", "车架号＝LSV AB12 3456 789012",
    "电话：139/1842/7731", "139/1842/7731", "电话：+86/139/1842/7731", "车主-张三行车时异响",
    "车牌号：沪A·69K2EABS报警", "车牌：沪A·69K2EBMW", "车牌号：沪AA12345BMW",
    "沪A·69K2EABS报警", "沪A·69K2EBMW", "沪A.69K2EBMW", "沪A-69K2EABS报警",
    "车主张三行驶中异响", "客户：张三踩刹车有异响",
    "V I N: LSV AB12 3456 789012", "车辆识别代号(V I N): LSV AB12 3456 789012",
    "车主张三自述刹车异响", "客户李四主诉轮胎鼓包", "车主王亮提及电池故障",
    "车主-张三", "联系人-张三", "驾驶人：张三", "驾驶人-张三", "驾驶人 林思远", "驾驶人【周明轩】",
    "客户姓名-周明轩", "车主张三-发动机异响", "联 系 人—林思远",
    "VIN No: LSV AB12 3456 789012", "VIN No.: LSV AB12 3456 789012", "车辆识别码：LSV AB12 3456 789012",
    "车架号（VIN码）：LSV AB12 3456 789012", "车辆识别代号（VIN码）：LSV AB12 3456 789012",
    "车架号：LSVAB123456789012BMW",
    "粤Z1234港", "粤A·1234学", "京A·1234警", "车牌号：粤Z1234港", "车牌号：粤A·1234学",
    "车牌号：京A·1234警", "沪A·69K2E1.2T", "沪A·12345VIN：", "苏E·D12345",
    "沪A·12345型号", "沪A·12345款", ...[..."学警港澳挂试领使"].map(suffix => "粤 Z·A 2 3 4 " + suffix),
    "车主=林思远", "客户姓名=周明轩", "车主：【张三】", "联系车主【张三】",
    "驾驶员=林思远", "车主＝周明轩", "客户[周明轩]", "驾驶员「林思远」", "车主=(张三)",
    "客户姓名=【周明轩】", "联系人=[Alice Chen]", "车主：「张三」", "车主=MIKE LEE",
    "粤B·AA1234", "沪A·AB1234", "粤B·AD1234", "沪A·AB 1 2 3 4",
    "沪A·A12345", "沪A·B12345", "粤BA12345", "沪A 12345G", "粤B 1 2 3 4 5 A",
    "沪 A·B 1 2 3 4 5", "车辆：新 AB1234", "新 AB1234", "新 AB12345",
    "车主：王亮", "车主：李向阳", "车主：张三 刹车异响", "客户 王亮 怠速不稳",
    "车主：张三刹车异响", "车主：王亮制动异响", "车主：李四轮胎鼓包", "车主：张三轮胎鼓包",
    "车主：王明高压报警", "车主张三刹车异响", "客户周明轩轮速传感器报警", "驾驶员王明高压报警",
    "车主王亮", "客户李向阳，车辆抖动",
    "新 A12345", "新 A 12345", "新 A 1 2 3 4 5", "新 A 12345 丰田", "车牌号:沪AA12345", "车牌号：沪AA12345",
    "车辆识别代码：LSV AB12 3456 789012", "车主张三，发动机异响", "客户林思远。车辆抖动",
    "驾驶员 林思远检查车辆", "车主张三要求保养", "客户周明轩维修车辆",
    "驾驶员 林思远", "驾驶员 周明轩", "车主周明轩反馈制动异响", "客户张三自带机油",
    "车主姓名：林·思远", "客户姓名：A. Smith", "手机：139_1842_7731",
    "车主 Alice Chen", "客户 John Smith", "驾驶员 Tom Lee",
    "沪 A 69K 2E", "沪A 6 9 K 2 E", "粤 B D 8 8 2 9 F", "京A 1 2 3 4 5 D",
    "车主: Alice Chen", "客户：John Smith", "驾驶员: Tom Lee", "车 主：Alice Chen",
    "电话：+86 (139) 1842 7731", "(139) 1842-7731", "手机：＋８６（１３９）１８４２７７３１",
    "车牌：沪A·69K2E 1.2T", "沪A·69K2E 1.2T", "车牌：沪 A 6 9 K 2 E 1.2T",
    "宝马原厂配件 13918427731（微信同号）", "咨询 宝马 空滤 13717590597",
    ...["微信", "微信号", "同号", "wx", "热线", "咨询", "联系", "拨打", "客服", "电话", "手机",
      "致电", "找张先生", "找陈女士", "TEL", "pHoNe"].map(cue => `原厂配件 13918427731（${cue}）`),
    "车主姓名：Alice Chen", "联系人: Mike Lee", "客户姓名：Sam Smith", "联络人：John Doe",
    "车主名称：Alice Chen", "客户名：Mike Lee", "客户名称：Tom Yu", "姓名：Jean Dupont", "送修人：Sam Smith",
    "车主（林思远）", "车主(Alice Chen)", "客 户（张三）", "驾驶员(Mike Lee)", "姓名（周明轩）",
    "沪A 69K2E", "沪 A 69K2E", "新A·69K2E", "新A69K2E", "车牌：新 A 69K2E",
    "粤B D12345", "粤 B F12345", "粤B 12345D", "粤B 12345F", "车牌号码：粤 B D 1 2 3 4 5",
    "车主：张三更换机油", "客户：张三自带机油",
    "保养沪A·69K2E", "车牌号码沪A·69K2E", "车牌号码：沪 A 6 9 K 2 E", "车牌号 沪 A 69K 2E", "牌照：粤 B D8 829 F",
    "沪 A·69K2E", "沪A · 69K2E", "粤 Ｂ · Ｄ８８２９Ｆ", "ＬＳＶＡＢ１２３４５６７８９０１２",
    "沪A69K2E", "粤B·D8829F", "车牌：沪A 69K 2E", "牌号：沪A 69K 2E", "号牌 沪A 69K 2E", "沪A·69K 2E",
    "车 主：林思远", "联 系 人：张三", "车 架 号：LSV AB12 3456 789012",
    "电话：139·1842·7731", "电 话：139•1842•7731", "139‧1842‧7731", "139・1842・7731",
    "车主 林思远", "车主：林思远", "车主姓名：林思远", "车主姓名 林思远", "姓名:林思远", "客户姓名: 周明轩",
    "车主名称：林思远", "客户名：张三", "客户名称：周明轩", "联系人：林思远",
    "联络人：张三", "驾驶员：林思远", "送修人：周明轩",
    "139‑1842‑7731", "手机:139.1842.7731", "空滤 139.1842.7731",
    "LSVAB123456789012", "车架号: LSV AB12 3456 789012",
    "车辆识别代号(VIN)：LSV AB12 3456 789012", "VIN码：LSV AB12 3456 789012",
    "车辆识别号码：LSV AB12 3456 789012", "识别代号：LSV AB12 3456 789012",
    "底盘号：LSV-AB12-3456-789012", "车辆识别代号 LSV AB12-3456 789012",
    "手机：8613918427731", "8613918427731", "008613918427731", "86 139 1842 7731", "+8613918427731",
    "１３９１８４２７７３１", "13918427731", "139-1842-7731", "139 1842 7731", "１３９１ ８４２ ７７３１",
    "空滤 139-1842-7731", "VIN: LSV AB123456789012",
    "手机：13918427731", "电话 １３９１８４２７７３１", "空滤 13717590597 电话 13918427731",
  ]) {
    for (const makeInput of fields) {
      assert.throws(() => buildStage2UserPrompt(makeInput(text)), /脱敏/, makeInput.name);
    }
  }
}

function checkSearchRouting(key, { stage1, stage2 }, tier, benchmarks) {
  const { auditedItems, telemetry, trace } = stage2;
  // Match the original receipt text independently of the audit's verdict and prices.
  const expected = [];
  for (const { id, rawName, quotedPrice } of stage1.lineItems) {
    const matched = benchmarks.find(item => item.aliases.includes(rawName));
    if (!matched || (quotedPrice > 500 && quotedPrice > matched.priceRanges[tier].fairMax * 1.5)) {
      expected.push(id);
      assert(trace.liveSearchReason?.includes(id));
      if (matched) {
        assert(trace.liveSearchReason.includes(String(quotedPrice)));
        assert(trace.liveSearchReason.includes(String(matched.priceRanges[tier].fairMax)));
      }
    }
  }
  const triggered = expected.length > 0;
  const expectedRoutes = { corolla: ["c2"], bmw: ["b3", "b4"], byd: [] };
  assert.deepEqual(expected, expectedRoutes[key], `${key}: benchmark routing changed`);
  assert.deepEqual(auditedItems.filter(i => i.evidenceSource === "live_search").map(i => i.itemId), expected);
  assert.equal(telemetry.liveSearchCalls, expected.length);
  assert.equal(trace.liveSearchTriggered, triggered);
  if (!triggered) assert.equal(trace.liveSearchReason, undefined);
  const router = trace.events.find(e => e.step === "search_router");
  const search = trace.events.find(e => e.step === "live_search");
  assert.equal(router?.status, triggered ? "triggered" : "skipped");
  assert.equal(search?.status, triggered ? "ok" : "skipped");
  assert.deepEqual(router.detail.itemIds, expected);
  assert.deepEqual(search.detail.itemIds, expected);
  assert.equal(search.detail.liveSearchCalls, expected.length);
}

function checkDiagnosticLinks() {
  const engine = "发动机内部清洗";
  const brake = "制动液更换";
  const ignition = "火花塞更换";
  const steering = "Steering Rack";
  const ev = "三电高压深度诊断";
  // Check the surviving alert as well as the exclusions for each clause.
  for (const [note, affected, unrelated] of [
    ["发动机正常，方向盘抖动", [steering], [engine, ignition]],
    ["高压绝缘正常，电机工作正常", [], [ev, "驱动电机更换"]],
    ["电机无法正常启动", [ev, "驱动电机更换"], [engine]],
    ["驱动电机未恢复正常", [ev, "驱动电机更换"], [engine]],
    ["驱动电机未能恢复正常", [ev, "驱动电机更换"], [engine]],
    ["动力电池无法正常充电", [ev, "动力电池检修"], [brake]],
    ["电机正常但高压绝缘故障", [ev], ["驱动电机更换"]],
    ["电机未报故障但是高压绝缘失效", [ev], ["驱动电机更换"]],
    ["发动机正常不过电子驻车故障", [brake], [engine]],
    ["高压绝缘正常然而EPB报警", ["卡钳更换", brake], [ev]],
    ["电机正常却出现轮胎裂缝", ["左前轮胎更换"], [ev]],
    ["电机正常却出现冷却液渗漏", ["更换冷却液"], [ev]],
    ["冷 却 液 渗 漏", ["更换冷却液"], [ev]],
    ["电机未见异常，动力电池无故障", [], [ev, "驱动电机更换"]],
    ["OBD P0AA6 报警", [ev], [ignition, brake, engine]],
    ["P0B12", [ev], [ignition, brake]],
    ["EPB 驻车故障", ["前轮卡钳总成更换", brake], [ev]],
    ["轮胎爆胎", ["左前轮胎更换"], [engine]],
    ["左前爆胎", ["左前轮胎更换"], [engine, brake]],
    ["轮胎胎压正常但有裂纹", ["左前轮胎更换"], [engine]],
    ["轮胎胎压正常但是开裂", ["左前轮胎更换"], [brake]],
    ["轮胎胎压正常不过鼓包", ["左前轮胎更换"], [engine]],
    ["轮胎胎压正常然而破损", ["左前轮胎更换"], [brake]],
    ["冷却液液位正常却渗漏", ["更换冷却液"], [ev]],
    ["轮胎胎压正常但冷却液渗漏", ["更换冷却液"], ["左前轮胎更换"]],
    ["轮胎胎压正常， 但冷却液渗漏", ["更换冷却液"], ["左前轮胎更换"]],
    ["电机正常但爆胎", ["左前轮胎更换"], [ev, "驱动电机更换"]],
    ["未发现胎侧鼓包", [], ["左前轮胎更换"]],
    ["轮胎胎压正常、未发现裂纹", [], ["左前轮胎更换"]],
    ["发动机正常、未发现漏油", [], [engine]],
    ["轮胎未发现异常、胎侧鼓包", ["左前轮胎更换"], [engine]],
    ["胎压正常， 但有裂纹", ["左前轮胎更换"], [engine]],
    ["轮胎胎压正常;出现鼓包", ["左前轮胎更换"], [brake]],
    ...["。", "!", "\n"].map(end => ["轮胎胎压正常" + end + "但有裂纹", [], ["左前轮胎更换"]]),
    ...["鼓包", "裂纹", "开裂", "龟裂", "破裂", "裂痕", "裂缝", "爆胎"].map(damage =>
      ["左前轮胎胎压正常、胎侧" + damage, ["左前轮胎更换"], [brake]]),
    ["冷却液液位正常、管路渗漏", ["更换冷却液"], [ev]],
    ["发动机运转正常、油底壳漏油", [engine], [brake]],
    ["悬架高度正常、三角臂断裂", ["前悬架检查"], [steering]],
    ["高压绝缘无异常，电机未见异常", [], [ev, "驱动电机更换"]],
    ["未发现电机异常，未见高压绝缘异常", [], [ev, "驱动电机更换"]],
    ["未见电机工作异常，绝缘低于正常值", [ev], ["驱动电机更换"]],
    ["高压绝缘电阻低于正常值", [ev], [engine]],
    ["驱动电机温度高于正常值", [ev, "驱动电动机检修"], [brake]],
    ["电机异常，制动液正常", [ev], [brake]],
    ["驱动电动机故障", [ev, "驱动电机检修"], ["车窗升降器电机更换", "后视镜调节电动机维修"]],
    ["胎肩鼓包", ["左前轮胎更换"], ["左前轮换刹车片", "右后轮速传感器更换"]],
    ["左前轮鼓包", ["轮胎更换"], ["左前轮换刹车片"]],
    ["右后轮开裂", ["左前轮胎更换"], ["右后轮速传感器更换"]],
    ["左前轮换刹车片", [brake], ["轮胎更换"]],
    ["避震总成异响", ["前避震器更换", "悬架检查"], [engine]],
    ["EPS故障灯亮", ["Front EPS Motor"], ["Jeep SUV空气滤芯"]],
    ["Jeep SUV空气滤芯", [], [steering, brake]],
    ["电机工作正常，高压绝缘不正常", [ev], ["驱动电机更换"]],
    ["高压绝缘正常，电机工作非正常", [ev, "驱动电机更换"], [engine]],
    ["悬架异响", ["Front Suspension Control Arm", "Control Arm"], [brake]],
    ["前悬架断裂", ["左前下支臂更换", "三角臂更换", "稳定杆更换", "平衡杆更换"], [steering]],
    ["轮毂变形", ["轮毂更换", "轮毂轴承更换"], [brake]],
    ["轮毂开裂", ["轮毂更换", "轮轴承更换"], [steering]],
    ["高压系统报警", [ev], [brake]],
    ["高压报警", [ev], [engine]],
    ["电池报警", ["动力电池检修"], [brake]],
    ["绝缘异常", [ev], [engine]],
    ["绝缘故障", [ev], [steering]],
    ["安全气囊故障", ["Driver Airbag", "驾驶员气囊更换"], [steering]],
    ["轮胎裂痕", ["左前轮胎更换"], [engine]],
    ["未发现发动机故障码，ABS 报警", [brake], [engine, ignition, ev]],
    ["空调鼓风电机异响", ["鼓风电机更换"], [ev, "驱动电机检修", "电池/电机专用冷却液"]],
    ["蓄电池电压不足", ["蓄电池更换"], [ev, "动力电池检修", "电池/电机专用冷却液"]],
    ["发动机制动时方向盘抖动", [steering], [engine, brake, ignition]],
    ["发 动 机 制 动时方向盘抖动", [steering], [engine, brake, ignition]],
    ["发动机故障灯亮", [engine], ["发动机空气滤清器", "发动机空气滤芯"]],
    ["节气门正常，制动液含水量4.2%", [brake], ["节气门清洗"]],
    ["电池状态良好；电机故障", [ev], ["动力电池更换"]],
    ["火花塞无异常\n轮胎鼓包", ["左前轮胎更换"], [ignition]],
    ["发动机未见异常。EPS 故障灯亮", [steering, "EPS 助力电机更换"], [engine, ev]],
    ["ABS无故障, 胎肩鼓包", ["左前轮胎更换"], [brake]],
    ["未报 P0300;转向故障", [steering], [ignition]],
    ["发 动 机 正 常，方向盘抖动", [steering], [engine, ignition]],
    ["发动机，方向盘抖动", [engine, steering], [ignition]],
    ["EPS 故障灯亮", [steering, "转向机更换"], [brake, "美孚1号 ESP 5W-30"]],
    ["转向系统故障", ["EPS 助力电机更换", steering], [brake]],
    ["胎肩鼓包", ["左前轮胎更换"], [engine, brake]],
    ["胎冠破裂", ["左前轮胎更换"], [steering]],
    ["胎圈开裂", ["左前轮胎更换"], [brake]],
  ]) {
    for (const rawName of affected) assert(diagnosticNotesAffectItem([note], { rawName }), note + " -> " + rawName);
    for (const rawName of unrelated) assert(!diagnosticNotesAffectItem([note], { rawName }), note + " excludes " + rawName);
  }
  assert(!diagnosticNotesAffectItem(["发动机故障灯亮"], {
    rawName: "发动机空气滤清器", matchedStandardId: "air_filter",
  }));
  for (const code of ["P0299", "P0310", "P03000", "XP0300", "P0300无故障"]) {
    assert(!diagnosticNotesAffectItem([code], { rawName: ignition }), code);
  }
}

function checkSemantics(defs, validator, samples) {
  checkDiagnosticLinks();
  const schemas = {
    Stage1Output: Stage1OutputSchema, AuditedItem: AuditedItemSchema,
    Stage2Output: Stage2OutputSchema, FinalAuditResult: FinalAuditResultSchema,
    AuditStreamEvent: AuditStreamEventSchema,
  };
  function check(definition, value, valid, label, checkStructure = definition === "AuditedItem") {
    const zodValid = schemas[definition].safeParse(value).success;
    let structural = true;
    try {
      validator.validate({ $defs: defs, $ref: `#/$defs/${definition}` }, value);
    } catch (error) {
      if (!(error instanceof validator.ValidationError)) throw error;
      structural = false;
    }
    // Run the companion independently even when JSON Schema already rejects a safety violation.
    const semantic = semanticValidator(value, definition);
    assert.equal(zodValid, valid, `Zod: ${label}`);
    assert.equal(semantic, valid, `semanticValidator: ${label}`);
    assert.equal(structural && semantic, zodValid, `JSON Schema + companion: ${label}`);
    if (checkStructure) assert.equal(structural, valid, `JSON Schema: ${label}`);
  }
  for (const [key, sample] of Object.entries(samples)) {
    check("FinalAuditResult", sample, true, key);
  }
  const sample = samples.bmw;
  const diagnostics = structuredClone(sample.stage1);
  diagnostics.detectedMeta.hasFaultOrSafetyAlert = true;
  diagnostics.detectedMeta.diagnosticNotes = ["ABS 故障码 C1234", "制动液含水量异常"];
  check("Stage1Output", diagnostics, true, "redacted diagnostics", true);
  const byd = structuredClone(samples.byd);
  const meta = byd.stage1.detectedMeta;
  const e2 = byd.stage2.auditedItems.find(item => item.itemId === "e2");
  assert.equal(e2.verdict, "suggest_cut");
  assert.equal(e2.defaultCheckedToCut, true);
  const guard = { safetyGuardTriggered: true, verdict: "verify_evidence", defaultCheckedToCut: false };
  const absNotes = ["ABS 故障码 C0031"];
  assert(!diagnosticNotesAffectItem(absNotes, e2));
  assert(diagnosticNotesAffectItem(absNotes, sample.stage2.auditedItems.find(item => item.itemId === "b2")));
  assert(diagnosticNotesAffectItem(["高压绝缘故障"], e2));
  const rangeAudit = structuredClone(byd);
  rangeAudit.stage1.lineItems.find(line => line.id === "e2").rawName = "三电深度检测费";
  rangeAudit.stage2.auditedItems.find(item => item.itemId === "e2").rawName = "三电深度检测费";
  for (const finding of ["在正常范围内", "处于正常范围", "均在正常范围"]) {
    const note = "高压绝缘电阻" + finding;
    rangeAudit.stage1.detectedMeta.diagnosticNotes = [note];
    check("FinalAuditResult", rangeAudit, true, note, true);
  }
  const absAudit = structuredClone(byd);
  absAudit.stage1.detectedMeta.diagnosticNotes = absNotes;
  check("FinalAuditResult", absAudit, true, "ABS notes alone do not implicate EV diagnostics", true);
  // With the alert flag set, the brake guard satisfies the global requirement.
  // The unrelated EV diagnostic must still be allowed to remain a cut.
  absAudit.stage1.detectedMeta.hasFaultOrSafetyAlert = true;
  const brakeRow = absAudit.stage2.auditedItems.find(item => item.itemId === "e3");
  absAudit.stage1.lineItems.find(line => line.id === brakeRow.itemId).rawName = "刹车片更换";
  Object.assign(brakeRow, guard, { rawName: "刹车片更换", matchedStandardId: "brake_pads" });
  check("FinalAuditResult", absAudit, true, "guard ABS-related brake row only", true);

  const tireAudit = structuredClone(byd);
  const tireRow = tireAudit.stage2.auditedItems.find(item => item.itemId === "e3");
  tireAudit.stage1.lineItems.find(line => line.id === tireRow.itemId).rawName = "左前胎更换";
  tireRow.rawName = "左前胎更换";
  delete tireRow.matchedStandardId;
  check("FinalAuditResult", tireAudit, true, "tire replacement without damage notes", true);
  tireAudit.stage1.detectedMeta.diagnosticNotes = ["左前胎鼓包"];
  assert(diagnosticNotesAffectItem(tireAudit.stage1.detectedMeta.diagnosticNotes, tireRow));
  check("FinalAuditResult", tireAudit, false, "tire bulge note requires a guard even without an alert flag");
  Object.assign(tireRow, guard);
  check("FinalAuditResult", tireAudit, true, "guarded abbreviated tire replacement", true);
  tireRow.rawName = "左前轮胎更换";
  tireAudit.stage1.lineItems.find(line => line.id === tireRow.itemId).rawName = tireRow.rawName;
  for (const note of ["左前爆胎", "轮胎胎压正常但有裂纹", "胎肩鼓包",
    "胎压正常，但有裂纹", "轮胎胎压正常；但出现鼓包", "左前轮胎胎压正常、胎侧鼓包"]) {
    tireAudit.stage1.detectedMeta.diagnosticNotes = [note];
    tireRow.safetyGuardTriggered = false;
    check("FinalAuditResult", tireAudit, false, note + " requires a tire guard");
    Object.assign(tireRow, guard);
    check("FinalAuditResult", tireAudit, true, note + " guarded", true);
  }

  meta.hasFaultOrSafetyAlert = true;
  check("FinalAuditResult", byd, false, "active alert without a guarded item", true);
  meta.diagnosticNotes = ["高压绝缘故障，需立即高压系统诊断排查"];
  assert(diagnosticNotesAffectItem(meta.diagnosticNotes, e2));
  assert(diagnosticNotesAffectItem(["绝缘异常"], { rawName: "检查工时", matchedStandardId: "ev_deep_diagnostic" }));
  assert(diagnosticNotesAffectItem(["引擎抖动"], { rawName: "发动机内部清洗" }));
  assert(!diagnosticNotesAffectItem(meta.diagnosticNotes, { rawName: "空调蒸发箱清洗" }));
  check("FinalAuditResult", byd, false, "BYD high voltage diagnostic cut despite alert", true);
  check("AuditStreamEvent", { type: "complete", result: byd }, false, "completed unsafe BYD audit", true);
  delete meta.hasFaultOrSafetyAlert;
  check("FinalAuditResult", byd, false, "notes alone require the affected guard");
  meta.hasFaultOrSafetyAlert = false;
  check("FinalAuditResult", byd, false, "a false flag cannot cancel notes");
  meta.hasFaultOrSafetyAlert = true;
  const e4 = byd.stage2.auditedItems.find(item => item.itemId === "e4");
  Object.assign(e4, guard);
  check("FinalAuditResult", byd, false, "guarding coolant does not protect high voltage diagnostics");
  for (const note of ["动力电池故障报警", "电机故障", "驱动电机故障", "电控异常",
    "电机无法正常启动", "动力电池无法正常充电", "电机正常但高压绝缘故障",
    "电机不能正常启动", "电机未能正常启动", "电机难以正常启动",
    "驱动电机未恢复正常", "驱动电机未能恢复正常", "高压绝缘电阻不在正常范围内",
    "OBD P0AA6 报警", "P0AA6", "P0BFF", "OBD P 0 A A 6", "Ｐ０Ｂ１２",
    "高压绝缘不正常", "电机工作不正常", "电机工作非正常", "电机未正常启动", "高压绝缘不 正 常",
    "高压绝缘电阻低于正常值", "驱动电机温度高于正常值", "驱动电动机故障",
    "高压绝缘低于正常", "电机温度高于正常", "高压绝缘超出正常范围", "电机偏离正常区间",
    "高压绝缘未达正常标准", "高压绝缘异常但电机正常", "电机温度过高但绝缘正常",
    "高压绝缘过低但电机正常", "电机温度超标但绝缘正常"]) {
    const fault = structuredClone(byd);
    fault.stage1.detectedMeta.diagnosticNotes = [note];
    assert(diagnosticNotesAffectItem([note], e2), note);
    assert(diagnosticNotesAffectItem([note], { rawName: "检查工时", matchedStandardId: "ev_deep_diagnostic" }));
    check("FinalAuditResult", fault, false, note + " requires e2 even with e4 guarded");
    Object.assign(fault.stage2.auditedItems.find(item => item.itemId === "e2"), guard);
    check("FinalAuditResult", fault, true, note + " guarded", true);
  }
  const accessoryAudit = structuredClone(samples.byd);
  for (const motor of ["车窗升降电机", "空调风扇电机", "电动座椅电机", "雨刮电机", "天窗电机",
    "后视镜电机", "门锁电机", "尾门电机", "大灯电机", "水泵电机", "油泵电机", "车窗电机",
    "散热电机", "玻璃电机", "助力电机", "鼓风电机", "车窗升降 电机",
    "车窗升降器电机", "车窗升降器驱动电动机", "转向控制电机", "空调压缩机电动机",
    "后视镜折叠小电机", "调节机构电动机", "折叠驱动电机", "座椅前后位置调节电机"]) {
    const notes = [motor + "故障"];
    accessoryAudit.stage1.detectedMeta.diagnosticNotes = notes;
    for (const unrelated of [e2, e4, { rawName: "驱动电机检修" }]) {
      assert(!diagnosticNotesAffectItem(notes, unrelated), motor + " excludes " + unrelated.rawName);
    }
    check("FinalAuditResult", accessoryAudit, true, motor + " leaves EV diagnostics alone", true);
  }
  e4.safetyGuardTriggered = false;
  Object.assign(e2, guard);
  check("FinalAuditResult", byd, true, "only high voltage diagnostics need a guard", true);
  meta.diagnosticNotes.push("冷却液渗漏");
  check("FinalAuditResult", byd, false, "every affected row must enable its guard");
  Object.assign(e4, guard);
  check("FinalAuditResult", byd, true, "both affected rows guarded", true);
  for (const seq of [1, 5]) {
    const invalid = structuredClone(sample.stage1);
    invalid.lineItems[3].seq = seq;
    check("Stage1Output", invalid, false, "row four must continue across pages");
    const result = Stage1OutputSchema.safeParse(invalid);
    assert.deepEqual(result.error.issues[0].path, ["lineItems", 3, "seq"]);
  }
  const b4 = sample.stage2.auditedItems.find(item => item.itemId === "b4");
  check("AuditedItem", { ...b4, fairPriceMin: 0, fairPriceMax: 0 }, true, "zero price");
  check("AuditedItem", { ...b4, fairPriceMin: 140, fairPriceMax: 140 }, true, "fixed price");
  check("AuditedItem", { ...b4, fairPriceMin: -10 }, false, "negative minimum");
  check("AuditedItem", { ...b4, fairPriceMax: -10 }, false, "negative maximum");
  // JSON Schema can bound each number but cannot compare two sibling values.
  check("AuditedItem", { ...b4, fairPriceMin: 240, fairPriceMax: 140 }, false, "inverted prices", false);
  const b3 = sample.stage2.auditedItems.find(item => item.itemId === "b3");
  const vibration = structuredClone(sample);
  vibration.stage1.detectedMeta.hasFaultOrSafetyAlert = true;
  vibration.stage1.detectedMeta.diagnosticNotes = ["刹车时方向盘抖动"];
  const braking = vibration.stage1.detectedMeta.diagnosticNotes;
  assert(diagnosticNotesAffectItem(braking, { rawName: "制 动 液 更 换" }));
  assert(diagnosticNotesAffectItem(braking, { rawName: "电子助力转向维修" }));
  assert(!diagnosticNotesAffectItem(braking, { rawName: "更换转向灯" }));
  assert(!diagnosticNotesAffectItem(braking, b3));
  check("FinalAuditResult", vibration, true, "steering vibration during braking leaves spark plugs alone", true);
  vibration.stage1.detectedMeta.diagnosticNotes = ["发动机怠速抖动"];
  assert(diagnosticNotesAffectItem(vibration.stage1.detectedMeta.diagnosticNotes, b3));
  assert(diagnosticNotesAffectItem(["发 动 机 怠 速 抖 动"], { rawName: "火 花 塞" }));
  assert(!diagnosticNotesAffectItem(["发动机正常，方向盘抖动"], b3));
  check("FinalAuditResult", vibration, false, "engine vibration requires guarded spark plugs");
  Object.assign(vibration.stage2.auditedItems.find(item => item.itemId === "b3"), guard);
  check("FinalAuditResult", vibration, true, "guarded spark plugs", true);
  const misfire = structuredClone(sample);
  const plug = misfire.stage2.auditedItems.find(item => item.itemId === "b3");
  for (let digit = 0; digit <= 9; digit++) {
    const code = "P030" + digit;
    for (const note of ["故障码 " + code, code.split("").join(" "), "OBD " + code.split("").join(" ")]) {
      misfire.stage1.detectedMeta.diagnosticNotes = [note];
      assert(diagnosticNotesAffectItem([note], plug), note);
      assert(diagnosticNotesAffectItem([note], { rawName: "更换工时", matchedStandardId: "spark_plug" }));
      assert(!diagnosticNotesAffectItem([note], e2));
      plug.safetyGuardTriggered = false;
      check("FinalAuditResult", misfire, false, note + " requires a spark plug guard");
      Object.assign(plug, guard);
      check("FinalAuditResult", misfire, true, note + " guarded", true);
    }
  }

  const sensorAudit = structuredClone(sample);
  const sensor = sensorAudit.stage2.auditedItems.find(item => item.itemId === "b5");
  sensor.rawName = "更换左前轮速传感器";
  delete sensor.matchedStandardId;
  sensorAudit.stage1.lineItems.find(line => line.id === sensor.itemId).rawName = sensor.rawName;
  assert(isGuarded(sensorAudit.stage2.auditedItems.find(item => item.matchedStandardId === "brake_fluid")));
  check("FinalAuditResult", sensorAudit, false, "wheel speed sensor requires guard even without notes", true);
  sensorAudit.stage1.detectedMeta.hasFaultOrSafetyAlert = true;
  sensorAudit.stage1.detectedMeta.diagnosticNotes = ["ABS 故障码 C0031，左前轮速传感器故障"];
  assert(diagnosticNotesAffectItem(absNotes, sensor));
  assert(diagnosticNotesAffectItem(["Ａ Ｂ Ｓ 故 障 码"], { rawName: "更换左前轮 速 传 感 器" }));
  check("FinalAuditResult", sensorAudit, false, "brake fluid guard cannot cover the wheel speed sensor");
  Object.assign(sensor, guard);
  check("FinalAuditResult", sensorAudit, true, "guarded wheel speed sensor", true);
  sensor.rawName = "左前轮速传感器更换";
  sensorAudit.stage1.lineItems.find(line => line.id === sensor.itemId).rawName = sensor.rawName;
  const unguardedSensorAudit = structuredClone(sensorAudit);
  Object.assign(unguardedSensorAudit.stage2.auditedItems.find(item => item.itemId === sensor.itemId), {
    safetyGuardTriggered: false, verdict: "suggest_cut", defaultCheckedToCut: true,
  });
  for (const note of ["故障码 C0031", "C0031", "C0000", "C0099", "U0121", "防抱死", "Ｃ ０ ０ ３ １",
    "C0031 U0121", "OBD C0031", "ＯＢＤ Ｕ０１２１", "OBD C 0 0 3 1", "OBD U 0 1 2 1",
    "ＯＢＤ Ｃ ０ ０ ３ １", "OBD c 0 0 3 1", "OBD u 0 1 2 1"]) {
    const notes = [note];
    sensorAudit.stage1.detectedMeta.diagnosticNotes = notes;
    unguardedSensorAudit.stage1.detectedMeta.diagnosticNotes = notes;
    assert(diagnosticNotesAffectItem(notes, sensor), note);
    for (const unrelated of [e2, b3, { rawName: "发动机内部清洗", matchedStandardId: "engine_internal_flush" }]) {
      assert(!diagnosticNotesAffectItem(notes, unrelated), note + " unrelated to " + unrelated.rawName);
    }
    check("FinalAuditResult", unguardedSensorAudit, false, note + " requires independent wheel speed guard");
    check("FinalAuditResult", sensorAudit, true, note + " with wheel speed guard", true);
  }
  for (const other of ["C0100", "C00310", "XC0031", "U01210", "P0300"]) {
    assert(!diagnosticNotesAffectItem([other], sensor), other);
  }

  check("AuditedItem", { ...b3, defaultCheckedToCut: true }, false, "b3 cannot default to cut");
  for (const [verdict, checked] of [
    ["suggest_cut", true], ["negotiate_or_diy", true], ["verify_evidence", false], ["standard_keep", false],
  ]) {
    for (const safetyGuardTriggered of [false, true]) {
      for (const defaultCheckedToCut of [false, true]) {
        const valid = defaultCheckedToCut === checked && (!safetyGuardTriggered || verdict === "verify_evidence");
        check("AuditedItem", { ...b3, verdict, safetyGuardTriggered, defaultCheckedToCut }, valid,
          `${verdict} guard=${safetyGuardTriggered} checked=${defaultCheckedToCut}`);
      }
    }
  }
  const rejected = { ...sample.stage1, isValidAutoQuote: false };
  const rejectedResult = { ...sample, stage1: rejected };
  check("Stage1Output", rejected, true, "standalone rejection", true);
  check("FinalAuditResult", rejectedResult, false, "final rejection", true);
  check("AuditStreamEvent", { type: "complete", result: rejectedResult }, false, "completed rejection", true);
  check("AuditStreamEvent", { type: "complete", result: sample }, true, "completed quote", true);
  const shortCircuit = { type: "short_circuit", reason: "非工单" };
  check("AuditStreamEvent", shortCircuit, true, "short circuit without Stage 1", true);
  for (const stage1 of [sample.stage1, rejected]) {
    check("AuditStreamEvent", { type: "stage1", stage1 }, stage1.isValidAutoQuote, "stage1 event", true);
    check("AuditStreamEvent", { ...shortCircuit, stage1 }, !stage1.isValidAutoQuote, "short circuit", true);
  }
  const guarded = sample.stage2.auditedItems.find(item => item.itemId === "b2");
  const { matchedStandardId: brakeId, ...unmatched } = guarded;
  assert.equal(brakeId, "brake_fluid");
  const bypass = { ...unmatched, safetyGuardTriggered: false, verdict: "suggest_cut", defaultCheckedToCut: true };
  check("AuditedItem", unmatched, true, "guarded brake fluid without ID");
  check("AuditedItem", bypass, false, "brake fluid cut without ID");
  check("AuditedItem", { ...unmatched, safetyGuardTriggered: false }, false, "raw brake item must enable guard");
  check("AuditedItem", { ...bypass, matchedStandardId: b4.matchedStandardId }, false, "incorrect ID cannot override raw name");
  check("AuditedItem", { ...bypass, rawName: b4.rawName }, true, "ordinary item without ID");
  assert.equal(isSafetyCriticalRawName("Jeep SUV空气滤芯"), false);
  for (const name of ["EPS 助力电机更换", "更换ＡＢＳ泵", "EPS故障灯亮"]) {
    assert.equal(isSafetyCriticalRawName(name), true, name);
  }
  // These need the companion's normalization beyond JSON Schema's literal pattern.
  for (const rawName of ["电 子 助 力 转 向 维 修", "更 换 Ｅ Ｓ Ｐ 传 感 器",
    "OBD C 0 0 3 1 传感器更换", "OBD U 0 1 2 1 诊断", "Ｃ００３１ 传感器更换", "OBD P 0 3 0 1 一缸失火检修",
    "OBD P 0 A A 6", "Ｐ０Ｂ１２"]) {
    check("AuditedItem", { ...bypass, rawName }, false, rawName, false);
    const guardedOcr = { ...unmatched, rawName };
    check("AuditedItem", guardedOcr, true, rawName);
    assert.equal(AuditedItemSchema.parse(guardedOcr).rawName, rawName);
  }
  for (const rawName of ["美孚1号 ESP 5W-30", "美孚1号 ESP 5W-30 全合成机油", "ABS材质挡泥板", "ABS 塑料饰板", "ESP 0W-20 机油",
    "更换转向灯", "转向灯泡", "转向开关", "转向拨杆", "更换转向 灯", "ＡＢＳ 材 质挡泥板", "ESP ５Ｗ-３０ 机油",
    "XC0031", "C00310", "U01210", "P03000", "XP0300", "P4000", "U0G00", "P0AA6X", "XP0AA6",
    "0W-20", "C200L", "E300L", "ESP 5W-30", "OBD 例行读取",
    "方向盘套", "方向盘正常", "左前轮胎更换", "Jeep SUV空气滤芯",
    ...["EPS", "ABS", "ESP", "SRS", "DTC", "EPB"].flatMap(code => ["X" + code, code + "X"])]) {
    const ordinary = { ...bypass, rawName, verdict: "standard_keep", defaultCheckedToCut: false };
    check("AuditedItem", ordinary, true, rawName);
    assert(!diagnosticNotesAffectItem(absNotes, ordinary), rawName);
  }
  for (const rawName of [
    "OBD 报警 P0AA6 三电高压深度诊断", "OBD P0AA6 报警", "OBD 报警", "OBD-II 故障排查",
    "P0AA6", "p0b12", "C0100", "P0299", "P0310", "B2ABC", "U3FFF", "c1a9f",
    "前轮卡钳总成更换", "电子驻车故障检修", "EPB 驻车故障", "EPB", "E P B 检修", "手刹调整",
    "左前轮胎裂缝更换", "左前轮胎爆胎", "爆胎后更换右后轮胎", "裂缝位于胎壁",
    "爆胎", "左前爆胎", "左前爆胎更换", "左前下支臂更换", "驾驶员气囊更换",
    "系统报警", "高压报警", "电池报警", "绝缘异常", "绝缘故障",
    "三角臂", "稳定杆", "平衡杆", "轮毂变形", "轮毂开裂", "轮轴承", "轮毂轴承",
    "气囊", "主气囊", "副气囊", "侧气囊", "膝部气囊", "头部气囊", "驾驶人气囊", "前排气囊", "后排气囊",
    "Front Suspension Control Arm", "Suspension", "Control Arm", "Driver Airbag", "左前轮胎裂痕更换",
    "裂痕位于胎肩", "高压绝缘异常检修", "方向盘转动卡滞检修", "方向盘沉重", "方向盘突然失灵",
    "P0301 一缸失火检修", "p0309", ...Array.from({ length: 10 }, (_, digit) => "P030" + digit),
    "EPS 助力电机更换", "Steering Rack", "EPS 故障灯亮", "E P S 助力电机", "s t e e r i n g rack",
    "EPS故障灯亮", "左前轮鼓包", "右后轮开裂", "裂痕位于左后轮", "鼓包（右前轮）",
    "前避震器更换", "避震总成", "后避振筒",
    "左前胎侧破裂", "胎肩鼓包", "胎冠破裂", "胎圈裂纹", "破裂位于胎肩", "鼓包位于胎冠", "开裂位于胎圈",
    "C0031 左前轮速传感器更换", "C0031 传感器更换", "左前轮速传感器更换", "轮速",
    "OBD C0031 检查", "U0121 诊断", "c0031", "u0121",
    "鼓包（胎侧）更换", "裂纹位于胎壁", "开裂位于胎面", "Front Brake Pads", "BRAKE FLUID DOT4",
    "B R A K E 维修",
    "左前轮胎(225/45 R18)鼓包更换", "前轮胎，侧壁开裂", "裂纹，需更换225/45 R18左前胎",
    "鼓包，建议更换同规格的右后轮胎", "胎面（225/45 R18）严重龟裂",
    "防抱死系统故障排查", "前减震总成更换", "后减振柱", "减振筒", "前减震", "减振器",
    "发动机故障灯报警检查", "故障报警排查", "仪表报警灯检查",
    "制 动 液 更 换", "更换ＡＢＳ泵", "更换Ａ Ｂ Ｓ泵", "电子助力转向维修", "转向故障检修",
    "转向轴", "转向泵", "转向万向节",
    "前刹片更换", "前刹盘更换", "手刹线", "后刹鼓", "脚刹泵", "转向万向节更换", "万向节",
    "前胎龟裂", "龟裂的前胎", "轮胎龟裂", "胎壁开裂", "鼓包的备胎",
    "ESP系统故障", "ESP传感器", "ABS故障码", "ABS泵", "ABS传感器", "ABS材质挡泥板及ABS泵",
    "转向柱总成", "转向节更换", "右前胎鼓包", "鼓包轮胎更换",
    "转向轴更换", "转向泵更换", "方向机总成", "转向管更换", "转向总成",
    "转向柱", "转向节", "转向机", "转向拉杆", "横拉杆", "球头", "羊角", "下摆臂", "控制臂",
    "悬架", "悬挂", "减震器", "轮胎鼓包", "鼓包轮胎", "胎鼓包", "轮胎裂纹", "胎侧鼓包", "胎面开裂",
    "制动液", "刹车油", "刹车片", "制动片", "制动摩擦片", "制动盘", "刹车盘", "制动分泵", "制动总泵",
    "故障码", "abs", "ABS", "ESP", "SRS", "安全气囊",
  ]) {
    check("AuditedItem", { ...bypass, rawName }, false, rawName);
  }
  for (const matchedStandardId of SAFETY_CRITICAL_STANDARD_IDS) {
    const critical = { ...guarded, rawName: "原厂配件更换", matchedStandardId };
    check("AuditedItem", critical, true, matchedStandardId);
    check("AuditedItem", { ...critical, safetyGuardTriggered: false }, false, "critical guard disabled");
    check("AuditedItem", {
      ...critical, safetyGuardTriggered: false, verdict: "suggest_cut", defaultCheckedToCut: true,
    }, false, "critical item classified as a cut");
  }
  check("AuditedItem", guarded, true, "guarded brake fluid");
  check("AuditedItem", { ...guarded, safetyGuardTriggered: true, defaultCheckedToCut: true }, false, "guarded cut");
  check("AuditedItem", { ...guarded, safetyGuardTriggered: true, verdict: "suggest_cut" }, false, "guarded verdict");

  for (const [invalidAt, label, mutate] of [
    ["stage1", "inverted line", result => { result.stage1.lineItems[0].box2d = [10, 0, 1, 2]; }],
    ["stage1", "empty privacy box", result => { result.stage1.privacyBoxes[0].box2d = [0, 5, 10, 5]; }],
    ["stage1", "duplicate line ID", result => { result.stage1.lineItems[3].id = "b1"; }],
    ["stage1", "page two restarted numbering", result => {
      result.stage1.lineItems[3].seq = 1;
      result.stage2.auditedItems[3].seq = 1;
    }],
    ["stage2", "brake fluid bypass without ID", result => { result.stage2.auditedItems[1] = bypass; }],
    ["stage2", "brake fluid bypass", result => {
      Object.assign(result.stage2.auditedItems[1], {
        matchedStandardId: "brake_fluid", safetyGuardTriggered: false, verdict: "suggest_cut", defaultCheckedToCut: true,
      });
    }],
    ["stage2", "guarded cut", result => { result.stage2.auditedItems[1].defaultCheckedToCut = true; }],
    ["stage2", "guarded verdict", result => { result.stage2.auditedItems[1].verdict = "suggest_cut"; }],
    ["stage2", "b3 checked", result => { result.stage2.auditedItems[2].defaultCheckedToCut = true; }],
    ["stage2", "negative minimum", result => { result.stage2.auditedItems[3].fairPriceMin = -10; }],
    ["stage2", "inverted prices", result => {
      Object.assign(result.stage2.auditedItems[3], { fairPriceMin: 240, fairPriceMax: 140 });
    }],
    ["final", "b2 mapped to b1", result => { result.stage2.auditedItems[1].itemId = "b1"; }],
    ["final", "unknown ID", result => { result.stage2.auditedItems[1].itemId = "missing"; }],
    ["final", "missing item", result => { result.stage2.auditedItems.pop(); }],
    ["final", "changed seq", result => { result.stage2.auditedItems[1].seq++; }],
    ["final", "changed name", result => { result.stage2.auditedItems[1].rawName = "其他"; }],
    ["final", "changed price", result => { result.stage2.auditedItems[1].quotedPrice++; }],
  ]) {
    const changed = structuredClone(sample);
    mutate(changed);
    check("Stage1Output", changed.stage1, invalidAt !== "stage1", label);
    check("Stage2Output", changed.stage2, invalidAt !== "stage2", label);
    check("FinalAuditResult", changed, false, label);
    check("AuditStreamEvent", { type: "complete", result: changed }, false, label);
  }
  const reordered = structuredClone(sample);
  reordered.stage2.auditedItems.reverse();
  check("FinalAuditResult", reordered, true, "display order may change");
}

async function checkSamples(defs, validator) {
  const { SAMPLES, SAMPLE_META, CYCLE_GUIDES, PRICE_BENCHMARKS, STANDALONE_REBUTTALS, KB_VERSION } =
    await import("../data/samples.ts");
  checkSemantics(defs, validator, SAMPLES);
  const kb = readData("benchmarks");
  const laws = readData("regulations");
  assert.deepEqual(SAFETY_CRITICAL_STANDARD_IDS, kb.items.filter(i => i.isSafetyCritical).map(i => i.standardId),
    "Safety-critical IDs differ from the benchmark library");
  assert.equal(visionVersion, PROMPT_VERSION);
  assert.equal(kb.kbVersion, KB_VERSION);
  assert.equal(laws.kbVersion, KB_VERSION);
  assert.deepEqual(kb.cycleGuides, CYCLE_GUIDES);
  assert.deepEqual(kb.quickBenchmarks, PRICE_BENCHMARKS);
  assert.deepEqual(laws.standaloneRebuttals, STANDALONE_REBUTTALS);
  assert.deepEqual(laws.whitelistLawCodes, laws.regulations.map(entry => entry.code));
  const checkCodes = codes => codes.forEach(code => assert(laws.whitelistLawCodes.includes(code), code));
  assert.equal(STANDALONE_REBUTTALS.length, 5);
  for (const card of STANDALONE_REBUTTALS) checkCodes(card.lawCodes);

  const standards = new Map(kb.items.map(item => [item.standardId, item]));
  assert.equal(kb.items.length, 20);
  assert.equal(standards.size, 20);
  const brakeGuidance = [
    ...Object.values(CYCLE_GUIDES),
    PRICE_BENCHMARKS.find(row => row.name.includes("制动液")).tip,
    standards.get("brake_fluid").evidenceNote,
    SAMPLES.bmw.stage2.auditedItems.find(item => item.itemId === "b2").plainReason,
  ];
  for (const cards of [STANDALONE_REBUTTALS, SAMPLES.bmw.stage2.rebuttalCards]) {
    const card = cards.find(row => row.advisorClaim.includes("刹车油"));
    brakeGuidance.push(card.userReply + card.legalOrTechBasis);
  }
  for (const guidance of brakeGuidance) {
    assert.match(guidance, /手册.*周期/);
    assert.match(guidance, /专业数字含水量检测仪/);
    assert.match(guidance, /3%\s*仅.*参考/);
    assert.doesNotMatch(guidance, /(?:>=?|≥|超过)\s*3%/);
  }
  for (const item of kb.items) {
    VerdictSchema.parse(item.defaultVerdict);
    assert(item.aliases.length && item.applicablePowertrains.length, item.standardId);
    for (const name of [item.displayName, ...item.aliases]) {
      assert.equal(SAFETY_CRITICAL_RAW_PATTERN.test(name), item.isSafetyCritical, name);
      assert.equal(isSafetyCriticalRawName(name), item.isSafetyCritical, name);
    }
    if (item.isSafetyCritical) assert.equal(item.defaultVerdict, "verify_evidence");
    for (const tier of VehicleTierSchema.options) {
      const { fairMin, fairMax, shopTypicalMin, shopTypicalMax } = item.priceRanges[tier];
      assert(0 <= fairMin && fairMin <= fairMax && 0 <= shopTypicalMin && shopTypicalMin <= shopTypicalMax,
        `${item.standardId} / ${tier}`);
    }
  }

  assert.deepEqual(Object.keys(SAMPLES).sort(), [...AuditSampleKeySchema.options].sort());
  for (const key of AuditSampleKeySchema.options) {
    const sample = SAMPLES[key];
    const meta = SAMPLE_META[key];
    const { stage1, stage2 } = sample;
    checkSearchRouting(key, sample, meta.vehicleContext.vehicleTier, kb.items);
    assert.deepEqual(FinalAuditResultSchema.parse(sample), sample);
    AuditStreamEventSchema.parse({ type: "complete", result: sample });
    assert.equal(sample.sampleKey, key);
    for (const obj of [sample, stage2, stage2.trace]) {
      assert.equal(obj.schemaVersion, SCHEMA_VERSION);
      assert.equal(obj.promptVersion, PROMPT_VERSION);
      assert.equal(obj.kbVersion, KB_VERSION);
    }
    const promptInput = {
      ...stage1, ...meta, allowedLawCodes: laws.whitelistLawCodes, liveSearchSnippets: [],
      matchedBenchmarks: stage2.auditedItems.map(item => {
        const standard = standards.get(item.matchedStandardId);
        return { itemId: item.itemId, ...standard, ...standard.priceRanges[meta.vehicleContext.vehicleTier] };
      }),
    };
    const prompt = buildStage2UserPrompt(promptInput);
    if (key === "bmw") checkPromptPrivacy(promptInput);
    for (const pii of [meta.plate, meta.phone, meta.owner]) {
      assert(!JSON.stringify(sample).includes(pii) && !prompt.includes(pii), `${key}: residual PII`);
    }
    for (const field of ["privacyBoxes", "box2d", "detectedMeta", meta.docNo, meta.dealer]) {
      assert(!prompt.includes(field), `${key}: unexpected Stage 2 context`);
    }
    for (const snippet of [meta.plate, meta.phone, "LSVAB123456789012", "车主姓名：" + meta.owner]) {
      assert.throws(() => buildStage2UserPrompt({
        ...promptInput, liveSearchSnippets: [{ itemId: stage1.lineItems[0].id, snippet }],
      }), /脱敏/);
    }
    for (const { box2d: [y1, x1, y2, x2], pageIndex } of [...stage1.privacyBoxes, ...stage1.lineItems]) {
      assert(pageIndex < meta.pages && y1 < y2 && x1 < x2, `${key}: invalid box`);
    }
    const total = stage1.lineItems.reduce((sum, line) => sum + line.quotedPrice, 0);
    assert.equal(total, meta.printedTotal);
    assert.equal(total, stage1.detectedMeta.totalQuotedOnSheet);
    assert.equal(total, stage2.summary.totalQuoted);
    assert.deepEqual(stage2.sumCheck, { extractedTotal: total, printedTotal: total, sumMismatch: false });
    for (const item of stage2.auditedItems) {
      const standard = standards.get(item.matchedStandardId);
      assert(standard?.aliases.includes(item.rawName), item.itemId);
      assert.equal(isSafetyCriticalRawName(item.rawName), standard.isSafetyCritical, item.itemId);
      if (standard.isSafetyCritical || item.safetyGuardTriggered) {
        assert.equal(item.safetyGuardTriggered, true);
        assert.equal(item.verdict, "verify_evidence");
        assert.equal(item.defaultCheckedToCut, false);
      }
      checkCodes(item.lawCodes);
    }
  }
}

async function main() {
  const output = JSON.stringify(generateSchema(), null, 2) + "\n";
  if (!process.argv.includes("--check")) {
    writeFileSync(target, output, "utf8");
    console.log(`Wrote docs/audit.schema.json (v${SCHEMA_VERSION})`);
    return;
  }
  const saved = readFileSync(target, "utf8");
  if (saved !== output) {
    throw new Error("docs/audit.schema.json is stale. Run node scripts/export_schema.mjs");
  }
  // Use the project's bundled validator on the checked-in JSON independently of Zod.
  const { default: validator } = await import("next/dist/compiled/schema-utils3/index.js");
  const { $defs } = JSON.parse(saved);
  checkGeometry($defs, validator);
  await checkSamples($defs, validator);
  console.log(`Schema ${SCHEMA_VERSION} is up to date. Validated ${AuditSampleKeySchema.options.length} samples.`);
}

if (import.meta.main) await main();
