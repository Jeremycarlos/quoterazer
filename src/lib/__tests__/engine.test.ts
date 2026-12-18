import test from "node:test";
import assert from "node:assert/strict";
import { SAMPLES } from "../../../data/samples.ts";
import { buildStage2UserPrompt } from "../../prompts/stage2.ts";
import { isSafetyCriticalRawName, AuditedItemSchema, FinalAuditResultSchema, type AuditedItem, type AuditRequest } from "../../types/audit.ts";
import {
  determineMaintenanceStage, getBenchmarkKB, matchBenchmarkItem, shouldTriggerLiveSearch,
} from "../rules.ts";
import {
  applySafetyGuardrail, applySafetyGuardrails, applySafetyGuardrailsToItems, getRegulationsKB,
  sanitizeAuditLawCitations, sanitizeLawCitationsInText,
  scrubPiiText, scrubStage1ForStage2, validateLawCodes,
} from "../guardrails.ts";
import { computeDeterministicConfidence } from "../confidence.ts";
import { computeSavingsSummary, computeSumCheck, estimateCostRmb } from "../pricing.ts";
import { createRateLimiter, defaultAuditRateLimiter } from "../rate-limit.ts";

const vehicle: AuditRequest["vehicleContext"] = {
  mileageKm: 39_999, vehicleAgeYears: 2.99, vehicleTier: "mainstream_ice", hasAbnormalSymptom: false,
};

test("ICE stays minor until either limit is reached", () => {
  assert.equal(determineMaintenanceStage(vehicle), "minor");
  assert.equal(determineMaintenanceStage({ ...vehicle, mileageKm: 40_000 }), "major");
  assert.equal(determineMaintenanceStage({ ...vehicle, vehicleTier: "luxury_bba", vehicleAgeYears: 3 }), "major");
});

test("EV stays regular until either major service limit is reached", () => {
  const ev = { ...vehicle, vehicleTier: "new_energy_ev" } as const;
  assert.equal(determineMaintenanceStage(ev), "ev_regular");
  assert.equal(determineMaintenanceStage({ ...ev, mileageKm: 40_000 }), "major");
  assert.equal(determineMaintenanceStage({ ...ev, vehicleAgeYears: 3 }), "major");
  assert.equal(determineMaintenanceStage({ ...ev, mileageKm: 80_000, vehicleAgeYears: 6 }), "major");
});

test("exact aliases survive OCR noise and resolve the correct tier", () => {
  for (const name of ["引擎深度SPA", "发 动 机·深度（ｓＰａ）", "缸内除碳"]) {
    const match = matchBenchmarkItem(name, "mainstream_ice");
    assert.equal(match.matchType, "exact_alias");
    assert.equal(match.standardId, "engine_carbon_clean");
  }
  const result = matchBenchmarkItem("刹车片", "luxury_bba");
  assert.equal(result.tierRange?.fairMax, 1100);
  assert.equal(result.item?.isSafetyCritical, true);
});

test("all KB aliases win over substring matches on applicable tiers", () => {
  for (const item of getBenchmarkKB().items) {
    for (const alias of item.aliases) {
      const tier = item.applicablePowertrains.includes("ice") ? "mainstream_ice" : "new_energy_ev";
      assert.equal(matchBenchmarkItem(alias, tier).standardId, item.standardId, alias);
    }
  }
});

test("fuzzy matching handles jargon and selects the longest package alias", () => {
  for (const [name, tier, id] of [
    ["三电高压调试", "new_energy_ev", "ev_deep_diagnostic"],
    ["节气门雾化", "mainstream_ice", "throttle_clean"],
    ["豪华发动机深度SPA套餐", "luxury_bba", "engine_carbon_clean"],
    ["更换空气滤芯+空调滤芯（套餐）", "mainstream_ice", "dual_filter"],
  ] as const) {
    const result = matchBenchmarkItem(name, tier);
    assert.equal(result.matchType, "fuzzy_alias");
    assert.equal(result.standardId, id);
  }
});

test("unknown and incompatible items route to search even at low prices", () => {
  for (const [name, tier] of [
    ["车载香氛模块", "mainstream_ice"], ["三电高压调试", "luxury_bba"], ["机油机滤", "new_energy_ev"],
  ] as const) {
    const result = matchBenchmarkItem(name, tier);
    assert.deepEqual(result, { matched: false, matchType: "none" });
    assert.deepEqual(shouldTriggerLiveSearch({ quotedPrice: 20 }, result), {
      shouldSearch: true, reason: "未命中本地基准库（长尾/冷门项目）",
    });
  }
});

test("hardware containing a service alias or keyword routes to live search", () => {
  for (const name of [
    "变速箱油底壳", "刹车片磨损传感器", "刹车油管", "更换变速箱油底壳垫", "火花塞套筒",
    "发动机冷却液温度传感器", "冷却液循环泵", "变速箱油电磁阀", "防冻液软管",
    "空调滤芯控制模块", "刹车油液位开关", "节气门雾化继电器", "火花塞线束", "冷却液 Sensor",
    "空调滤芯外壳", "冷却液储液罐", "空调滤芯盖板",
  ]) {
    const match = matchBenchmarkItem(name, "mainstream_ice");
    assert.deepEqual(match, { matched: false, matchType: "none" }, name);
    assert.equal(shouldTriggerLiveSearch({ quotedPrice: 99 }, match).shouldSearch, true);
  }
  assert.equal(matchBenchmarkItem("原厂发动机冷却液更换", "mainstream_ice").standardId, "coolant");
  assert.equal(matchBenchmarkItem("更换前后刹车片（含工时）", "mainstream_ice").standardId, "brake_pads");
  assert.equal(matchBenchmarkItem("原厂空调管路臭氧杀菌套餐", "mainstream_ice").standardId, "ac_deodorize");
  assert.equal(matchBenchmarkItem("空调管路臭氧杀菌", "mainstream_ice").matchType, "exact_alias");
  assert.equal(matchBenchmarkItem("空调管路臭氧杀菌（工时）", "mainstream_ice").standardId, "ac_deodorize");
});

test("legitimate service and OEM suffixes still allow fuzzy matches", () => {
  for (const [name, standardId] of [
    ["宝马 空滤 13717590597", "air_filter"],
    ["刹车片更换（含工时费）", "brake_pads"],
    ["空滤（含更换工时）", "air_filter"],
    ["机油机滤（基础保养）", "oil_filter_service"],
    ["原厂发动机深度SPA清洁套餐", "engine_carbon_clean"],
    ["发动机内部清洗套餐", "engine_internal_flush"],
    ["发动机深度清洗", "engine_internal_flush"],
    ["节气门深度清洗", "throttle_clean"],
    ["三元催化清洗套餐", "catalytic_clean"],
    ["发动机深度清洗套餐", "engine_internal_flush"],
    ["节气门精细清洗", "throttle_clean"],
  ]) {
    assert.equal(matchBenchmarkItem(name, "mainstream_ice").standardId, standardId, name);
  }
});

test("invoice lines need the full quantity and service covered by the benchmark", () => {
  for (const name of ["火花塞", "单支火花塞", "火花塞1支", "火花塞×2支", "火花塞（6支）"]) {
    assert.equal(matchBenchmarkItem(name, "mainstream_ice", "parts").matched, false, name);
  }
  for (const name of ["火花塞（4支）更换", "点火塞全套", "原厂铱金火花塞一套（4支）"]) {
    assert.equal(matchBenchmarkItem(name, "mainstream_ice", "parts").standardId, "spark_plug", name);
  }
  assert.equal(matchBenchmarkItem("刹车油", "mainstream_ice", "labor").matched, false);
  assert.equal(matchBenchmarkItem("机油机滤", "mainstream_ice", "parts").matched, false);
  assert.equal(matchBenchmarkItem("机油机滤", "mainstream_ice", "labor").matched, false);
  assert.equal(matchBenchmarkItem("机油机滤", "mainstream_ice", "package").standardId, "oil_filter_service");
});

test("search requires both strict price thresholds even for zero-cost upgrades", () => {
  const route = (name: string, quotedPrice: number) =>
    shouldTriggerLiveSearch({ quotedPrice }, matchBenchmarkItem(name, "mainstream_ice"));
  assert.deepEqual(route("空调滤芯", 500), { shouldSearch: false });
  assert.equal(route("空调滤芯", 500.01).shouldSearch, true);
  assert.equal(route("机油机滤", 580).shouldSearch, false);
  assert.equal(route("机油机滤", 900).shouldSearch, false);
  assert.equal(route("机油机滤", 900.01).shouldSearch, true);
  assert.equal(route("缸内除碳", 500).shouldSearch, false);
  assert.equal(route("缸内除碳", 999).shouldSearch, true);
});

const proposedCut: AuditedItem = {
  ...SAMPLES.corolla.stage2.auditedItems[1], rawName: "附加项目", matchedStandardId: undefined,
  isSafetyRelated: false, plainReason: "直接砍掉", symptomReason: "不用核实",
  fairPriceMin: 200, fairPriceMax: 450,
};
const normal = { hasAbnormalSymptom: false };

test("brake identifiers and raw safety terms block every proposed cut", () => {
  for (const change of [
    { matchedStandardId: "brake_fluid" }, { matchedStandardId: "brake_pads" },
    ...["刹车片", "制 动 液", "Ａ Ｂ Ｓ 检测", "轮胎鼓包", "转向机", "悬架", "OBD C 0 0 3 1"].map(rawName => ({ rawName })),
  ]) {
    const result = applySafetyGuardrail({ ...proposedCut, ...change }, normal);
    assert.ok(result.triggered);
    const item = AuditedItemSchema.parse(result.item);
    assert.equal(item.verdict, "verify_evidence");
    assert.equal(item.safetyGuardTriggered, true);
    assert.equal(item.isSafetyRelated, true);
    assert.equal(item.defaultCheckedToCut, false);
    assert.equal(item.shortTag, "需索证核实");
    assert.deepEqual([item.fairPriceMin, item.fairPriceMax], [200, 450]);
    assert.match(item.plainReason, /证据|检测/);
    assert.doesNotMatch(item.symptomReason ?? "", /不用核实/);
    assert.equal(computeSavingsSummary([item]).rawCut, 0);
  }
});

test("diagnostic evidence guards affected lines even with a false alert flag", () => {
  const context = { ...normal, hasFaultOrSafetyAlert: false, diagnosticNotes: ["P0302 缺火", "ABS 报警"] };
  assert.ok(applySafetyGuardrail({ ...proposedCut, rawName: "火花塞" }, context).triggered);
  assert.equal(applySafetyGuardrail({ ...proposedCut, rawName: "空调清洗" }, context).triggered, false);
});

test("symptom, benchmark and previous safety flags independently override the model", () => {
  const related = { ...proposedCut, isSafetyRelated: true };
  assert.equal(applySafetyGuardrail(related, normal).triggered, false);
  assert.ok(applySafetyGuardrail(related, { hasAbnormalSymptom: true }).triggered);
  assert.ok(applySafetyGuardrail(proposedCut, { ...normal, isBenchmarkSafetyCritical: true }).triggered);
  assert.ok(applySafetyGuardrail({ ...proposedCut, safetyGuardTriggered: true }, normal).triggered);
});

test("symptoms protect sensitive IDs and raw terms despite a false model flag", () => {
  const symptoms = { hasAbnormalSymptom: true };
  for (const matchedStandardId of [
    "spark_plug", "throttle_clean", "engine_carbon_clean", "engine_internal_flush",
    "coolant", "transmission_fluid", "ev_deep_diagnostic",
  ]) {
    const result = applySafetyGuardrail({ ...proposedCut, matchedStandardId }, symptoms);
    assert.equal(result.item.verdict, "verify_evidence", matchedStandardId);
    assert.equal(result.item.defaultCheckedToCut, false);
  }
  for (const rawName of [
    "火 花 塞", "节气门", "发动机", "引擎", "冷却液", "变速箱", "轮胎", "三电", "电池",
    "悬架", "转向", "异响", "抖动", "故障", "失火", "亮灯",
  ]) {
    assert.ok(applySafetyGuardrail({ ...proposedCut, rawName }, symptoms).triggered, rawName);
  }
  assert.equal(applySafetyGuardrail({ ...proposedCut, rawName: "空调清洗" }, symptoms).triggered, false);
});

test("an alert with no usable notes guards even an otherwise unrelated line", () => {
  for (const diagnosticNotes of [undefined, [], [" ", "\t\n"]]) {
    const result = applySafetyGuardrail(proposedCut, { ...normal, hasFaultOrSafetyAlert: true, diagnosticNotes });
    assert.ok(result.triggered);
    assert.equal(result.item.verdict, "verify_evidence");
    assert.equal(result.item.defaultCheckedToCut, false);
  }
});

test("quote alerts require actual note attribution even if a brake item is already guarded", () => {
  const sample = SAMPLES.bmw;
  const items = sample.stage2.auditedItems;
  const alert = { ...normal, hasFaultOrSafetyAlert: true, diagnosticNotes: ["无法定位的报警"] };
  const auditedItems = applySafetyGuardrails(items, alert);
  assert.equal(auditedItems.length, items.length);
  for (const item of auditedItems) {
    assert.equal(item.verdict, "verify_evidence");
    assert.ok(item.safetyGuardTriggered);
    assert.equal(item.defaultCheckedToCut, false);
  }
  FinalAuditResultSchema.parse({
    ...sample, stage1: { ...sample.stage1, detectedMeta: alert }, stage2: { ...sample.stage2, auditedItems },
  });
  const targeted = applySafetyGuardrails(items, { ...alert, diagnosticNotes: ["P0301 缺火"] });
  assert.ok(targeted.find(item => item.matchedStandardId === "spark_plug")?.safetyGuardTriggered);
  assert.equal(targeted.find(item => item.matchedStandardId === "dual_filter")?.verdict, "negotiate_or_diy");
  assert.equal(applySafetyGuardrails([proposedCut], normal)[0].verdict, "suggest_cut");
});

test("an unlocated alert guards the entire quote only if no line triggered", () => {
  const sample = SAMPLES.corolla;
  const items = sample.stage2.auditedItems;
  const alert = { ...normal, hasFaultOrSafetyAlert: true, diagnosticNotes: ["未知系统告警"] };
  for (const diagnosticNotes of [undefined, [], alert.diagnosticNotes]) {
    const context = { ...alert, diagnosticNotes };
    const auditedItems = applySafetyGuardrailsToItems(items, context);
    assert.equal(auditedItems.length, items.length);
    for (const item of auditedItems) {
      assert.equal(item.verdict, "verify_evidence");
      assert.equal(item.safetyGuardTriggered, true);
      assert.equal(item.defaultCheckedToCut, false);
    }
    FinalAuditResultSchema.parse({
      ...sample, stage1: { ...sample.stage1, detectedMeta: context }, stage2: { ...sample.stage2, auditedItems },
    });
  }
  const spark = { ...proposedCut, matchedStandardId: "spark_plug" };
  const unrelated = { ...proposedCut, itemId: "other" };
  const targeted = applySafetyGuardrailsToItems([spark, unrelated], { ...alert, diagnosticNotes: ["P0301"] });
  assert.deepEqual(targeted.map(item => item.safetyGuardTriggered), [true, false]);
  const brake = { ...proposedCut, matchedStandardId: "brake_pads" };
  assert.equal(applySafetyGuardrailsToItems([brake, unrelated], alert)[1].verdict, "suggest_cut");
  assert.equal(applySafetyGuardrailsToItems([unrelated], normal)[0].verdict, "suggest_cut");
});

test("selection defaults are repaired for every unguarded verdict", () => {
  for (const [verdict, expected] of [
    ["standard_keep", false], ["verify_evidence", false], ["suggest_cut", true], ["negotiate_or_diy", true],
  ] as const) {
    const result = applySafetyGuardrail({ ...proposedCut, verdict, defaultCheckedToCut: !expected }, normal);
    assert.equal(result.item.defaultCheckedToCut, expected);
    assert.equal(result.triggered, false);
  }
});

const promptBase = {
  vehicleContext: vehicle, maintenanceStage: "minor" as const,
  matchedBenchmarks: [], liveSearchSnippets: [], allowedLawCodes: [],
};
const line = SAMPLES.corolla.stage1.lineItems[0];

test("OCR variants are masked and accepted by the real Stage 2 prompt", () => {
  for (const [type, value] of [
    ["plate", "京A12345"], ["plate", "粤BD12345"], ["plate", "沪 A · 1 2 3 4 5"],
    ["plate", "车牌号：浙-A·12345F"], ["plate", "川Ａ１２３４５"],
    ["vin", "LSVAB4187C2181234"], ["vin", "车架号(VIN)：L S V A B 4 1 8 7 C 2 1 8 1 2 3 4"],
    ["phone", "+86 138-0013-8000"], ["phone", "联系电话：(010) 1234-5678"],
    ["phone", "座机：021-87654321"], ["name", "车主张三"], ["name", "联系人：王小明"],
    ["name", "客 户（李 四）"], ["name", "送修人：Alice Chen"],
    ["data_url", "data:image/png;base64,aGVsbG8="],
  ] as const) {
    const result = scrubPiiText(value + " 刹车异响");
    assert.ok(result.piiFound && result.matchedTypes.includes(type), value);
    assert.match(result.scrubbed, /\[已脱敏\]/);
    assert.ok(result.scrubbed.endsWith("刹车异响"), value);
    assert.doesNotThrow(() => buildStage2UserPrompt({
      ...promptBase, lineItems: [{ ...line, rawName: result.scrubbed }],
    }));
  }
});

test("compound contact labels and their names are masked together", () => {
  for (const text of ["联系人姓名：王建国", "联系人姓名：张三", "联络人名称：李四", "送修人姓名：王五", "联系人 姓名: Alice Chen"]) {
    assert.deepEqual(scrubPiiText(text), { scrubbed: "[已脱敏]", piiFound: true, matchedTypes: ["name"] }, text);
  }
});

test("a phone field joined to an owner's name cannot hide the name", () => {
  for (const text of ["车主张三联系电话：13800138000", "车主王建国手机：13800138000"]) {
    const result = scrubPiiText(text + " 胎侧开裂");
    assert.doesNotMatch(result.scrubbed, /张三|王建国|13800138000/);
    assert.deepEqual(new Set(result.matchedTypes), new Set(["name", "phone"]));
    assert.ok(result.scrubbed.endsWith("胎侧开裂"));
  }
});

test("a plate ends before a measurement or an OCR-spaced fault code", () => {
  for (const evidence of [" 4.2% 制动液含水量", " P 0 3 0 1", "4.2% 制动液含水量", "P 0 3 0 1", " 2 mm"]) {
    assert.equal(scrubPiiText("车牌：京A12345" + evidence).scrubbed, "[已脱敏]" + evidence);
  }
  for (const serial of ["D12345", "D 1 2 3 4 5", "1 2 3 4 5 F", "12345X"]) {
    assert.equal(scrubPiiText("车牌：粤B" + serial + " 4.2%").scrubbed, "[已脱敏] 4.2%");
    assert.equal(scrubPiiText("车牌：粤B" + serial + "P0301").scrubbed, "[已脱敏]P0301");
  }
});

test("name redaction preserves adjacent safety warnings that still trigger the guard", () => {
  for (const warning of ["胎侧开裂", "高压绝缘异常", "胎壁鼓包", "安全气囊故障", "系统报警"]) {
    const { scrubbed } = scrubPiiText("车主张三" + warning);
    assert.equal(scrubbed, "[已脱敏]" + warning);
    assert.ok(applySafetyGuardrail({ ...proposedCut, rawName: scrubbed }, normal).triggered);
  }
});

test("wrapped data URLs leave no payload and keep following diagnostic text", () => {
  for (const payload of ["aGVs\nbG8=", "\r\n  QUJD\r\n  REVG\r\n  Rw==", "/9j/\n4AAQ\nSkZJ"]) {
    const result = scrubPiiText("图片 data:image/png;base64," + payload + "；胎侧开裂");
    assert.deepEqual(result.matchedTypes, ["data_url"]);
    assert.equal(result.scrubbed, "图片 [已脱敏]；胎侧开裂");
  }
  assert.equal(scrubPiiText("data:image/png;base64,aGVsbG8=\nP0301 失火").scrubbed, "[已脱敏]\nP0301 失火");
  assert.equal(scrubPiiText("data:image/png;base64,QUJD\nREVG\nP0301 失火").scrubbed, "[已脱敏]\nP0301 失火");
  assert.equal(scrubPiiText("data:image/png;base64,QUJD\nREVG\nP 0 3 0 1").scrubbed, "[已脱敏]\nP 0 3 0 1");
  assert.equal(scrubPiiText("data:image/png;base64,QUJD\nRA=\n=；报警").scrubbed, "[已脱敏]；报警");
});

test("name redaction keeps adjacent Chinese diagnostics and Latin fault codes", () => {
  for (const [text, evidence] of [
    ["车主张三火花塞失火", "火花塞失火"], ["送修人姓名：赵六节气门异常", "节气门异常"],
    ["联系人：Alice Chen P0301", " P0301"], ["联络人：Jean Lee U0121 报警", " U0121 报警"],
    ["联系人：Alice Chen C0031", " C0031"], ["联系人：Max Li B1000", " B1000"],
    ["联络人姓名: Alice Chen P0A80", " P0A80"], ["车主：Alice ChenP0301", "P0301"],
    ["车主张三高压绝缘异常", "高压绝缘异常"], ["车主张三火 花 塞失火", "火 花 塞失火"],
  ]) {
    const { scrubbed } = scrubPiiText(text);
    assert.equal(scrubbed, "[已脱敏]" + evidence, text);
    assert.doesNotThrow(() => buildStage2UserPrompt({
      ...promptBase, lineItems: [line], diagnosticContext: { diagnosticNotes: [scrubbed] },
    }));
    assert.ok(applySafetyGuardrail({ ...proposedCut, rawName: scrubbed },
      { hasAbnormalSymptom: true }).triggered);
  }
});

test("part numbers, barcodes and diagnostic descriptions survive scrubbing", () => {
  for (const text of [
    "宝马 空滤 13717590597", "条码 1380013800012", "客户：刹车异响", "客户：发动机抖动",
    "车主手册", "车主自带机油", "驾驶员侧安全气囊",
  ]) {
    assert.deepEqual(scrubPiiText(text), { scrubbed: text, matchedTypes: [], piiFound: false });
  }
  assert.ok(scrubPiiText("联系电话 空滤 13717590597").piiFound);
});

test("projection removes metadata, scrubs every text field and preserves diagnostic meaning", () => {
  const result = scrubStage1ForStage2({
    ...SAMPLES.corolla.stage1,
    detectedMeta: {
      dealerName: "private", docNo: "internal", docDate: "yesterday", hasFaultOrSafetyAlert: true,
      diagnosticNotes: ["车主张三刹车异响", "空滤 13717590597", "客户：发动机抖动"],
    },
    lineItems: [{ ...line, id: "13800138000", rawName: "京A12345 空滤 13717590597" }],
  }, { ...vehicle, vehicleModelHint: "卡罗拉 VIN LSVAB4187C2181234" });
  assert.equal(result.piiScrubbed, true);
  assert.equal(result.stage2PromptContextRedacted, true);
  assert.ok(result.scrubbedCount >= 5);
  assert.deepEqual(Object.keys(result.lineItems[0]).sort(),
    ["category", "id", "ocrConfidence", "quotedPrice", "rawName", "seq"]);
  assert.equal(result.diagnosticContext.hasFaultOrSafetyAlert, true);
  assert.doesNotMatch(JSON.stringify(result), /privacyBoxes|box2d|dealerName|docNo|docDate|张三|13800138000|京A12345|LSVAB/);
  assert.doesNotMatch(JSON.stringify(result.diagnosticContext), /13717590597/);
  const prompt = buildStage2UserPrompt({ ...promptBase, ...result });
  assert.match(prompt, /刹车异响/);
  assert.match(prompt, /空滤 13717590597/);
  assert.match(prompt, /客户：发动机抖动/);
});

test("adjacent OCR fields leave no phone fragments or lost diagnostic words", () => {
  const result = scrubPiiText("车牌号 沪A12345 13800138000 车主：张三 联系人：李四 客户：发动机抖动");
  assert.deepEqual(new Set(result.matchedTypes), new Set(["plate", "phone", "name"]));
  assert.doesNotMatch(result.scrubbed, /\d|张三|李四/);
  assert.match(result.scrubbed, /发动机抖动/);
  assert.equal(scrubPiiText("电话：12345678").scrubbed, "[已脱敏]");
  assert.equal(scrubPiiText("车牌 沪A 98765X").scrubbed, "[已脱敏]");
});

test("redaction keeps surrounding parts, fault systems and symptoms intact", () => {
  for (const [input, keep] of [
    ["车主：张三丰 空滤 13717590597", "空滤 13717590597"],
    ["车主张三转向沉重", "转向沉重"],
    ["车主: 阿卜杜拉·买买提 制动液", "制动液"],
    ["客户：John Smith ABS 报警", "ABS 报警"],
    ["制动液 data:image/jpeg;base64,/9j/4AAQSkZJRg==；ABS报警", "ABS报警"],
  ]) {
    const result = scrubPiiText(input);
    assert.ok(result.scrubbed.includes(keep), input);
    assert.doesNotMatch(result.scrubbed, /张三|买买提|John|Smith|base64/);
    assert.equal(scrubPiiText(result.scrubbed).piiFound, false);
  }
  for (const description of ["新 BMW325Li 机油", "换新B12345滤芯", "新AB1234配件"]) {
    assert.equal(scrubPiiText(description).scrubbed, description);
  }
});

test("a labeled mobile is never partially masked as a local landline", () => {
  for (const number of ["电话：138 0013 8000", "联系电话：138-1234-5678", "电话：+86 138 0013 8000"]) {
    const result = scrubPiiText(number + " 刹车异响");
    assert.deepEqual(result.matchedTypes, ["phone"]);
    assert.doesNotMatch(result.scrubbed, /\d/);
    assert.match(result.scrubbed, /刹车异响/);
  }
  assert.equal(scrubPiiText("客户：OBD C0031").scrubbed, "客户：OBD C0031");
});

test("mixed receipt fields preserve diagnostics and unique prompt line IDs", () => {
  const projected = scrubStage1ForStage2({
    ...SAMPLES.corolla.stage1,
    lineItems: [
      { ...line, id: "13800138000", rawName: "车主：张三，客户：发动机抖动" },
      { ...line, id: "13900139000", seq: 2, rawName: "客户：刹车异响，车牌：沪A12345" },
    ],
  }, vehicle);
  assert.equal(new Set(projected.lineItems.map(item => item.id)).size, 2);
  const prompt = buildStage2UserPrompt({ ...promptBase, ...projected });
  assert.match(prompt, /客户：刹车异响/);
  assert.match(prompt, /客户：发动机抖动/);
  assert.doesNotMatch(prompt, /张三|13800138000|13900139000|沪A12345/);
});

const fakeCode = "《汽车消费保护法》第九十九条";
const realCode = "《机动车维修管理规定》第五条";

test("law whitelist accepts exact codes only", () => {
  assert.ok(validateLawCodes(getRegulationsKB().whitelistLawCodes).allValid);
  assert.deepEqual(validateLawCodes([realCode, fakeCode, "GB/T 18344 "]), {
    validCodes: [realCode], strippedCodes: [fakeCode, "GB/T 18344 "], allValid: false,
  });
});

test("fabricated prose citations are removed even when absent from lawCodes", () => {
  const result = sanitizeAuditLawCitations({
    ...proposedCut, lawCodes: [fakeCode, realCode], citationNote: realCode + " 和 " + fakeCode,
    plainReason: "依据GB/T 99999-2024及第88条", symptomReason: "GB/T 18344",
    evWarrantyTip: "见《伪造法》第五条",
  });
  assert.deepEqual(result.item.lawCodes, [realCode]);
  assert.ok(result.strippedCodes.includes(fakeCode));
  assert.ok(result.item.citationNote.includes(realCode));
  assert.equal(result.item.symptomReason, "GB/T 18344");
  assert.doesNotMatch(JSON.stringify(result.item), /汽车消费保护法|99999|88条|伪造法/);
});

test("citation validation rejects entire unlisted articles, titles and standards", () => {
  for (const code of [
    realCode + "第二款", realCode + "之二第3款第4项", "第九条第一款第二项", "《汽车消费保护法》",
    "GB 99999-2025", "GB/T 18344-2099", "GB／Z 1234.2—2024", "JT/T 123-2020", "QC/T 9999",
    "DB11/T 1234-2024", "DB 12345-2024", "DB31 123-2024", realCode + "第三款第（一）项",
  ]) {
    const result = sanitizeAuditLawCitations({
      ...proposedCut, lawCodes: [], citationNote: "依据" + code + "核实",
    });
    assert.deepEqual(result.strippedCodes, [code]);
    assert.equal(result.item.citationNote, "依据[未核实引用已移除]核实");
  }
  const citationNote = realCode + "、GB/T 18344，参见随车《保养手册》";
  const valid = sanitizeAuditLawCitations({ ...proposedCut, lawCodes: [], citationNote });
  assert.equal(valid.item.citationNote, citationNote);
  assert.deepEqual(valid.strippedCodes, []);
});

test("free text rejects full citations and literal rejected IDs while keeping verified references", () => {
  const valid = [...getRegulationsKB().whitelistLawCodes, "《保养手册》"].join("、");
  assert.equal(sanitizeLawCitationsInText(valid), valid);
  for (const code of ["GB 12345-2024", "JT/T 123-2024", "QC/T 123", "DB44/T 123-2024", realCode + "第三款"]) {
    assert.equal(sanitizeLawCitationsInText("见" + code + "。"), "见[未核实引用已移除]。");
  }
  const rejected = "FAKE.ACT(1)";
  assert.equal(sanitizeLawCitationsInText(rejected + "及" + rejected, [rejected, ""]),
    "[未核实引用已移除]及[未核实引用已移除]");
  const result = sanitizeAuditLawCitations({ ...proposedCut, lawCodes: [rejected], plainReason: "依据" + rejected });
  assert.equal(result.item.plainReason, "依据[未核实引用已移除]");
});

test("confidence uses inclusive OCR boundaries, evidence counts and vehicle completeness", () => {
  for (const [ocrConfidence, matchedBenchmark, liveSearchCount, hasCompleteVehicleContext, expected] of [
    [0.85, true, 0, true, "high"], [0.85, false, 2, true, "high"],
    [0.85, true, 0, false, "medium"], [0.99, false, 1, true, "medium"],
    [0.849, true, 0, true, "medium"], [0.65, false, 1, false, "medium"],
    [0.649, true, 2, true, "low"], [1, false, 0, true, "low"],
  ] as const) {
    const result = computeDeterministicConfidence({
      ocrConfidence, matchedBenchmark, liveSearchCount, hasCompleteVehicleContext,
    });
    assert.equal(result.confidence, expected);
    assert.ok(result.confidenceReason.includes(String(ocrConfidence)));
    assert.match(result.confidenceReason, /基准库/);
    assert.match(result.confidenceReason, /车况|里程/);
    assert.ok(result.confidenceReason.includes(liveSearchCount + " 条"));
  }
});

test("sum check tolerates one cent and handles missing printed totals", () => {
  const rows = [{ quotedPrice: 0.1 }, { quotedPrice: 0.2 }];
  assert.deepEqual(computeSumCheck(rows, 0.3), { extractedTotal: 0.3, printedTotal: 0.3, sumMismatch: false });
  assert.equal(computeSumCheck(rows, 0.31).sumMismatch, false);
  assert.equal(computeSumCheck(rows, 0.32).sumMismatch, true);
  assert.equal(computeSumCheck(rows, 0).sumMismatch, true);
  assert.deepEqual(computeSumCheck(rows), { extractedTotal: 0.3, printedTotal: null, sumMismatch: false });
  assert.equal(computeSumCheck(rows, null).sumMismatch, false);
});

test("live quote checks use zero tolerance and still sum decimal prices exactly", () => {
  const rows = [{ quotedPrice: 0.1 }, { quotedPrice: 0.2 }];
  const strict = { toleranceCents: 0 };
  assert.equal(computeSumCheck(rows, 0.3, strict).sumMismatch, false);
  assert.equal(computeSumCheck(rows, 0.31, strict).sumMismatch, true);
  assert.equal(computeSumCheck(rows, 0.29, strict).sumMismatch, true);
  assert.equal(computeSumCheck(rows, null, strict).sumMismatch, false);
});

test("repeated decimal prices preserve the exact one-cent tolerance", () => {
  const rows = Array.from({ length: 9 }, () => ({ quotedPrice: 48.90 }));
  assert.deepEqual(computeSumCheck(rows, 440.11), {
    extractedTotal: 440.10, printedTotal: 440.11, sumMismatch: false,
  });
  assert.equal(computeSumCheck(rows, 440.12).sumMismatch, true);
  assert.equal(computeSumCheck(rows, 440.09).sumMismatch, false);
  assert.equal(computeSumCheck(rows, 440.08).sumMismatch, true);
});

test("sum mismatches above one cent are not rounded down to a pass", () => {
  assert.equal(computeSumCheck([{ quotedPrice: 500 }], 500.011).sumMismatch, true);
});

test("six equal prices tolerate exactly one cent in either direction", () => {
  const rows = Array.from({ length: 6 }, () => ({ quotedPrice: 12.82 }));
  assert.deepEqual(computeSumCheck(rows, 76.93), { extractedTotal: 76.92, printedTotal: 76.93, sumMismatch: false });
  assert.equal(computeSumCheck(rows, 76.91).sumMismatch, false);
  assert.equal(computeSumCheck(rows, 76.94).sumMismatch, true);
  assert.equal(computeSumCheck(rows, 76.9300001).sumMismatch, true);
  assert.equal(computeSumCheck([{ quotedPrice: 1e-7 }], 0.0100001).sumMismatch, false);
  assert.equal(computeSumCheck([{ quotedPrice: 1e-7 }], 0.0100002).sumMismatch, true);
});

for (const [key, totalQuoted, rawCut, storePay, min, max] of [
  ["corolla", 1860, 1380, 480, 1330, 1355],
  ["bmw", 4680, 1260, 3420, 1020, 1120],
  ["byd", 1420, 900, 520, 900, 900],
] as const) {
  test(key + " savings deduct only DIY replacement costs", () => {
    assert.deepEqual(computeSavingsSummary(SAMPLES[key].stage2.auditedItems), {
      totalQuoted, rawCut, storePay, estimatedSavingsMin: min, estimatedSavingsMax: max, overallRiskLevel: "high",
    });
  });
}

test("manual selection replaces defaults and net savings cannot be negative", () => {
  const items = SAMPLES.corolla.stage2.auditedItems;
  assert.equal(computeSavingsSummary(items, new Set()).storePay, 1860);
  const diy = { ...items[4], quotedPrice: 20 };
  const summary = computeSavingsSummary([...items.slice(0, 4), diy], new Set([diy.itemId]));
  assert.equal(summary.rawCut, 20);
  assert.equal(summary.estimatedSavingsMin, 0);
  assert.equal(summary.estimatedSavingsMax, 0);
});

test("risk uses the cut fraction, absolute amount and verification status", () => {
  const [keep, verify] = SAMPLES.bmw.stage2.auditedItems;
  const risk = (cut: number, kept: number) => computeSavingsSummary([
    { ...proposedCut, quotedPrice: cut }, { ...keep, quotedPrice: kept },
  ]).overallRiskLevel;
  assert.equal(risk(350, 650), "high");
  assert.equal(risk(349, 651), "medium");
  assert.equal(risk(500, 2000), "high");
  assert.equal(computeSavingsSummary([verify]).overallRiskLevel, "medium");
  assert.equal(computeSavingsSummary([keep]).overallRiskLevel, "low");
  assert.equal(computeSavingsSummary([]).overallRiskLevel, "low");
});

test("model cost uses per-stage usage, rounds once and adds Tavily calls", () => {
  const usage = {
    stage1Model: "google/gemini-2.5-flash", stage2Model: "deepseek-chat",
    inputTokens: 3000, outputTokens: 1500, stage1InputTokens: 1000, stage1OutputTokens: 500,
  };
  assert.equal(estimateCostRmb(usage), 0.0232);
  assert.equal(estimateCostRmb({ ...usage, stage2InputTokens: 2000, stage2OutputTokens: 1000,
    stage2Model: "deepseek-v3", liveSearchCalls: 2 }), 0.0632);
  assert.equal(estimateCostRmb({ ...usage, stage1InputTokens: 0, stage1OutputTokens: 0 }), 0.018);
});

test("aggregate token estimates cover each model without double counting", () => {
  for (const [model, cost] of [
    ["gemini-2.5-flash", 20.16], ["qwen2.5-vl-72b-instruct", 64], ["gpt-4o-mini", 5.4],
    ["deepseek-v3", 10], ["qwen-plus", 2.8], ["dashscope/qwen-vl-max", 12], ["claude-sonnet", 129.6],
  ] as const) {
    assert.equal(estimateCostRmb({
      stage1Model: model, stage2Model: model, inputTokens: 1_000_000, outputTokens: 1_000_000,
    }), cost);
  }
});

test("sixth request is blocked per IP without extending the sliding window", () => {
  const limiter = defaultAuditRateLimiter;
  limiter.reset();
  for (let n = 0; n < 5; n++) {
    assert.deepEqual(limiter.check("a", n * 1000), {
      allowed: true, remaining: 4 - n, resetAtMs: 60_000, retryAfterSec: 0,
    });
  }
  assert.deepEqual(limiter.check("a", 59_999), {
    allowed: false, remaining: 0, resetAtMs: 60_000, retryAfterSec: 1,
  });
  assert.ok(limiter.check("b", 59_999).allowed);
  assert.deepEqual(limiter.check("a", 60_000), {
    allowed: true, remaining: 0, resetAtMs: 61_000, retryAfterSec: 0,
  });
  assert.equal(limiter.check("a", 60_001).allowed, false);
  limiter.reset();
});

test("bounded limiter evicts oldest inactive keys and supports reset", () => {
  const limiter = createRateLimiter({ maxRequests: 1, windowMs: 2500, maxEntries: 2 });
  limiter.check("a", 0);
  limiter.check("b", 100);
  limiter.check("c", 200);
  assert.equal(limiter.check("b", 201).retryAfterSec, 3);
  assert.ok(limiter.check("a", 202).allowed);
  limiter.reset();
  assert.ok(limiter.check("a", 203).allowed);
});

test("each abnormal diagnostic clause must have a matching item", () => {
  const rows = [{ ...proposedCut, rawName: "刹车片" }, { ...proposedCut, rawName: "空调清洗" }];
  for (const diagnosticNotes of [["ABS报警", "P0420"], ["ABS报警，P0420"], ["ABS报警；P0420"], ["ABS报警、P0420"]]) {
    const guarded = applySafetyGuardrails(rows, { ...normal, hasFaultOrSafetyAlert: true, diagnosticNotes });
    assert.ok(guarded.every(i => i.safetyGuardTriggered && !i.defaultCheckedToCut), diagnosticNotes.join());
  }
  const unflagged = applySafetyGuardrails(rows, { ...normal, diagnosticNotes: ["ABS报警", "P0420"] });
  assert.ok(unflagged.every(i => i.safetyGuardTriggered));
  const targeted = applySafetyGuardrails(rows, {
    ...normal, hasFaultOrSafetyAlert: true, diagnosticNotes: ["ABS报警，发动机正常", "C0031"],
  });
  assert.deepEqual(targeted.map(i => i.safetyGuardTriggered), [true, false]);
});

test("all severe tire findings trigger the runtime guard", () => {
  for (const damage of ["损伤", "破损", "割伤", "磨损超限", "露帘线", "磨损超限露帘线"]) {
    assert.equal(isSafetyCriticalRawName("轮胎" + damage), true);
  }
});

test("compound services only match a whole package alias", () => {
  for (const join of ["+", "＋", "/", "、", "及", "与", "含"]) {
    const match = matchBenchmarkItem("机油机滤" + join + "空调滤芯套餐", "mainstream_ice");
    assert.equal(match.matched, false, join);
    assert.equal(shouldTriggerLiveSearch({ quotedPrice: 100 }, match).shouldSearch, true);
  }
  assert.equal(matchBenchmarkItem("空气滤芯+空调滤芯", "mainstream_ice").standardId, "dual_filter");
});

test("real 4S carbon and fuel cleaning keywords match targeted services without capturing unrelated packages", () => {
  assert.equal(matchBenchmarkItem("干冰+机舱清洗 4缸（Q3活动/集采）", "luxury_bba", "package").standardId, "engine_carbon_clean");
  assert.equal(matchBenchmarkItem("燃油系统养护（集采）(YH2)：1600元", "luxury_bba", "package").standardId, "engine_carbon_clean");
  assert.equal(matchBenchmarkItem("干冰清洗底盘防锈套餐", "mainstream_ice", "package").matched, false);
});
