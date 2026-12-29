import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { act, createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SAMPLE_META, SAMPLES, STANDALONE_REBUTTALS } from "../../../data/samples.ts";
import type { AuditReviewState } from "../../components/DraggableAuditDrawer.tsx";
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
import * as review from "../audit-review.ts";
import {
  detectPrivacyFromOcrTokens, extractVehicleFromOcrTokens, parseAliyunOcrResponse, signAliyunAcs3Request, unionTokenBoxes,
} from "../ocr-provider.ts";
import * as prep from "../image-prep.ts";
import type { RebuttalCard, TeleprompterSummary } from "../audit-review.ts";
import {
  buildBoundedAuditContext, CaptureSheet, clampLightboxZoom, computeAuditSummary, computePinchZoom, CopilotChatSheet, CopyButton, CycleGuideSheet,
  DraggableAuditDrawer, elements, GarageSheet, HomeDashboard, LaserScanTransition, OriginalReceiptModal,
  PmTelemetrySheet, PriceLookupSheet, QuoteRazorApp, renderProbe, renderSheetProbe, resolveAuditBadge, rotateStroke90, SharePosterSheet,
  SpatialReceiptCanvas, validateVehicleInputs,
} from "./react-fixture.ts";
import manifest from "../../app/manifest.ts";

const { buildDynamicRebuttals, buildTeleprompterScript, inferVehicleTierFromModel, teleprompterStatus } = review;

const vehicle: AuditRequest["vehicleContext"] = {
  mileageKm: 39_999, vehicleAgeYears: 2.99, vehicleTier: "mainstream_ice", hasAbnormalSymptom: false,
};

test("model hints prioritize EV models over luxury badges", () => {
  for (const model of [
    "红旗 EQM5", "比亚迪 元PLUS", "汉EV", "BEV", "Tesla Model 3", "model Y", "NIO ET5",
    "小米 SU7", "大众 ID.4", "ＢＭＷ i3", "宝马 iX", "BMW iX3", "Mercedes-Benz EQE 350", "Audi Q4 e-tron",
    "BMW i4", "宝马 i5", "BMW i7", "小米 YU7", "比亚迪 海豹 EV", "宋 EV", "ID.7", "Model S", "Model X", "问界 纯电",
  ]) assert.equal(inferVehicleTierFromModel(model), "new_energy_ev", model);
});

test("mixed-powertrain brands and hybrid cues cannot imply a pure EV", () => {
  for (const model of [
    "比亚迪", "比亚迪 F3", "比亚迪 宋PLUS DM-i", "BYD", "问界 M7", "深蓝", "零跑", "阿维塔", "哪吒",
    "电动", "EV", "现代 iX", "现代 ix3", "NIOX", "ET50", "ID.70",
  ]) assert.equal(inferVehicleTierFromModel(model), null, model);
  for (const cue of ["DM-i", "DM-p", "插混", "插电混动", "增程", "PHEV", "EREV", "Hi4", "DHT", "混动", "油混", "轻混"]) {
    assert.equal(inferVehicleTierFromModel("小鹏 " + cue), null, cue);
  }
  assert.equal(inferVehicleTierFromModel("宝马 530Le 插混"), "luxury_bba");
  assert.equal(inferVehicleTierFromModel("Audi A3 e-tron PHEV"), "luxury_bba");
});

test("luxury models are inferred without forcing a tier on unknown or ambiguous hints", () => {
  for (const model of ["宝马320Li", "BMW 530i", "mercedes-benz", "奥迪 A6L", "Lexus ES600h", "沃尔沃 XC60"]) {
    assert.equal(inferVehicleTierFromModel(model), "luxury_bba", model);
  }
  for (const model of ["", "丰田 卡罗拉", "Chevrolet Malibu", "Buick GL8", "Civic", "Equinox", "现代 ix35"]) {
    assert.equal(inferVehicleTierFromModel(model), null, model);
  }
});

test("garage typing never pins a partial model tier or blocks late detection and manual choices", t => {
  let detectedVehicle: review.DetectedVehicle | undefined;
  const form = renderProbe(t, () => {
    const child = GarageSheet({ open: true, pendingAudit: true, vehicleContext: vehicle, detectedVehicle,
      onSave() {}, onClose() {} }).props.children;
    return elements(child.type(child.props));
  });
  const field = (type: string) => form.current.find(node => node.type === type)!.props;
  const typeModel = (value: string) => act(() => field("input").onChange({ target: { value } }));
  let name = "";
  for (const char of "现代 ix35") {
    typeModel(name += char);
    assert.equal(field("select").value, "mainstream_ice", name);
  }
  detectedVehicle = { vehicleTier: "luxury_bba" };
  form.render();
  assert.equal(field("select").value, "luxury_bba");
  typeModel("BMW i4");
  assert.equal(field("select").value, "new_energy_ev");
  typeModel("现代 ix35");
  assert.equal(field("select").value, "luxury_bba");
  act(() => field("select").onChange({ target: { value: "mainstream_ice" } }));
  typeModel("BMW i4");
  assert.equal(field("select").value, "mainstream_ice");
});

const page = { id: "p0", pageIndex: 0, dataUrl: "data:image/png;base64,Yg==", width: 100, height: 200,
  sizeBytes: 1, sourceType: "image" as const, userMasked: false };

test("receipt coordinates round-trip between y/x thousandths and percent crops", () => {
  const crop = prep.box2dToPercentCrop([123, 21, 234, 999]);
  assert.deepEqual(crop, { x: 2.1, y: 12.3, width: 97.8, height: 11.1 });
  assert.deepEqual(prep.percentCropToBox2d(crop), [123, 21, 234, 999]);
  assert.deepEqual(prep.percentCropToBox2d({ x: -10, y: -20, width: 115, height: 34 }), [0, 0, 140, 1000]);
  assert.deepEqual(prep.percentCropToBox2d({ x: 100, y: 99.99, width: 0, height: 0 }), [999, 999, 1000, 1000]);
  assert.deepEqual(prep.percentCropToBox2d({ x: 0, y: 0, width: -5, height: 0.01 }), [0, 0, 1, 1]);
});

function mockCanvas(t: TestContext) {
  const draws: unknown[][] = [];
  const jpeg = "data:image/jpeg;base64,Y3JvcA==";
  Object.assign(globalThis, {
    Image: class {
      onload!: () => void;
      set src(url: string) { this.url = url; this.onload(); }
      url = "";
      naturalWidth = 100;
      naturalHeight = 200;
    },
    document: { createElement: () => ({
      getContext: () => ({ fillRect() {}, drawImage: (...args: unknown[]) => draws.push(args) }),
      toDataURL: () => jpeg,
    }) },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "Image");
  });
  return { draws, jpeg };
}

test("box extraction reads the masked page, uses page-local pixels and retains its identity", async t => {
  const { draws, jpeg } = mockCanvas(t);
  const masked = { ...page, pageIndex: 1, userMasked: true };
  const cropped = await prep.cropPageByBox2d(masked, [100, 150, 250, 900]);
  assert.equal((draws[0][0] as { url: string }).url, masked.dataUrl);
  assert.deepEqual(draws[0].slice(1), [15, 20, 75, 30, 0, 0, 75, 30]);
  assert.deepEqual(cropped, { ...masked, dataUrl: jpeg, width: 75, height: 30, sizeBytes: 4 });
  const partial = await prep.cropPageByBox2d(masked, [99.9, 149.9, 250.1, 900.1]);
  assert.deepEqual([partial.width, partial.height], [77, 32]);
});

test("garage form uses noValidate custom dark validation with short single-line errors and no age chips", t => {
  assert.deepEqual(validateVehicleInputs("", ""), { mileage: "请填写里程", age: "请填写车龄", mileageKm: undefined, vehicleAgeYears: undefined });
  assert.deepEqual(validateVehicleInputs("1000000", "31"), { mileage: "限 0–99 万 km", age: "限 0–30 年", mileageKm: undefined, vehicleAgeYears: undefined });
  assert.deepEqual(validateVehicleInputs("３８５００", "２.５"), { mileage: undefined, age: undefined, mileageKm: 38500, vehicleAgeYears: 2.5 });
  assert.deepEqual(validateVehicleInputs("0", "0"), { mileage: undefined, age: undefined, mileageKm: 0, vehicleAgeYears: 0 });

  let saved: AuditRequest["vehicleContext"] | null = null;
  const form = renderSheetProbe(t, () => GarageSheet({
    open: true, pendingAudit: true, vehicleContext: vehicle,
    detectedVehicle: { vehicleModelHint: "红旗 EQM5", mileageKm: 38500, vehicleTier: "new_energy_ev" },
    onSave(next) { saved = next; }, onClose() {},
  }));
  const html = () => renderToStaticMarkup(form.current);
  assert.match(html(), /<form[^>]*novalidate\b/i);
  assert.doesNotMatch(html(), /type="number"|车龄一键快选|8年\+|丰田卡罗拉 1\.2T/);
  assert.match(html(), />km<\/span>/);
  assert.match(html(), />年<\/span>/);
  assert.doesNotMatch(html(), /请填写车龄/);

  const formNode = elements(form.current).find(node => node.type === "form")!;
  act(() => formNode.props.onSubmit({ preventDefault() {} }));
  assert.equal(saved, null);
  assert.match(html(), /请填写车龄/);
  assert.doesNotMatch(html(), /请填写里程/);

  const ageInput = elements(form.current).filter(node => node.type === "input")[2]!;
  // Malformed values like "-2" or decimal mileage must be rejected instead of silently stripped.
  act(() => ageInput.props.onChange({ target: { value: "-2" } }));
  assert.match(html(), /限 0–30 年/);
  const mileageInput = elements(form.current).filter(node => node.type === "input")[1]!;
  act(() => mileageInput.props.onChange({ target: { value: "38500.5" } }));
  assert.match(html(), /限 0–99 万 km/);
  act(() => elements(form.current).find(node => node.type === "form")!.props.onSubmit({ preventDefault() {} }));
  assert.equal(saved, null);

  act(() => mileageInput.props.onChange({ target: { value: "38500" } }));
  act(() => ageInput.props.onChange({ target: { value: "3" } }));
  assert.doesNotMatch(html(), /请填写车龄|限 0–30 年|限 0–99 万 km/);
  act(() => elements(form.current).find(node => node.type === "form")!.props.onSubmit({ preventDefault() {} }));
  assert.deepEqual(saved, { ...vehicle, vehicleModelHint: "红旗 EQM5", mileageKm: 38500, vehicleAgeYears: 3, vehicleTier: "new_energy_ev" });
});

test("rotateStroke90 rotates mask stroke coordinates clockwise with dimension scaling", () => {
  const rotated = rotateStroke90({ width: 10, points: [{ x: 20, y: 30 }, { x: 80, y: 150 }] }, 100, 200, 200, 100);
  assert.equal(rotated.width, 10);
  assert.deepEqual(rotated.points, [{ x: 170, y: 20 }, { x: 50, y: 80 }]);
});

test("rotatePage90 rotates 90 degrees clockwise and swaps page dimensions", async t => {
  const ops: unknown[][] = [];
  const jpeg = "data:image/jpeg;base64,cm90";
  Object.assign(globalThis, {
    Image: class {
      onload!: () => void;
      set src(url: string) { this.url = url; this.onload(); }
      url = "";
      naturalWidth = 100;
      naturalHeight = 200;
    },
    document: { createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({
        fillRect() {},
        translate: (...args: unknown[]) => ops.push(["translate", ...args]),
        rotate: (...args: unknown[]) => ops.push(["rotate", ...args]),
        drawImage: (...args: unknown[]) => ops.push(["drawImage", ...args]),
      }),
      toDataURL: () => jpeg,
    }) },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "Image");
  });
  const rotated = await prep.rotatePage90(page);
  assert.equal(rotated.width, 200);
  assert.equal(rotated.height, 100);
  assert.equal(rotated.dataUrl, jpeg);
  assert.deepEqual(ops[0], ["translate", 200, 0]);
  assert.deepEqual(ops[1], ["rotate", Math.PI / 2]);
});

test("capture uses full-screen camera viewfinder, omits post-capture green banner, and collapses manual brush until requested", t => {
  const props = { open: true, onClose() {}, onTrySample() {}, onSubmitPages() {} };
  const empty = renderToStaticMarkup(createElement(CaptureSheet, { ...props, passcodeRequired: true }));
  assert.match(empty, /qr-camera-overlay/);
  assert.match(empty, /相册/);
  assert.match(empty, /示例单/);
  assert.match(empty, /type="password"/);
  assert.doesNotMatch(empty, /paper-sheet|保养预估单|<img|<canvas|画笔粗细|报价单缩放|开始核价/);

  const loaded = renderProbe(t, () => {
    const wrapper = CaptureSheet({ ...props, initialPages: [page] })!;
    return wrapper.type(wrapper.props);
  });
  const html = () => renderToStaticMarkup(loaded.current);
  assert.match(html(), /待审计报价单第 1 页/);
  assert.match(html(), /90°/);
  assert.match(html(), /手动打码/);
  assert.match(html(), /开始核价/);
  assert.doesNotMatch(html(), /qr-cam-auto-privacy|报告展示时系统也将尽力自动遮蔽|画笔粗细|报价单缩放|paper-sheet|type="password"/);

  const maskBtn = elements(loaded.current).find(node => node.type === "button" && node.props["aria-pressed"] === false &&
    renderToStaticMarkup(node).includes("手动打码"))!;
  act(() => maskBtn.props.onClick());
  assert.match(html(), /完成打码/);
  assert.match(html(), /涂抹画笔像素粗细/);
  assert.match(html(), /报价单缩放/);
});

test("PWA manifest and mobile shell styles place safe-area insets and 16px anti-zoom after base selectors", () => {
  const webManifest = manifest();
  assert.equal(webManifest.display, "standalone");
  assert.equal(webManifest.background_color, "#0E1014");
  assert.equal(webManifest.icons?.length, 2);
  const app = renderToStaticMarkup(createElement(QuoteRazorApp));
  assert.match(app, /touch-action:\s*pan-y/);
  assert.ok(app.lastIndexOf("env(safe-area-inset-top)") > app.lastIndexOf(".qr-stage .qr-cam-head"));
  assert.ok(app.lastIndexOf("env(safe-area-inset-bottom)") > app.lastIndexOf(".qr-stage .report-dock"));
  assert.ok(app.lastIndexOf("font-size: 16px") > app.lastIndexOf(".qr-stage .qr-input {"));
});

test("report vehicle meta opens editing and only the desktop demo controls fallback", t => {
  let edits = 0;
  const props = {
    result: SAMPLES.corolla, theme: "ferrari" as const, onThemeChange() {}, onBack() {},
    onOpenTelemetry() {}, onOpenShare() {}, onOpenTeleprompter() {},
  };
  const plain = renderToStaticMarkup(createElement(DraggableAuditDrawer, props));
  assert.match(plain, /<div class="kpi-meta">/);
  assert.doesNotMatch(plain, /修改车况信息|兜底模式/);
  assert.match(plain, /有异响\/抖动\/故障灯？/);
  assert.match(plain, /隐私脱敏/);
  const drawer = DraggableAuditDrawer({ ...props, fallbackMode: true, onEditVehicle: () => { edits++; } });
  const report = renderProbe(t, () => elements(drawer.type(drawer.props)));
  const edit = report.current.find(node => node.type === "button" && node.props["aria-label"]?.endsWith("修改车况信息"));
  assert.ok(edit);
  assert.equal(edit.props["aria-label"], "小保养节点 · 20,410 km · 1.5年，修改车况信息");
  act(() => edit.props.onClick());
  assert.equal(edits, 1);
  assert.equal(report.current.find(node => node.type === SpatialReceiptCanvas)?.props.fallbackMode, true);
});

function clickButton(node: ReactNode, label: string) {
  const button = elements(node).find(child => child.type === "button" && child.props.children === label);
  assert.ok(button, label);
  act(() => button.props.onClick());
}

function assertReply(node: ReactNode, card: RebuttalCard) {
  const html = renderToStaticMarkup(node);
  assert.ok(html.includes("顾问说：" + card.advisorClaim));
  assert.ok(html.includes(card.userReply));
  assert.ok(html.includes("依据：" + card.legalOrTechBasis));
  assert.ok(elements(node).some(child => child.type === CopyButton && child.props.value === card.userReply));
}

test("audit copilot follows the current summary and tone and appends or clears chip replies", t => {
  let summary = computeAuditSummary(SAMPLES.corolla);
  const { rebuttalCards } = SAMPLES.corolla.stage2;
  const chat = renderSheetProbe(t, () => CopilotChatSheet({ open: true, onClose() {}, summary, rebuttalCards }));
  const html = () => renderToStaticMarkup(chat.current);
  assert.match(html(), /现场沟通副驾/);
  assert.match(html(), /<textarea[^>]*qr-chat-input/);
  assert.ok(html().includes(teleprompterStatus(summary)));
  assert.ok(html().includes(buildTeleprompterScript(summary, "gentle")));
  assert.doesNotMatch(html(), /清空追问|顾问说：|礼貌内行/);
  clickButton(chat.current, "依据条款");
  assert.ok(html().includes(buildTeleprompterScript(summary, "firmLegal")));
  summary = computeAuditSummary(SAMPLES.corolla, { symptomActive: true, checked: {}, editedPrices: {} });
  chat.render();
  const script = buildTeleprompterScript(summary, "firmLegal");
  assert.ok(html().includes(script));
  assert.ok(html().includes(teleprompterStatus(summary)));
  assert.ok(elements(chat.current).some(child => child.type === CopyButton && child.props.value === script));
  const cards = buildDynamicRebuttals(summary, rebuttalCards);
  clickButton(chat.current, cards[0].advisorClaim);
  const log = elements(chat.current).find(child => child.props.className === "qr-chat-replies")!;
  let scroll: ScrollToOptions | undefined;
  log.props.ref.current = { scrollHeight: 600, scrollTo: (options: ScrollToOptions) => { scroll = options; } };
  t.mock.method(window, "matchMedia", () => ({ matches: false }));
  clickButton(chat.current, cards[1].advisorClaim);
  assert.deepEqual(scroll, { top: 600, behavior: "smooth" });
  assert.equal((html().match(/顾问说：/g) ?? []).length, 2);
  for (const card of cards) assertReply(chat.current, card);
  clickButton(chat.current, "清空追问");
  assert.doesNotMatch(html(), /清空追问|顾问说：/);
  assert.ok(html().includes(script));
});

test("pre-visit copilot filters chips by category without losing the conversation", t => {
  const chat = renderSheetProbe(t, () => CopilotChatSheet({ open: true, onClose() {} }));
  const html = () => renderToStaticMarkup(chat.current);
  assert.match(html(), /现场沟通话术/);
  assert.match(html(), /进店前随时提问/);
  assert.match(html(), /<textarea[^>]*qr-chat-input/);
  assert.doesNotMatch(html(), /依据条款|法规硬刚|顾问说：|下一阶段接入/);
  for (const card of STANDALONE_REBUTTALS) assert.ok(html().includes(card.advisorClaim));
  clickButton(chat.current, "新能源");
  for (const card of STANDALONE_REBUTTALS) assert.equal(html().includes(card.advisorClaim), card.cat === "ev");
  const ev = STANDALONE_REBUTTALS.find(card => card.cat === "ev")!;
  clickButton(chat.current, ev.advisorClaim);
  assertReply(chat.current, ev);
  clickButton(chat.current, "配件油液");
  assertReply(chat.current, ev);
});

test("home IA upgrade separates unconfirmed new-user state from returning history state and keeps utility boundaries honest", () => {
  const app = renderToStaticMarkup(createElement(QuoteRazorApp));
  assert.doesNotMatch(app, /购车预算|V2 规划|单方车主立场|savings-hero|累计可拦截水分|丰田卡罗拉 1\.2T · 小保养节点/);
  assert.match(app, /4S 报价单<br\/>签单前逐项核价/);
  assert.match(app, /拍照 \/ 上传报价单/);
  assert.match(app, /添加我的车况/);
  assert.match(app, /暂无报价单？先看 3 份示例单/);
  assert.match(app, /保养周期查/);
  assert.match(app, /单项比价查/);
  assert.match(app, /沟通话术/);
  assert.match(app, /切换保时捷竞速银浅色/);
  assert.doesNotMatch(JSON.stringify(SAMPLES), /\[engine_internal_flush\]|\[throttle_clean\]|\[catalytic_clean\]/);

  const returningHome = renderToStaticMarkup(createElement(HomeDashboard, {
    vehicleContext: SAMPLE_META.bmw.vehicleContext,
    vehicleConfirmed: true,
    recentQuotes: [{
      id: "r1", title: "宝马 325Li · 拍单核价", subtitle: "42,300 km · 3年 · 原单 ¥4,680",
      pageCount: 2, stage: "major", storeSavings: 1260, verdicts: ["standard_keep", "suggest_cut"],
    }],
    onCapture() {}, onOpenUtility() {}, onOpenSample() {}, onOpenRecent() {},
  }));
  assert.match(returningHome, /宝马 325Li · 大保养窗口/);
  assert.match(returningHome, /我的核价记录/);
  assert.match(returningHome, /示例报价单/);
  assert.match(returningHome, /sample-trio/);
  assert.match(returningHome, /少付 ¥1,260/);
  assert.doesNotMatch(returningHome, /添加我的车况|暂无报价单？|省 ¥1,260/);

  const boundaryText = /仅提供常见车系档位参考；想结合里程车龄逐行核对实际报价，直接拍报价单。/;
  assert.match(renderToStaticMarkup(createElement(CycleGuideSheet, { open: true, onClose() {} })), boundaryText);
  assert.match(renderToStaticMarkup(createElement(PriceLookupSheet, { open: true, onClose() {} })), boundaryText);

  const unconfirmedGarage = renderToStaticMarkup(createElement(GarageSheet, {
    open: true, vehicleConfirmed: false, vehicleContext: SAMPLE_META.corolla.vehicleContext, onSave() {}, onClose() {},
  }));
  assert.match(unconfirmedGarage, /添加我的车况/);
  assert.match(unconfirmedGarage, /待补全车况/);
  assert.doesNotMatch(unconfirmedGarage, /value="20410"|value="1\.5"/);

  const homeGarage = renderToStaticMarkup(createElement(GarageSheet, {
    open: true, vehicleContext: vehicle, onSave() {}, onClose() {},
  }));
  assert.match(homeGarage, /丰田卡罗拉 1\.2T/);

  const editGarage = renderToStaticMarkup(createElement(GarageSheet, {
    open: true, editingLiveReport: true, vehicleContext: vehicle, onSave() {}, onClose() {},
  }));
  assert.doesNotMatch(editGarage, /丰田卡罗拉 1\.2T/);

  const poster = renderToStaticMarkup(createElement(SharePosterSheet, {
    open: true, onClose() {}, result: SAMPLES.corolla, summary: computeAuditSummary(SAMPLES.corolla),
  }));
  assert.match(poster, /脱敏核价清单/);
  assert.match(poster, /保存核价清单/);
  assert.doesNotMatch(poster, /小红书/);

  const guardedReport = renderToStaticMarkup(createElement(DraggableAuditDrawer, {
    result: SAMPLES.corolla, review: { checked: {}, editedPrices: {}, symptomActive: true },
    theme: "ferrari", onThemeChange() {}, onBack() {}, onOpenTelemetry() {}, onOpenShare() {}, onOpenTeleprompter() {},
  }));
  assert.match(guardedReport, /已按异常车况逐项核实/);
  assert.doesNotMatch(guardedReport, /已启安全熔断|kpi-orig/);
});

test("minimal half-screen receipt removes top toolbar, unifies focus highlight, clears on whitespace and opens original viewer", t => {
  const stage1 = structuredClone(SAMPLES.corolla.stage1);
  stage1.lineItems[0].boxConfidence = 0.2;
  stage1.lineItems[1].pageIndex = 1;
  const pages = [page, { ...page, id: "p1", pageIndex: 1 }];
  let spotlightId: string | null = null;
  let cleared = 0;
  let opened: [string | undefined, string | null | undefined] | null = null;
  const props = {
    drawerHeight: 120, stage1, pages, items: computeAuditSummary(SAMPLES.corolla).items,
    onSpotlight(id: string) { spotlightId = id; },
    onClearSpotlight() { cleared++; spotlightId = null; },
    onOpenOriginal(mode?: "view" | "crop", itemId?: string | null) { opened = [mode, itemId]; },
  };
  const canvas = renderProbe(t, () => SpatialReceiptCanvas({ ...props, spotlightId }));
  const html = () => renderToStaticMarkup(canvas.current);
  assert.equal(html().match(/qr-box-muted/g)?.length, 5);
  assert.doesNotMatch(html(), /receipt-tools|ReactCrop|重识此框|可按住原单上下拖动|报价单缩放/);
  assert.match(html(), /qr-view-original-btn/);
  assert.match(html(), /查看原图/);

  const box = elements(canvas.current).find(node => node.props["data-pid"] === "c2")!;
  act(() => box.props.onClick({ stopPropagation() {} }));
  assert.equal(spotlightId, "c2");
  canvas.render();
  const focused = html();
  assert.equal(focused.match(/qr-box-muted/g)?.length, 4);
  assert.equal(focused.match(/qr-box-focus/g)?.length, 1);
  assert.match(focused, /data-page="1".*qr-box-focus.*#2/);
  assert.match(focused, /qr-pii/);

  const region = elements(canvas.current).find(node => node.props.role === "region")!;
  act(() => region.props.onClick({ target: { closest: () => null } }));
  assert.equal(cleared, 1);
  assert.equal(spotlightId, null);
  canvas.render();

  const viewBtn = elements(canvas.current).find(node => node.props.className === "qr-view-original-btn")!;
  act(() => viewBtn.props.onClick());
  assert.deepEqual(opened, ["view", null]);

  const demo = renderToStaticMarkup(createElement(SpatialReceiptCanvas, { ...props, spotlightId: "c2", fallbackMode: true }));
  assert.match(demo, /低置信降级演示：识别置信度偏低时，请点击右下角「查看原图」放大人工核对每项金额。/);
  assert.doesNotMatch(demo, /qr-box-focus|ReactCrop/);

  const sampleDemo = renderToStaticMarkup(createElement(SpatialReceiptCanvas, {
    drawerHeight: 120, sampleKey: "corolla", spotlightId: "c2", fallbackMode: true,
  }));
  assert.match(sampleDemo, /低置信降级演示：识别置信度偏低时，请核对原单每项金额。/);
  assert.doesNotMatch(sampleDemo, /查看原图/);
});

test("multi-page original viewer clears crop selection on pages without recognized rows and exits crop on fallback", t => {
  const pages = [page, { ...page, id: "p1", pageIndex: 1 }];
  let rechecks = 0;
  let fallbackMode = false;
  const modal = renderProbe(t, () => {
    const wrapper = OriginalReceiptModal({
      open: true, initialMode: "crop", initialItemId: "c2",
      pages, stage1: SAMPLES.corolla.stage1, defaultMaskPii: true, fallbackMode,
      onAdjustBox() {}, onRecheckItem: async () => { rechecks++; return true; }, onClose() {},
    })!;
    return wrapper.type(wrapper.props);
  });
  const html = () => renderToStaticMarkup(modal.current);
  assert.match(html(), /确认重识 #2/);
  assert.doesNotMatch(html(), /qr-lightbox-hint|正在调整/);
  const page2Btn = elements(modal.current).find(node => node.type === "button" && renderToStaticMarkup(node).includes("第 2 页"))!;
  act(() => page2Btn.props.onClick());
  assert.match(html(), /qr-lightbox-empty-note/);
  assert.match(html(), /当前页暂无可框选的识别项/);
  assert.match(html(), /disabled=""[^>]*>本页无可重识项/);
  assert.doesNotMatch(html(), /ReactCrop__crop-selection/);

  const page1Btn = elements(modal.current).find(node => node.type === "button" && renderToStaticMarkup(node).includes("第 1 页"))!;
  act(() => page1Btn.props.onClick());
  assert.match(html(), /ReactCrop__crop-selection/);
  assert.doesNotMatch(html(), /qr-lightbox-empty-note/);
  fallbackMode = true;
  modal.render();
  assert.doesNotMatch(html(), /ReactCrop__crop-selection|确认重识/);
  assert.equal(rechecks, 0);
});

test("original receipt modal supports continuous 2-pointer pinch zoom (1x-3x), preserves batched focal anchor, accumulates small trackpad wheel deltas and locks crop mode at 100%", t => {
  assert.equal(clampLightboxZoom(0.4), 1);
  assert.equal(clampLightboxZoom(3.8), 3);
  assert.equal(computePinchZoom(1, 100, 175), 1.75);
  assert.equal(computePinchZoom(2, 100, 200), 3);
  assert.equal(computePinchZoom(2, 100, 20), 1);

  let wheelHandler: ((event: Partial<WheelEvent>) => void) | undefined;
  const touchHandlers: Record<string, (event: { touches: Array<{ identifier: number; clientX: number; clientY: number }>; preventDefault: () => void }) => void> = {};
  Object.assign(globalThis, {
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
  });
  const insideNode = {};
  const outsideNode = {};
  const mockStage = {
    scrollLeft: 0,
    scrollTop: 0,
    clientHeight: 600,
    contains: (node: unknown) => node === insideNode,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    querySelectorAll: () => [],
    addEventListener(type: string, cb: (...args: never[]) => void) {
      if (type === "wheel") wheelHandler = cb as unknown as (event: Partial<WheelEvent>) => void;
      if (type.startsWith("touch")) touchHandlers[type] = cb as unknown as typeof touchHandlers[string];
    },
    removeEventListener() {},
  };

  const modal = renderProbe(t, () => {
    const wrapper = OriginalReceiptModal({
      open: true, initialMode: "view", initialItemId: "c2",
      pages: [page], stage1: SAMPLES.corolla.stage1, defaultMaskPii: true,
      onAdjustBox() {}, onRecheckItem: async () => true, onClose() {},
    })!;
    const rendered = wrapper.type(wrapper.props);
    const stageNode = elements(rendered).find(node => node.props.className === "qr-lightbox-stage");
    if (stageNode?.props.ref) stageNode.props.ref.current = mockStage;
    return rendered;
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
  });
  const html = () => renderToStaticMarkup(modal.current);
  const stage = () => elements(modal.current).find(node => node.props.className === "qr-lightbox-stage")!;

  assert.match(html(), />100%<\/span>/);
  // Account for 12px fixed stage padding: symmetric pinch around (162, 212) (= photo-local 150, 200) must anchor scroll at (150, 200).
  Object.assign(window, { getComputedStyle: () => ({ paddingLeft: "12px", paddingTop: "12px" }) });
  act(() => {
    stage().props.onPointerDown({ pointerId: 1, pointerType: "touch", clientX: 112, clientY: 212 });
    stage().props.onPointerDown({ pointerId: 2, pointerType: "touch", clientX: 212, clientY: 212 });
    stage().props.onPointerMove({ pointerId: 1, pointerType: "touch", clientX: 62, clientY: 212 });
    stage().props.onPointerMove({ pointerId: 2, pointerType: "touch", clientX: 262, clientY: 212 });
  });
  assert.match(html(), />200%<\/span>/);
  assert.match(html(), /width:200%/);
  assert.equal(Math.round(mockStage.scrollLeft), 150);
  assert.equal(Math.round(mockStage.scrollTop), 200);

  // Batched horizontal 2-finger pan at scrollTop=0 must not drift vertically from intermediate clamping.
  act(() => {
    stage().props.onPointerUp({ pointerId: 1 });
    stage().props.onPointerUp({ pointerId: 2 });
  });
  mockStage.scrollLeft = 100;
  mockStage.scrollTop = 0;
  act(() => {
    stage().props.onPointerDown({ pointerId: 10, pointerType: "touch", clientX: 100, clientY: 250 });
    stage().props.onPointerDown({ pointerId: 11, pointerType: "touch", clientX: 200, clientY: 250 });
    stage().props.onPointerMove({ pointerId: 10, pointerType: "touch", clientX: 120, clientY: 250 });
    stage().props.onPointerMove({ pointerId: 11, pointerType: "touch", clientX: 220, clientY: 250 });
    stage().props.onPointerUp({ pointerId: 10 });
    stage().props.onPointerUp({ pointerId: 11 });
  });
  assert.equal(Math.round(mockStage.scrollLeft), 80);
  assert.equal(Math.round(mockStage.scrollTop), 0);

  // Adding a 3rd finger and lifting one of the original pair rebases the active pair without an abrupt zoom jump.
  act(() => {
    stage().props.onPointerDown({ pointerId: 20, pointerType: "touch", clientX: 100, clientY: 200 });
    stage().props.onPointerDown({ pointerId: 21, pointerType: "touch", clientX: 200, clientY: 200 });
    stage().props.onPointerDown({ pointerId: 22, pointerType: "touch", clientX: 350, clientY: 200 });
    stage().props.onPointerUp({ pointerId: 20 });
    stage().props.onPointerMove({ pointerId: 22, pointerType: "touch", clientX: 350, clientY: 200 });
  });
  assert.match(html(), />200%<\/span>/);
  act(() => {
    stage().props.onPointerMove({ pointerId: 22, pointerType: "touch", clientX: 425, clientY: 200 });
  });
  assert.match(html(), />300%<\/span>/);
  assert.match(html(), /width:300%/);
  act(() => {
    stage().props.onPointerUp({ pointerId: 21 });
    stage().props.onPointerUp({ pointerId: 22 });
  });

  // Reset to 100% and verify separate commits with integer-rounded scroll preserve focal anchor & deltaMode normalization.
  const zoomOutBtn = () => elements(modal.current).find(node => node.type === "button" && node.props["aria-label"] === "缩小")!;
  for (let i = 0; i < 4; i++) act(() => zoomOutBtn().props.onClick());
  assert.match(html(), />100%<\/span>/);
  assert.ok(wheelHandler);
  mockStage.scrollLeft = 0;
  mockStage.scrollTop = 0;
  for (let i = 0; i < 50; i++) {
    act(() => {
      wheelHandler!({ ctrlKey: true, deltaMode: 0, deltaY: -1, clientX: 112, clientY: 212, preventDefault() {} });
    });
    mockStage.scrollLeft = Math.round(mockStage.scrollLeft);
    mockStage.scrollTop = Math.round(mockStage.scrollTop);
  }
  assert.match(html(), />122%<\/span>/);
  assert.ok(mockStage.scrollLeft >= 20 && mockStage.scrollLeft <= 24, `expected ~22px horizontal scroll, got ${mockStage.scrollLeft}`);
  assert.ok(mockStage.scrollTop >= 42 && mockStage.scrollTop <= 46, `expected ~44px vertical scroll, got ${mockStage.scrollTop}`);

  // Ignore touches originating outside the receipt stage (e.g., resting on footer).
  act(() => {
    touchHandlers.touchstart?.({
      touches: [
        { identifier: 40, clientX: 100, clientY: 200, target: insideNode } as unknown as { identifier: number; clientX: number; clientY: number },
        { identifier: 41, clientX: 200, clientY: 200, target: outsideNode } as unknown as { identifier: number; clientX: number; clientY: number },
      ],
      preventDefault() {},
    });
    touchHandlers.touchmove?.({
      touches: [
        { identifier: 40, clientX: 50, clientY: 200, target: insideNode } as unknown as { identifier: number; clientX: number; clientY: number },
        { identifier: 41, clientX: 300, clientY: 200, target: outsideNode } as unknown as { identifier: number; clientX: number; clientY: number },
      ],
      preventDefault() {},
    });
  });
  assert.match(html(), />122%<\/span>/);

  // Recover pinch via native TouchEvents even after 1-finger scroll cancels pointer #1.
  act(() => {
    stage().props.onPointerDown({ pointerId: 30, pointerType: "touch", clientX: 100, clientY: 200 });
    stage().props.onPointerCancel({ pointerId: 30 });
    touchHandlers.touchstart?.({
      touches: [
        { identifier: 30, clientX: 100, clientY: 200, target: insideNode } as unknown as { identifier: number; clientX: number; clientY: number },
        { identifier: 31, clientX: 200, clientY: 200, target: insideNode } as unknown as { identifier: number; clientX: number; clientY: number },
      ],
      preventDefault() {},
    });
    touchHandlers.touchmove?.({
      touches: [
        { identifier: 30, clientX: 50, clientY: 200, target: insideNode } as unknown as { identifier: number; clientX: number; clientY: number },
        { identifier: 31, clientX: 250, clientY: 200, target: insideNode } as unknown as { identifier: number; clientX: number; clientY: number },
      ],
      preventDefault() {},
    });
    touchHandlers.touchend?.({ touches: [], preventDefault() {} });
  });
  assert.match(html(), />244%<\/span>/);

  // Entering crop mode via top segmented control locks photo width at 100%, exposes screen-reader active item identity, and ignores pinch gestures.
  const enterCrop = elements(modal.current).find(node => node.type === "button" && renderToStaticMarkup(node).includes("调框重识"))!;
  act(() => enterCrop.props.onClick());
  assert.match(html(), /width:100%/);
  assert.match(html(), /已选中第 2 项：/);
  act(() => {
    stage().props.onPointerDown({ pointerId: 3, pointerType: "touch", clientX: 100, clientY: 100 });
    stage().props.onPointerDown({ pointerId: 4, pointerType: "touch", clientX: 200, clientY: 100 });
    stage().props.onPointerMove({ pointerId: 4, pointerType: "touch", clientX: 400, clientY: 100 });
  });
  assert.match(html(), /width:100%/);
});

test("full-screen original viewer inherits privacy mask, switches to crop mode, preserves fractional nudges and confirms recheck", async t => {
  const adjustments: unknown[] = [];
  let rechecked = "";
  let closed = 0;
  let mode: "view" | "crop" = "view";
  let recheckingItemId: string | null = null;
  const modal = renderProbe(t, () => {
    const wrapper = OriginalReceiptModal({
      open: true, initialMode: mode, initialItemId: "c2",
      pages: [page], stage1: SAMPLES.corolla.stage1, defaultMaskPii: true,
      recheckingItemId,
      onAdjustBox: (...args) => adjustments.push(args),
      onRecheckItem: async id => { rechecked = id; return true; },
      onClose: () => { closed++; },
    })!;
    return wrapper.type(wrapper.props);
  });
  const html = () => renderToStaticMarkup(modal.current);
  assert.match(html(), /隐私已遮/);
  assert.match(html(), /qr-pii/);
  assert.doesNotMatch(html(), /ReactCrop/);

  const maskBtn = elements(modal.current).find(node => node.type === "button" && renderToStaticMarkup(node).includes("隐私已遮"))!;
  act(() => maskBtn.props.onClick());
  assert.match(html(), /显示原字/);
  assert.doesNotMatch(html(), /qr-pii/);

  const enterCrop = elements(modal.current).find(node => node.type === "button" && renderToStaticMarkup(node).includes("调框重识"))!;
  act(() => enterCrop.props.onClick());
  assert.match(html(), /ReactCrop__crop-selection/);
  assert.match(html(), /确认重识 #2/);

  const cropNode = () => elements(modal.current).find(node => node.props.crop)!.props;
  const percent = { unit: "%", x: 1.0123, y: 30.034, width: 93, height: 4.05 };
  act(() => cropNode().onChange({}, percent));
  assert.deepEqual(cropNode().crop, percent);
  assert.deepEqual(adjustments, [["c2", [300, 10, 341, 940]]]);

  const confirmBtn = elements(modal.current).find(node => node.type === "button" && renderToStaticMarkup(node).includes("确认重识 #2"))!;
  await act(async () => { await confirmBtn.props.onClick(); });
  assert.equal(rechecked, "c2");
  assert.equal(closed, 1);

  mode = "crop";
  recheckingItemId = "c2";
  const busy = renderToStaticMarkup(createElement(OriginalReceiptModal, {
    open: true, initialMode: mode, initialItemId: "c2",
    pages: [page], stage1: SAMPLES.corolla.stage1, defaultMaskPii: false,
    recheckingItemId, onAdjustBox() {}, onRecheckItem() {}, onClose() {},
  }));
  assert.match(busy, /disabled=""[^>]*>重识中…/);
});

test("sample paper has neutral keyboard buttons and highlights just the selected row", () => {
  const paper = renderToStaticMarkup(createElement(SpatialReceiptCanvas, {
    drawerHeight: 0, sampleKey: "corolla", spotlightId: "c2",
  }));
  assert.equal(paper.match(/<button[^>]+class="p-row/g)?.length, 5);
  assert.equal(paper.match(/spotlight/g)?.length, 1);
  assert.match(paper, /p-row spotlight" data-pid="c2"/);
  assert.doesNotMatch(paper, /hl-|p-chip|ReactCrop|重识此框|tabindex="-1"/);
  const app = renderToStaticMarkup(createElement(QuoteRazorApp));
  assert.match(app, /\.p-row:focus-visible\s*\{[^}]*outline:/);
});

test("live scanning shows only the masked page without verdict boxes", () => {
  const props = { step: 2 as const, pages: [page], stage1: SAMPLES.corolla.stage1, auditedItems: SAMPLES.corolla.stage2.auditedItems };
  const scan = renderToStaticMarkup(createElement(LaserScanTransition, props));
  assert.match(scan, /qr-pii/);
  assert.doesNotMatch(scan, /qr-box|scan-row-mock/);
});

test("repeated drawer focus re-centers the selected receipt row", t => {
  Object.assign(globalThis, {
    requestAnimationFrame: (callback: () => void) => callback(), cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  let scrollTop = 0, spotlightRequest = 1;
  const canvas = renderProbe(t, () => {
    const nodes = elements(SpatialReceiptCanvas({ drawerHeight: 0, sampleKey: "corolla", spotlightId: "c2", spotlightRequest }));
    const row = nodes.find(node => node.props["data-pid"] === "c2");
    Object.assign(window, { getComputedStyle: () => ({ paddingBottom: "0px" }) });
    for (const { props } of nodes) {
      if (!props.ref) continue;
      props.ref.current = props.role === "region" ? {
        clientHeight: 100, scrollTop, getBoundingClientRect: () => ({ top: 0 }),
        querySelectorAll: () => row ? [{ dataset: { pid: "c2" }, getBoundingClientRect: () => ({ top: 150 - scrollTop, height: 20 }) }] : [],
        scrollTo: ({ top }: { top: number }) => { scrollTop = top; },
      } : { style: {}, offsetTop: 200, getBoundingClientRect: () => ({ height: 0 }) };
    }
  });
  t.after(() => {
    for (const key of ["requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver"]) Reflect.deleteProperty(globalThis, key);
  });
  assert.equal(scrollTop, 110);
  scrollTop = 0;
  spotlightRequest++;
  canvas.render();
  assert.equal(scrollTop, 110);
});

test("a focused card stays visible if rechecking moves it into the folded keep group", t => {
  Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} } });
  t.after(() => { Reflect.deleteProperty(globalThis, "ResizeObserver"); });
  const result = structuredClone(SAMPLES.corolla);
  const props = { result, pages: [page], auditId: "1", theme: "ferrari" as const,
    onThemeChange() {}, onBack() {}, onOpenTelemetry() {}, onOpenShare() {}, onOpenTeleprompter() {} };
  const fold = { open: false, contains: () => result.stage2.auditedItems[1].verdict === "standard_keep" };
  const card = { dataset: { cid: "c2" } };
  const report = renderProbe(t, () => {
    const drawer = DraggableAuditDrawer(props);
    const nodes = elements(drawer.type(drawer.props));
    nodes.find(node => node.props.className === "normal-fold")!.props.ref.current = fold;
    nodes.find(node => node.props.className === "drawer-scroll")!.props.ref.current = {
      querySelectorAll: () => [card], clientHeight: 0,
    };
    return nodes;
  });
  act(() => report.current.find(node => node.props.item?.itemId === "c2")!.props.onFocusItem());
  assert.equal(report.current.find(node => node.type === SpatialReceiptCanvas)?.props.spotlightId, "c2");
  result.stage2.auditedItems = result.stage2.auditedItems.map(item => item.itemId === "c2"
    ? { ...item, verdict: "standard_keep", defaultCheckedToCut: false } : item);
  report.render();
  assert.equal(fold.open, true);
});

test("adjusting a live box keeps the drawer mounted and rechecks only that masked page on demand", async t => {
  const app = renderProbe(t, () => elements(QuoteRazorApp({})));
  const props = (type: unknown) => app.current.find(node => node.type === type)!.props;
  const drawer = () => props(DraggableAuditDrawer);
  const { draws, jpeg } = mockCanvas(t);
  const result = structuredClone(SAMPLES.corolla);
  result.isSampleFallback = false;
  result.stage1.detectedMeta.pageCount = 2;
  result.stage1.detectedMeta.diagnosticNotes = ["原单备注"];
  result.stage1.lineItems[1].pageIndex = 1;
  const masked = { ...page, id: "masked", pageIndex: 1, userMasked: true, dataUrl: "data:image/jpeg;base64,YQ==" };
  const box2d = [100, 150, 250, 900];
  const updated = { rawName: "刹车片", quotedPrice: 300 };
  const calls: RequestInit[] = [];
  let status = 200;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/audit/detect-vehicle") return Response.json({});
    if (url === "/api/audit") return new Response("data: " + JSON.stringify({ type: "complete", result }) + "\n\n");
    assert.equal(url, "/api/audit/recheck-item");
    calls.push(init);
    if (!status) throw new Error("offline");
    if (status === 422) return Response.json({
      code: "ITEM_NOT_FOUND", usage: { calls: 1, inputTokens: 80, outputTokens: 10, estimatedCostRmb: 0.001 },
    }, { status });
    if (status !== 200) return Response.json({}, { status });
    return Response.json({
      lineItem: { ...result.stage1.lineItems[1], ...updated, box2d, boxConfidence: 1 },
      auditedItem: { ...result.stage2.auditedItems[1], ...updated, matchedStandardId: "brake_pads",
        verdict: "verify_evidence", safetyGuardTriggered: true, isSafetyRelated: true, defaultCheckedToCut: false,
        fairPriceMin: 200, fairPriceMax: 450, plainReason: "请核实厚度" },
      diagnosticMeta: { hasFaultOrSafetyAlert: false, diagnosticNotes: ["原单备注"] },
      usage: { calls: 2, inputTokens: 100, outputTokens: 20, estimatedCostRmb: 0.003 },
    });
  });
  act(() => props(CaptureSheet).onDemoPasscodeChange("体验 + 1"));
  await act(async () => { await props(CaptureSheet).onSubmitPages([page, masked]); });
  await act(async () => { props(GarageSheet).onSave(vehicle); });
  const first = DraggableAuditDrawer(drawer());
  const edits = { ...drawer().review, checked: { c3: false }, editedPrices: { c2: 12, c3: 410 } };
  act(() => drawer().onReviewChange(edits, computeAuditSummary(drawer().result, edits)));
  act(() => drawer().onAdjustBox("c2", box2d));
  assert.equal(DraggableAuditDrawer(drawer()).key, first.key);
  assert.deepEqual(drawer().result.stage1.lineItems[1], { ...result.stage1.lineItems[1], box2d, boxConfidence: 1 });
  assert.equal(calls.length, 0);
  assert.equal(draws.length, 0);
  await act(async () => { await drawer().onRecheckItem("c2"); });
  assert.equal(calls.length, 1);
  assert.equal((draws[0][0] as { url: string }).url, masked.dataUrl);
  assert.equal(new Headers(calls[0].headers).get("x-demo-passcode"), encodeURIComponent("体验 + 1"));
  assert.deepEqual(JSON.parse(String(calls[0].body)), {
    imageDataUrl: jpeg, vehicleContext: { ...vehicle, vehicleModelHint: "丰田卡罗拉 1.2T" },
    existingItem: { itemId: "c2", seq: 2, pageIndex: 1, box2d },
    diagnosticContext: { diagnosticNotes: ["原单备注"] },
    siblingItems: result.stage2.auditedItems.filter(item => item.itemId !== "c2")
      .map(({ rawName, matchedStandardId }) => ({ rawName: rawName.normalize("NFKC"), matchedStandardId })),
  });
  const { stage1, stage2 } = drawer().result;
  assert.equal(stage1.lineItems[1].rawName, "刹车片");
  assert.match(stage2.auditedItems[1].symptomReason, /刹车片.*厚度/);
  assert.deepEqual(stage2.auditedItems[2], result.stage2.auditedItems[2]);
  assert.deepEqual(drawer().review, { ...edits, editedPrices: { c3: 410 } });
  assert.deepEqual(stage2.sumCheck, { extractedTotal: 1630, printedTotal: 1860, sumMismatch: true });
  assert.deepEqual([stage2.summary.totalQuoted, stage2.summary.estimatedSavingsMin, stage2.summary.estimatedSavingsMax],
    [1630, 390, 415]);
  assert.equal(props(CopilotChatSheet).summary.items[1].price, 300);
  assert.equal(app.current[0].props.toast.message, "已重识第 #2 项并更新报价与结论");
  const telemetry = renderToStaticMarkup(createElement(PmTelemetrySheet, { ...props(PmTelemetrySheet), open: true }));
  assert.match(telemetry, /¥0\.039 \/ 单/);
  assert.match(telemetry, /3,520 in \/ 1,700 out/);
  assert.doesNotMatch(telemetry, /车况预识别/);
  const symptoms = { ...drawer().review, symptomActive: true };
  act(() => drawer().onReviewChange(symptoms, computeAuditSummary(drawer().result, symptoms)));
  for (const [code, message] of [[422, /调整框选范围/], [401, /口令/], [429, /频繁/], [502, /稍后重试/], [0, /网络/]] as const) {
    status = code;
    await act(async () => { await drawer().onRecheckItem("c2"); });
    assert.equal(drawer().result.stage2, stage2);
    assert.deepEqual(props(PmTelemetrySheet).recheckUsage,
      { calls: 3, inputTokens: 180, outputTokens: 30, estimatedCostRmb: 0.004 });
    assert.match(app.current[0].props.toast.message, message);
    assert.equal(drawer().recheckingItemId, null);
  }
  status = 200;
  await act(async () => { await drawer().onRecheckItem("c2"); });
  assert.equal(JSON.parse(String(calls[1].body)).vehicleContext.hasAbnormalSymptom, false);
  assert.equal(drawer().result.stage2.summary.estimatedSavingsMax, 0);
  assert.equal(props(CopilotChatSheet).summary.checked.length, 0);
  assert.equal(props(PmTelemetrySheet).recheckUsage.calls, 5);
  act(() => app.current[0].props.onStageAction("sum-mismatch"));
  assert.equal(drawer().onRecheckItem, undefined);
  act(() => drawer().onBack());
  const recent = app.current.find(node => node.props.onOpenRecent)!.props.recentQuotes[0];
  assert.match(recent.subtitle, /1,630/);
  assert.equal(recent.storeSavings, 0);
});

async function openLiveRecheck(t: TestContext) {
  const app = renderProbe(t, () => elements(QuoteRazorApp({})));
  const props = (type: unknown) => app.current.find(node => node.type === type)!.props;
  const drawer = () => props(DraggableAuditDrawer);
  mockCanvas(t);
  const result = structuredClone(SAMPLES.corolla);
  result.isSampleFallback = false;
  result.stage1.detectedMeta.diagnosticNotes = ["发动机正常"];
  result.stage1.lineItems[2].rawName = result.stage2.auditedItems[2].rawName = "节气门清洗 13800138000";
  const response = Promise.withResolvers<Response>();
  let requestBody = "";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/audit/detect-vehicle") return Response.json({});
    if (url === "/api/audit") return new Response("data: " + JSON.stringify({ type: "complete", result }) + "\n\n");
    assert.equal(url, "/api/audit/recheck-item");
    requestBody = String(init.body);
    return response.promise;
  });
  await act(async () => { await props(CaptureSheet).onSubmitPages([page]); });
  await act(async () => { props(GarageSheet).onSave({ ...vehicle, vehicleModelHint: "  " }); });
  const row = { rawName: "空调杀菌", quotedPrice: 200 };
  const reply = {
    lineItem: { ...result.stage1.lineItems[1], ...row },
    auditedItem: { ...result.stage2.auditedItems[1], ...row, matchedStandardId: undefined },
    diagnosticMeta: { hasFaultOrSafetyAlert: false, diagnosticNotes: ["发动机正常"] },
    usage: { calls: 2, inputTokens: 100, outputTokens: 20, estimatedCostRmb: 0.003 },
  };
  const changeReview = (patch: Partial<AuditReviewState>) => {
    const next = { ...drawer().review, ...patch };
    act(() => drawer().onReviewChange(next, computeAuditSummary(drawer().result, next)));
  };
  return { drawer, changeReview, response, reply, request: () => JSON.parse(requestBody),
    summary: () => props(CopilotChatSheet).summary };
}

test("recheck sends scrubbed siblings and a crop alert unchecks only the newly guarded sibling", async t => {
  const { drawer, changeReview, response, reply, request, summary } = await openLiveRecheck(t);
  changeReview({ checked: { c3: true, c4: true } });
  response.resolve(Response.json({ ...reply,
    diagnosticMeta: { hasFaultOrSafetyAlert: true, diagnosticNotes: ["发动机正常", "节气门损坏"] },
  }));
  await act(async () => { await drawer().onRecheckItem("c2"); });
  const { stage1, stage2 } = drawer().result;
  assert.equal(stage1.detectedMeta.hasFaultOrSafetyAlert, true);
  assert.deepEqual(stage1.detectedMeta.diagnosticNotes, ["发动机正常", "节气门损坏"]);
  assert.equal(stage2.auditedItems[1].verdict, "suggest_cut");
  assert.equal(stage2.auditedItems[2].verdict, "verify_evidence");
  assert.equal(stage2.auditedItems[2].safetyGuardTriggered, true);
  assert.deepEqual(drawer().review.checked, { c4: true });
  assert.equal(summary().items[2].checked, false);
  assert.equal(summary().storeSavings, 640);
  assert.deepEqual(request().siblingItems?.[1], { rawName: "节气门清洗", matchedStandardId: "throttle_clean" });
  assert.doesNotMatch(JSON.stringify(request()), /13800138000/);
  FinalAuditResultSchema.parse(drawer().result);
});

test("recheck keeps the detected model and the baseline verdict under a temporary symptom toggle", async t => {
  const { drawer, changeReview, response, reply, request, summary } = await openLiveRecheck(t);
  changeReview({ symptomActive: true });
  response.resolve(Response.json(reply));
  await act(async () => { await drawer().onRecheckItem("c2"); });
  assert.deepEqual(request().vehicleContext, { ...vehicle, vehicleModelHint: "丰田卡罗拉 1.2T" });
  assert.equal(summary().items[1].verdict, "verify_evidence");
  changeReview({ symptomActive: false });
  assert.equal(summary().items[1].verdict, "suggest_cut");
  assert.equal(summary().items[1].checked, true);
  assert.equal(summary().items[2].verdict, "suggest_cut");
});

test("recheck preserves a manual price correction made while the request is in flight", async t => {
  const { drawer, changeReview, response, reply, summary } = await openLiveRecheck(t);
  changeReview({ editedPrices: { c2: 12 } });
  let pending: Promise<void>;
  await act(async () => { pending = drawer().onRecheckItem("c2"); });
  assert.equal(drawer().recheckingItemId, "c2");
  changeReview({ editedPrices: { c2: 235 } });
  await act(async () => { response.resolve(Response.json(reply)); await pending; });
  assert.equal(drawer().result.stage2.auditedItems[1].quotedPrice, 200);
  assert.equal(drawer().review.editedPrices.c2, 235);
  assert.equal(summary().items[1].price, 235);
  assert.equal(drawer().result.stage2.sumCheck.extractedTotal, 1575);
});

test("garage edits rerun only live reports and preserve pages, detection usage and active symptoms", async t => {
  const usage = { calls: 1, inputTokens: 90, outputTokens: 15, estimatedCostRmb: 0.001 };
  const audits: AuditRequest[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/audit/detect-vehicle") return Response.json({ usage });
    if (url === "/api/audit") audits.push(JSON.parse(String(init.body)));
    const result = url === "/api/audit/sample" ? SAMPLES.bmw : { ...SAMPLES.corolla, isSampleFallback: false };
    return new Response("data: " + JSON.stringify({ type: "complete", result }) + "\n\n");
  });
  const app = renderProbe(t, () => elements(QuoteRazorApp({})));
  const props = (type: unknown) => app.current.find(node => node.type === type)!.props;
  const garage = () => renderToStaticMarkup(createElement(GarageSheet, props(GarageSheet)));
  await act(async () => { await props(CaptureSheet).onSubmitPages([page]); });
  assert.match(garage(), /确认车况并开始 AI 审单/);
  await act(async () => { props(GarageSheet).onSave(vehicle); });
  assert.ok(!app.current.some(node => node.props["aria-label"] === "审单工具"));
  assert.equal(props(DraggableAuditDrawer).notice, undefined);
  act(() => props(DraggableAuditDrawer).onEditVehicle());
  assert.match(garage(), /修改车况并重新审单/);
  assert.match(garage(), /保存并重新审单/);
  const updated = { ...vehicle, mileageKm: 55_000 };
  await act(async () => { props(GarageSheet).onSave(updated); });
  assert.equal(audits.length, 2);
  assert.deepEqual(audits[1], { ...audits[0], vehicleContext: updated });
  assert.deepEqual(props(PmTelemetrySheet).detectionUsage, usage);
  assert.equal(app.current[0].props.toast.message, "已更新车况，正在重新审单…");

  const drawer = props(DraggableAuditDrawer);
  const symptoms = { ...drawer.review, symptomActive: true };
  act(() => drawer.onReviewChange(symptoms, computeAuditSummary(drawer.result, symptoms)));
  act(() => props(DraggableAuditDrawer).onEditVehicle());
  const next = { ...updated, mileageKm: 56_000 };
  await act(async () => { props(GarageSheet).onSave(next); });
  const locked = { ...next, hasAbnormalSymptom: true };
  assert.deepEqual(audits[2], { ...audits[0], vehicleContext: locked });
  assert.equal(props(DraggableAuditDrawer).review.symptomActive, true);
  act(() => props(DraggableAuditDrawer).onBack());
  assert.deepEqual(props(GarageSheet).vehicleContext, locked);

  await act(async () => { await app.current[0].props.onSampleChange("bmw"); });
  assert.equal(props(DraggableAuditDrawer).onRecheckItem, undefined);
  act(() => props(DraggableAuditDrawer).onEditVehicle());
  assert.deepEqual(props(GarageSheet).vehicleContext, SAMPLE_META.bmw.vehicleContext);
  assert.match(garage(), /示例车况 · 保存后用于下次拍单/);
  assert.doesNotMatch(garage(), /重新审单|我的车辆信息/);
  act(() => props(GarageSheet).onSave(vehicle));
  assert.equal(audits.length, 3);
  assert.equal(app.current[0].props.toast.message, "已保存车况，下次拍单时生效。");
});

test("only a NO_API_KEY replay carries the sample notice, with mismatch simulation taking priority", async t => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/audit/detect-vehicle") return Response.json({});
    if (url === "/api/audit") return Response.json({ code: "NO_API_KEY" }, { status: 503 });
    return new Response("data: " + JSON.stringify({ type: "complete", result: SAMPLES.corolla }) + "\n\n");
  });
  const app = renderProbe(t, () => elements(QuoteRazorApp({})));
  const props = (type: unknown) => app.current.find(node => node.type === type)!.props;
  const notices = () => {
    const html = renderToStaticMarkup(createElement(DraggableAuditDrawer, props(DraggableAuditDrawer)));
    return [...html.matchAll(/role="status"[^>]*>([^<]+)</g)].map(match => match[1]);
  };
  const fallback = "未配置实时审单模型 · 当前展示示例样单仅供参考";
  await act(async () => { await props(CaptureSheet).onSubmitPages([page]); });
  await act(async () => { props(GarageSheet).onSave(vehicle); });
  assert.deepEqual(notices(), [fallback]);
  const id = props(DraggableAuditDrawer).auditId;
  act(() => app.current[0].props.onStageAction("sum-mismatch"));
  assert.deepEqual(notices(), ["合计偏差演练模式 · 当前金额为模拟演示"]);
  await act(async () => { await app.current[0].props.onSampleChange("corolla"); });
  assert.deepEqual(notices(), []);
  act(() => props(DraggableAuditDrawer).onBack());
  const home = app.current.find(node => node.props.onOpenRecent)!;
  act(() => home.props.onOpenRecent(id));
  assert.deepEqual(notices(), [fallback]);
});

test("quote telemetry keeps both detections through an audit retry and excludes other captures", async t => {
  const usage = { calls: 1, inputTokens: 1000, outputTokens: 100, estimatedCostRmb: 0.004 };
  const complete = { type: "complete", result: { ...SAMPLES.corolla, isSampleFallback: false } };
  let detectionImages: unknown;
  let firstAudit = true;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/audit/detect-vehicle") {
      detectionImages = JSON.parse(String(init.body)).images;
      return Response.json({ mileageKm: 1234, usage });
    }
    if (firstAudit) {
      firstAudit = false;
      return Response.json({ message: "请重试" }, { status: 500 });
    }
    return new Response("data: " + JSON.stringify(complete) + "\n\n");
  });
  const app = renderProbe(t, () => elements(QuoteRazorApp({})));
  const props = (type: unknown) => app.current.find(node => node.type === type)!.props;
  const secondPage = { ...page, id: "p1", pageIndex: 1, dataUrl: "data:image/jpeg;base64,YQ==" };
  const submit = () => act(async () => { await props(CaptureSheet).onSubmitPages([secondPage, page]); });
  const telemetry = () => renderToStaticMarkup(createElement(PmTelemetrySheet, { ...props(PmTelemetrySheet), open: true }));
  await submit();
  act(() => props(GarageSheet).onClose());
  act(() => props(CaptureSheet).onClose());
  await submit();
  act(() => props(GarageSheet).onClose());
  await submit();
  assert.deepEqual(detectionImages, [{ dataUrl: page.dataUrl }]);
  await act(async () => { props(GarageSheet).onSave(vehicle); });
  const retry = app.current.find(node => node.type === "button" && node.props.children === "重试");
  assert.ok(retry);
  await act(async () => { await retry.props.onClick(); });
  const report = telemetry();
  assert.match(report, /¥0\.044 \/ 单/);
  assert.match(report, /含车况预识别 2 次 · ¥0\.008/);
  assert.match(report, /5,420 in \/ 1,880 out/);
  await submit();
  assert.doesNotMatch(telemetry(), /车况预识别/);
  assert.match(telemetry(), /¥0\.036 \/ 单/);
});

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
    assert.equal(item.shortTag, "安全必核");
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

type ReviewLine = TeleprompterSummary["items"][number];
const tones = ["gentle", "insider", "firmLegal"] as const;
const reviewLine = (rawName: string, price: number, verdict: ReviewLine["verdict"] = "verify_evidence"): ReviewLine =>
  ({ rawName, price, verdict, isSafetyRelated: false, safetyGuardTriggered: false });
function reviewSummary(checked: ReviewLine[], kept: ReviewLine[]): TeleprompterSummary {
  const sum = (rows: ReviewLine[]) => rows.reduce((total, row) => total + row.price, 0);
  const items = [...checked, ...kept];
  return { checked, kept, items, symptomActive: false, extractedTotal: sum(items), storeSavings: sum(checked), storePay: sum(kept) };
}
const paint = reviewLine("喷漆工时（金额留白）", 0);
const lamp = reviewLine("右前大灯", 1200);
const cleaning = reviewLine("油路清洗", 300, "suggest_cut");
const filter = reviewLine("空调滤芯", 158, "negotiate_or_diy");
const brake = { ...reviewLine("刹车片", 850), safetyGuardTriggered: true };
const cutCard: RebuttalCard = { advisorClaim: "油路清洗必须做", userReply: "请取消油路清洗。", legalOrTechBasis: "《保养手册》" };

test("Corolla defaults to three cuts and one DIY, then requests evidence for every symptom-mode row", () => {
  const normal = computeAuditSummary(SAMPLES.corolla);
  assert.equal(teleprompterStatus(normal), "已勾选调整 4 项 · 店内少付 ¥1,380");
  assert.deepEqual(normal.checked.map(row => row.itemId), ["c2", "c3", "c4", "c5"]);
  const script = buildTeleprompterScript(normal, "gentle");
  assert.match(script, /请取消[^。]*发动机内部深度清洗套餐[^。]*节气门及进气道雾化除碳[^。]*三元催化免拆深度养护剂/);
  assert.match(script, /空调管路臭氧杀菌 \+ 空调滤芯[^。]*自购/);
  const symptoms = computeAuditSummary(SAMPLES.corolla, { symptomActive: true, checked: {}, editedPrices: {} });
  assert.equal(teleprompterStatus(symptoms), "异常症状索证模式");
  assert.ok(symptoms.items.every(item => item.verdict === "verify_evidence" && !item.checked));
  const evidence = buildTeleprompterScript(symptoms, "gentle");
  for (const row of normal.items) assert.ok(evidence.includes(row.rawName));
  assert.match(evidence, /暂不授权施工/);
  assert.doesNotMatch(evidence + JSON.stringify(buildDynamicRebuttals(symptoms)), /取消|自购|少付/);
});

test("unresolved OCR totals require line-price verification before quoting a payable amount", () => {
  const summary = { ...reviewSummary([cleaning], [lamp]), printedTotal: 1230, sumMismatch: true };
  for (const symptomActive of [false, true]) {
    const pending = { ...summary, symptomActive };
    assert.match(teleprompterStatus(pending), /合计待核对/);
    assert.doesNotMatch(teleprompterStatus(pending), /少付/);
    for (const tone of tones) {
      const script = buildTeleprompterScript(pending, tone);
      assert.match(script, /识别.*¥1,500.*印刷.*¥1,230.*不一致.*逐项核对.*实付/);
      assert.doesNotMatch(script, /拟调整减少|店内实付 ¥/);
    }
  }
});

test("teleprompter distinguishes a checked zero-price hold from ordinary verification in every tone", () => {
  const unchecked = reviewSummary([], [paint, lamp]);
  const checked = reviewSummary([paint], [lamp]);
  for (const tone of tones) {
    const before = buildTeleprompterScript(unchecked, tone);
    const after = buildTeleprompterScript(checked, tone);
    assert.match(before, /核实/);
    assert.doesNotMatch(before, /暂缓|取消|自购/);
    assert.match(after, /暂缓|先不列入施工/);
    assert.match(after, /拆检照片|原厂编码/);
    assert.match(after, /喷漆工时（金额留白）/);
    assert.match(after, /原单 ¥1,200.*拟调整减少 ¥0.*店内实付 ¥1,200/);
    assert.notEqual(after, before);
    const edited = buildTeleprompterScript(reviewSummary([paint], [{ ...lamp, price: 980.5 }]), tone);
    assert.match(edited, /右前大灯.*¥980\.5/);
    assert.doesNotMatch(edited, /1,200/);
  }
});

test("teleprompter cards follow selections and price edits even beyond the five-card limit", () => {
  const others = [paint, brake, cleaning, filter, reviewLine("前保拆装", 240), reviewLine("三电点检", 180)];
  const cards = (checked: boolean, item: ReviewLine) => buildDynamicRebuttals(
    checked ? reviewSummary([item], others) : reviewSummary([], [...others, item]), [],
  );
  const selected = cards(true, lamp);
  assert.ok(selected.length <= 5);
  assert.ok(selected.some(card => /暂缓/.test(card.userReply) && card.userReply.includes("右前大灯")));
  assert.doesNotMatch(JSON.stringify(cards(false, lamp)), /暂缓/);
  assert.match(JSON.stringify(cards(true, { ...lamp, price: 980.5 })), /¥980\.5/);
  assert.notDeepEqual(cards(false, lamp), cards(false, { ...lamp, price: 980.5 }));
});

test("teleprompter treats checked safety lines as evidence requests even on a mixed bill", () => {
  const before = reviewSummary([cleaning], [brake]);
  const after = reviewSummary([cleaning, brake], []);
  for (const result of [before, after]) {
    const text = buildTeleprompterScript(result, "gentle");
    const cards = buildDynamicRebuttals(result, [{ ...cutCard, userReply: "请一并跳过制动项目。" }]);
    for (const sentence of [...text.split("。"), ...cards.map(c => c.userReply)].filter(s => s.includes("刹车片"))) {
      assert.match(sentence, /实测数据.*暂不授权施工/);
      assert.doesNotMatch(sentence, /删|取消|跳过|不做|自购/);
    }
    assert.doesNotMatch(JSON.stringify(cards), /跳过/);
  }
  assert.notEqual(buildTeleprompterScript(before, "gentle"), buildTeleprompterScript(after, "gentle"));
  assert.notDeepEqual(buildDynamicRebuttals(before, []), buildDynamicRebuttals(after, []));
});

test("one safety card requests all component checks without repeating a check", () => {
  const fluid = { ...brake, rawName: "制动液", matchedStandardId: "brake_fluid" };
  const pads = { ...brake, rawName: "前轮摩擦衬块", matchedStandardId: "brake_pads" };
  const plug = { ...brake, rawName: "铱金塞", matchedStandardId: "spark_plug" };
  const mixed = buildDynamicRebuttals(reviewSummary([pads], [fluid, brake, { ...brake, rawName: "转向机" }]))[0].userReply;
  assert.equal(mixed.match(/刹车片剩余厚度和磨损极限/g)?.length, 1);
  assert.match(mixed, /对应检测结果和厂家标准/);
  const bmw = buildDynamicRebuttals(reviewSummary([], [fluid, plug]))[0].userReply;
  assert.match(bmw, /火花塞旧件电极烧蚀情况并核对手册周期/);
  for (const reply of [mixed, bmw]) {
    assert.match(reply, /专业数字含水量检测仪实测制动液含水量并对照手册周期/);
    assert.match(reply, /暂不授权施工/);
  }
});

test("teleprompter separates cancellation, DIY and retained optional work with live prices and three tones", () => {
  const summary = reviewSummary([cleaning, { ...filter, price: 125.5 }], [reviewLine("燃油添加剂", 70, "suggest_cut"), reviewLine("机油", 400, "standard_keep")]);
  const scripts = tones.map(tone => buildTeleprompterScript(summary, tone));
  assert.equal(new Set(scripts).size, 3);
  for (const script of scripts) {
    const sentences = script.split("。");
    assert.match(sentences.find(s => s.includes("取消")) ?? "", /油路清洗.*¥300/);
    assert.match(sentences.find(s => s.includes("自购")) ?? "", /空调滤芯.*¥125\.5/);
    assert.match(sentences.find(s => s.includes("保留")) ?? "", /燃油添加剂.*¥70.*机油.*¥400/);
    assert.match(script, /原单 ¥895\.5.*拟调整减少 ¥425\.5.*店内实付 ¥470/);
  }
});

test("teleprompter protects either safety flag even with an optional verdict and conflicting AI advice", () => {
  for (const item of [brake, { ...cleaning, isSafetyRelated: true }, { ...filter, safetyGuardTriggered: true }]) {
    const summary = reviewSummary([item], []);
    for (const tone of tones) {
      const script = buildTeleprompterScript(summary, tone);
      assert.ok(script.includes(item.rawName));
      assert.match(script, /实测数据.*暂不授权施工/);
      assert.doesNotMatch(script, /删|取消|跳过|不做|自购|自行更换/);
    }
    const cards = buildDynamicRebuttals(summary, [{ ...cutCard, advisorClaim: item.rawName, userReply: "这项直接跳过。" }]);
    assert.match(cards[0].userReply, /实测|厚度|读数|故障码/);
    assert.doesNotMatch(JSON.stringify(cards), /删|取消|跳过|不做|自购|自行更换/);
  }
});

test("teleprompter targets blank amounts, labor duplication and parts provenance on a zero-savings repair quote", () => {
  const quote = reviewSummary([], [paint, lamp, reviewLine("前保拆装", 240), reviewLine("钣金", 300)]);
  const cards = buildDynamicRebuttals(quote, [cutCard]);
  assert.ok(cards.length >= 3 && cards.length <= 5);
  const replies = cards.map(card => card.userReply).join(" ");
  assert.match(replies, /施工前.*书面.*单价/);
  assert.match(replies, /拆装.*钣金.*工时.*重复/);
  assert.match(replies, /原厂.*副厂.*(?:OEM|编码).*拆检照片/);
  assert.doesNotMatch(JSON.stringify(cards), /清洗|添加剂|滤芯|取消/);
  const priceOnly = (price: number) => buildDynamicRebuttals(reviewSummary([], [reviewLine("材料费", price)]), []);
  assert.match(JSON.stringify(priceOnly(0)), /留白/);
  assert.doesNotMatch(JSON.stringify(priceOnly(10)), /留白/);
  const retained = reviewSummary([], [reviewLine("OEM 配件", 550, "standard_keep"), reviewLine("工时费", 90, "standard_keep")]);
  assert.match(JSON.stringify(buildDynamicRebuttals(retained)), /工时.*重复/);
});

test("teleprompter drops stale blank-price labels and keeps bodywork prompts off maintenance quotes", () => {
  const edited = reviewSummary([], [{ ...paint, price: 320 }]);
  const maintenance = reviewSummary([], [reviewLine("原厂机油和机滤（含工时）", 480, "standard_keep")]);
  for (const [summary, stale] of [[edited, /留白/], [maintenance, /钣金|喷漆|拆检照片/]] as const) {
    assert.doesNotMatch(buildTeleprompterScript(summary, "gentle"), stale);
    assert.doesNotMatch(JSON.stringify(buildDynamicRebuttals(summary)), stale);
  }
});

test("price edits strip the entire Stage 1 blank-price suffix from scripts and replies", () => {
  for (const suffix of ["（原单金额留白）", "(原单金额留白)", "（金额留白）", "（价格留白）"]) {
    const edited = reviewSummary([], [reviewLine("喷漆工时" + suffix, 320)]);
    assert.match(buildTeleprompterScript(edited, "gentle"), /「喷漆工时」（¥320）/);
    assert.ok(buildDynamicRebuttals(edited).some(card => card.userReply.includes("「喷漆工时」（¥320）")));
  }
});

test("teleprompter symptom mode overrides even stale checked items with two evidence-first replies", () => {
  const summary = { ...reviewSummary([cleaning], [brake]), symptomActive: true };
  const cards = buildDynamicRebuttals(summary, [cutCard]);
  assert.equal(cards.length, 2);
  assert.match(cards[0].userReply, /故障码.*实测数据/);
  assert.match(cards[1].userReply, /排查.*打包/);
  for (const tone of tones) {
    const script = buildTeleprompterScript(summary, tone);
    assert.match(script, /异常/);
    assert.match(script, /油路清洗.*¥300/);
    assert.doesNotMatch(script + JSON.stringify(cards), /删|取消|自购|跳过|不做/);
  }
});

test("teleprompter ranks relevant AI replies, drops stale cuts and deduplicates within five cards", () => {
  const evidence = { advisorClaim: "右前大灯必须换", userReply: "请出示右前大灯损伤照片。", legalOrTechBasis: "拆检记录" };
  const multi = { ...evidence, userReply: "“右前大灯要换。”请再报价。" };
  const active = buildDynamicRebuttals(reviewSummary([cleaning], [lamp]), [multi, evidence, cutCard, cutCard]);
  assert.ok(!active.some(c => c.userReply === multi.userReply));
  assert.ok(active.findIndex(c => c.userReply === cutCard.userReply) >= 0);
  assert.ok(active.findIndex(c => c.userReply === cutCard.userReply) < active.findIndex(c => c.userReply === evidence.userReply));
  assert.equal(new Set(active.map(card => card.advisorClaim)).size, active.length);
  assert.ok(active.length <= 5);
  const kept = buildDynamicRebuttals(reviewSummary([filter], [cleaning, lamp]), [
    cutCard, { ...cutCard, advisorClaim: "空调滤芯和油路清洗是套餐" }, evidence,
  ]);
  assert.doesNotMatch(JSON.stringify(kept), /取消油路清洗/);
  assert.ok(kept.some(c => c.userReply === evidence.userReply));
  const mixed = buildDynamicRebuttals(reviewSummary([cleaning], [brake]), [
    { ...cutCard, userReply: "刹车片和油路清洗一起取消。" },
  ]);
  assert.doesNotMatch(JSON.stringify(mixed), /一起取消/);
  assert.ok(mixed.some(card => /刹车片.*厚度/.test(card.userReply)));
});

test("AI replies follow a filter toggled between DIY, keep, verify and hold", () => {
  const verify = { ...filter, verdict: "verify_evidence" as const };
  const diy = { ...cutCard, advisorClaim: "空调滤芯只能店内购买", userReply: "空调滤芯我自己买。" };
  const cut = { ...diy, userReply: "请取消空调滤芯。" };
  const replies = (summary: TeleprompterSummary) =>
    buildDynamicRebuttals(summary, [cut, diy]).map(card => card.userReply);
  const selected = replies(reviewSummary([filter], []));
  assert.ok(selected.includes(diy.userReply));
  assert.ok(!selected.includes(cut.userReply));
  for (const summary of [reviewSummary([], [filter]), reviewSummary([], [verify]), reviewSummary([verify], [])]) {
    assert.ok(!replies(summary).includes(diy.userReply));
    assert.ok(!replies(summary).includes(cut.userReply));
  }
});

test("teleprompter gives named cleaning and DIY replies and distinguishes statutory and commercial EV coverage", () => {
  const replies = buildDynamicRebuttals(reviewSummary([cleaning, filter], []), []).map(c => c.userReply);
  const clean = replies.find(s => s.includes("油路清洗")) ?? "";
  assert.match(clean, /GB\/T 18344/);
  assert.match(clean, /《保养手册》/);
  const diy = replies.find(s => s.includes("空调滤芯")) ?? "";
  assert.match(diy, /《家用汽车产品修理更换退货责任规定》第三十二条/);
  assert.ok(diy.includes(realCode));
  for (const item of [reviewLine("三电点检", 180), { ...lamp, evWarrantyTip: "核实协议" }]) {
    const cards = buildDynamicRebuttals(reviewSummary([], [item]), []);
    assert.ok(cards.some(c => /法定三包.*商业.*终身质保.*协议/.test(c.userReply)));
  }
});

test("teleprompter preserves privacy and only emits exact whitelisted references across scripts and replies", () => {
  const polluted = reviewLine("工时 " + fakeCode + " 联系电话 13800138000", 0);
  const inputs = [
    reviewSummary([cleaning, filter], [polluted]), reviewSummary([brake], [paint, lamp]),
    reviewSummary([], [reviewLine("工时《错误\n法》第九十九条", 50)]),
    { ...reviewSummary([], [lamp]), symptomActive: true },
    ...Object.values(SAMPLES).map(({ stage2 }) => {
      const items = stage2.auditedItems.map(item => ({ ...item, price: item.quotedPrice }));
      return reviewSummary(items.filter(i => i.defaultCheckedToCut), items.filter(i => !i.defaultCheckedToCut));
    }),
  ];
  const codes = new Set<string>();
  for (const summary of inputs) {
    const cards = buildDynamicRebuttals(summary, [
      { ...cutCard, legalOrTechBasis: realCode + "第二款" },
      { ...cutCard, userReply: "见 GB/T 18344-2025。" },
      { ...cutCard, advisorClaim: "油路清洗 13800138000" },
      ...Object.values(SAMPLES).flatMap(sample => sample.stage2.rebuttalCards),
    ]);
    for (const card of cards) assert.doesNotMatch(card.userReply, /[。！？!?]\s*[^”」\s]/);
    for (const text of [...tones.map(t => buildTeleprompterScript(summary, t)), ...cards.flatMap(c => Object.values(c))]) {
      assert.doesNotMatch(text, /13800138000|汽车消费保护法|第二款|18344-2025/);
      assert.equal(sanitizeLawCitationsInText(text), text);
      for (const code of text.match(/《[^》]+》第[一二三四五六七八九十]+条|GB\/T \d+/g) ?? []) codes.add(code);
    }
  }
  assert.ok(validateLawCodes([...codes]).allValid);
  assert.deepEqual(codes, new Set(getRegulationsKB().whitelistLawCodes));
});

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

test("ACS3 signs binary bytes and the sorted RFC 3986 query with a fixed timestamp and nonce", () => {
  const { headers, canonicalQuery } = signAliyunAcs3Request({
    host: "ocr-api.cn-hangzhou.aliyuncs.com", accessKeyId: "test-id", accessKeySecret: "test-secret",
    body: Buffer.from([255, 0, 128, 10]), query: { Z: "!'()*~", A: "车 +/" },
    date: new Date("2026-01-02T03:04:05.654Z"), nonce: "test-nonce",
  });
  assert.equal(canonicalQuery, "A=%E8%BD%A6%20%2B%2F&Z=%21%27%28%29%2A~");
  assert.equal(headers["x-acs-date"], "2026-01-02T03:04:05Z");
  assert.equal(headers["x-acs-content-sha256"], "2f2e272d087efb57e3a8964f71e382d401c15c42b7a3daf3655a0861ef1754f9");
  assert.equal(headers["x-acs-action"], "RecognizeGeneral");
  assert.equal(headers.Authorization, "ACS3-HMAC-SHA256 Credential=test-id," +
    "SignedHeaders=content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version," +
    "Signature=42b5cb00c34da368b8b8d9ee7e46414006765dca9a20a3642d2d3184bb7e1fd2");
});

test("Aliyun OCR orders skewed polygon rows, clips bounds and ignores blank words", () => {
  const data = { orgWidth: 2000, orgHeight: 1000, prism_wordsInfo: [
    { word: "末尾", x: 2000, y: 999, width: 1, height: 7, prob: -1 },
    { word: "右", x: 0, y: 0, width: 1, height: 1, prob: 93,
      pos: [{ x: 810, y: 100 }, { x: 999, y: 98 }, { x: 1000, y: 121 }, { x: 800, y: 119 }] },
    { word: " 左 ", x: -4, y: 103, width: 204, height: 20, prob: 102 },
    { word: "  " }, { word: "第二行", x: 40, y: 130, width: 80, height: 25 },
  ] };
  const page = parseAliyunOcrResponse({ RequestId: "req", Data: JSON.stringify(data) }, 0);
  assert.deepEqual(page.tokens, [
    { id: "p0_0", pageIndex: 0, text: "左", box2d: [103, 0, 123, 100], confidence: 1, rowIndex: 0 },
    { id: "p0_1", pageIndex: 0, text: "右", box2d: [98, 400, 121, 500], confidence: 0.93, rowIndex: 0 },
    { id: "p0_2", pageIndex: 0, text: "第二行", box2d: [130, 20, 155, 60], confidence: 0.85, rowIndex: 1 },
    { id: "p0_3", pageIndex: 0, text: "末尾", box2d: [999, 999, 1000, 1000], confidence: 0, rowIndex: 2 },
  ]);
  assert.equal(parseAliyunOcrResponse({ Data: data }, 1).tokens[0].id, "p1_0");
  assert.throws(() => parseAliyunOcrResponse({ Data: { prism_wordsInfo: [] } }, 0));
});

test("Aliyun OCR keeps all 13 tilted repair rows in order without chaining into the next row", () => {
  const rows = Array.from({ length: 13 }, (_, i) => [String(i + 1), "项目" + (i + 1), String(60 + i)]);
  // Each row tilts up to the right by 8 units. Successive right edges are 10 units apart.
  const words = rows.flatMap((row, i) => row.map((word, j) => ({
    word, x: 20 + j * 400, y: 300 + i * 10 - j * 4, width: 100, height: 20,
  })));
  const { tokens } = parseAliyunOcrResponse({ Data: { width: 1000, height: 1000, prism_wordsInfo: words.reverse() } });
  assert.deepEqual(tokens.map(t => t.text), rows.flat());
});

function receiptRows(rows: string[][], pageIndex = 0) {
  return parseAliyunOcrResponse({ Data: { width: 1000, height: 1000, prism_wordsInfo:
    rows.flatMap((row, i) => row.map((word, j) => ({
      word, x: 200 * j, y: 30 * i, width: 160, height: 20, prob: j ? 80 : 100,
    }))),
  } }, pageIndex).tokens;
}

test("OCR masks only the personal tokens in BMW and Red Flag headers, padding each box on its own page", () => {
  const tokens = [
    ...receiptRows([
      ["辛战锋 先生", "135****6855", "京AJD172", "LBV31DU05RSF46855"],
      ["服务顾问", "徐建豪", "我的移动电话:18612572015"], ["客户名称", "一般客户"], ["客户名称: 公司"],
    ]),
    ...receiptRows([
      ["客户名称: 苏强强", "苏ECE0882", "LFPHC7CD5S2C19998", "17796253997"],
      ["沪A·69K2E", "010-88886666", "服务顾问: 徐建豪"], ["车主"], ["车门喷漆"],
    ], 1),
  ];
  const { privacyBoxes, scrubbedTokens } = detectPrivacyFromOcrTokens(tokens);
  assert.deepEqual(privacyBoxes.map(b => b.type), [
    "name", "phone", "plate", "vin", "name", "phone", "name", "plate", "vin", "phone", "plate", "phone", "name",
  ]);
  assert.deepEqual(privacyBoxes[0], { type: "name", pageIndex: 0, box2d: [0, 0, 24, 164] });
  assert.deepEqual(privacyBoxes[4], { type: "name", pageIndex: 0, box2d: [26, 196, 54, 364] });
  assert.deepEqual(privacyBoxes[8], { type: "vin", pageIndex: 1, box2d: [0, 396, 24, 564] });
  const text = scrubbedTokens.map(t => t.text).join(" ");
  assert.doesNotMatch(text, /辛战锋|135|京A|LBV|徐建豪|186|苏强强|苏E|LFP|177|沪A|8888/);
  assert.match(text, /一般客户/);
  assert.match(text, /车门喷漆/);
  assert.equal(scrubbedTokens[0].text, "[已脱敏]");
  assert.equal(tokens[0].text, "辛战锋 先生");
});

test("same-row labels mask short or damaged identifiers, split salutations and masked mobiles", () => {
  const tokens = receiptRows([
    ["车牌号码：", "A12345", "底盘号", "LBV31DU05"], ["传真", "86781234", "经办人", "吴敏"],
    ["主修人:张三", "赵丽", "女士", "139***1234"], ["联系人", "公司"],
  ]);
  const { privacyBoxes, scrubbedTokens } = detectPrivacyFromOcrTokens(tokens);
  assert.deepEqual(privacyBoxes.map(b => b.type), ["plate", "vin", "phone", "name", "name", "name", "phone"]);
  assert.doesNotMatch(JSON.stringify(scrubbedTokens), /12345|LBV|8678|吴敏|张三|赵丽|139/);
});

test("Red Flag repair headers beside 主修人 stay visible while a staff name is masked", () => {
  const headers = ["工时费", "主修人", "备注"];
  const { privacyBoxes, scrubbedTokens } = detectPrivacyFromOcrTokens(receiptRows([headers, ["经办人：", "颜从彪"]]));
  assert.deepEqual(scrubbedTokens.map(t => t.text), [...headers, "经办人：", "[已脱敏]"]);
  assert.deepEqual(privacyBoxes, [{ type: "name", pageIndex: 0, box2d: [26, 196, 54, 364] }]);
});

test("4S six-row and three-row groups use only unique, same-page token boxes and confidence", () => {
  const tokens = receiptRows(Array.from({ length: 9 }, (_, i) => [String(i), "项目", "金额"]));
  const map = new Map([...tokens, ...receiptRows([["跨页"]], 1)].map(t => [t.id, t]));
  const first = unionTokenBoxes(["p0_0", "p0_0", "p0_17", "missing"], map, 0);
  assert.deepEqual(first, { box2d: [0, 0, 172, 562], ocrConfidence: 0.9 });
  assert.deepEqual(unionTokenBoxes(["p1_0", "p0_18", "p0_26"], map, 0),
    { box2d: [178, 0, 262, 562], ocrConfidence: 0.9 });
  assert.equal(unionTokenBoxes(["missing", "p1_0"], map, 0), null);
});

test("vehicle detection reads adjacent model, mileage and rounded age without leaking owner information", () => {
  assert.deepEqual(extractVehicleFromOcrTokens(receiptRows([
    ["车型描述", "BMW X3 xDrive30i", "辛战锋 先生"], ["40,641 km"],
    ["保修起始日", "2023/12/02", "进厂时间: 2025-10-11 09:20"],
  ])), { vehicleModelHint: "BMW X3 xDrive30i", mileageKm: 40641, vehicleAgeYears: 2, vehicleTier: "luxury_bba" });
  assert.deepEqual(extractVehicleFromOcrTokens(receiptRows([["品牌车型：红旗 EQM5", "车身颜色", "白色"]])),
    { vehicleModelHint: "红旗 EQM5", vehicleTier: "new_energy_ev" });
  assert.deepEqual(extractVehicleFromOcrTokens(receiptRows([["车型", "张先生"]])), {});
  assert.deepEqual(extractVehicleFromOcrTokens(receiptRows([
    ["车型:辛战锋 先生"], ["进厂里程 20410"], ["购车日期:2020年1月1日", "出单日期:2023年2月1日"],
  ])), { mileageKm: 20410, vehicleAgeYears: 3 });
});

test("BMW vehicle details come from the cells below the 4S column headers", () => {
  const rows = [
    ["车牌号", "底盘号", "车型描述", "车型", "保修起始日", "进厂时间", "里程数"],
    ["京AJD172", "LBV31DU05RSF46855", "BMW X3 xDrive30i", "G08GF", "2024/09/26", "2026/08/28 08:48", "40,641 km"],
  ];
  const words = rows.flatMap((row, i) => row.map((word, j) => ({
    word, x: j * 140 + 5 * i, y: 100 + i * 30, width: i ? 130 : 80, height: 18,
  })));
  const { tokens } = parseAliyunOcrResponse({ Data: { width: 1000, height: 1000, prism_wordsInfo: words } });
  assert.deepEqual(extractVehicleFromOcrTokens(tokens), {
    vehicleModelHint: "BMW X3 xDrive30i", mileageKm: 40641, vehicleAgeYears: 2, vehicleTier: "luxury_bba",
  });
});

test("vehicle columns exclude other headers and read unitless mileage only in the same column and page", () => {
  assert.deepEqual(extractVehicleFromOcrTokens(receiptRows([
    ["品牌车型", "里程数", "备注"], ["红旗 EQM5", "20410", "其他"],
  ])), { vehicleModelHint: "红旗 EQM5", vehicleTier: "new_energy_ev", mileageKm: 20410 });
  assert.deepEqual(extractVehicleFromOcrTokens([
    ...receiptRows([["车型描述", "车型", "单号"], [], [], ["远处文字"]]),
    ...receiptRows([[], ["跨页文字"]], 1),
  ]), {});
});

test("OCR covers split identifiers, inline short fields and the name in an adjacent contact token", () => {
  const tokens = receiptRows([
    ["车架号", "LBV31DU05", "RSF46855"], ["京A", "JD172"], ["135", "****", "6855"],
    ["服务顾问", "徐建豪 18612572015"], ["传真:86781234", "车牌号: A12345", "车架号: 7HC34812"],
    ["机油", "480", "2", "960"],
  ]);
  const { privacyBoxes, scrubbedTokens } = detectPrivacyFromOcrTokens(tokens);
  assert.doesNotMatch(scrubbedTokens.map(t => t.text).join(" "), /LBV31|RSF|京A|JD172|135|6855|徐建豪|186125|8678|A123|7HC/);
  assert.deepEqual(privacyBoxes.slice(0, 4).map(b => b.type), ["vin", "vin", "plate", "plate"]);
  assert.deepEqual(scrubbedTokens.slice(-4).map(t => t.text), ["机油", "480", "2", "960"]);
});

test("OCR separates every contact label from the model and boxes only the adjacent name", () => {
  for (const label of ["客户姓名", "客户名称", "客户", "车主姓名", "车主", "送修人", "驾驶员", "驾驶人",
    "联系人", "联络人", "经办人", "服务顾问", "主修人", "姓名", "owner", "OWNER："]) {
    const tokens = receiptRows([["车型", "丰田", label, "张三"]]);
    const { scrubbedTokens, privacyBoxes } = detectPrivacyFromOcrTokens(tokens);
    assert.deepEqual(scrubbedTokens.map(t => t.text), ["车型", "丰田", label, "[已脱敏]"], label);
    assert.deepEqual(privacyBoxes, [{ type: "name", pageIndex: 0, box2d: [0, 596, 24, 764] }], label);
    assert.equal(extractVehicleFromOcrTokens(tokens).vehicleModelHint, "丰田", label);
  }
  const { scrubbedTokens } = detectPrivacyFromOcrTokens(receiptRows([["owner", "Alice Chen"], ["送修人", "李 四"]]));
  assert.deepEqual(scrubbedTokens.map(t => t.text), ["owner", "[已脱敏]", "送修人", "[已脱敏]"]);
});

test("OCR covers every fragment of inline-labeled split phones, VINs and plates", () => {
  for (const [type, words] of [
    ["phone", ["电话:13", "8001", "38000"]], ["phone", ["手机138", "00138000"]],
    ["phone", ["手机号：13", "-", "8001", "38000"]],
    ["phone", ["移动电话：138", "00138000"]], ["phone", ["联系电话 # 13", "800138000"]],
    ["phone", ["传真=138", "00138000"]], ["vin", ["VIN: L", "SVAB4187C2181234"]],
    ["vin", ["底盘号-LSV", "AB4187C2181234"]], ["vin", ["车架号:LSV", "AB4187C2181234"]],
    ["plate", ["车牌:京A", "JD172"]], ["plate", ["车牌号：京", "AJD172"]], ["plate", ["牌号京A", "JD172"]],
    ["plate", ["车牌号:京A", "D1234", "5"]],
  ] as const) {
    const { scrubbedTokens, privacyBoxes } = detectPrivacyFromOcrTokens(receiptRows([[...words, "机油"]], 1));
    assert.deepEqual(scrubbedTokens.map(t => t.text), [...words.map(() => "[已脱敏]"), "机油"], words[0]);
    assert.deepEqual(privacyBoxes, words.map((_, i) => ({
      type, pageIndex: 1, box2d: [0, Math.max(0, 200 * i - 4), 24, 200 * i + 164],
    })), words[0]);
  }
});

test("OCR keeps inline and adjacent owner complaints, safety parts and symptoms intact", () => {
  const symptoms = ["轮胎鼓包", "制动渗油", "异响", "抖动", "故障码", "刹车异响", "发动机", "车门喷漆",
    "安全气囊", "爆胎", "卡钳", "失火", "漏油", "火花塞", "变速箱", "ABS报警", "安全气囊故障", "横拉杆断裂"];
  const rows = [["车主反映：异响/抖动/故障码/刹车异响"],
    ...symptoms.map(term => ["车主：" + term, "车主：", term])];
  const { scrubbedTokens, privacyBoxes } = detectPrivacyFromOcrTokens(receiptRows(rows));
  assert.deepEqual(scrubbedTokens.map(t => t.text), rows.flat());
  assert.deepEqual(privacyBoxes, []);
});

test("OCR removes names joined to owner complaints while preserving the complaint", () => {
  const mixed = detectPrivacyFromOcrTokens(receiptRows([
    ["车主：张三刹车异响"], ["车主", "李四 轮胎鼓包"], ["车主：张三异响"], ["客户", "张三轮胎鼓包"], ["车主：张三卡钳"],
  ]));
  assert.deepEqual(mixed.scrubbedTokens.map(t => t.text),
    ["[已脱敏]刹车异响", "车主", "[已脱敏] 轮胎鼓包", "[已脱敏]异响", "客户", "[已脱敏]轮胎鼓包", "[已脱敏]卡钳"]);
  assert.deepEqual(mixed.privacyBoxes.map(b => b.type), ["name", "name", "name", "name", "name"]);
});

test("OCR retains labeled OEM numbers only outside contact fields", () => {
  const { scrubbedTokens, privacyBoxes } = detectPrivacyFromOcrTokens(receiptRows([
    ["宝马 空滤 13717590597"], ["联系电话 空滤 13717590597"], ["车主", "空滤 13717590597"], ["13717590597"],
  ]));
  assert.equal(scrubbedTokens[0].text, "宝马 空滤 13717590597");
  assert.doesNotMatch(JSON.stringify(scrubbedTokens.slice(1)), /13717590597/);
  assert.deepEqual(privacyBoxes.map(box => box.type), ["phone", "phone", "phone"]);
});

test("BMW letter-prefixed OEM codes survive OCR and the Stage 2 privacy check", () => {
  const codes = ["B13718577171", "B16127451424", "A13800138000"];
  const rows = codes.flatMap(code => [[code], ["零件", code]]);
  const { privacyBoxes, scrubbedTokens } = detectPrivacyFromOcrTokens(receiptRows(rows));
  assert.deepEqual(privacyBoxes, []);
  assert.deepEqual(scrubbedTokens.map(t => t.text), rows.flat());
  for (const rawName of codes) {
    assert.equal(scrubPiiText(rawName).scrubbed, rawName);
    assert.doesNotThrow(() => buildStage2UserPrompt({ ...promptBase, lineItems: [{ ...line, rawName }] }));
  }
});

test("only a same-row part tag exempts bare OEM digits, never contact numbers", () => {
  const parts = ["零件", "配件", "项目号", "编号", "物料号"].map(tag => [tag, "13718577171"]);
  const phones = ["电话13800138000", "Tel13800138000", "phone13800138000", "wx13800138000", "18612572015", "135****6855"];
  const { privacyBoxes, scrubbedTokens } = detectPrivacyFromOcrTokens(receiptRows([
    ...parts, ["零件"], ...phones.map(number => [number]),
  ]));
  assert.deepEqual(privacyBoxes.map(box => box.type), phones.map(() => "phone"));
  assert.deepEqual(scrubbedTokens.map(t => t.text), [...parts.flat(), "零件", ...phones.map(() => "[已脱敏]")]);
  for (const value of phones) assert.doesNotMatch(scrubPiiText(value).scrubbed, /\d/);
});

test("OCR prioritizes current mileage over maintenance intervals and scales 万公里", () => {
  const mileage = (...rows: string[][]) => extractVehicleFromOcrTokens(receiptRows(rows)).mileageKm;
  for (const label of ["进厂里程", "行驶里程", "当前里程", "表显里程", "里程数", "公里数", "里程"]) {
    assert.equal(mileage(["下次保养里程 80,000 km"], [label, "4.2万公里"]), 42000, label);
  }
  assert.equal(mileage(["4.2万 km"]), 42000);
  assert.equal(mileage(["车型", "丰田", "车龄 2 年", "4.2万公里"]), 42000);
  assert.equal(mileage(["40,641 km"], ["80,000 km"]), undefined);
  assert.equal(mileage(["行驶里程：3万公里"]), 30000);
  assert.equal(mileage(["每5000公里保养一次"], ["40,641 km"]), 40641);
  assert.equal(mileage(["建议里程 10000", "当前里程", "40,641 km"]), 40641);
  for (const phrase of ["下次保养里程 80,000 km", "每5000公里保养一次", "保养里程：3万公里",
    "建议 5000 公里", "间隔里程 5000", "下次 里程 5000", "5000公里保养一次"]) {
    assert.equal(mileage([phrase]), undefined, phrase);
  }
});

test("OCR uses fractional printed vehicle age before date-derived age", () => {
  const vehicle = extractVehicleFromOcrTokens(receiptRows([
    ["车型", "丰田", "车龄：", "1.5 年"], ["保修起始日 2020-01-01", "进厂时间 2025-01-01"],
  ]));
  assert.equal(vehicle.vehicleAgeYears, 1.5);
  assert.equal(vehicle.vehicleModelHint, "丰田");
});

test("original receipt modal uses top segmented switcher, removes duplicate footer crop CTA, and hides switcher on fallback", t => {
  const stage1NoPii = { ...SAMPLES.corolla.stage1, privacyBoxes: [] };
  const modal = renderProbe(t, () => {
    const wrapper = OriginalReceiptModal({
      open: true, initialMode: "view", initialItemId: "c2",
      pages: [page], stage1: stage1NoPii, defaultMaskPii: true,
      onAdjustBox() {}, onRecheckItem: async () => true, onClose() {},
    })!;
    return wrapper.type(wrapper.props);
  });
  const html = () => renderToStaticMarkup(modal.current);
  assert.match(html(), /qr-lb-seg/);
  assert.match(html(), /看原图/);
  assert.match(html(), /调框重识/);
  assert.match(html(), /双指捏合或双击缩放/);
  assert.doesNotMatch(html(), /框选重识|隐私已遮|重置选框|确认重识/);

  const cropBtn = elements(modal.current).find(node => node.type === "button" && renderToStaticMarkup(node).includes("调框重识"))!;
  act(() => cropBtn.props.onClick());
  assert.match(html(), /重置选框/);
  assert.match(html(), /确认重识 #2/);
  assert.doesNotMatch(html(), /双指捏合或双击缩放|aria-label="放大"/);

  const viewBtn = elements(modal.current).find(node => node.type === "button" && renderToStaticMarkup(node).includes("看原图"))!;
  act(() => viewBtn.props.onClick());
  assert.match(html(), /双指捏合或双击缩放/);
  assert.doesNotMatch(html(), /重置选框|确认重识/);

  const fallbackHtml = renderToStaticMarkup(createElement(OriginalReceiptModal, {
    open: true, initialMode: "view", pages: [page], stage1: SAMPLES.corolla.stage1,
    defaultMaskPii: true, fallbackMode: true, onAdjustBox() {}, onRecheckItem() {}, onClose() {},
  }));
  assert.doesNotMatch(fallbackHtml, /qr-lb-seg|调框重识|框选重识/);
  assert.match(fallbackHtml, /隐私已遮/);
  assert.match(fallbackHtml, /双指捏合或双击缩放/);
});

test("cross-model fluff aliases match deterministically without forcing verdicts on vehicle-dependent items", () => {
  for (const [name, tier, expectedId] of [
    ["核桃砂清洗积碳", "mainstream_ice", "engine_carbon_clean"],
    ["核桃砂除碳", "luxury_bba", "engine_carbon_clean"],
    ["进气门核桃砂除碳", "luxury_bba", "engine_carbon_clean"],
    ["干冰除碳", "luxury_bba", "engine_carbon_clean"],
    ["发动机润滑系统清洗", "mainstream_ice", "engine_internal_flush"],
    ["润滑系统清洗", "luxury_bba", "engine_internal_flush"],
    ["会员卡", "mainstream_ice", "membership_card"],
    ["储值权益套餐", "luxury_bba", "membership_card"],
    ["VIP养护会员卡", "new_energy_ev", "membership_card"],
    ["保养年卡", "new_energy_ev", "membership_card"],
  ] as const) {
    const match = matchBenchmarkItem(name, tier);
    assert.equal(match.matched, true, name);
    assert.equal(match.standardId, expectedId, name);
    assert.equal(match.item?.defaultVerdict, "suggest_cut", name);
  }
  const kbById = new Map(getBenchmarkKB().items.map(item => [item.standardId, item]));
  for (const id of ["spark_plug", "coolant", "fuel_filter", "transmission_fluid", "reducer_oil"]) {
    assert.equal(kbById.get(id)?.defaultVerdict, "verify_evidence", id);
  }
  // Unrelated lubrication-cleaning items must NOT be misclassified as engine_internal_flush
  assert.equal(matchBenchmarkItem("变速箱润滑系统清洗", "mainstream_ice").matched, false);
  assert.equal(matchBenchmarkItem("底盘润滑系统清洗", "luxury_bba").matched, false);
});

test("safety guardrail preserves detailed model analysis while scrubbing PII, stripping fake laws, and blocking cut advice", () => {
  const brakeVerify: AuditedItem = {
    ...SAMPLES.bmw.stage2.auditedItems[1],
    verdict: "verify_evidence",
    defaultCheckedToCut: false,
    safetyGuardTriggered: true,
    plainReason: "4万公里需对照《保养手册》周期与《虚构办法》第9条，车主林思远手机13812345678，4S报价680元略高于专修260-480元，请当面用数字检测仪复核含水量。",
  };
  const guarded = applySafetyGuardrail(brakeVerify, normal);
  assert.equal(guarded.triggered, true);
  assert.equal(guarded.item.verdict, "verify_evidence");
  assert.equal(guarded.item.safetyGuardTriggered, true);
  assert.equal(guarded.item.defaultCheckedToCut, false);
  assert.equal(guarded.item.shortTag, "安全必核");
  assert.match(guarded.item.plainReason, /^安全件请先核实检测数据：/);
  assert.match(guarded.item.plainReason, /《保养手册》/);
  assert.match(guarded.item.plainReason, /680元略高于专修260-480元/);
  assert.doesNotMatch(guarded.item.plainReason, /虚构办法|13812345678|林思远/);

  const twice = applySafetyGuardrail(guarded.item, normal);
  assert.equal(twice.item.plainReason, guarded.item.plainReason);

  const unsafe = applySafetyGuardrail({
    ...brakeVerify,
    verdict: "verify_evidence",
    plainReason: "报价偏高建议直接删除刹车油不用更换。",
  }, normal);
  assert.doesNotMatch(unsafe.item.plainReason, /删除|不用更换/);
  assert.match(unsafe.item.plainReason, /涉及行车安全或异常症状/);

  // DIY / self-service / deferral advice on safety items must also fall back safely
  for (const diyReason of [
    "刹车片报价太贵了，建议自己动手更换。",
    "报价偏高，可网购配件自己装省下工时费。",
    "当前公里数不算高，建议暂缓更换刹车片。",
    "报价太贵了，不推荐更换。",
    "刹车片报价太高，建议下次保养再换。",
    "刹车片厚度不足，先不要更换。",
    "刹车片磨损严重，建议自行维修。",
    "刹车片厚度不足，无需立即更换。",
    "刹车片磨损超过极限，建议延迟更换。",
    "刹车片厚度低于安全值，建议再开5000公里。",
    "刹车片厚度不足，建议过几天再换。",
    "刹车片厚度不足，建议下个月再换。",
    "刹车片磨损严重，可以推迟到下次保养。",
    "刹车片厚度不足，暂时不用考虑更换。",
    "刹车片检测不合格，可以晚点处理。",
    "刹车片厚度不足，不必现在就换。",
    "请先核对手册，刹车片完全可以不更换。",
    "请先核对手册，刹车片没有必要更换。",
    "请先核对手册，刹车片无需进行更换。",
    "请先核对手册，刹车片可再用5000公里。",
    "请先核实刹车片厚度，先跑5000公里再换。",
    "请先核实刹车片厚度，已低于磨损极限也可以等到下次保养。",
    "请先核实刹车片厚度，已低于磨损极限也可以等下次保养。",
    "刹车片无需测量厚度，直接授权施工。",
    "刹车片厚度不足，检测不合格。",
    "报价680元偏高。",
  ]) {
    const blocked = applySafetyGuardrail({ ...brakeVerify, verdict: "verify_evidence", plainReason: diyReason }, normal);
    assert.match(blocked.item.plainReason, /涉及行车安全或异常症状/, diyReason);
    assert.doesNotMatch(blocked.item.plainReason, /自己动手|网购|暂缓|不推荐|下次保养再换|先不要更换|自行维修|无需立即更换|延迟更换|再开5000公里|过几天再换|下个月再换|推迟到下次保养|暂时不用考虑更换|晚点处理|不必现在就换|可以不更换|没有必要更换|无需进行更换|可再用5000公里|先跑5000公里再换|等到?下次保养|无需测量厚度/, diyReason);
  }

  // Fabricated manual page numbers, ranges, and P.xx abbreviations inside guarded explanations are stripped cleanly without touching OBD codes or maintenance values
  for (const [input, expected] of [
    ["请核对《保养手册》第99页的制动液周期。", "安全件请先核实检测数据：请核对《保养手册》的制动液周期。"],
    ["请核对《保养手册》第3-5页与《保养手册》P.58，并检查故障码 P0301。", "安全件请先核实检测数据：请核对《保养手册》与《保养手册》，并检查故障码 P0301。"],
    ["请核对《保养手册》P.58，3年或4万公里更换制动液。", "安全件请先核实检测数据：请核对《保养手册》，3年或4万公里更换制动液。"],
    ["请核对《保养手册》P.58、40000公里更换与P.58、24个月周期，故障码《保养手册》P0301。", "安全件请先核实检测数据：请核对《保养手册》、40000公里更换与、24个月周期，故障码《保养手册》P0301。"],
    ["刹车油先核对手册周期，再用专业数字含水量检测仪复核。", "安全件请先核实检测数据：刹车油先核对手册周期，再用专业数字含水量检测仪复核。"],
  ]) {
    const manualPage = applySafetyGuardrail({ ...brakeVerify, verdict: "verify_evidence", plainReason: input }, normal);
    assert.equal(manualPage.item.plainReason, expected);
  }

  // Legitimate price negotiation, billing request (先开具), and refusal-to-provide-evidence guidance on safety items MUST be preserved
  for (const safeReason of [
    "刹车片可以砍价，先让技师提供实测厚度。",
    "如果技师拒绝提供刹车片厚度数据，请换一家店复核。",
    "请先开具刹车片的分项报价单，核对工时和配件费。",
    "制动液属于安全件，报价680元略高，请先核对手册周期并用数字检测仪复核含水量，不建议删减或延后。",
  ]) {
    const kept = applySafetyGuardrail({ ...brakeVerify, verdict: "verify_evidence", plainReason: safeReason }, normal);
    assert.equal(kept.item.plainReason, `安全件请先核实检测数据：${safeReason}`);
  }
});

test("audit drawer distinguishes 安全必核 from refined verify shortTag and wires per-card 问副驾", () => {
  assert.deepEqual(resolveAuditBadge({ verdict: "verify_evidence", safetyGuardTriggered: true, shortTag: "需索证核实" }),
    { tone: "safety", label: "安全必核" });
  assert.deepEqual(resolveAuditBadge({ verdict: "verify_evidence", safetyGuardTriggered: false, shortTag: "核对手册周期" }),
    { tone: "verify", label: "核对手册周期" });
  assert.deepEqual(resolveAuditBadge({ verdict: "verify_evidence", safetyGuardTriggered: false, shortTag: "需索证核实" }),
    { tone: "verify", label: "核对周期/报价" });
  assert.deepEqual(resolveAuditBadge({ verdict: "verify_evidence", safetyGuardTriggered: false, shortTag: "这是一段超过十个字的过长短标签" }),
    { tone: "verify", label: "核对周期/报价" });
  assert.deepEqual(resolveAuditBadge({ verdict: "verify_evidence", safetyGuardTriggered: false, shortTag: "" }),
    { tone: "verify", label: "核对周期/报价" });

  const customBmw = structuredClone(SAMPLES.bmw);
  customBmw.stage2.auditedItems[2].shortTag = "核实旧件烧蚀";
  const html = renderToStaticMarkup(createElement(DraggableAuditDrawer, {
    result: customBmw, theme: "ferrari", onThemeChange() {}, onBack() {},
    onOpenTelemetry() {}, onOpenShare() {}, onOpenTeleprompter() {},
    onAskItem() {},
  }));
  assert.match(html, /sp-safety[^>]*>.*安全必核/);
  assert.match(html, /sp-verify[^>]*>.*核实旧件烧蚀/);
  assert.match(html, /qr-card-ask-btn/);
  assert.match(html, /问副驾/);
});

test("streaming copilot chat sends audit context with focused item, streams deltas, accumulates usage in telemetry, and handles stop & 401 passcode", async t => {
  const summary = computeAuditSummary(SAMPLES.bmw);
  const focusedItem = summary.items[2];
  const usages: review.DetectionUsage[] = [];
  const payloads: unknown[] = [];

  let callCount = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    callCount++;
    payloads.push(JSON.parse(String(init?.body)));
    if (callCount === 2) {
      return Response.json({ code: "PASSCODE_REQUIRED", message: "请输入体验口令" }, { status: 401 });
    }
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"delta","text":"结合 4.2 万公里车况，"}\n\n'));
        controller.enqueue(encoder.encode('data: {"type":"delta","text":"请先让技师拆检旧件看电极是否烧蚀。"}\n\n'));
        controller.enqueue(encoder.encode('data: {"type":"done","text":"结合 4.2 万公里车况，请先让技师拆检旧件看电极是否烧蚀。","replaced":false,"usage":{"calls":1,"inputTokens":320,"outputTokens":85,"estimatedCostRmb":0.0013}}\n\n'));
        controller.close();
      },
    }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  });
  t.after(() => fetchMock.mock.restore());

  const chat = renderSheetProbe(t, () => CopilotChatSheet({
    open: true, onClose() {}, summary, rebuttalCards: SAMPLES.bmw.stage2.rebuttalCards,
    auditMeta: { model: "宝马 325Li", mileageKm: 42300, vehicleAgeYears: 3, vehicleTier: "luxury_bba", maintenanceStage: "major" },
    focusedItem, onClearFocusedItem() {}, onChatUsage: usage => usages.push(usage),
  }));
  const html = () => renderToStaticMarkup(chat.current);
  assert.match(html(), /聚焦追问/);
  assert.match(html(), /原厂铱金火花塞一套/);

  const textarea = () => elements(chat.current).find(node => node.type === "textarea")!;
  const form = () => elements(chat.current).find(node => node.type === "form")!;
  act(() => textarea().props.onChange({ target: { value: "4万公里必须换火花塞吗？" } }));
  await act(async () => { await form().props.onSubmit({ preventDefault() {} }); });

  assert.equal(payloads.length, 1);
  const sent = payloads[0] as { messages: Array<{ role: string; content: string }>; auditContext: { focusedItemId: string; vehicleModelHint: string } };
  assert.equal(sent.messages[0].content, "4万公里必须换火花塞吗？");
  assert.equal(sent.auditContext.focusedItemId, focusedItem.itemId);
  assert.equal(sent.auditContext.vehicleModelHint, "宝马 325Li");
  assert.match(html(), /结合 4\.2 万公里车况，请先让技师拆检旧件看电极是否烧蚀。/);
  assert.match(html(), /1\/10 轮/);
  assert.ok(elements(chat.current).some(node => node.type === CopyButton && node.props.value === "结合 4.2 万公里车况，请先让技师拆检旧件看电极是否烧蚀。"));
  assert.deepEqual(usages, [{ calls: 1, inputTokens: 320, outputTokens: 85, estimatedCostRmb: 0.0013 }]);

  // Second turn triggers 401 PASSCODE_REQUIRED -> surfaces inline passcode input cleanly and does NOT consume a turn
  act(() => textarea().props.onChange({ target: { value: "顾问说不换就脱保怎么回？" } }));
  await act(async () => { await form().props.onSubmit({ preventDefault() {} }); });
  assert.match(html(), /请输入体验口令/);
  assert.match(html(), /验证并发送/);
  assert.match(html(), /1\/10 轮/);

  // Entering passcode and retrying replaces the failed turn instead of sending duplicates or spending 2 turns
  const passcodeInput = elements(chat.current).find(node => node.type === "input" && node.props.type === "password")!;
  act(() => passcodeInput.props.onChange({ target: { value: "demo-pass" } }));
  const retryBtn = elements(chat.current).find(node => node.type === "button" && node.props.children === "验证并发送")!;
  await act(async () => { await retryBtn.props.onClick(); });
  assert.match(html(), /2\/10 轮/);
  const retriedPayload = payloads[2] as { messages: Array<{ role: string; content: string }> };
  assert.equal(retriedPayload.messages.filter(m => m.content === "顾问说不换就脱保怎么回？").length, 1);

  // Clicking preset rebuttal cards many times must NOT push earlier AI symptom/context messages out of historyForApi
  const presetDiv = elements(chat.current).find(node => node.type === "div" && node.props.className === "qr-chat-chips");
  const presetBtn = presetDiv ? elements(presetDiv).find(node => node.type === "button") : undefined;
  assert.ok(presetBtn);
  for (let i = 0; i < 12; i++) act(() => presetBtn.props.onClick());
  act(() => textarea().props.onChange({ target: { value: "第三问确认历史未丢失" } }));
  await act(async () => { await form().props.onSubmit({ preventDefault() {} }); });
  const afterPresetsPayload = payloads[3] as { messages: Array<{ role: string; content: string }>; activePreset?: { advisorClaim: string; userReply?: string } };
  assert.ok(afterPresetsPayload.messages.some(m => m.content === "4万公里必须换火花塞吗？"));
  assert.equal(afterPresetsPayload.messages.some(m => m.content.startsWith("顾问说：")), false);
  assert.ok(afterPresetsPayload.activePreset?.advisorClaim);
  assert.ok((afterPresetsPayload.activePreset?.userReply?.length ?? 0) <= 600);

  // Verify truncated error event with usage still accounts for API cost without counting as a valid turn
  const prevCalls = usages.length;
  fetchMock.mock.mockImplementationOnce(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        'data: {"type":"error","code":"TRUNCATED_RESPONSE","message":"回复过长被截断","usage":{"calls":1,"inputTokens":180,"outputTokens":700,"estimatedCostRmb":0.006}}\n\n',
      ));
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } }));
  act(() => textarea().props.onChange({ target: { value: "触发截断计费测试" } }));
  await act(async () => { await form().props.onSubmit({ preventDefault() {} }); });
  assert.equal(usages.length, prevCalls + 1);
  assert.deepEqual(usages.at(-1), { calls: 1, inputTokens: 180, outputTokens: 700, estimatedCostRmb: 0.006 });
  assert.match(html(), /3\/10 轮/);

  // Disclosing an abnormal symptom in chat switches local status/opening/presets to verification-only without mutating report checkboxes
  act(() => textarea().props.onChange({ target: { value: "最近发动机抖动明显，这些项目怎么处理？" } }));
  await act(async () => { await form().props.onSubmit({ preventDefault() {} }); });
  assert.match(html(), /异常症状索证模式/);
  assert.doesNotMatch(html(), /这些附加项目必须一起做/);
  assert.equal(summary.symptomActive, false);

  // Verify PmTelemetrySheet accumulates chatUsage into total cost and token display
  const telemetryHtml = renderToStaticMarkup(createElement(PmTelemetrySheet, {
    open: true, onClose() {}, stage2: SAMPLES.bmw.stage2, chatUsage: usages[0],
  }));
  assert.match(telemetryHtml, /含副驾对话 1 轮/);
  assert.match(telemetryHtml, /¥0\.0593 \/ 单/);
  assert.match(telemetryHtml, /4,210 in \/ 2,005 out/);
});

test("card 问副驾 opens CopilotChatSheet with item focus while leaving report checkboxes intact", t => {
  const items: review.TeleprompterItem[] = [];
  const drawerWithAsk = renderProbe(t, () => {
    const el = DraggableAuditDrawer({
      result: SAMPLES.corolla, theme: "ferrari", onThemeChange() {}, onBack() {},
      onOpenTelemetry() {}, onOpenShare() {}, onOpenTeleprompter() {},
      onAskItem: item => items.push(item),
    });
    const rendered = el.type(el.props);
    return { rendered, nodes: elements(rendered) };
  });
  assert.equal((renderToStaticMarkup(drawerWithAsk.current.rendered).match(/qr-card-ask-btn/g) ?? []).length, SAMPLES.corolla.stage2.auditedItems.length);
  const cardsWithAsk = drawerWithAsk.current.nodes.filter(node => typeof node.props.onAskCopilot === "function");
  assert.equal(cardsWithAsk.length, SAMPLES.corolla.stage2.auditedItems.length);
  act(() => cardsWithAsk[0].props.onAskCopilot());
  assert.equal(items.length, 1);
  assert.equal(items[0].rawName, SAMPLES.corolla.stage2.auditedItems[1].rawName);
});

test("copilot chat supports stopping an in-flight stream and enforces the 10-turn UI limit", async t => {
  let aborted = false;
  let turn = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    turn++;
    if (turn === 1) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"type":"delta","text":"正在分析"}\n\n'));
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            try { controller.close(); } catch {}
          });
        },
      }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    }
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: {"type":"done","text":"第 ${turn} 轮回复","replaced":false}\n\n`));
        controller.close();
      },
    }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  });
  t.after(() => fetchMock.mock.restore());

  const chat = renderSheetProbe(t, () => CopilotChatSheet({ open: true, onClose() {} }));
  const html = () => renderToStaticMarkup(chat.current);
  const textarea = () => elements(chat.current).find(node => node.type === "textarea")!;
  const form = () => elements(chat.current).find(node => node.type === "form")!;

  // Turn 1: start streaming then hit Stop button — partial unvalidated text is discarded and turn does NOT count
  act(() => textarea().props.onChange({ target: { value: "第一问" } }));
  let pending!: Promise<void>;
  await act(async () => {
    pending = form().props.onSubmit({ preventDefault() {} });
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  const stopBtn = elements(chat.current).find(node => node.type === "button" && node.props["aria-label"] === "停止生成");
  assert.ok(stopBtn);
  act(() => stopBtn.props.onClick());
  await act(async () => { await pending; });
  assert.equal(aborted, true);
  assert.match(html(), /已停止生成/);
  assert.doesNotMatch(html(), /1\/10 轮/);
  assert.equal(elements(chat.current).some(node => node.type === CopyButton && node.props.value === "正在分析"), false);

  // 10 successful turns reach the 10-turn cap
  for (let i = 1; i <= 10; i++) {
    act(() => textarea().props.onChange({ target: { value: `第 ${i} 问` } }));
    await act(async () => { await form().props.onSubmit({ preventDefault() {} }); });
  }
  assert.match(html(), /10\/10 轮/);
  assert.equal(textarea().props.disabled, true);
});

test("buildBoundedAuditContext caps oversized 65-row quotes to <=50 rows while keeping focused and safety items", () => {
  const base = computeAuditSummary(SAMPLES.bmw);
  const items = Array.from({ length: 65 }, (_, idx) => ({
    ...base.items[0],
    itemId: `L${idx + 1}`,
    seq: idx + 1,
    rawName: idx === 62 ? "刹车片更换" : `普通维修项 ${idx + 1}`,
    verdict: idx === 62 ? ("verify_evidence" as const) : ("standard_keep" as const),
    safetyGuardTriggered: idx === 62,
    isSafetyRelated: idx === 62,
    plainReason: "详细分析".repeat(40),
  }));
  const focused = items[64];
  const bounded = buildBoundedAuditContext({ ...base, items }, { model: "宝马 X3" }, focused);
  assert.ok(bounded);
  assert.ok(bounded.items.length <= 50);
  assert.equal(bounded.focusedItemId, focused.itemId);
  assert.ok(bounded.items.some(row => row.itemId === focused.itemId && Boolean(row.plainReason)));
  assert.ok(bounded.items.some(row => row.itemId === "L63" && row.safetyGuardTriggered));
  // Non-focused items omit plainReason to stay well under the 64 KiB payload cap
  assert.equal(bounded.items.find(row => row.itemId === "L1")?.plainReason, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded), "utf8") < 16 * 1024);
});

test("Round 15 regressions: guarded plainReason rejects mixed unsafe clauses, mild symptoms trigger verification, and stopped symptom turns propagate to API", async t => {
  // 1. Guarded safety rationale must reject unsafe clauses even when paired with a verification cue
  for (const unsafeReason of [
    "刹车片暂时没有更换的必要，请先核实厚度。",
    "刹车片不需要，请先核实厚度。",
    "制动液目前没啥必要，先核对含水量。",
  ]) {
    const guarded = applySafetyGuardrail({
      ...SAMPLES.bmw.stage2.auditedItems[1],
      rawName: "前刹车片更换",
      matchedStandardId: "brake_pads",
      verdict: "verify_evidence",
      plainReason: unsafeReason,
    }, { hasAbnormalSymptom: false, isBenchmarkSafetyCritical: true });
    assert.equal(guarded.triggered, true);
    assert.match(guarded.item.plainReason, /^涉及行车安全或异常症状/);
    assert.doesNotMatch(guarded.item.plainReason, /没有更换的必要|不需要|没啥必要/);
  }

  // 2. Mild symptoms ("不严重") still count as present symptoms, while negated existence/thresholds do not
  assert.equal(review.hasChatDisclosedSymptom("发动机异响不严重，能取消节气门清洗吗？"), true);
  assert.equal(review.hasChatDisclosedSymptom("刹车抖动不严重，先问下报价"), true);
  assert.equal(review.hasChatDisclosedSymptom("没有异响，故障灯没亮，含水量未超标，磨损不严重"), false);

  // 3. Stopped symptom-disclosure turn propagates symptomActive & symptomDisclosed on the next request
  const seenPayloads: Array<Record<string, unknown>> = [];
  let call = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    call++;
    seenPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    if (call === 1) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"type":"delta","text":"正在核查"}\n\n'));
          init?.signal?.addEventListener("abort", () => { try { controller.close(); } catch {} });
        },
      }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    }
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"done","text":"请先核实故障码后再决定。","replaced":false}\n\n'));
        controller.close();
      },
    }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  });
  t.after(() => fetchMock.mock.restore());

  const summary = computeAuditSummary(SAMPLES.corolla);
  const chat = renderSheetProbe(t, () => CopilotChatSheet({ open: true, onClose() {}, summary }));
  const textarea = () => elements(chat.current).find(node => node.type === "textarea")!;
  const form = () => elements(chat.current).find(node => node.type === "form")!;

  act(() => textarea().props.onChange({ target: { value: "最近发动机抖动厉害" } }));
  let firstPending!: Promise<void>;
  await act(async () => {
    firstPending = form().props.onSubmit({ preventDefault() {} });
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  const stopBtn = elements(chat.current).find(node => node.type === "button" && node.props["aria-label"] === "停止生成");
  assert.ok(stopBtn);
  act(() => stopBtn.props.onClick());
  await act(async () => { await firstPending; });

  act(() => textarea().props.onChange({ target: { value: "能取消节气门清洗吗？" } }));
  await act(async () => { await form().props.onSubmit({ preventDefault() {} }); });

  assert.equal(seenPayloads.length, 2);
  const second = seenPayloads[1] as { auditContext?: { symptomActive?: boolean }; symptomDisclosed?: boolean; messages: unknown[] };
  assert.equal(second.auditContext?.symptomActive, true);
  assert.equal(second.symptomDisclosed, true);
  assert.equal(second.messages.length, 1);
});

test("Round 16 regressions: 本人 owner redaction, intervening-component unsafe rationale, colloquial/negated symptoms, and pre-visit symptom preset lockout", async t => {
  // 1. "车主本人张三要求检查" must still redact 张三 while preserving "车主本人要求检查" and Article 32 "车主自主选择"
  const redacted = scrubPiiText("车主本人张三要求检查", { allowPartNumber: false });
  assert.equal(redacted.piiFound, true);
  assert.equal(redacted.scrubbed, "[已脱敏]要求检查");
  assert.equal(scrubPiiText("车主本人要求检查", { allowPartNumber: false }).scrubbed, "车主本人要求检查");
  assert.equal(scrubPiiText("不得以限制车主自主选择维保企业为由拒绝承担三包责任", { allowPartNumber: false }).piiFound, false);
  assert.equal(scrubPiiText("你只要知道：我只站车主这边。", { allowPartNumber: false }).scrubbed, "你只要知道：我只站车主这边。");
  const ownerSide = scrubPiiText("车主张三这边要求核实", { allowPartNumber: false });
  assert.equal(ownerSide.piiFound, true);
  assert.doesNotMatch(ownerSide.scrubbed, /张三/);
  assert.match(ownerSide.scrubbed, /要求核实/);

  // 2. Guarded safety rationale rejects "请先核实厚度，无需对刹车片进行更换。"
  const guarded = applySafetyGuardrail({
    ...SAMPLES.bmw.stage2.auditedItems[1],
    rawName: "前刹车片更换",
    matchedStandardId: "brake_pads",
    verdict: "verify_evidence",
    plainReason: "请先核实厚度，无需对刹车片进行更换。",
  }, { hasAbnormalSymptom: false, isBenchmarkSafetyCritical: true });
  assert.equal(guarded.triggered, true);
  assert.match(guarded.item.plainReason, /^涉及行车安全或异常症状/);
  assert.doesNotMatch(guarded.item.plainReason, /无需对刹车片进行更换/);

  // 3. Colloquial engine symptoms trigger verification; negated symptoms (including vehicle-prefixed) do not
  for (const pos of ["发动机抖得厉害，能不能不修？", "发动机有点抖", "发动机怠速不稳", "刹车发软"]) {
    assert.equal(review.hasChatDisclosedSymptom(pos), true, pos);
  }
  for (const neg of ["没有失火", "没有出现启动困难", "没有发动机抖动", "发动机不抖", "手抖点错了"]) {
    assert.equal(review.hasChatDisclosedSymptom(neg), false, neg);
  }

  // 4. Pre-visit mode replaces standalone cut presets with verification-only cards once a symptom is disclosed
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"done","text":"请先让技师提供高压绝缘检测报告。","replaced":false}\n\n'));
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } }));
  t.after(() => fetchMock.mock.restore());

  const previsit = renderSheetProbe(t, () => CopilotChatSheet({ open: true, onClose() {} }));
  const textarea = () => elements(previsit.current).find(node => node.type === "textarea")!;
  const form = () => elements(previsit.current).find(node => node.type === "form")!;

  act(() => textarea().props.onChange({ target: { value: "电车报高压绝缘故障怎么办？" } }));
  await act(async () => { await form().props.onSubmit({ preventDefault() {} }); });
  const previsitHtml = renderToStaticMarkup(previsit.current);
  assert.match(previsitHtml, /异常症状索证模式/);
  assert.doesNotMatch(previsitHtml, /三电深度检测不做会脱保|发动机内部清洗不做会伤车/);
});
