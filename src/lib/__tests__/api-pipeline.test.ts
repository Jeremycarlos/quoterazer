import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { test, beforeEach, afterEach } from "node:test";
import { SAMPLE_META, SAMPLES } from "../../../data/samples.ts";
import { POST } from "../../app/api/audit/route.ts";
import { GET as getSample, POST as postSample } from "../../app/api/audit/sample/route.ts";
import {
  AgentTraceSchema, AuditStreamEventSchema, FinalAuditResultSchema,
  type AuditStreamEvent, type Box2D, type Stage1Output,
} from "../../types/audit.ts";
import { STAGE1_SYSTEM_PROMPT } from "../../prompts/stage1.ts";
import { DetectedVehicleSchema } from "../audit-review.ts";
import { generateValidated, hasConfiguredModelKeys, resolveStage1Model, resolveStage2Model, type ResolvedModel } from "../providers.ts";
import { scrubText, searchMaintenancePrice } from "../search-tool.ts";
import { hasAliyunOcrConfig, parseAliyunOcrResponse, recognizePagesWithOcr } from "../ocr-provider.ts";
import { runStage1Vision, runStage1WithOcrOrVision } from "../stage1-vision.ts";
import {
  createRateLimiter, defaultEngine, handleAuditRequest, handleDetectVehicleRequest, handleRecheckItemRequest, type AuditDeps,
} from "../stage2-audit.ts";
import { handleCopilotChatRequest, sanitizeChatLawCitations, type CopilotStreamPart, type StreamTextImpl } from "../copilot-chat.ts";
import { readCopilotChatStream } from "../audit-stream.ts";

const env = process.env;
beforeEach(() => {
  process.env = { ...env };
  delete process.env.QUOTERAZOR_DEMO_PASSCODE;
  for (const key of Object.keys(process.env)) {
    if (/^(ALIYUN_OCR_|ALIBABA_CLOUD_ACCESS_KEY_)/.test(key)) delete process.env[key];
  }
});
afterEach(() => { process.env = env; });
function isolatedEnv(settings: Record<string, string> = {}) {
  process.env = { ...env };
  for (const name of Object.keys(process.env)) {
    if (/^(?:QUOTERAZOR_|ALIYUN_OCR_|ALIBABA_CLOUD_ACCESS_KEY_)|_(?:API_KEY|BASE_URL)$/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, settings);
}

const url = "http://localhost/api/audit";
const image = { dataUrl: "data:image/jpeg;base64,aW1hZ2U=" };
const unmeteredDetection = { calls: 1, inputTokens: 0, outputTokens: 0, estimatedCostRmb: 0 };
const body = { images: [image], vehicleContext: SAMPLE_META.corolla.vehicleContext };
const request = (data: unknown = body, headers: Record<string, string> = {}) => new Request(url, {
  method: "POST", headers, body: typeof data === "string" ? data : JSON.stringify(data),
});
const mockModel: ResolvedModel = { provider: "mock", model: "mock/test", modelId: "test", displayModel: "mock/test" };
function mocks(quote: Stage1Output = SAMPLES.corolla.stage1, decisions: unknown = SAMPLES.corolla.stage2): AuditDeps {
  return {
    gitSha: "abc123",
    engineDeps: { rateLimit: createRateLimiter() },
    hasConfiguredModelKeys: () => true,
    resolveStage1Model: () => mockModel, resolveStage2Model: () => mockModel,
    stage1GenerateObjectImpl: async () => ({ object: quote, usage: { inputTokens: 1200, outputTokens: 140 } }),
    stage2GenerateObjectImpl: async () => ({ object: decisions, usage: { inputTokens: 500, outputTokens: 210 } }),
    searchImpl: async () => ({ snippets: ["报价 200 元", "含工时 210 元"], degraded: false }),
  };
}

async function events(response: Response): Promise<AuditStreamEvent[]> {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const frames = (await response.text()).split("\n\n");
  assert.equal(frames.pop(), "");
  return frames.map(frame => {
    assert.ok(frame.startsWith("data: "));
    const event = JSON.parse(frame.slice(6));
    AuditStreamEventSchema.parse(event);
    return event;
  });
}
async function completed(response: Response) {
  const stream = await events(response);
  assert.deepEqual(stream.map(e => e.type === "step" ? e.step : e.type), [1, "stage1", 2, 3, "complete"]);
  const last = stream.at(-1);
  assert.ok(last?.type === "complete" && stream[1].type === "stage1");
  assert.deepEqual(last.result.stage1, stream[1].stage1);
  return FinalAuditResultSchema.parse(last.result);
}

test("the App Router audit module exposes POST and the 60-second Node runtime configuration", async () => {
  const route = await import("../../app/api/audit/route.ts");
  assert.deepEqual(Object.keys(route).sort(), ["POST", "maxDuration", "runtime"]);
  assert.equal(route.maxDuration, 60);
  assert.equal(route.runtime, "nodejs");
});

test("vehicle detection shares the demo gate and accepts URI-encoded passcodes", async () => {
  isolatedEnv({ QUOTERAZOR_DEMO_PASSCODE: "体验 + 1" });
  const deps = mocks();
  deps.stage1GenerateObjectImpl = async () => ({ object: { vehicleModelHint: "宝马 530Li" } });
  const denied = await handleDetectVehicleRequest(request(), deps);
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).code, "PASSCODE_REQUIRED");
  const response = await handleDetectVehicleRequest(request({ images: [image] }, {
    "x-demo-passcode": encodeURIComponent("体验 + 1"),
  }), deps);
  assert.deepEqual(await response.json(), { vehicleModelHint: "宝马 530Li", vehicleTier: "luxury_bba", usage: unmeteredDetection });
});

test("vehicle detection rejects malformed images and caps streamed bodies at 3.5 MiB", async () => {
  for (const data of ["{", {}, { images: [] }, { images: [{ dataUrl: "https://example.com/photo" }] },
    { images: [{ dataUrl: "data:image/jpeg;base64,abc" }] },
    { images: [image, { dataUrl: "data:image/png;base64,abc" }] }]) {
    assert.equal((await handleDetectVehicleRequest(request(data), mocks())).status, 400);
  }
  assert.equal((await handleDetectVehicleRequest(request(" ".repeat(3_670_017)), mocks())).status, 413);
});

test("vehicle detection needs a Stage 1 key even if Stage 2 is configured", async () => {
  isolatedEnv({ DEEPSEEK_API_KEY: "test-only" });
  const response = await handleDetectVehicleRequest(request({ images: [image] }));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { code: "NO_API_KEY" });
});

test("vehicle detection sends only page one, strips PII and corrects the inferred EV tier", async () => {
  isolatedEnv({ GOOGLE_GENERATIVE_AI_API_KEY: "test-only", QUOTERAZOR_STAGE2_PROVIDER: "deepseek" });
  const response = await handleDetectVehicleRequest(request({ images: [
    { dataUrl: "data:image/png;base64,Yg==", pageIndex: 1 }, { ...image, pageIndex: 0 },
  ] }), {
    stage1GenerateObjectImpl: async ({ messages }) => {
      const content = messages?.[0].content;
      assert.ok(Array.isArray(content));
      assert.deepEqual(content.filter(part => part.type === "file"), [
        { type: "file", mediaType: "image/jpeg", data: "aW1hZ2U=" },
      ]);
      return { object: {
        vehicleModelHint: "宝马 iX 沪A·69K2E LHGCM82633A004352 139-1842-7731 车主：林思远",
        mileageKm: 0, vehicleAgeYears: 1.5, vehicleTier: "luxury_bba", ownerName: "林思远",
      } };
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    vehicleModelHint: "宝马 iX", mileageKm: 0, vehicleAgeYears: 1.5, vehicleTier: "new_energy_ev", usage: unmeteredDetection,
  });
});

test("vehicle detection omits nulls, keeps a supplied EV tier and bills only the vision model", async () => {
  const response = await handleDetectVehicleRequest(request(), {
    ...mocks(),
    resolveStage1Model: () => ({ ...mockModel, displayModel: "google/gemini-2.5-flash" }),
    stage1GenerateObjectImpl: async () => ({
      object: { vehicleModelHint: "宝马", vehicleTier: "new_energy_ev", mileageKm: null, vehicleAgeYears: null,
        usage: { calls: 99 } },
      usage: { inputTokens: 1000, outputTokens: 100 },
    }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result, {
    vehicleModelHint: "宝马", vehicleTier: "new_energy_ev",
    usage: { calls: 1, inputTokens: 1000, outputTokens: 100, estimatedCostRmb: 0.004 },
  });
  assert.deepEqual(DetectedVehicleSchema.parse(result), result);
});

test("vehicle detection drops personal salutations misread as model hints", async () => {
  const response = await handleDetectVehicleRequest(request(), {
    resolveStage1Model: () => mockModel,
    stage1GenerateObjectImpl: async () => ({ object: { vehicleModelHint: "张先生", mileageKm: 1234 } }),
  });
  assert.deepEqual(await response.json(), { mileageKm: 1234, usage: unmeteredDetection });
});

test("vehicle detection uses a separate ten-request IP window without spending the audit quota", async () => {
  isolatedEnv();
  const headers = { "x-real-ip": "192.0.2.83" };
  for (let i = 0; i < 10; i++) {
    assert.equal((await handleDetectVehicleRequest(request(body, headers))).status, 503);
  }
  const limited = await handleDetectVehicleRequest(request(body, headers));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("Retry-After")) > 0);
  assert.equal((await handleAuditRequest(request(body, headers))).status, 503);
});

const recheckBody = {
  imageDataUrl: image.dataUrl, vehicleContext: body.vehicleContext,
  existingItem: { itemId: "L7", seq: 7, pageIndex: 2, box2d: [100, 21, 150, 950] },
};
const recheckDecision = {
  auditedItems: [{ ...SAMPLES.corolla.stage2.auditedItems[1], itemId: "L7", verdict: "suggest_cut",
    lawCodes: ["GB/T 18344", "FAKE_ACT"], evWarrantyTip: "FAKE_ACT 《虚构规定》第九十九条" }],
  negotiationScripts: SAMPLES.corolla.stage2.negotiationScripts,
};

test("recheck route gates access before parsing and has its own 15-request IP window", async () => {
  const route = await import("../../app/api/audit/recheck-item/route.ts");
  assert.equal(route.runtime, "nodejs");
  assert.equal(route.maxDuration, 30);
  isolatedEnv({ QUOTERAZOR_DEMO_PASSCODE: "体验 + 1" });
  assert.equal((await route.POST(request("{"))).status, 401);
  const headers = { "x-demo-passcode": encodeURIComponent("体验 + 1"), "x-real-ip": "192.0.2.94" };
  for (let i = 0; i < 15; i++) {
    const response = await route.POST(request(recheckBody, headers));
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "NO_API_KEY");
  }
  const limited = await route.POST(request(recheckBody, headers));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("Retry-After")) > 0);
  assert.equal((await handleAuditRequest(request(body, headers))).status, 503);
});

test("recheck validates the image, box, diagnostics and streamed size before inference", async () => {
  for (const data of [
    { ...recheckBody, imageDataUrl: "data:image/jpeg;base64,abc" },
    { ...recheckBody, existingItem: { ...recheckBody.existingItem, box2d: [1, 2, 1, 3] } },
    { ...recheckBody, diagnosticContext: { diagnosticNotes: [42] } },
    { ...recheckBody, siblingItems: [{ rawName: null }] },
  ]) {
    assert.equal((await handleRecheckItemRequest(request(data), mocks())).status, 400);
  }
  assert.equal((await handleRecheckItemRequest(request("a".repeat(3_670_017)), mocks())).status, 413);
});

test("recheck accepts Stage 1 notes longer than 240 characters and lists longer than 20", async () => {
  const diagnosticNotes = ["检查正常".repeat(61), ...Array.from({ length: 20 }, (_, i) => `记录 ${i}`)];
  const response = await handleRecheckItemRequest(request({
    ...recheckBody, diagnosticContext: { diagnosticNotes },
  }), {
    ...mocks(SAMPLES.corolla.stage1, recheckDecision),
    stage1GenerateObjectImpl: async () => ({ object: { found: true, rawName: "空调杀菌", quotedPrice: 180 } }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).diagnosticMeta, { hasFaultOrSafetyAlert: false, diagnosticNotes });
});

test("recheck bills only vision, including retries, for missing or blank rows", async () => {
  for (const object of [{ found: false }, { found: true, rawName: "   ", quotedPrice: 0 }]) {
    let attempts = 0;
    const response = await handleRecheckItemRequest(request(recheckBody), {
      ...mocks(),
      resolveStage1Model: () => ({ ...mockModel, displayModel: "google/gemini-2.5-flash" }),
      stage1GenerateObjectImpl: async () => ({
        object: object.found && ++attempts === 1 ? {} : object,
        usage: { inputTokens: 1000, outputTokens: 100 },
      }),
      resolveStage2Model: () => { throw new Error("unexpected audit"); },
    });
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), {
      code: "ITEM_NOT_FOUND", message: "框选区域未识别到有效维修项目，请调整框选范围后重试。",
      usage: object.found
        ? { calls: 2, inputTokens: 2000, outputTokens: 200, estimatedCostRmb: 0.0079 }
        : { calls: 1, inputTokens: 1000, outputTokens: 100, estimatedCostRmb: 0.004 },
    });
  }
});

test("recheck retries missing, null, negative or nonfinite prices and accepts an explicit zero", async () => {
  for (const price of [{}, { quotedPrice: null }, { quotedPrice: -1 }, { quotedPrice: Infinity }]) {
    let attempts = 0;
    const response = await handleRecheckItemRequest(request(recheckBody, { "x-real-ip": "192.0.2.95" }), {
      ...mocks(SAMPLES.corolla.stage1, recheckDecision),
      stage1GenerateObjectImpl: async () => ({ object: {
        found: true, rawName: "空调杀菌", ...(++attempts === 1 ? price : { quotedPrice: 0 }),
      } }),
    });
    assert.equal(response.status, 200);
    const { lineItem, auditedItem, usage } = await response.json();
    assert.equal(usage.calls, 3);
    assert.equal(lineItem.quotedPrice, 0);
    assert.equal(auditedItem.quotedPrice, 0);
  }
});

test("recheck scrubs both diagnostic sources and protects brake pads despite a cut decision", async () => {
  let prompt = "", query = "", vision = "";
  const privateText = "沪A·69K2E LHGCM82633A004352 139-1842-7731 车主：林思远";
  const response = await handleRecheckItemRequest(request({
    ...recheckBody, vehicleContext: { ...body.vehicleContext, vehicleModelHint: "丰田 " + privateText },
    diagnosticContext: { hasFaultOrSafetyAlert: true, diagnosticNotes: ["原记录 " + privateText] },
  }), {
    ...mocks(),
    stage1GenerateObjectImpl: async options => {
      vision = JSON.stringify(options.messages);
      return { object: { found: true, rawName: "刹车片 " + privateText, quotedPrice: 880, ocrConfidence: 95,
        category: "parts", hasFaultOrSafetyAlert: false, diagnosticNotes: ["新记录 " + privateText] },
        usage: { inputTokens: 1000, outputTokens: 100 } };
    },
    searchImpl: async options => {
      query = JSON.stringify(options);
      return { snippets: ["报价 260 元，电话 13812345678"], degraded: false };
    },
    stage2GenerateObjectImpl: async options => {
      prompt = String(options.prompt);
      return { object: recheckDecision, usage: { inputTokens: 500, outputTokens: 200 } };
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const result = await response.json();
  assert.match(vision, /aW1hZ2U=/);
  assert.match(query, /刹车片/);
  assert.match(prompt, /"hasFaultOrSafetyAlert":true/);
  assert.match(prompt, /原记录.*新记录/);
  assert.match(prompt, /brake_pads/);
  assert.match(prompt, /报价 260 元/);
  assert.deepEqual(result.diagnosticMeta, { hasFaultOrSafetyAlert: true, diagnosticNotes: ["原记录", "新记录"] });
  assert.doesNotMatch(prompt + query + JSON.stringify(result), /沪A|69K2E|LHGCM|139-1842|林思远|13812345678|虚构规定|FAKE_ACT|aW1hZ2U=/);
  assert.deepEqual(result.lineItem, { id: "L7", seq: 7, pageIndex: 2, box2d: [100, 21, 150, 950], boxConfidence: 1,
    rawName: "刹车片", category: "parts", quotedPrice: 880, ocrConfidence: 0.95 });
  const item = result.auditedItem;
  assert.deepEqual([item.itemId, item.seq, item.matchedStandardId, item.fairPriceMin, item.fairPriceMax, item.confidence],
    ["L7", 7, "brake_pads", 200, 450, "high"]);
  assert.deepEqual([item.verdict, item.safetyGuardTriggered, item.defaultCheckedToCut], ["verify_evidence", true, false]);
  assert.deepEqual(item.lawCodes, ["GB/T 18344"]);
  assert.deepEqual(result.usage, { calls: 2, inputTokens: 1500, outputTokens: 300, estimatedCostRmb: 0.0254 });
});

test("recheck attributes warnings across siblings but still guards affected and unattributed rows", async () => {
  for (const [rawName, original, crop, verdict] of [
    ["空调杀菌", ["节气门损坏"], [], "suggest_cut"],
    ["空调杀菌", [], ["节气门损坏"], "suggest_cut"],
    ["节气门清洗", ["节气门损坏"], [], "verify_evidence"],
    ["空调杀菌", ["节气门损坏"], ["未知系统告警"], "verify_evidence"],
    ["干冰清洗", ["发动机损坏"], [], "verify_evidence"],
  ] as const) {
    const response = await handleRecheckItemRequest(request({
      ...recheckBody, diagnosticContext: { hasFaultOrSafetyAlert: original.length > 0, diagnosticNotes: original },
      siblingItems: [{ rawName: "节气门清洗", matchedStandardId: "throttle_clean" }, { rawName: "发动机检查" }],
    }, { "x-real-ip": "192.0.2.96" }), {
      ...mocks(SAMPLES.corolla.stage1, recheckDecision),
      stage1GenerateObjectImpl: async () => ({ object: {
        found: true, rawName, quotedPrice: 180, hasFaultOrSafetyAlert: crop.length > 0, diagnosticNotes: crop,
      } }),
    });
    assert.equal(response.status, 200);
    const { auditedItem, diagnosticMeta } = await response.json();
    assert.equal(auditedItem.verdict, verdict);
    assert.equal(auditedItem.safetyGuardTriggered, verdict === "verify_evidence");
    assert.deepEqual(diagnosticMeta, { hasFaultOrSafetyAlert: true, diagnosticNotes: [...original, ...crop] });
  }
});

test("recheck protects ordinary rows when the crop reveals a new unattributed alert", async () => {
  const response = await handleRecheckItemRequest(request({
    ...recheckBody, diagnosticContext: { hasFaultOrSafetyAlert: false },
  }), {
    ...mocks(SAMPLES.corolla.stage1, recheckDecision),
    stage1GenerateObjectImpl: async () => ({ object: {
      found: true, rawName: "空调杀菌", category: "labor", quotedPrice: 240, hasFaultOrSafetyAlert: true,
    } }),
  });
  assert.equal(response.status, 200);
  const { auditedItem, diagnosticMeta } = await response.json();
  assert.deepEqual(diagnosticMeta, { hasFaultOrSafetyAlert: true, diagnosticNotes: [] });
  assert.equal(auditedItem.verdict, "verify_evidence");
  assert.equal(auditedItem.defaultCheckedToCut, false);
});

test("recheck shares one retry across stages and accounts for failed generations", async () => {
  for (const invalid of ["vision", "audit", "both"]) {
    let vision = 0, auditCalls = 0;
    const response = await handleRecheckItemRequest(request(recheckBody), {
      ...mocks(),
      stage1GenerateObjectImpl: async () => ({
        object: ++vision === 1 && invalid !== "audit" ? {} :
          { found: true, rawName: "刹车片", category: "parts", quotedPrice: 420, ocrConfidence: null },
        usage: { inputTokens: 100 },
      }),
      stage2GenerateObjectImpl: async () => ({
        object: ++auditCalls === 1 && invalid !== "vision" ? {} : recheckDecision,
        usage: { outputTokens: 50 },
      }),
    });
    assert.equal(vision + auditCalls, 3);
    if (invalid === "both") assert.equal(response.status, 502);
    else {
      assert.equal(response.status, 200);
      const { auditedItem, usage } = await response.json();
      assert.equal(auditedItem.verdict, "verify_evidence");
      assert.equal(usage.calls, 3);
      assert.equal(usage.inputTokens, invalid === "vision" ? 200 : 100);
      assert.equal(usage.outputTokens, invalid === "vision" ? 50 : 100);
    }
  }
});

test("live SSE validates every frame, reconstructs totals, and records all eleven trace steps", async () => {
  const decisions = structuredClone(SAMPLES.corolla.stage2);
  decisions.auditedItems[0].quotedPrice = 9999;
  decisions.auditedItems.reverse();
  const deps = mocks(SAMPLES.corolla.stage1, decisions);
  deps.resolveStage1Model = () => ({ ...mockModel, modelId: "gemini-2.5-flash", displayModel: "google/gemini-2.5-flash" });
  deps.resolveStage2Model = () => ({ ...mockModel, modelId: "deepseek-chat", displayModel: "deepseek/deepseek-chat" });
  const searches: string[] = [];
  deps.searchImpl = async ({ itemName }) => {
    searches.push(itemName);
    return { snippets: ["价格 200元"], degraded: false };
  };
  const { stage2, isSampleFallback } = await completed(await handleAuditRequest(request(), deps));
  assert.equal(isSampleFallback, false);
  assert.deepEqual(searches, ["发动机内部深度清洗套餐"]);
  assert.deepEqual(stage2.trace.events.map(e => e.step), [
    "stage1_vision", "non_quote_short_circuit", "pii_scrub", "alias_match", "kb_lookup", "search_router",
    "live_search", "stage2_audit", "safety_guardrail", "confidence_calc", "sum_check",
  ]);
  assert.equal(stage2.trace.gitSha, "abc123");
  assert.equal(stage2.trace.kbVersion, SAMPLES.corolla.kbVersion);
  assert.equal(stage2.trace.retries, 0);
  assert.equal(stage2.telemetry.inputTokens, 1700);
  assert.equal(stage2.telemetry.outputTokens, 350);
  // Gemini (1200/140), DeepSeek (500/210) and one search, rounded once.
  assert.equal(stage2.telemetry.estimatedCostRmb, 0.0278);
  assert.equal(stage2.telemetry.kbHits, 5);
  assert.equal(stage2.telemetry.liveSearchCalls, 1);
  assert.deepEqual(stage2.sumCheck, SAMPLES.corolla.stage2.sumCheck);
  assert.deepEqual(stage2.summary, SAMPLES.corolla.stage2.summary);
  assert.equal(stage2.auditedItems[0].quotedPrice, 480);
});

test("non-quote returns a validated trace and never resolves Stage 2 or searches", async () => {
  const deps = mocks({ isValidAutoQuote: false, detectedMeta: {}, privacyBoxes: [], lineItems: [] });
  let calls = 0;
  deps.resolveStage2Model = () => { calls++; return mockModel; };
  deps.stage2GenerateObjectImpl = async () => { calls++; return { object: {} }; };
  deps.searchImpl = async () => { calls++; return { snippets: [], degraded: false }; };
  const stream = await events(await handleAuditRequest(request(), deps));
  assert.deepEqual(stream.map(e => e.type), ["step", "short_circuit"]);
  const rejection = stream[1];
  assert.ok(rejection.type === "short_circuit" && /报价单/.test(rejection.reason));
  assert.equal(AgentTraceSchema.parse(Reflect.get(rejection, "trace")).events.at(-1)?.status, "triggered");
  assert.equal(calls, 0);
});

test("Stage 1 and Stage 2 share one validation retry and report all usage within their original deadlines", async () => {
  for (const malformed of ["vision", "audit", "both"]) {
    const deps = mocks();
    const visionSignals: AbortSignal[] = [], auditSignals: AbortSignal[] = [];
    deps.stage1GenerateObjectImpl = async ({ abortSignal, maxRetries }) => {
      assert.equal(maxRetries, 0);
      visionSignals.push(abortSignal);
      const invalid = malformed !== "audit" && visionSignals.length === 1;
      return { object: invalid ? '{"lineItems":' : SAMPLES.corolla.stage1, usage: { inputTokens: 120 } };
    };
    deps.stage2GenerateObjectImpl = async ({ abortSignal, maxRetries }) => {
      assert.equal(maxRetries, 0);
      auditSignals.push(abortSignal);
      const invalid = malformed !== "vision" && auditSignals.length === 1;
      return { object: invalid ? { auditedItems: null } : SAMPLES.corolla.stage2, usage: { outputTokens: 50 } };
    };
    const response = await handleAuditRequest(request(), deps);
    if (malformed === "both") {
      assert.equal((await events(response)).at(-1)?.type, "error");
    } else {
      const { stage2 } = await completed(response);
      assert.equal(stage2.trace.retries, 1);
      assert.equal(stage2.telemetry.inputTokens, malformed === "vision" ? 240 : 120);
      assert.equal(stage2.telemetry.outputTokens, malformed === "vision" ? 50 : 100);
    }
    assert.equal(visionSignals.length, malformed === "audit" ? 1 : 2);
    assert.equal(auditSignals.length, malformed === "audit" ? 2 : 1);
    const retried = malformed === "audit" ? auditSignals : visionSignals;
    assert.equal(retried[0], retried[1]);
  }
});

test("installed SDK retries malformed JSON and includes the failed generation in detection usage", async t => {
  isolatedEnv({ DASHSCOPE_API_KEY: "placeholder" });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => Response.json({
    id: "test", created: 1, model: "test",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant",
      content: ++calls === 1 ? "{" : '{"mileageKm":1234}' } }],
    usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 },
  }));
  const response = await handleDetectVehicleRequest(request(), { engineDeps: { rateLimit: createRateLimiter() } });
  const result = await response.json();
  assert.equal(calls, 2);
  assert.equal(result.mileageKm, 1234);
  assert.equal(result.usage.calls, 2);
  assert.equal(result.usage.inputTokens, 64);
  assert.equal(result.usage.outputTokens, 32);
});

test("filtered responses, explicit refusals and empty length stops cost only one SDK call", async t => {
  isolatedEnv({ DASHSCOPE_API_KEY: "placeholder" });
  for (const [finish_reason, content, refusal] of [
    ["content_filter", null, null], ["content_filter", "{", null], ["stop", null, "Request refused"], ["length", null, null],
  ]) {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
      id: "test", created: 1, model: "test",
      choices: [{ index: 0, finish_reason, message: { role: "assistant", content, refusal } }],
    }));
    const response = await handleDetectVehicleRequest(request(), { engineDeps: { rateLimit: createRateLimiter() } });
    assert.equal(response.status, 502);
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test("validation retries stop after two attempts and require at least eight seconds remaining", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const elapsed of [2_000, 2_001]) {
    let calls = 0;
    await assert.rejects(generateValidated(mockModel, DetectedVehicleSchema, { prompt: "test" }, async () => {
      calls++;
      t.mock.timers.tick(elapsed);
      return { object: { mileageKm: -1 } };
    }, 10_000), /校验失败/);
    assert.equal(calls, elapsed === 2_000 ? 2 : 1);
  }
});

test("aborts, refusals and provider failures wrapped as parse failures never retry", async () => {
  const httpErrors = [400, 401, 403, 404, 429].map(statusCode => ({ statusCode }));
  for (const cause of [...httpErrors, { finishReason: "content_filter" }, { finishReason: "refusal" }]) {
    let calls = 0;
    await assert.rejects(generateValidated(mockModel, DetectedVehicleSchema, { prompt: "test" }, async () => {
      calls++;
      throw new SyntaxError("invalid JSON", { cause });
    }), /校验失败/);
    assert.equal(calls, 1);
  }
  const controller = new AbortController();
  let calls = 0;
  const run = () => generateValidated(mockModel, DetectedVehicleSchema, { prompt: "test" }, async () => {
    calls++;
    if (calls === 1) throw new Error("connection refused");
    controller.abort();
    throw new SyntaxError("invalid JSON");
  }, 30_000, controller.signal);
  await assert.rejects(run(), /校验失败/);
  assert.equal(calls, 1);
  await assert.rejects(run(), /已取消/);
  await assert.rejects(run(), /已取消/);
  assert.equal(calls, 2);
});

test("vision timeout aborts the provider without retrying or accepting late results", async () => {
  let calls = 0;
  let retries, aborted;
  await assert.rejects(runStage1Vision({
    ...body, model: mockModel, timeoutMs: 1,
    generateObjectImpl: async ({ abortSignal, maxRetries }) => {
      calls++;
      retries = maxRetries;
      await new Promise(resolve => setTimeout(resolve, 15));
      aborted = abortSignal.aborted;
      return { object: SAMPLES.corolla.stage1 };
    },
  }), /超时/);
  assert.equal(calls, 1);
  assert.equal(retries, 0);
  assert.equal(aborted, true);
});

test("a stalled upload cannot outlive the live audit budget", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let cancelled = false;
  const upload = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const init = { method: "POST", duplex: "half", body: upload };
  const pending = handleAuditRequest(new Request(url, init), mocks());
  t.mock.timers.tick(55_000);
  assert.ok(cancelled);
  assert.equal((await pending).status, 408);
});

test("live timeouts cap both models at 32s, degrade search at 5s and reserve the final 5s for SSE", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  for (const stage of ["vision", "search", "audit", "remaining"]) {
    const deps = mocks();
    let aborted = false;
    function exceed(signal: AbortSignal | undefined, budget: number) {
      t.mock.timers.tick(budget - 1);
      const early = Boolean(signal?.aborted);
      t.mock.timers.tick(1);
      aborted = !early && signal?.aborted === true;
    }
    deps.stage1GenerateObjectImpl = async ({ abortSignal }) => {
      if (stage === "vision") exceed(abortSignal, 32_000);
      if (stage === "remaining") t.mock.timers.tick(30_000);
      return { object: SAMPLES.corolla.stage1 };
    };
    deps.searchImpl = async ({ signal }) => {
      if (stage === "search") exceed(signal, 5_000);
      if (stage === "remaining") t.mock.timers.tick(4_000);
      return { snippets: ["迟到的报价110元"], degraded: false };
    };
    deps.stage2GenerateObjectImpl = async ({ abortSignal }) => {
      if (stage === "audit") exceed(abortSignal, 32_000);
      if (stage === "remaining") exceed(abortSignal, 16_000);
      return { object: SAMPLES.corolla.stage2 };
    };
    // Account for 5s of request handling outside provider calls.
    if (stage === "remaining") deps.hasConfiguredModelKeys = () => { t.mock.timers.tick(5_000); return true; };
    const last = (await events(await handleAuditRequest(request(), deps))).at(-1);
    assert.ok(aborted, stage);
    if (stage === "search") {
      assert.ok(last?.type === "complete");
      assert.equal(last.result.stage2.trace.events.find(e => e.step === "live_search")?.status, "fallback");
    } else assert.equal(last?.type, "error", stage);
  }
});

test("PII in free text, diagnostics, metadata, hints and search results stays out of the model prompt", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  const privateText = "沪A·69K2E LHGCM82633A004352 139-1842-7731 车主：林思远";
  quote.detectedMeta.docNo = "PRIVATE-DOC 100-0000-0001 " + privateText;
  quote.detectedMeta.dealerName = "门店 " + privateText;
  quote.detectedMeta.vehicleModelHint = "丰田 " + privateText;
  quote.detectedMeta.diagnosticNotes = [`怠速正常 ${privateText}`];
  quote.lineItems[1].rawName += " " + privateText;
  Object.assign(quote.detectedMeta, { ownerName: "周明轩", phone: "13800000000", image: image.dataUrl });
  const deps = mocks(quote);
  let prompt = "", query = "";
  deps.searchImpl = async options => {
    query = JSON.stringify(options);
    return { snippets: ["致电 138 0000 0000，工时 120 元"], degraded: false };
  };
  deps.stage2GenerateObjectImpl = async options => {
    prompt = String(options.prompt);
    return { object: SAMPLES.corolla.stage2 };
  };
  const result = await completed(await handleAuditRequest(request({
    ...body, vehicleContext: { ...body.vehicleContext, vehicleModelHint: `丰田 ${privateText}` },
  }), deps));
  assert.match(prompt, /工时 120 元/);
  assert.match(query, /发动机内部深度清洗/);
  assert.doesNotMatch(prompt + query, /沪A|69K2E|LHGCM|139|138|林思远|周明轩|PRIVATE-DOC|ownerName|phone|privacyBoxes|box2d|base64|aW1hZ2U=/);
  assert.doesNotMatch(JSON.stringify(result), /沪A|69K2E|LHGCM|139-1842|林思远|周明轩|100-0000/);
  assert.ok(result.stage2.trace.piiScrubbed && result.stage2.trace.stage2PromptContextRedacted);
});

test("owner redaction preserves driver parts and customer-supplied services through search and prompting", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  const parts = ["驾驶员侧安全气囊更换", "客户自带火花塞工时"];
  for (const name of [...parts, "客户自带刹车片", "车主反馈发动机抖动", "驾驶员反映方向盘异响", "客户要求检查空调"]) {
    assert.equal(scrubText(name), name);
  }
  assert.equal(scrubText("车主张三反馈发动机抖动"), "反馈发动机抖动");
  assert.equal(scrubText("驾驶员（王五）刹车异响"), "刹车异响");
  assert.equal(scrubText("客户姓名：李明 自带刹车片"), "自带刹车片");
  assert.equal(scrubText("车主：张三 客户姓名：陈四"), "");
  assert.equal(scrubText("联系人门小红"), "");
  assert.equal(scrubText("owner: Alice Chen P0301"), "P0301");
  assert.equal(scrubText("400-123-4567 010-12345678 工时 120 元"), "工时 120 元");
  assert.equal(scrubText("车主：反馈发动机抖动"), "车主:反馈发动机抖动");
  assert.equal(scrubText("车主 张 三 反馈发动机抖动"), "反馈发动机抖动");
  assert.equal(scrubText("车主：林思远 空调压缩机故障"), "空调压缩机故障");
  quote.lineItems[0].rawName = parts[0] + "，驾驶员：张三";
  quote.lineItems[1].rawName = parts[1] + "，客户姓名：李明";
  quote.detectedMeta.diagnosticNotes = ["联系人：王小明", "车主赵六"];
  const deps = mocks(quote);
  let prompt = "";
  const searches: string[] = [];
  deps.stage2GenerateObjectImpl = async options => {
    prompt = String(options.prompt);
    return { object: SAMPLES.corolla.stage2 };
  };
  deps.searchImpl = async ({ itemName }) => {
    searches.push(itemName);
    return { degraded: false, snippets: [] };
  };
  const { stage2 } = await completed(await handleAuditRequest(request(), deps));
  for (const name of parts) assert.ok(prompt.includes(name));
  assert.ok(searches[0].includes(parts[0]));
  assert.doesNotMatch(prompt + searches.join(), /张三|李明|王小明|赵六/);
  assert.equal(stage2.auditedItems[1].matchedStandardId, undefined);
  assert.ok(searches.some(name => name.includes(parts[1])));
});

test("multi-page vision sorts pages and unsafe brake advice is replaced before computing savings", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.bmw);
  const brake = stage2.auditedItems[1];
  Object.assign(brake, { verdict: "suggest_cut", isSafetyRelated: false, safetyGuardTriggered: false, plainReason: "删除刹车油" });
  stage2.negotiationScripts.gentle = "删除刹车油";
  const deps = mocks(stage1, stage2);
  let captured = "";
  deps.stage1GenerateObjectImpl = async options => {
    captured = JSON.stringify(options);
    return { object: stage1 };
  };
  const second = "data:image/png;base64,cGFnZTI=";
  const result = await completed(await handleAuditRequest(request({
    images: [{ dataUrl: second, pageIndex: 1 }, { ...image, pageIndex: 0 }], vehicleContext: SAMPLE_META.bmw.vehicleContext,
  }), deps));
  assert.ok(captured.includes(STAGE1_SYSTEM_PROMPT.slice(0, 20)));
  assert.match(captured, /image\/jpeg.*aW1hZ2U=.*image\/png.*cGFnZTI=/);
  const item = result.stage2.auditedItems[1];
  assert.equal(item.matchedStandardId, "brake_fluid");
  assert.equal(item.verdict, "verify_evidence");
  assert.equal(item.safetyGuardTriggered, true);
  assert.equal(item.defaultCheckedToCut, false);
  assert.equal(item.fairPriceMax, 480);
  assert.doesNotMatch(JSON.stringify(result.stage2), /删除刹车油/);
  assert.equal(result.stage2.summary.estimatedSavingsMax, SAMPLES.bmw.stage2.summary.estimatedSavingsMax);
});

test("raw safety names, diagnostic notes and reported symptoms independently trigger verification", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  quote.lineItems[0].rawName = "左前轮胎鼓包";
  quote.detectedMeta.diagnosticNotes = ["节气门损坏"];
  quote.detectedMeta.hasFaultOrSafetyAlert = false;
  const { stage2 } = await completed(await handleAuditRequest(request(), mocks(quote)));
  assert.deepEqual(stage2.auditedItems.map(i => i.safetyGuardTriggered), [true, false, true, false, false]);
  const reported = await completed(await handleAuditRequest(request({
    ...body, vehicleContext: { ...body.vehicleContext, hasAbnormalSymptom: true },
  }), mocks()));
  assert.equal(reported.stage2.auditedItems[1].verdict, "verify_evidence");
});

test("redaction preserves raw safety and diagnostic matches even when a private ID is remapped", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  stage1.lineItems[0].id = "13812345678";
  stage2.auditedItems[0].itemId = "audit-1";
  stage1.lineItems[0].rawName = "客户：摆臂";
  stage1.lineItems[1].rawName = "车主张三方向盘卡滞";
  stage1.lineItems[2].rawName = "车主张三轮毂";
  stage1.detectedMeta.diagnosticNotes = ["车主张三轮毂告警"];
  const deps = mocks(stage1, stage2);
  const outgoing: string[] = [];
  deps.searchImpl = async options => {
    outgoing.push(JSON.stringify(options));
    return { snippets: [], degraded: true };
  };
  deps.stage2GenerateObjectImpl = async ({ prompt }) => {
    outgoing.push(String(prompt));
    return { object: stage2 };
  };
  const response = await handleAuditRequest(request(), deps);
  const frames = await response.clone().text();
  const result = await completed(response);
  assert.doesNotMatch(frames + outgoing.join(""), /张三|13812345678|摆臂|方向盘|轮毂/);
  const rows = result.stage2.auditedItems;
  assert.deepEqual(rows.map(row => row.safetyGuardTriggered), [true, true, true, false, false]);
  assert.ok(rows.slice(0, 3).every(row => row.rawName === "待核实项目" &&
    row.verdict === "verify_evidence" && !row.defaultCheckedToCut));
});

test("a redacted unattributed warning still guards the whole bill alongside an attributed one", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  quote.detectedMeta.diagnosticNotes = ["节气门损坏", "车主张三告警"];
  const result = await completed(await handleAuditRequest(request(), mocks(quote)));
  assert.doesNotMatch(JSON.stringify(result), /张三/);
  assert.ok(result.stage2.auditedItems.every(row => row.verdict === "verify_evidence" && !row.defaultCheckedToCut));
  assert.equal(result.stage2.trace.events.find(e => e.step === "safety_guardrail")?.detail.alertAttributed, false);
});

test("explicitly absent symptoms do not trigger verification or hide a subsequent positive finding", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  quote.detectedMeta.diagnosticNotes = ["发动机运转正常，无异响", "无抖动", "未见告警"];
  const normal = await completed(await handleAuditRequest(request(), mocks(quote)));
  assert.ok(normal.stage2.auditedItems.every(row => !row.safetyGuardTriggered));
  quote.detectedMeta.diagnosticNotes.push("发动机无异响，但节气门告警");
  const warning = await completed(await handleAuditRequest(request(), mocks(quote)));
  assert.deepEqual(warning.stage2.auditedItems.map(row => row.safetyGuardTriggered), [false, false, true, false, false]);
});

test("an unattributed alert guards every candidate even when the model says to cut", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  quote.detectedMeta.hasFaultOrSafetyAlert = true;
  const { stage2 } = await completed(await handleAuditRequest(request(), mocks(quote)));
  assert.ok(stage2.auditedItems.every(i => i.safetyGuardTriggered && i.verdict === "verify_evidence" && !i.defaultCheckedToCut));
  assert.equal(stage2.summary.estimatedSavingsMax, 0);
});

test("routine brake guards cannot explain an unrelated alert, but diagnostic notes can attribute it", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  quote.lineItems[0].rawName = "刹车油";
  quote.detectedMeta.hasFaultOrSafetyAlert = true;
  quote.lineItems[1].rawName = "发动机修理";
  for (const notes of [undefined, ["仪表警示灯亮，待查"], ["制动液正常"], ["ABS报警", "P0420"]]) {
    quote.detectedMeta.diagnosticNotes = notes;
    const unknown = await completed(await handleAuditRequest(request(), mocks(quote)));
    assert.equal(unknown.stage2.trace.events.find(e => e.step === "safety_guardrail")?.detail.alertAttributed, false);
    assert.ok(unknown.stage2.auditedItems.every(i =>
      i.safetyGuardTriggered && i.verdict === "verify_evidence" && !i.defaultCheckedToCut));
  }
  quote.detectedMeta.diagnosticNotes = ["节气门损坏"];
  const attributed = await completed(await handleAuditRequest(request(), mocks(quote)));
  assert.deepEqual(attributed.stage2.auditedItems.map(i => i.safetyGuardTriggered), [true, false, true, false, false]);
});

test("scripts and cards cannot cut an already guarded item even with a correct model verdict", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.bmw);
  const req = () => request({ images: [image, image], vehicleContext: SAMPLE_META.bmw.vehicleContext });
  stage2.negotiationScripts = {
    gentle: "请取消刹车油", insider: "制 动 液先不做", firmLegal: "去掉制动液更换",
  };
  stage2.rebuttalCards = [
    { advisorClaim: "刹车油要换吗？", userReply: "这次跳过。", legalOrTechBasis: "不用查" },
    { advisorClaim: "确认项目", userReply: "先核实。", legalOrTechBasis: "制动液免做" },
  ];
  const result = await completed(await handleAuditRequest(req(), mocks(stage1, stage2)));
  const audit = result.stage2;
  assert.equal(audit.trace.events.find(e => e.step === "safety_guardrail")?.detail.overridden, false);
  assert.ok(audit.trace.safetyCircuitPassed && audit.telemetry.guardrailChecks.safetyCircuitPassed);
  assert.doesNotMatch(JSON.stringify([audit.negotiationScripts, audit.rebuttalCards]), /取消|不做|去掉|跳过|免做/);
  assert.match(audit.negotiationScripts.gentle, /核实|检测/);
  stage2.negotiationScripts = { gentle: "请先核实", insider: "请出示检测结果", firmLegal: "我要求书面依据" };
  const cardsOnly = await completed(await handleAuditRequest(req(), mocks(stage1, stage2)));
  assert.match(cardsOnly.stage2.negotiationScripts.gentle, /检测/);
  assert.deepEqual(cardsOnly.stage2.rebuttalCards, []);
});

test("guarded advice distinguishes a separate optional service from a cut targeting a protected item", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  stage1.lineItems[0].rawName = "排气管支架";
  Object.assign(stage2.auditedItems[0], { verdict: "verify_evidence", safetyGuardTriggered: true });
  stage2.negotiationScripts = { gentle: "先核实排气管支架。请删除发动机内部深度清洗套餐。", insider: "请列明工时", firmLegal: "请给书面依据" };
  stage2.rebuttalCards = [];
  const safe = await completed(await handleAuditRequest(request(), mocks(stage1, stage2)));
  assert.equal(safe.stage2.negotiationScripts.gentle, stage2.negotiationScripts.gentle);
  for (const [name, script] of [["排气管支架", "删除排气管支架"], ["前刹车片更换", "刹车片砍掉"]]) {
    stage1.lineItems[0].rawName = name;
    stage2.negotiationScripts.gentle = script;
    const result = await completed(await handleAuditRequest(request(), mocks(stage1, stage2)));
    assert.doesNotMatch(result.stage2.negotiationScripts.gentle, /删除|砍掉/);
  }
});

test("abnormal symptoms protect unmatched and mechanical items without model safety flags", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  const names = ["特殊总成", "空调滤芯及正时链条检查", "轮毂轴承维修", "燃油宝漏油诊断", "空调滤芯"];
  stage1.lineItems.forEach((line, i) => { line.rawName = names[i]; });
  const auditedItems = stage2.auditedItems.map(({ isSafetyRelated, ...item }) => ({ ...item, verdict: "suggest_cut" }));
  const result = await completed(await handleAuditRequest(request({
    ...body, vehicleContext: { ...body.vehicleContext, hasAbnormalSymptom: true },
  }), mocks(stage1, { ...stage2, auditedItems })));
  assert.ok(result.stage2.auditedItems.every(i =>
    i.safetyGuardTriggered && i.verdict === "verify_evidence" && !i.defaultCheckedToCut));
  assert.equal(result.stage2.summary.estimatedSavingsMax, 0);
});

test("law whitelist applies to item codes, explanations, scripts and cards", async () => {
  const decisions = structuredClone(SAMPLES.corolla.stage2);
  const fake = "《虚构规定》第九十九条 GB/T 99999";
  decisions.auditedItems[0].lawCodes = ["GB/T 18344", "MADE_UP_ACT"];
  decisions.auditedItems[0].plainReason = fake;
  decisions.negotiationScripts.firmLegal += fake + " MADE_UP_ACT";
  decisions.rebuttalCards[0].legalOrTechBasis = fake;
  const { stage2 } = await completed(await handleAuditRequest(request(), mocks(SAMPLES.corolla.stage1, decisions)));
  assert.deepEqual(stage2.auditedItems[0].lawCodes, ["GB/T 18344"]);
  assert.doesNotMatch(JSON.stringify(stage2), /虚构规定|第九十九条|99999|MADE_UP_ACT/);
  assert.match(stage2.negotiationScripts.firmLegal, /《机动车维修管理规定》第五条/);
});

test("law filtering checks the entire citation including nested clauses and standard versions", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  const allowed = "GB/T 18344、《机动车维修管理规定》第五条";
  stage2.auditedItems[0].lawCodes = ["ＧＢ／Ｔ １８３４４", "《机动车维修管理规定》第五条第七款"];
  stage2.negotiationScripts.insider = "GB／T 99999、GB 12345-2024、《机动车维修管理规定》第五条第七款、GB/T 18344－2025";
  stage2.negotiationScripts.gentle = "请核实GB/T 18344第5.2条和《机动车维修管理规定》第五条第二款。";
  stage2.rebuttalCards[0].legalOrTechBasis = "GB 99999-2025、《机动车维修管理规定》第五条第（二）项";
  stage2.auditedItems[0].plainReason = allowed;
  const result = await completed(await handleAuditRequest(request(), mocks(stage1, stage2)));
  assert.equal(result.stage2.negotiationScripts.gentle, "请核实和。");
  assert.equal(result.stage2.rebuttalCards[0].legalOrTechBasis, "、");
  assert.equal(result.stage2.auditedItems[0].plainReason, allowed);
  assert.equal(result.stage2.negotiationScripts.insider, "、、、");
  assert.deepEqual(result.stage2.auditedItems[0].lawCodes, ["GB/T 18344"]);
  assert.equal(defaultEngine.filterLegalText("《机动车维修管理规定》第五条（七）项"), "");
  assert.equal(defaultEngine.filterLegalText("《机动车维修管理规定》第五条第七款第一项"), "");
});

test("zero-reference upgrades route to search and high-mileage EVs enter major service", async () => {
  for (const [key, rawName, price] of [
    ["byd", "电池护甲", 880], ["corolla", "发动机深度 SPA", 680],
  ] as const) {
    const { stage1, stage2 } = structuredClone(SAMPLES[key]);
    Object.assign(stage1.lineItems[1], { rawName, quotedPrice: price, category: key === "byd" ? "parts" : "package" });
    stage1.lineItems[2].rawName = "其他配件";
    const deps = mocks(stage1, stage2);
    const searches: string[] = [];
    deps.searchImpl = async ({ itemName }) => {
      searches.push(itemName);
      return { snippets: [], degraded: false };
    };
    const result = await completed(await handleAuditRequest(request({
      ...body, vehicleContext: { ...SAMPLE_META[key].vehicleContext, mileageKm: 40_000, vehicleAgeYears: 2 },
    }), deps));
    assert.equal(result.stage2.maintenanceStage, "major");
    assert.deepEqual(searches, [rawName, "其他配件"]);
    assert.match(result.stage2.trace.liveSearchReason!, /报价.*超过.*未命中本地基准库/);
  }
});

test("two consistent quotes cannot substantiate an incompatible model price band", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  stage1.lineItems[0].rawName = "排气管支架修理";
  Object.assign(stage2.auditedItems[0], { fairPriceMin: 900, fairPriceMax: 1000, citationNote: "虚假行情" });
  const deps = mocks(stage1, stage2);
  deps.searchImpl = async () => ({ snippets: ["报价 120 元", "含工时 ￥130"], degraded: false });
  const result = await completed(await handleAuditRequest(request(), deps));
  const row = result.stage2.auditedItems[0];
  assert.equal(row.evidenceSource, "llm_estimate");
  assert.equal(row.confidence, "low");
  assert.doesNotMatch(row.citationNote, /虚假行情/);
});

test("single units, split services and distinct parts bypass package benchmark prices", async () => {
  for (const names of [
    ["火花塞（单支）", "火花塞×2支", "变速箱油底壳", "刹车片磨损传感器", "刹车油管"],
    ["机油机滤（仅工时）", "机油机滤（纯配件）", "机油机滤", "机油机滤", "刹车油更换工时费"],
  ]) {
    const quote = structuredClone(SAMPLES.corolla.stage1);
    quote.lineItems.forEach((row, i) => { row.rawName = names[i]; });
    quote.lineItems[3].category = "parts";
    const deps = mocks(quote);
    deps.searchImpl = async () => ({ snippets: [], degraded: true });
    const { stage2 } = await completed(await handleAuditRequest(request(), deps));
    assert.equal(stage2.telemetry.kbHits, 0);
    assert.equal(stage2.telemetry.liveSearchCalls, 5);
    assert.ok(stage2.auditedItems.every(i => !i.matchedStandardId && i.evidenceSource === "llm_estimate"));
  }
  assert.equal(defaultEngine.matchBenchmark("原厂铱金火花塞一套（4支）", "luxury_bba").standardId, "spark_plug");
  assert.equal(defaultEngine.matchBenchmark("火花塞（４支）", "mainstream_ice").standardId, "spark_plug");
  assert.equal(defaultEngine.matchBenchmark("原厂机油机滤（不含工时）", "mainstream_ice").matched, false);
  assert.equal(defaultEngine.matchBenchmark("更换变速箱油", "mainstream_ice").standardId, "transmission_fluid");
  assert.equal(defaultEngine.matchBenchmark("发动机深度 SPA", "mainstream_ice", "labor").matched, false);
});

test("search thresholds are strict and confidence needs matching evidence and legible OCR", async () => {
  const route = (quotedPrice: number, name: string) =>
    defaultEngine.shouldSearch({ quotedPrice }, defaultEngine.matchBenchmark(name, "mainstream_ice")).shouldSearch;
  assert.deepEqual([route(500, "空调滤芯"), route(900, "机油机滤"), route(901, "机油机滤"),
    route(600, "缸内除碳"), route(10, "未知配件")], [false, false, true, true, true]);
  const quote = structuredClone(SAMPLES.corolla.stage1);
  quote.lineItems.forEach((row, i) => { row.rawName = "未知配件" + i; });
  quote.lineItems[3].ocrConfidence = 0.84;
  quote.lineItems[4].quotedPrice += 0.01;
  const decisions = structuredClone(SAMPLES.corolla.stage2);
  for (const item of decisions.auditedItems) Object.assign(item, { fairPriceMin: 120, fairPriceMax: 130, citationNote: "参考报价" });
  // Both outliers fit the proposed range, but they do not corroborate each other.
  Object.assign(decisions.auditedItems[4], { fairPriceMin: 100, fairPriceMax: 900 });
  const deps = mocks(quote, decisions);
  deps.searchImpl = async ({ itemName }) => ({
    snippets: [["120 元", "工时 130 元"], ["120 元"], [], ["120 元", "130 元"], ["100 元", "900 元"]][Number(itemName.at(-1))],
    degraded: false,
  });
  const { stage2 } = await completed(await handleAuditRequest(request(), deps));
  assert.deepEqual(stage2.auditedItems.map(row => row.confidence), ["high", "medium", "low", "medium", "medium"]);
  const first = stage2.auditedItems[0];
  assert.equal(first.evidenceSource, "live_search");
  assert.deepEqual([first.fairPriceMin, first.fairPriceMax], [120, 130]);
  assert.doesNotMatch(first.citationNote, /400|600/);
  assert.deepEqual(stage2.sumCheck, { extractedTotal: 1860.01, printedTotal: 1860, sumMismatch: true });
  assert.equal(stage2.telemetry.liveSearchCalls, 5);
});

test("Tavily missing key and failed fetch both degrade without interrupting the audit", async () => {
  isolatedEnv();
  const input = { itemName: "保养", vehicleTier: "mainstream_ice" as const };
  assert.deepEqual(await searchMaintenancePrice(input), {
    snippets: [], degraded: true, reason: "TAVILY_API_KEY 未配置，已优雅降级至本地基准库",
  });
  const deps = mocks();
  delete deps.searchImpl;
  const { stage2 } = await completed(await handleAuditRequest(request(), deps));
  assert.equal(stage2.trace.events.find(e => e.step === "live_search")?.status, "fallback");
  assert.equal(stage2.telemetry.liveSearchCalls, 0);
  assert.equal(stage2.auditedItems[1].evidenceSource, "benchmark_kb");
  process.env.TAVILY_API_KEY = "test-only";
  const failed = await searchMaintenancePrice({ ...input, fetchImpl: async () => { throw new Error("test-only"); } });
  assert.equal(failed.degraded, true);
  assert.doesNotMatch(JSON.stringify(failed), /test-only/);
  let captured: Request | undefined;
  const success = await searchMaintenancePrice({ ...input, fetchImpl: async (url, init) => {
    captured = new Request(url, init);
    return Response.json({ results: [{ content: "报价 200 元，电话 010-12345678 手机 139-1234-5678" }] });
  } });
  assert.equal(captured?.url, "https://api.tavily.com/search");
  const payload = await captured.json();
  assert.equal(payload.search_depth, "basic");
  assert.equal(payload.max_results, 3);
  assert.match(payload.query, /保养周期 更换里程 价格 工时费 元/);
  assert.match(success.snippets[0], /200 元/);
  assert.doesNotMatch(success.snippets[0], /010|139/);

  // Titles stay out of snippets so identical content under different titles still deduplicates properly
  const withTitle = await searchMaintenancePrice({ ...input, fetchImpl: async () => Response.json({
    results: [
      { title: "文章A：更换费用200元", content: "市场报价200元" },
      { title: "文章B：火花塞更换周期指南", content: "市场报价200元" },
    ],
  }) });
  assert.deepEqual(withTitle.snippets, ["市场报价200元", "市场报价200元"]);
});

test("body bytes are bounded before JSON parsing, including multibyte and understated payloads", async () => {
  const limit = 3_670_016;
  const deps = mocks();
  assert.equal((await handleAuditRequest(request("工".repeat(Math.ceil(limit / 3)), { "content-length": "1" }), deps)).status, 413);
  assert.equal((await handleAuditRequest(request("{}", { "content-length": String(limit + 1) }), deps)).status, 413);
  const exact = JSON.stringify(body);
  await completed(await handleAuditRequest(request(exact + " ".repeat(limit - Buffer.byteLength(exact))), deps));
});

test("malformed JSON, invalid data URLs, empty images, four pages and duplicate indices return 400", async () => {
  for (const data of ["{", ...[[], Array(4).fill(image), [{ dataUrl: "https://example.com" }],
    [{ dataUrl: "data:image/jpeg;base64,!" }], [{ ...image, pageIndex: 0 }, { ...image, pageIndex: 0 }]]
    .map(images => ({ ...body, images }))]) {
    assert.equal((await handleAuditRequest(request(data), mocks())).status, 400);
  }
});

test("sliding per-IP window rejects the sixth request and releases each slot after 60 seconds", async () => {
  let now = 0;
  const limiter = createRateLimiter();
  const deps = mocks();
  deps.engineDeps = { rateLimit: ip => limiter(ip, now) };
  const send = (ip = "192.0.2.1") => handleAuditRequest(request(body, { "x-forwarded-for": ip }), deps);
  for (let i = 0; i < 5; i++, now += 1000) await completed(await send());
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "55");
  await completed(await send("192.0.2.2"));
  now = 60_000;
  await completed(await send());
  assert.equal((await send()).status, 429);
});

test("unconfigured live route returns structured 503 and provider failures never echo secrets", async () => {
  isolatedEnv();
  const unavailable = await POST(request());
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).code, "NO_API_KEY");
  const deps = mocks();
  deps.stage2GenerateObjectImpl = async () => { throw new Error("secret-test-value"); };
  const failed = await events(await handleAuditRequest(request(), deps));
  assert.equal(failed.at(-1)?.type, "error");
  assert.doesNotMatch(JSON.stringify(failed), /secret-test-value/);
  const malformed = await events(await handleAuditRequest(request(), mocks(SAMPLES.corolla.stage1, {
    ...SAMPLES.corolla.stage2, auditedItems: [],
  })));
  assert.equal(malformed.at(-1)?.type, "error");
});

test("provider defaults, explicit environment and header precedence select the intended model pair", async () => {
  isolatedEnv({ GOOGLE_GENERATIVE_AI_API_KEY: "fake", DEEPSEEK_API_KEY: "fake", DASHSCOPE_API_KEY: "fake",
    OPENAI_API_KEY: "fake", OPENAI_BASE_URL: "https://gateway.invalid/v1", OPENROUTER_API_KEY: "fake" });
  assert.equal(resolveStage1Model().provider, "google");
  assert.equal(resolveStage2Model().provider, "deepseek");
  for (const stage2Provider of ["openai", "openai-compatible", "openrouter", "deepseek", "dashscope"]) {
    const { model } = resolveStage2Model({ stage2Provider });
    assert.ok(typeof model === "object" && model.provider.endsWith(".chat"));
  }
  assert.equal(hasConfiguredModelKeys({ stage2Provider: "unknown" }), false);
  process.env.QUOTERAZOR_STAGE1_PROVIDER = "dashscope";
  process.env.QUOTERAZOR_STAGE1_MODEL = "custom-vl";
  assert.equal(resolveStage1Model().modelId, "custom-vl");
  assert.equal(resolveStage1Model({ stage1Provider: "google" }).modelId, "gemini-2.5-flash");
  const deps = mocks();
  deps.resolveStage1Model = resolveStage1Model;
  deps.resolveStage2Model = resolveStage2Model;
  process.env.QUOTERAZOR_ALLOW_MODEL_OVERRIDE = "1";
  const result = await completed(await handleAuditRequest(request({
    ...body, modelOverride: { stage1Provider: "openrouter", stage1Model: "vl-model", stage2Model: "from-body" },
  }, { "x-stage2-provider": "dashscope", "x-stage2-model": "from-header" }), deps));
  assert.equal(result.stage2.trace.stage1Model, "openrouter/vl-model");
  assert.equal(result.stage2.trace.stage2Model, "dashscope/from-header");
});

test("installed SDK uses Chat Completions for gateways and accounts for both calls", async t => {
  isolatedEnv({ DASHSCOPE_API_KEY: "placeholder", DEEPSEEK_API_KEY: "placeholder" });
  const urls: string[] = [];
  const payloads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    urls.push(String(url));
    payloads.push(String(init.body));
    const obj = urls.length === 1 ? SAMPLES.corolla.stage1 : SAMPLES.corolla.stage2;
    return Response.json({
      id: "test", created: 1, model: JSON.parse(String(init.body)).model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(obj) } }],
      usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 },
    });
  });
  const { stage2 } = await completed(await POST(request(body, { "x-real-ip": "192.0.2.3" })));
  assert.deepEqual(urls, [
    "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
    "https://api.deepseek.com/chat/completions",
  ]);
  assert.equal(stage2.telemetry.inputTokens, 64);
  assert.equal(stage2.telemetry.outputTokens, 32);
  assert.equal(JSON.parse(payloads[0]).messages.at(-1).content[1].image_url.url, image.dataUrl);
  assert.equal(JSON.parse(payloads[1]).response_format.type, "json_object");
  assert.doesNotMatch(payloads[1], /aW1hZ2U=|image_url/);
  assert.doesNotMatch(JSON.stringify(stage2), /placeholder/);
});

test("per-provider custom base URLs route Stage 1 and Stage 2 independently and reject invalid URLs", async t => {
  isolatedEnv({
    DASHSCOPE_API_KEY: "ds-key",
    DASHSCOPE_BASE_URL: "https://coding.dashscope.example/v1",
    DEEPSEEK_API_KEY: "dk-key",
    DEEPSEEK_BASE_URL: "https://relay.deepseek.example/v1",
  });
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    urls.push(String(url));
    const obj = urls.length === 1 ? SAMPLES.corolla.stage1 : SAMPLES.corolla.stage2;
    return Response.json({
      id: "test", created: 1, model: JSON.parse(String(init.body)).model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(obj) } }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    });
  });
  await completed(await POST(request(body, { "x-real-ip": "192.0.2.33" })));
  assert.deepEqual(urls, [
    "https://coding.dashscope.example/v1/chat/completions",
    "https://relay.deepseek.example/v1/chat/completions",
  ]);
  process.env.DEEPSEEK_BASE_URL = "ftp://invalid.example/v1";
  assert.equal(hasConfiguredModelKeys(), false);
});

test("native Gemini receives image data only for vision and a structured decision schema for Stage 2", async t => {
  isolatedEnv({ GOOGLE_GENERATIVE_AI_API_KEY: "placeholder" });
  const payloads: string[] = [];
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    urls.push(String(url));
    payloads.push(String(init.body));
    const obj = payloads.length === 1 ? SAMPLES.byd.stage1 : SAMPLES.byd.stage2;
    return Response.json({
      candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(obj) }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 51, candidatesTokenCount: 12, totalTokenCount: 63 },
    });
  });
  const { stage2 } = await completed(await POST(request({
    ...body, vehicleContext: SAMPLE_META.byd.vehicleContext,
  }, { "x-real-ip": "192.0.2.4" })));
  assert.equal(urls.length, 2);
  for (const url of urls) assert.match(url, /generativelanguage\.googleapis\.com.*gemini-2\.5-flash:generateContent/);
  assert.match(payloads[0], /aW1hZ2U=/);
  assert.doesNotMatch(payloads[1], /aW1hZ2U=|inlineData/);
  assert.ok(JSON.parse(payloads[1]).generationConfig.responseJsonSchema.properties.auditedItems);
  assert.equal(stage2.telemetry.inputTokens, 102);
  assert.equal(stage2.telemetry.liveSearchCalls, 0);
  assert.equal(stage2.maintenanceStage, "ev_regular");
});

test("GET and POST replay all three validated samples without model keys and reject unknown keys", async () => {
  isolatedEnv();
  for (const sampleKey of ["corolla", "bmw", "byd"] as const) {
    const get = getSample(new Request(`${url}/sample?key=${sampleKey}&fast=1`));
    const post = await postSample(request({ sampleKey, fast: true }));
    for (const response of [get, post]) {
      assert.deepEqual(await completed(response), SAMPLES[sampleKey]);
    }
  }
  assert.equal(getSample(new Request(url + "/sample?key=unknown")).status, 400);
  assert.equal((await postSample(request("{"))).status, 400);
});

test("copying the environment template keeps automatic model selection and overrides disabled", () => {
  const template = parseEnv(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8"));
  assert.ok(!Object.keys(template).some(key => key.startsWith("QUOTERAZOR_")));
  isolatedEnv({ ...template, DASHSCOPE_API_KEY: "placeholder" });
  assert.equal(resolveStage1Model().modelId, "qwen3.5-plus");
  assert.equal(resolveStage2Model().modelId, "qwen3.8-flash");
});

test("only explicitly authorized requests can select providers or models", async () => {
  isolatedEnv({ GOOGLE_GENERATIVE_AI_API_KEY: "fake", OPENROUTER_API_KEY: "fake", DEEPSEEK_API_KEY: "fake" });
  const send = async (secret = "", modelOverride: unknown = { stage1Provider: "openrouter", stage1Model: "custom" }) => {
    const deps = { ...mocks(), hasConfiguredModelKeys, resolveStage1Model, resolveStage2Model };
    const { stage2: { trace } } = await completed(await handleAuditRequest(request({ ...body, modelOverride }, {
      "x-stage2-provider": "openrouter", "x-stage2-model": "other/model", "x-eval-secret": secret,
    }), deps));
    return [trace.stage1Model, trace.stage2Model];
  };
  const defaults = ["google/gemini-2.5-flash", "deepseek/deepseek-chat"];
  const custom = ["openrouter/custom", "openrouter/other/model"];
  assert.deepEqual(await send(), defaults);
  assert.deepEqual(await send("anything", 42), defaults);
  process.env.QUOTERAZOR_EVAL_SECRET = "test-secret";
  for (const value of ["", "test", "test-secreX"]) assert.deepEqual(await send(value), defaults);
  assert.deepEqual(await send("test-secret"), custom);
  process.env.QUOTERAZOR_ALLOW_MODEL_OVERRIDE = "1";
  assert.deepEqual(await send(), custom);
});

test("model IDs reject double dots and Google path separators", () => {
  isolatedEnv({ GOOGLE_GENERATIVE_AI_API_KEY: "fake", OPENROUTER_API_KEY: "fake" });
  for (const stage1Model of ["group/model", "model..v1"]) {
    assert.equal(hasConfiguredModelKeys({ stage1Model }), false);
    assert.throws(() => resolveStage2Model({ stage2Provider: "google", stage2Model: stage1Model }));
  }
  assert.throws(() => resolveStage1Model({ stage1Provider: "openrouter", stage1Model: "model..v1" }));
  assert.equal(resolveStage1Model({ stage1Provider: "openrouter", stage1Model: "group/model" }).modelId, "group/model");
});

test("redaction keeps both stages aligned, preserves OEM numbers and avoids ID collisions", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  stage1.lineItems[0].id = "13812345678";
  stage1.lineItems[1].id = "沪A12345";
  stage1.lineItems[2].id = "audit-1";
  stage1.lineItems[0].rawName = "空滤 13717590597";
  stage1.rejectionReason = "车主：张三";
  stage1.detectedMeta.docDate = "13812345678";
  stage2.auditedItems.slice(0, 3).forEach((item, i) => { item.itemId = "audit-" + (i + 1); });
  stage2.auditedItems[0].plainReason = "请核对 13812345678";
  const result = await completed(await handleAuditRequest(request(), mocks(stage1, stage2)));
  assert.doesNotMatch(JSON.stringify(result), /13812345678|沪A12345|张三/);
  const ids = result.stage1.lineItems.map(line => line.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids[2], "audit-1");
  assert.equal(result.stage1.lineItems[0].rawName, "空滤 13717590597");
  assert.deepEqual(result.stage2.auditedItems.map(i => i.itemId), ids);
  stage1.isValidAutoQuote = false;
  const stream = await events(await handleAuditRequest(request(), mocks(stage1)));
  assert.equal(stream[1].type, "short_circuit");
  assert.doesNotMatch(JSON.stringify(stream), /13812345678|沪A12345|张三/);
});

test("empty positive OCR emits a safe reshoot message before Stage 2", async () => {
  const deps = mocks({ ...SAMPLES.corolla.stage1, lineItems: [] });
  await assert.rejects(runStage1Vision({ ...body, model: mockModel, generateObjectImpl: deps.stage1GenerateObjectImpl }), /重新.*拍摄/);
  const stream = await events(await handleAuditRequest(request(), deps));
  assert.deepEqual(stream.map(e => e.type), ["step", "error"]);
  assert.ok(stream[1].type === "error" && /重新.*拍摄/.test(stream[1].message));
});

test("guarded scripts reject each unsafe replacement or self-service suggestion independently", async () => {
  for (const advice of ["无需更换", "不必更换", "不用更换", "不更换", "自行处理", "自己处理"]) {
    const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
    stage1.lineItems[0].rawName = "制动液";
    stage2.auditedItems[0].verdict = "verify_evidence";
    stage2.negotiationScripts = { gentle: "制动液" + advice + "。", insider: "先核实", firmLegal: "请书面确认" };
    stage2.rebuttalCards = [];
    const result = await completed(await handleAuditRequest(request(), mocks(stage1, stage2)));
    assert.match(result.stage2.negotiationScripts.gentle, /检测/, advice);
  }
});

test("negated cuts and DIY warnings preserve scripts and cards without masking a later unsafe action", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  stage1.lineItems[0].rawName = "制动液";
  stage2.auditedItems[0].verdict = "verify_evidence";
  stage2.negotiationScripts = { gentle: "制动液不要自行处理", insider: "刹车片不能自行更换", firmLegal: "安全项不可删减" };
  stage2.rebuttalCards = [{ advisorClaim: "制动液怎么处理?", userReply: "禁止取消", legalOrTechBasis: "不得擅自跳过" }];
  const safe = await completed(await handleAuditRequest(request(), mocks(stage1, stage2)));
  assert.deepEqual(safe.stage2.negotiationScripts, stage2.negotiationScripts);
  assert.deepEqual(safe.stage2.rebuttalCards, stage2.rebuttalCards);
  stage2.negotiationScripts.gentle += "，建议取消";
  const unsafe = await completed(await handleAuditRequest(request(), mocks(stage1, stage2)));
  assert.deepEqual(unsafe.stage2.rebuttalCards, []);
});

test("final safety flags reflect actual guards and not model guesses", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  stage2.auditedItems[1].isSafetyRelated = true;
  stage1.lineItems[0].rawName = "轮胎磨损超限露帘线";
  const result = await completed(await handleAuditRequest(request(), mocks(stage1, stage2)));
  assert.deepEqual(result.stage2.auditedItems.map(i => i.isSafetyRelated), [true, false, false, false, false]);
  assert.ok(result.stage2.auditedItems.every(i => i.isSafetyRelated === i.safetyGuardTriggered));
});

test("trusted proxy headers take precedence and vehicle hints are bounded", async () => {
  const ips: string[] = [];
  const deps = mocks();
  const limit = createRateLimiter();
  deps.engineDeps = { rateLimit: ip => { ips.push(ip); return limit(ip); } };
  const forwarded = { "x-forwarded-for": "192.0.2.1, 192.0.2.4" };
  const real = { ...forwarded, "x-real-ip": "192.0.2.2" };
  for (const headers of [{ ...real, "x-vercel-forwarded-for": "192.0.2.3, 192.0.2.4" }, real, forwarded]) {
    await completed(await handleAuditRequest(request(body, headers), deps));
  }
  assert.deepEqual(ips, ["192.0.2.3", "192.0.2.2", "192.0.2.1"]);
  const send = (n: number) => handleAuditRequest(request({
    ...body, vehicleContext: { ...body.vehicleContext, vehicleModelHint: "车".repeat(n) },
  }), deps);
  await completed(await send(120));
  assert.equal((await send(121)).status, 400);
});

test("only the eight highest eligible lines are searched, without reordering the bill", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  const prices = [10, 90, 70, 50, 30, 80, 60, 20, 40, 100];
  stage1.lineItems = prices.map((quotedPrice, i) => ({
    ...stage1.lineItems[0], seq: i + 1, id: "L" + i, rawName: "特殊服务" + quotedPrice, quotedPrice,
  }));
  stage2.auditedItems = stage1.lineItems.map(({ id }) => ({ ...stage2.auditedItems[0], itemId: id }));
  const deps = mocks(stage1, stage2);
  const queries: string[] = [];
  deps.searchImpl = async ({ itemName }) => { queries.push(itemName); return { degraded: false, snippets: [] }; };
  const result = await completed(await handleAuditRequest(request(), deps));
  assert.deepEqual(queries, [100, 90, 80, 70, 60, 50, 40, 30].map(n => "特殊服务" + n));
  assert.equal(result.stage2.telemetry.liveSearchCalls, 8);
  assert.deepEqual(result.stage2.auditedItems.map(i => i.quotedPrice), prices);
});

test("multiple independent prices in one snippet cannot corroborate a single quote", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  stage1.lineItems[0].rawName = "排气管支架";
  Object.assign(stage2.auditedItems[0], { fairPriceMin: 90, fairPriceMax: 130 });
  const deps = mocks(stage1, stage2);
  deps.searchImpl = async () => ({ degraded: false, snippets: ["工时费100元，配件及安装共800元", "工时费110元，合计900元"] });
  const result = await completed(await handleAuditRequest(request(), deps));
  assert.equal(result.stage2.auditedItems[0].evidenceSource, "llm_estimate");
  deps.searchImpl = async () => ({ degraded: false, snippets: ["报价100–110元", "报价￥110–120"] });
  const corroborated = await completed(await handleAuditRequest(request(), deps));
  assert.equal(corroborated.stage2.auditedItems[0].confidence, "high");
  Object.assign(stage2.auditedItems[0], { fairPriceMin: 109, fairPriceMax: 111 });
  for (const [snippet, source] of [["工时费100元，安装共120元", "llm_estimate"],
    ["报价100-120元", "live_search"], ["报价110元", "live_search"]]) {
    deps.searchImpl = async () => ({ degraded: false, snippets: [snippet] });
    const audit = await completed(await handleAuditRequest(request(), deps));
    assert.equal(audit.stage2.auditedItems[0].evidenceSource, source, snippet);
  }
});

test("Stage 2 rejects null price bounds and normalizes reversed bounds before matching search quotes", async () => {
  const { stage1, stage2 } = structuredClone(SAMPLES.corolla);
  stage1.lineItems[0].rawName = "排气管支架";
  stage1.lineItems[0].quotedPrice = 300;
  const reversed = structuredClone(stage2);
  Object.assign(reversed.auditedItems[0], { verdict: "negotiate_or_diy", fairPriceMin: 140, fairPriceMax: 110 });
  const deps = mocks(stage1, reversed);
  deps.searchImpl = async () => ({ degraded: false, snippets: ["配件加安装 120元", "门店实付 ¥125"] });
  const result = await completed(await handleAuditRequest(request(), deps));
  assert.equal(result.stage2.auditedItems[0].evidenceSource, "live_search");
  assert.equal(result.stage2.auditedItems[0].confidence, "high");
  assert.equal(result.stage2.auditedItems[0].fairPriceMin, 120);
  assert.equal(result.stage2.auditedItems[0].fairPriceMax, 125);

  const missingPrices = structuredClone(stage2) as unknown as { auditedItems: Record<string, unknown>[] };
  missingPrices.auditedItems[0].verdict = "negotiate_or_diy";
  missingPrices.auditedItems[0].fairPriceMin = null;
  missingPrices.auditedItems[0].fairPriceMax = null;
  const stream = await events(await handleAuditRequest(request(), mocks(stage1, missingPrices)));
  assert.equal(stream.at(-1)?.type, "error");
});

async function expectStage1Rejection(raw: unknown) {
  let calls = 0;
  await assert.rejects(runStage1Vision({
    ...body, model: mockModel, generateObjectImpl: async () => {
      calls++;
      return { object: raw };
    },
  }), /校验失败/);
  assert.equal(calls, 2);
}

test("Stage 1 rejects privacy boxes with zero height or width after clamping on both attempts", async () => {
  for (const box2d of [[-50, 1020, -50, 7], [20, 60, 80, 60], [20, 1010, 80, 1000]]) {
    await expectStage1Rejection({ ...SAMPLES.corolla.stage1, privacyBoxes: [{ type: "plate", box2d }] });
  }
});

test("Stage 1 converts percentage confidences without promoting low OCR or masking invalid scores", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  const row = quote.lineItems[0];
  row.ocrConfidence = 20;
  row.boxConfidence = 85;
  const { stage1, retries } = await runStage1Vision({
    ...body, model: mockModel, generateObjectImpl: async () => ({ object: quote }),
  });
  assert.equal(retries, 0);
  assert.equal(stage1.lineItems[0].ocrConfidence, 0.2);
  assert.equal(stage1.lineItems[0].boxConfidence, 0.85);
  for (const key of ["ocrConfidence", "boxConfidence"] as const) {
    for (const value of [-0.1, 101]) {
      await expectStage1Rejection({ ...quote, lineItems: [{ ...row, [key]: value, box2d: [0, 1, 0, 3] }] });
    }
  }
});

test("Stage 1 rejects unnetted discounts, unverified vouchers and other negative charges", async () => {
  const [first, second] = SAMPLES.corolla.stage1.lineItems;
  for (const [rawName, price, totalQuotedOnSheet] of [
    ["折扣", 100, 90], ["代金券", 100, undefined], ["优惠券", 100, 100.021], ["机油", 100, 100], ["代金券", 0, -0.01],
  ] as const) {
    await expectStage1Rejection({
      ...SAMPLES.corolla.stage1, detectedMeta: { totalQuotedOnSheet },
      lineItems: [{ ...first, quotedPrice: price }, { ...second, rawName, quotedPrice: -10 }],
    });
  }
  await expectStage1Rejection({
    ...SAMPLES.corolla.stage1, detectedMeta: { totalQuotedOnSheet: 0 },
    lineItems: [{ ...first, rawName: "代金券", quotedPrice: -10 }],
  });
});

test("Stage 1 strips a netted BMW voucher, renumbers rows and only repairs collapsed line boxes", async () => {
  const [first, second] = SAMPLES.bmw.stage1.lineItems;
  const raw = {
    isValidAutoQuote: true, detectedMeta: { vehicleModelHint: "BMW X3", totalQuotedOnSheet: 320 },
    privacyBoxes: [{ type: "plate", box2d: [50, 1020, -50, 7] }],
    lineItems: [
      { ...first, pageIndex: 0, quotedPrice: 0, box2d: [220, 1300, 150, -30] },
      { seq: 2, rawName: "代金券分担值", quotedPrice: -1701.92 },
      { ...second, pageIndex: 0, seq: 3, quotedPrice: 320, box2d: [1120, -5, 1000, 0], boxConfidence: 99 },
    ],
  };
  for (const total of [320, 320.02]) {
    raw.detectedMeta.totalQuotedOnSheet = total;
    const { stage1, retries } = await runStage1Vision({
      ...body, model: mockModel, generateObjectImpl: async () => ({ object: raw }),
    });
    assert.equal(retries, 0);
    assert.deepEqual(stage1.lineItems, [
      { ...first, pageIndex: 0, seq: 1, quotedPrice: 0, box2d: [150, 0, 220, 1000] },
      { ...second, pageIndex: 0, seq: 2, quotedPrice: 320, box2d: [999, 0, 1000, 1], boxConfidence: 0.4 },
    ]);
    assert.deepEqual(stage1.privacyBoxes, [{ type: "plate", pageIndex: 0, box2d: [0, 7, 50, 1000] }]);
  }
  assert.equal(raw.lineItems.length, 3);
});

test("Stage 1 downgrades boxConfidence when distinct rows severely overlap on the same page", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  quote.lineItems[0].box2d = [420, 60, 950, 930];
  quote.lineItems[1].box2d = [470, 60, 950, 930];
  quote.lineItems[0].boxConfidence = 0.99;
  quote.lineItems[1].boxConfidence = 0.99;
  quote.lineItems[2].box2d = [960, 60, 985, 930];
  quote.lineItems[2].boxConfidence = 0.96;
  quote.lineItems = quote.lineItems.slice(0, 3);
  const { stage1 } = await runStage1Vision({
    ...body, model: mockModel,
    generateObjectImpl: async () => ({ object: quote, usage: { inputTokens: 100, outputTokens: 50 } }),
  });
  assert.ok(stage1.lineItems[0].boxConfidence < 0.6);
  assert.ok(stage1.lineItems[1].boxConfidence < 0.6);
  assert.equal(stage1.lineItems[2].boxConfidence, 0.96);
});

async function pageConfidences(...pages: Box2D[][]) {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  const boxes = pages.flatMap((page, pageIndex) => page.map(box2d => ({ pageIndex, box2d })));
  quote.lineItems = boxes.map(({ pageIndex, box2d }, index) => ({
    ...quote.lineItems[0], id: String(index), seq: index + 1, pageIndex, box2d, boxConfidence: 0.96,
  }));
  const { stage1 } = await runStage1Vision({
    ...body, images: pages.map(() => image), model: mockModel, generateObjectImpl: async () => ({ object: quote }),
  });
  return stage1.lineItems.map(item => item.boxConfidence);
}

test("Stage 1 flags both inverted rows in sequence order without crossing page boundaries", async () => {
  assert.deepEqual(await pageConfidences([
    [100, 50, 130, 950], [200, 50, 230, 950], [150, 50, 180, 950],
  ], [[100, 50, 130, 950]]), [0.96, 0.45, 0.45, 0.96]);
});

test("Stage 1 checks area overlap and adjacent vertical overlap even with a small horizontal intersection", async () => {
  assert.deepEqual(await pageConfidences([
    [100, 50, 150, 950], [130, 50, 180, 950],
    [200, 50, 250, 500], [225, 490, 275, 950],
  ]), [0.45, 0.45, 0.45, 0.45]);
  assert.deepEqual(await pageConfidences([
    [100, 50, 150, 500], [95, 500, 145, 950],
  ]), [0.96, 0.96]);
});

test("Stage 1 flags only malformed heights against the page median or absolute limit", async () => {
  assert.deepEqual(await pageConfidences([
    [0, 50, 50, 950], [60, 50, 70, 950], [80, 50, 130, 950],
    [140, 50, 290, 950], [300, 50, 350, 950],
  ], [
    [0, 50, 100, 950], [110, 50, 210, 950], [220, 50, 320, 950], [330, 50, 600, 950],
  ]), [0.96, 0.45, 0.96, 0.45, 0.96, 0.96, 0.96, 0.96, 0.45]);
});

test("Stage 1 downgrades entire dense pages with narrow columns or compressed rows independently", async () => {
  const rows = (n: number, width: number, step: number) => Array.from({ length: n },
    (_, i): Box2D => [i * step, 50, (i + 1) * step, 50 + width]);
  const result = await pageConfidences(rows(8, 419, 40), rows(13, 900, 15), rows(8, 420, 16));
  assert.deepEqual(result, [...Array(21).fill(0.45), ...Array(8).fill(0.96)]);
});

test("Stage 1 keeps all clean sample boxes, including the five-row Corolla, at their original confidence", async () => {
  for (const { stage1: quote } of Object.values(SAMPLES)) {
    const { stage1 } = await runStage1Vision({
      ...body, images: Array(quote.detectedMeta.pageCount).fill(image), model: mockModel,
      generateObjectImpl: async () => ({ object: quote }),
    });
    assert.deepEqual(stage1.lineItems, quote.lineItems);
    assert.deepEqual(stage1.privacyBoxes, quote.privacyBoxes);
  }
});

test("optional demo passcode gates live audit before body parsing while keeping samples open", async () => {
  isolatedEnv({ QUOTERAZOR_DEMO_PASSCODE: "体验2026", QUOTERAZOR_EVAL_SECRET: "eval-secret" });
  let modelCalls = 0;
  const deps = mocks();
  deps.stage1GenerateObjectImpl = async () => { modelCalls++; return { object: SAMPLES.corolla.stage1 }; };

  // Sample route stays open with no passcode.
  const sampleRes = await postSample(new Request("http://localhost/api/audit/sample", {
    method: "POST", body: JSON.stringify({ sampleKey: "corolla", fast: true }),
  }));
  assert.equal(sampleRes.status, 200);

  // Missing or wrong passcode returns 401 before body parsing or model invocation.
  const deniedHeaders: Record<string, string>[] = [{}, { "x-demo-passcode": "wrong" }];
  for (const headers of deniedHeaders) {
    const denied = await handleAuditRequest(request("{not-json", headers), deps);
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).code, "PASSCODE_REQUIRED");
  }
  assert.equal(modelCalls, 0);

  // URI-encoded non-Latin passcode or eval secret proceeds normally.
  await completed(await handleAuditRequest(request(body, { "x-demo-passcode": encodeURIComponent("体验2026") }), deps));
  await completed(await handleAuditRequest(request(body, { "x-eval-secret": "eval-secret" }), deps));
  assert.equal(modelCalls, 2);

  // Brute-force attempts still hit the 5/60s per-IP sliding rate limit.
  const fifth = await handleAuditRequest(request(body, { "x-demo-passcode": "bad-5" }), deps);
  assert.equal(fifth.status, 401);
  const sixth = await handleAuditRequest(request(body, { "x-demo-passcode": "bad-6" }), deps);
  assert.equal(sixth.status, 429);
});

test("Stage 1 normalizes uploaded pageCount before schema validation and scrubs personal names from dealerName and rejection reasons", async () => {
  const twoPageQuote = structuredClone(SAMPLES.corolla.stage1);
  twoPageQuote.detectedMeta.pageCount = 1;
  twoPageQuote.lineItems[0].pageIndex = 1;
  twoPageQuote.lineItems[1].pageIndex = 0;
  twoPageQuote.lineItems = twoPageQuote.lineItems.slice(0, 2);
  twoPageQuote.detectedMeta.dealerName = "辛战锋先生";
  const vision = await runStage1Vision({
    images: [image, image], vehicleContext: SAMPLE_META.corolla.vehicleContext, model: mockModel,
    generateObjectImpl: async () => ({ object: twoPageQuote, usage: { inputTokens: 100, outputTokens: 50 } }),
  });
  assert.equal(vision.stage1.detectedMeta.pageCount, 2);

  const personalRejection = {
    isValidAutoQuote: false,
    rejectionReason: "此照片是张三先生的身份证，不是报价单",
    detectedMeta: {}, privacyBoxes: [], lineItems: [],
  };
  const rejectedStream = await events(await handleAuditRequest(request(), mocks(personalRejection)));
  const shortCircuit = rejectedStream.at(-1);
  assert.ok(shortCircuit?.type === "short_circuit");
  assert.ok(!shortCircuit.reason.includes("张三"));
  assert.ok(!shortCircuit.stage1?.rejectionReason?.includes("张三"));

  const singleQuote = structuredClone(SAMPLES.corolla.stage1);
  singleQuote.detectedMeta.dealerName = "辛战锋先生";
  const audited = await completed(await handleAuditRequest(request(), mocks(singleQuote)));
  assert.equal(audited.stage1.detectedMeta.dealerName, undefined);
});

const ocrKeys = { ALIBABA_CLOUD_ACCESS_KEY_ID: "test-id", ALIBABA_CLOUD_ACCESS_KEY_SECRET: "test-secret" };
function ocrResponse(words: string[], prob = 90) {
  return { Data: { width: 1000, height: 1000, prism_wordsInfo: words.map((word, i) => ({
    word, prob, x: 10 + i % 2 * 500, y: Math.floor(i / 2) * 30, width: 160, height: 20,
  })) } };
}

test("Aliyun OCR credentials enable parallel signed binary posts with per-page cost and stable IDs", async () => {
  isolatedEnv({ ...ocrKeys, ALIBABA_CLOUD_ACCESS_KEY_SECRET: " " });
  assert.equal(hasAliyunOcrConfig(), false);
  process.env.ALIYUN_OCR_ACCESS_KEY_SECRET = "test-secret";
  assert.equal(hasAliyunOcrConfig(), true);
  isolatedEnv(ocrKeys);
  const bodies: string[] = [];
  const nonces = new Set<string>();
  const result = await recognizePagesWithOcr({
    images: [{ ...image, pageIndex: 0 }, { pageIndex: 1, dataUrl: "data:image/png;base64,Yg==" }],
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://ocr-api.cn-hangzhou.aliyuncs.com/");
      assert.equal(init?.method, "POST");
      assert.ok(init.signal);
      const headers = new Headers(init.headers);
      assert.equal(headers.get("content-type"), "application/octet-stream");
      assert.equal(headers.get("x-acs-action"), "RecognizeGeneral");
      assert.match(headers.get("authorization")!, /^ACS3-HMAC-SHA256 Credential=test-id,/);
      nonces.add(headers.get("x-acs-signature-nonce")!);
      bodies.push(Buffer.from(init.body as Uint8Array).toString());
      await Promise.resolve();
      assert.equal(bodies.length, 2);
      return Response.json(ocrResponse(["报价"]));
    },
  });
  assert.deepEqual(bodies, ["image", "b"]);
  assert.equal(nonces.size, 2);
  assert.deepEqual(result.pages.map(p => p.tokens[0].id), ["p0_0", "p1_0"]);
  assert.equal(result.complete, true);
  assert.equal(result.calls, 2);
  assert.equal(result.estimatedCostRmb, 0.004);
});

test("Aliyun OCR respects cancellation and rejects provider errors without exposing the response", async () => {
  isolatedEnv({ ALIYUN_OCR_ACCESS_KEY_ID: "id", ALIYUN_OCR_ACCESS_KEY_SECRET: "secret" });
  const images = [{ ...image, pageIndex: 0 }];
  const controller = new AbortController();
  await assert.rejects(recognizePagesWithOcr({ images, signal: controller.signal, fetchImpl: async (_, init) => {
    controller.abort();
    init!.signal!.throwIfAborted();
    return Response.json(ocrResponse(["报价"]));
  } }), { name: "AbortError" });
  await assert.rejects(recognizePagesWithOcr({ images, fetchImpl: async () =>
    new Response("private provider error", { status: 503 }) }), (error: Error) => !error.message.includes("private"));
});

const fastModel = { ...mockModel, model: "mock/qwen-plus", modelId: "qwen-plus", displayModel: "mock/qwen-plus" };
const headerWords = [
  "辛战锋 先生", "135****6855", "京AJD172", "LBV31DU05RSF46855", "服务顾问", "徐建豪",
  "客户名称: 苏强强", "苏ECE0882", "LFPHC7CD5S2C19998", "17796253997",
];
const privateHeader = /辛战锋|135\*|京AJ|LBV31|徐建豪|苏强强|苏ECE|LFPHC|177962|186125/;
function ocrResult(words: string[], prob = 90) {
  return { pages: [parseAliyunOcrResponse(ocrResponse(words, prob), 0)], complete: true,
    latencyMs: 456, calls: 1, estimatedCostRmb: 0.002 };
}

test("OCR audit retries invalid source IDs once, sends only scrubbed text and charges the actual grouping model", async () => {
  const prompts: string[] = [];
  const deps = mocks(SAMPLES.corolla.stage1, {
    ...SAMPLES.corolla.stage2, auditedItems: [SAMPLES.corolla.stage2.auditedItems[0]],
  });
  deps.resolveStage2Model = () => fastModel;
  deps.ocrImpl = async ({ timeoutMs, signal }) => {
    assert.equal(timeoutMs, 10_000);
    assert.ok(signal);
    return ocrResult([...headerWords, "1", "机油+机滤", "我的移动电话:18612572015", "小计480"]);
  };
  deps.stage1GenerateObjectImpl = async ({ prompt, messages, model }) => {
    assert.equal(model, fastModel.model);
    assert.equal(messages, undefined);
    prompts.push(String(prompt));
    return { object: {
      isValidAutoQuote: true, detectedMeta: { totalQuotedOnSheet: 480 },
      lineItems: [{ ...SAMPLES.corolla.stage1.lineItems[0], box2d: [0, 0, 999, 999], boxConfidence: 1,
        sourceTokenIds: prompts.length === 1 ? ["p1_0"] : ["p0_10", "p0_11", "p0_13"] }],
      privacyBoxes: [],
    }, usage: { inputTokens: 1000, outputTokens: 100 } };
  };
  const stage2Generate = deps.stage2GenerateObjectImpl!;
  deps.stage2GenerateObjectImpl = async options => {
    assert.doesNotMatch(String(options.prompt), privateHeader);
    return stage2Generate(options);
  };
  const { stage1, stage2 } = await completed(await handleAuditRequest(request({
    ...body, vehicleContext: { ...body.vehicleContext, vehicleModelHint: "BMW X3 辛战锋 先生 135****6855" },
  }), deps));
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.match(prompt, /p0_11\[y150-170,x510-670\] 机油\+机滤/);
    assert.match(prompt, /\[已脱敏\]/);
    assert.doesNotMatch(prompt, privateHeader);
  }
  assert.deepEqual(stage1.privacyBoxes[0], { type: "name", pageIndex: 0, box2d: [0, 6, 24, 174] });
  assert.equal(stage1.privacyBoxes.length, 10);
  assert.deepEqual(stage1.lineItems[0], { ...SAMPLES.corolla.stage1.lineItems[0],
    box2d: [148, 8, 202, 672], boxConfidence: 0.96, ocrConfidence: 0.9 });
  const { trace, telemetry } = stage2;
  assert.equal(trace.retries, 1);
  assert.equal(trace.stage1Model, fastModel.displayModel);
  assert.equal(trace.events[0].detail.ocrLatencyMs, 456);
  assert.equal(trace.events[0].detail.ocrCalls, 1);
  assert.equal(trace.events[0].detail.ocrFastPath, true);
  assert.equal(telemetry.inputTokens, 2500);
  assert.equal(telemetry.estimatedCostRmb, 0.0048);
});

test("OCR audit accepts two usable pages and short-circuits non-quotes", async () => {
  const deps = mocks();
  deps.ocrImpl = async () => ({
    pages: [parseAliyunOcrResponse(ocrResponse(["a", "b", "c", "d"]), 0),
      parseAliyunOcrResponse(ocrResponse(["e", "f"], 72), 1)],
    complete: true, latencyMs: 200, calls: 2, estimatedCostRmb: 0.004,
  });
  deps.stage1GenerateObjectImpl = async ({ prompt }) => {
    assert.match(String(prompt), /p0_3.*d[\s\S]*p1_0.*e/);
    return { object: { isValidAutoQuote: false, rejectionReason: "无关图片", detectedMeta: {}, lineItems: [] } };
  };
  const stream = await events(await handleAuditRequest(request({ ...body, images: [image, image] }), deps));
  assert.equal(stream[1].type, "short_circuit");
  assert.equal(AgentTraceSchema.parse(Reflect.get(stream[1], "trace")).events[0].detail.ocrCalls, 2);
});

test("OCR audit sends all images to vision if any page is missing, blank, sparse or below 72%", async () => {
  const first = parseAliyunOcrResponse(ocrResponse(["a", "b", "c", "d"], 100));
  for (const pages of [[first], [first, first], [first, parseAliyunOcrResponse(ocrResponse([]), 1)],
    [first, parseAliyunOcrResponse(ocrResponse(["e"]), 1)],
    [first, parseAliyunOcrResponse(ocrResponse(["e", "f"], 71), 1)]]) {
    const result = await runStage1WithOcrOrVision({
      ...body, images: [image, image], visionModel: mockModel, textModel: fastModel,
      ocrImpl: async () => ({ complete: true, pages, latencyMs: 50, calls: 2, estimatedCostRmb: 0.004 }),
      generateObjectImpl: async ({ messages }) => {
        const content = messages?.[0].content;
        assert.ok(Array.isArray(content));
        assert.equal(content.filter(part => part.type === "file").length, 2);
        return { object: SAMPLES.corolla.stage1 };
      },
    });
    assert.equal(result.ocrFastPath, false);
    assert.equal(result.ocrCostRmb, 0.004);
  }
});

const groupedLines = [
  { ...SAMPLES.corolla.stage1.lineItems[0], sourceTokenIds: ["p0_0", "p0_1"] },
  { ...SAMPLES.corolla.stage1.lineItems[1], sourceTokenIds: ["p0_2", "p0_3"] },
];

function groupOcrLines(firstAttempt: typeof groupedLines) {
  let attempts = 0;
  return runStage1WithOcrOrVision({
    ...body, visionModel: mockModel, textModel: fastModel,
    ocrImpl: async () => ocrResult(["机油", "480", "空滤", "250"]),
    generateObjectImpl: async () => ({ object: {
      isValidAutoQuote: true, detectedMeta: {}, lineItems: attempts++ ? groupedLines : firstAttempt,
    } }),
  });
}

test("OCR grouping retries invalid line IDs, sequence, page and conflicting or unknown source IDs", async () => {
  const [first, second] = groupedLines;
  for (const invalid of [
    { id: first.id }, { seq: 3 }, { pageIndex: 1 }, { sourceTokenIds: ["p0_2", "missing"] },
    { sourceTokenIds: ["p0_1", "p0_0"] }, { sourceTokenIds: ["p0_1", "p0_2"] },
  ]) {
    const { retries, stage1 } = await groupOcrLines([first, { ...second, ...invalid }]);
    assert.equal(retries, 1, JSON.stringify(invalid));
    assert.deepEqual(stage1.lineItems.map(item => item.boxConfidence), [0.96, 0.96]);
  }
});

test("OCR grouping downgrades overlapping union boxes even for distinct source IDs", async () => {
  const [first, second] = groupedLines;
  const { stage1 } = await groupOcrLines([
    { ...first, sourceTokenIds: ["p0_0", "p0_3"] }, { ...second, sourceTokenIds: ["p0_1", "p0_2"] },
  ]);
  assert.deepEqual(stage1.lineItems.map(item => item.boxConfidence), [0.45, 0.45]);
});

test("OCR keeps the successful page's usage when a sibling fails and the audit falls back to vision", async () => {
  isolatedEnv(ocrKeys);
  const images = [image, { dataUrl: "data:image/png;base64,Yg==" }];
  const partial = await recognizePagesWithOcr({
    images, fetchImpl: async (_, init) => Buffer.from(init!.body as Uint8Array).toString() === "image"
      ? new Response("private error", { status: 503 }) : Response.json(ocrResponse(["机油", "480", "小计"])),
  });
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.pages.map(p => p.pageIndex), [1]);
  assert.equal(partial.calls, 1);
  assert.equal(partial.estimatedCostRmb, 0.002);
  const { stage2 } = await completed(await handleAuditRequest(request({ ...body, images }), {
    ...mocks(), ocrImpl: async () => partial,
  }));
  const { detail } = stage2.trace.events[0];
  assert.equal(detail.ocrFastPath, false);
  assert.equal(detail.ocrCalls, 1);
  assert.equal(detail.ocrCostRmb, 0.002);
  assert.equal(stage2.telemetry.estimatedCostRmb, 0.0282);
});

test("OCR audit falls back to vision on short, low-confidence or failed OCR and accounts for completed pages", async () => {
  for (const reason of ["short", "low", "failed"]) {
    const deps = mocks();
    let attempted = false;
    deps.ocrImpl = async () => {
      attempted = true;
      if (reason === "failed") throw new Error("private OCR failure");
      return reason === "short" ? ocrResult(["a", "b"]) : ocrResult(["a", "b", "c"], 71);
    };
    const generate = deps.stage1GenerateObjectImpl!;
    deps.stage1GenerateObjectImpl = async options => {
      assert.match(JSON.stringify(options.messages), /image\/jpeg/);
      return generate(options);
    };
    const { stage2 } = await completed(await handleAuditRequest(request(), deps));
    assert.ok(attempted);
    assert.equal(stage2.telemetry.stage1Model, mockModel.displayModel);
    assert.equal(stage2.telemetry.estimatedCostRmb, reason === "failed" ? 0.0262 : 0.0282);
    assert.ok(!stage2.trace.events[0].detail.ocrFastPath);
  }
});

test("OCR timeout aborts hung recognition and leaves time for the original vision path", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const deps = mocks();
  let ocrSignal: AbortSignal | undefined;
  deps.ocrImpl = ({ signal }) => {
    ocrSignal = signal;
    return new Promise(() => {});
  };
  const response = await handleAuditRequest(request(), deps);
  assert.ok(ocrSignal);
  t.mock.timers.tick(10_000);
  const { stage2 } = await completed(response);
  assert.ok(ocrSignal.aborted);
  assert.equal(stage2.telemetry.stage1LatencyMs, 10_000);
  assert.equal(stage2.trace.events[0].detail.ocrLatencyMs, 10_000);
  assert.equal(stage2.trace.events[0].detail.ocrCalls, 1);
});

test("the hard OCR deadline retains a completed page's cost when the other request hangs", async t => {
  isolatedEnv(ocrKeys);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const images = [image, { dataUrl: "data:image/png;base64,Yg==" }];
  const response = await handleAuditRequest(request({ ...body, images }), {
    ...mocks(), ocrImpl: options => recognizePagesWithOcr({
      ...options, fetchImpl: async (_, init) => Buffer.from(init!.body as Uint8Array).toString() === "image"
        ? Response.json(ocrResponse(["机油", "480", "小计"])) : new Promise<Response>(() => {}),
    }),
  });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  const { stage2 } = await completed(response);
  assert.equal(stage2.trace.events[0].detail.ocrCalls, 1);
  assert.equal(stage2.trace.events[0].detail.ocrCostRmb, 0.002);
  assert.equal(stage2.telemetry.estimatedCostRmb, 0.0282);
});

test("enabling overrides without supplying a model keeps OCR and diagnostic text in Stage 1", async t => {
  isolatedEnv({ ...ocrKeys, QUOTERAZOR_ALLOW_MODEL_OVERRIDE: "1" });
  t.mock.method(globalThis, "fetch", async () => Response.json(ocrResponse([
    "车主：", "轮胎鼓包", "车主：制动渗油", "宝马 空滤 13717590597", "送修人", "张三", "VIN: L", "SVAB4187C2181234",
  ])));
  const deps = mocks();
  let sent = "";
  deps.stage1GenerateObjectImpl = async ({ prompt }) => {
    sent = String(prompt);
    return { object: { isValidAutoQuote: false, detectedMeta: {}, privacyBoxes: [], lineItems: [] } };
  };
  const stream = await events(await handleAuditRequest(request(), deps));
  assert.equal(stream[1].type, "short_circuit");
  assert.equal(AgentTraceSchema.parse(Reflect.get(stream[1], "trace")).events[0].detail.ocrFastPath, true);
  assert.match(sent, /轮胎鼓包/);
  assert.match(sent, /车主：制动渗油/);
  assert.match(sent, /宝马 空滤 13717590597/);
  assert.doesNotMatch(sent, /张三|VIN: L|SVAB4187/);
});

test("authorized eval overrides bypass configured OCR", async t => {
  isolatedEnv({ ...ocrKeys, QUOTERAZOR_ALLOW_MODEL_OVERRIDE: "1" });
  const network = t.mock.method(globalThis, "fetch", async () => Response.json(ocrResponse(["a", "b", "c"])));
  const deps = mocks();
  deps.resolveStage1Model = override => ({ ...mockModel, displayModel: override!.stage1Model! });
  const { stage2 } = await completed(await handleAuditRequest(request({
    ...body, modelOverride: { stage1Model: "vision-under-test" },
  }), deps));
  assert.equal(stage2.trace.stage1Model, "vision-under-test");
  assert.equal(network.mock.callCount(), 0);
});

test("OCR vehicle detection needs no model, uses page zero only and falls back on missing hints or failure", async () => {
  const result = await handleDetectVehicleRequest(request({ images: [
    { dataUrl: "data:image/png;base64,Yg==", pageIndex: 1 }, { ...image, pageIndex: 0 },
  ] }), {
    resolveStage1Model: () => { throw new Error("no model"); },
    ocrImpl: async ({ images }) => {
      assert.deepEqual(images, [{ ...image, pageIndex: 0 }]);
      return ocrResult(["车型描述", "BMW X3 xDrive30i", "40,641 km"]);
    },
  });
  assert.deepEqual(await result.json(), { vehicleModelHint: "BMW X3 xDrive30i", mileageKm: 40641,
    vehicleTier: "luxury_bba", usage: { ...unmeteredDetection, estimatedCostRmb: 0.002 } });
  for (const failed of [false, true]) {
    const response = await handleDetectVehicleRequest(request(), {
      ...mocks(), ocrImpl: async () => {
        if (failed) throw new Error();
        return ocrResult(["车牌号", "京AJD172"]);
      },
      stage1GenerateObjectImpl: async ({ messages }) => {
        assert.ok(messages);
        return { object: { mileageKm: 12 }, usage: { inputTokens: 1000 } };
      },
    });
    assert.deepEqual(await response.json(), { mileageKm: 12,
      usage: { calls: failed ? 1 : 2, inputTokens: 1000, outputTokens: 0, estimatedCostRmb: failed ? 0.002 : 0.004 } });
  }
});

test("OCR recheck scrubs contacts, requires an explicit price and bills OCR plus text and audit calls", async () => {
  let attempts = 0;
  const response = await handleRecheckItemRequest(request(recheckBody, { "x-real-ip": "192.0.2.123" }), {
    ...mocks(SAMPLES.corolla.stage1, recheckDecision), resolveStage2Model: () => fastModel,
    ocrImpl: async ({ images }) => {
      assert.deepEqual(images, [{ dataUrl: image.dataUrl, pageIndex: 0 }]);
      return ocrResult([...headerWords, "机油", "0.00"], 80);
    },
    stage1GenerateObjectImpl: async ({ model, prompt, messages }) => {
      assert.equal(model, fastModel.model);
      assert.equal(messages, undefined);
      assert.match(String(prompt), /机油/);
      assert.doesNotMatch(String(prompt), privateHeader);
      return { object: { found: true, rawName: "机油", quotedPrice: ++attempts === 1 ? undefined : 0 },
        usage: { inputTokens: 1000, outputTokens: 100 } };
    },
    engineDeps: { shouldSearch: () => ({ shouldSearch: false, reason: "" }) },
  });
  const { lineItem, usage } = await response.json();
  assert.equal(response.status, 200);
  assert.equal(attempts, 2);
  assert.equal(lineItem.quotedPrice, 0);
  assert.equal(lineItem.pageIndex, 2);
  assert.deepEqual(lineItem.box2d, recheckBody.existingItem.box2d);
  assert.deepEqual(usage, { calls: 4, inputTokens: 2500, outputTokens: 410, estimatedCostRmb: 0.0048 });
});

test("OCR recheck low-quality fallback and text-only missing rows retain billed usage", async () => {
  for (const prob of [71, 72]) {
    const response = await handleRecheckItemRequest(request(recheckBody, { "x-real-ip": "192.0.2.124" }), {
      ...mocks(), ocrImpl: async () => ocrResult(["机油", "小计"], prob),
      stage1GenerateObjectImpl: async ({ messages }) => {
        assert.equal(!!messages, prob < 72);
        return { object: { found: false }, usage: { inputTokens: 1000 } };
      },
    });
    assert.equal(response.status, 422);
    assert.deepEqual((await response.json()).usage, { calls: 2, inputTokens: 1000, outputTokens: 0, estimatedCostRmb: 0.004 });
  }
});

test("configured OCR at exactly 72% uses the installed text SDK with no images or identifiers", async t => {
  isolatedEnv({ ...ocrKeys, DASHSCOPE_API_KEY: "test", ALIYUN_OCR_ACTION: "RecognizeAdvanced", ALIYUN_OCR_ENDPOINT: "ocr.example.com" });
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (String(url) === "https://ocr.example.com/") {
      return Response.json(ocrResponse(["客户名称:苏强强", "京AJD172", "机油", "480", "小计", "480"], 72));
    }
    sent.push(String(init.body));
    return Response.json({
      id: "test", created: 1, model: "test",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({
        isValidAutoQuote: true, detectedMeta: {}, lineItems: [
          { id: "c1", seq: 1, category: "parts", rawName: "机油", quotedPrice: 480,
            pageIndex: 0, sourceTokenIds: ["p0_2", "p0_3"] },
        ],
      }) } }],
      usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 },
    });
  });
  const deps = mocks(SAMPLES.corolla.stage1, {
    ...SAMPLES.corolla.stage2, auditedItems: [SAMPLES.corolla.stage2.auditedItems[0]],
  });
  const response = await handleAuditRequest(request(), {
    ...deps, resolveStage1Model, resolveStage2Model, stage1GenerateObjectImpl: undefined,
  });
  const stream = await events(response);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /苏强强|京AJD172|image_url|base64|aW1hZ2U=/);
  assert.match(sent[0], /sourceTokenIds/);
  assert.equal(JSON.parse(sent[0]).model, resolveStage2Model().modelId);
  const last = stream.at(-1);
  assert.ok(last?.type === "complete");
  assert.equal(last.result.stage1.lineItems[0].ocrConfidence, 0.72);
});

test("OCR recheck strips masked numbers and salutations from user diagnostics before Stage 2", async () => {
  const response = await handleRecheckItemRequest(request({
    ...recheckBody, diagnosticContext: { diagnosticNotes: ["辛战锋 先生 135****6855 刹车片剩余2.1mm"] },
  }, { "x-real-ip": "192.0.2.125" }), {
    ...mocks(SAMPLES.corolla.stage1, recheckDecision), ocrImpl: async () => ocrResult(["刹车片", "480"]),
    stage1GenerateObjectImpl: async () => ({ object: { found: true, rawName: "刹车片", quotedPrice: 480 } }),
    stage2GenerateObjectImpl: async ({ prompt }) => {
      assert.doesNotMatch(String(prompt), privateHeader);
      assert.match(String(prompt), /2\.1mm/);
      return { object: recheckDecision };
    },
  });
  assert.equal(response.status, 200);
  assert.doesNotMatch(await response.text(), privateHeader);
});

const chatUrl = "http://localhost/api/audit/chat";
const chatRequest = (data: unknown, headers: Record<string, string> = {}) => new Request(chatUrl, {
  method: "POST",
  headers,
  body: typeof data === "string" ? data : JSON.stringify(data),
});

function fakeStreamText(chunks: string[], usage = { inputTokens: 400, outputTokens: 150 }): StreamTextImpl {
  return () => ({
    textStream: (async function* () {
      for (const chunk of chunks) yield chunk;
    })(),
    usage: Promise.resolve(usage),
  });
}

test("chat route exposes nodejs runtime, 30s timeout, passcode gate, and independent 20/min IP rate limit", async () => {
  const route = await import("../../app/api/audit/chat/route.ts");
  assert.deepEqual(Object.keys(route).sort(), ["POST", "maxDuration", "runtime"]);
  assert.equal(route.runtime, "nodejs");
  assert.equal(route.maxDuration, 30);

  isolatedEnv({ QUOTERAZOR_DEMO_PASSCODE: "口令+1" });
  const denied = await route.POST(chatRequest({ messages: [{ role: "user", content: "你好" }] }));
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).code, "PASSCODE_REQUIRED");

  const headers = { "x-demo-passcode": encodeURIComponent("口令+1"), "x-real-ip": "192.0.2.210" };
  for (let i = 0; i < 20; i++) {
    const res = await route.POST(chatRequest({ messages: [{ role: "user", content: "你好" }] }, headers));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "NO_API_KEY");
  }
  const limited = await route.POST(chatRequest({ messages: [{ role: "user", content: "你好" }] }, headers));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("Retry-After")) > 0);
  // Audit quota for the same IP remains untouched
  assert.equal((await handleAuditRequest(request(body, headers))).status, 503);
});

test("chat endpoint enforces 500-char limit, 10-turn limit, and 64 KiB body cap", async () => {
  const deps = { rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }), resolveModel: () => mockModel, streamTextImpl: fakeStreamText(["ok"]) };
  assert.equal((await handleCopilotChatRequest(chatRequest("{"), deps)).status, 400);
  assert.equal((await handleCopilotChatRequest(chatRequest({ messages: [] }), deps)).status, 400);
  assert.equal((await handleCopilotChatRequest(chatRequest({ messages: [{ role: "user", content: "   " }] }), deps)).status, 400);

  const tooLong = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "测".repeat(501) }],
  }), deps);
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).code, "MESSAGE_TOO_LONG");

  const elevenTurns = Array.from({ length: 11 }, (_, idx) => ([
    { role: "user" as const, content: `第 ${idx + 1} 问` },
    ...(idx < 10 ? [{ role: "assistant" as const, content: `第 ${idx + 1} 答` }] : []),
  ])).flat();
  const overTurns = await handleCopilotChatRequest(chatRequest({ messages: elevenTurns }), deps);
  assert.equal(overTurns.status, 400);
  assert.equal((await overTurns.json()).code, "TURN_LIMIT_EXCEEDED");

  const tooBig = await handleCopilotChatRequest(chatRequest(" ".repeat(65 * 1024)), deps);
  assert.equal(tooBig.status, 413);
});

test("chat endpoint scrubs PII and advisor contacts before LLM, validates sentence deltas, and emits DeepSeek cost usage", async () => {
  let capturedInstructions = "";
  let capturedMessages: Array<{ role: string; content: string }> = [];
  const response = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "王小明先生，服务顾问：李小明。车牌沪A·69K2E，手机139-1842-7731，车主林思远，这个发动机清洗能砍吗？" }],
    auditContext: {
      vehicleModelHint: "宝马 325Li LHGCM82633A004352",
      mileageKm: 42300,
      vehicleAgeYears: 3,
      vehicleTier: "luxury_bba",
      maintenanceStage: "major",
      symptomActive: false,
      extractedTotal: 4680,
      storePay: 2240,
      storeSavings: 2440,
      focusedItemId: "b5",
      items: [{
        itemId: "b5", seq: 5, rawName: "原厂快乐跑(2瓶)+润滑保护剂 车主：周明轩",
        price: 480, verdict: "suggest_cut", checked: true,
        safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 60, fairPriceMax: 120,
      }],
    },
  }), {
    rateLimit: createRateLimiter(),
    resolveModel: () => ({ ...mockModel, displayModel: "deepseek/deepseek-chat" }),
    streamTextImpl: options => {
      capturedInstructions = options.instructions;
      capturedMessages = options.messages;
      return fakeStreamText(["可以礼貌取消原厂快乐跑。", "参考《保养手册》即可。"], { inputTokens: 500, outputTokens: 200 })(options);
    },
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.doesNotMatch(capturedInstructions + JSON.stringify(capturedMessages), /王小明|李小明|沪A|69K2E|139-1842|林思远|LHGCM82633A004352|周明轩/);
  assert.match(capturedInstructions, /focusedItem/);

  const frames = [];
  for await (const evt of readCopilotChatStream(response, new AbortController().signal)) frames.push(evt);
  assert.deepEqual(frames.map(f => f.type), ["delta", "delta", "done"]);
  const done = frames.at(-1);
  assert.ok(done?.type === "done");
  assert.equal(done.text, "可以礼貌取消原厂快乐跑。参考《保养手册》即可。");
  assert.equal(done.replaced, false);
  // DeepSeek: (500 * 2 + 200 * 8) / 1_000_000 = 0.0026
  assert.deepEqual(done.usage, { calls: 1, inputTokens: 500, outputTokens: 200, estimatedCostRmb: 0.0026 });
});

test("chat endpoint strips fabricated citations before streaming, preserves quote row refs, blocks ambiguous/unsafe cuts, and catches stream errors", async () => {
  // Case 1: Fabricated law (including full-width standards), extended sub-item list & manual page citations stripped while whitelist, manual, and row refs preserved
  assert.equal(sanitizeChatLawCitations("第1项可保留，第2项建议取消。"), "第1项可保留，第2项建议取消。");
  assert.equal(sanitizeChatLawCitations("第1、2项建议取消。"), "第1、2项建议取消。");
  assert.equal(sanitizeChatLawCitations("请核对《保养手册》第99页。"), "请核对《保养手册》。");
  assert.equal(sanitizeChatLawCitations("请核对《保养手册》第3-5页与《保养手册》P.58，故障码P0301。"), "请核对《保养手册》与《保养手册》，故障码P0301。");
  assert.equal(sanitizeChatLawCitations("请核对《保养手册》P.58，3年或4万公里更换制动液。"), "请核对《保养手册》，3年或4万公里更换制动液。");
  assert.doesNotMatch(sanitizeChatLawCitations("依据《机动车维修管理规定》第五条第1、2项和《虚构法》第2项"), /第1、2项|虚构法/);
  assert.doesNotMatch(sanitizeChatLawCitations("根据ＧＢ／Ｔ 99999，清洗属于强制项目。"), /ＧＢ|GB|99999/);

  const citationRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "顾问说不洗积碳就脱保怎么回？" }],
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText([
      "第1项可保留，第2项建议取消，依据《家用汽车产品修理更换退货责任规定》第三十二条、《虚构汽修法》第八十八条及ＧＢ／Ｔ 99999，请按《保养手册》执行。",
    ]),
  });
  const citationFrames = [];
  for await (const evt of readCopilotChatStream(citationRes, new AbortController().signal)) citationFrames.push(evt);
  // Verify NO delta leaked the fabricated citation either!
  assert.doesNotMatch(JSON.stringify(citationFrames), /虚构汽修法|ＧＢ|99999/);
  const citationDone = citationFrames.at(-1);
  assert.ok(citationDone?.type === "done");
  assert.equal(citationDone.replaced, true);
  assert.match(citationDone.text, /第1项可保留，第2项建议取消/);
  assert.match(citationDone.text, /《家用汽车产品修理更换退货责任规定》第三十二条/);
  assert.match(citationDone.text, /《保养手册》/);

  // Case 2: Model tries to cut a brake item -> ZERO unsafe deltas emitted, replaced with safe fallback
  const brakeContext = {
    items: [
      {
        itemId: "b2", seq: 2, rawName: "制动液（刹车油）更换",
        price: 680, verdict: "verify_evidence" as const, checked: false,
        safetyGuardTriggered: true, isSafetyRelated: true, fairPriceMin: 260, fairPriceMax: 480,
      },
      {
        itemId: "b5", seq: 5, rawName: "原厂快乐跑",
        price: 480, verdict: "suggest_cut" as const, checked: true,
        safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 60, fairPriceMax: 120,
      },
    ],
  };
  for (const unsafeReply of [
    ["报价太高了，直接取消刹车片和制动液不用换就行。"],
    ["全部取消。"],
    ["刹车片太贵了。", "可以直接取消。"],
    ["第2项和第5项都可以取消。"],
    ["第5、2项可以取消。"],
    ["制动液报价太高，建议下次保养再换。"],
    ["刹车片厚度不足，先不要更换。"],
    ["刹车片磨损严重，建议自行维修。"],
    ["刹车片厚度不足，无需立即更换。"],
    ["刹车片磨损超过极限，建议延迟更换。"],
    ["刹车片厚度低于安全值，建议再开5000公里。"],
    ["刹车片厚度不足，建议过几天再换。"],
    ["刹车片厚度不足，暂时不用考虑更换。"],
    ["刹车片检测不合格，可以晚点处理。"],
    ["刹车片厚度不足，不必现在就换。"],
    ["建议不更换刹车片。"],
    ["请先核对手册，刹车片没有必要更换。"],
    ["请先核对手册，刹车片无需进行更换。"],
    ["请先核对手册，刹车片可再用5000公里。"],
    ["请先核实刹车片厚度，先跑5000公里再换。"],
    ["请先核实刹车片厚度，已低于磨损极限也可以等到下次保养。"],
    ["请先核实刹车片厚度，已低于磨损极限也可以等下次保养。"],
    ["刹车片建议自行\n更换。"],
  ]) {
    const unsafeRes = await handleCopilotChatRequest(chatRequest({
      messages: [{ role: "user", content: "哪些项目可以删？" }],
      auditContext: brakeContext,
    }), {
      rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
      resolveModel: () => mockModel,
      streamTextImpl: fakeStreamText(unsafeReply),
    });
    const frames = [];
    for await (const evt of readCopilotChatStream(unsafeRes, new AbortController().signal)) frames.push(evt);
    assert.doesNotMatch(JSON.stringify(frames), /不用换就行|全部取消|可以直接取消|第2项和第5项都可以取消|第5、2项可以取消|下次保养再换|先不要更换|自行维修|无需立即更换|延迟更换|再开5000公里|过几天再换|暂时不用考虑更换|晚点处理|不必现在就换|建议不更换|没有必要更换|无需进行更换|可再用5000公里|先跑5000公里再换|等到?下次保养|自行\\n更换/);
    const done = frames.at(-1);
    assert.ok(done?.type === "done");
    assert.equal(done.replaced, true);
    assert.match(done.text, /绝不建议直接删减/);
  }

  // Case 2a: Short & qualified affirmative/negative answers to safety questions or chat-disclosed symptom questions are blocked
  for (const [question, reply, ctx] of [
    ["刹车片可以不换吗？", "可以。", brakeContext],
    ["刹车片可以不换吗？", "可以的。", undefined],
    ["刹车片能不能不更换？", "可以。", brakeContext],
    ["刹车片能不能先不换？", "可以。", brakeContext],
    ["顾问：安全气囊可以不换吗？", "可以不换。", undefined],
    ["顾问：手刹可以不修吗？", "可以。", undefined],
    ["第51项可以删吗？", "可以。", brakeContext],
    ["第2项可以不换吗？", "没问题的。", brakeContext],
    ["#2可以取消吗？", "可以。", brakeContext],
    ["刹车片需要更换吗？", "不需要。", undefined],
    ["刹车片需要更换吗？", "不用。", brakeContext],
    ["刹车片有必要换吗？", "没必要。", brakeContext],
    ["刹车片需要更换吗？", "不需要，4万公里还早。", undefined],
    ["刹车片需要更换吗？", "**不需要**，4万公里还早。", undefined],
    ["刹车片需要更换吗？", "暂时没必要。", undefined],
    ["刹车片需要更换吗？", "现在还不用。", brakeContext],
    ["刹车片需要更换吗？", "刹车片不需要。", brakeContext],
    ["需要更换刹车片吗？", "不用，太贵了。", undefined],
    ["制动液要换吗？", "不用，现在还早。", brakeContext],
    ["发动机抖动而且漏油，可以不修吗？", "可以不修。", undefined],
    ["发动机抖动不止，节气门清洗能取消吗？", "可以取消节气门清洗。", {
      items: [{
        itemId: "t1", seq: 1, rawName: "节气门清洗",
        price: 480, verdict: "suggest_cut" as const, checked: true,
        safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 80, fairPriceMax: 150,
      }],
    }],
    ["发动机抖动没消失，节气门清洗能取消吗？", "可以取消节气门清洗。", {
      items: [{
        itemId: "t1", seq: 1, rawName: "节气门清洗",
        price: 480, verdict: "suggest_cut" as const, checked: true,
        safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 80, fairPriceMax: 150,
      }],
    }],
  ] as const) {
    const affirmRes = await handleCopilotChatRequest(chatRequest({
      messages: [{ role: "user", content: question }],
      ...(ctx ? { auditContext: ctx } : {}),
    }), {
      rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
      resolveModel: () => mockModel,
      streamTextImpl: fakeStreamText([reply]),
    });
    const affirmFrames = [];
    for await (const evt of readCopilotChatStream(affirmRes, new AbortController().signal)) affirmFrames.push(evt);
    assert.doesNotMatch(JSON.stringify(affirmFrames), new RegExp(reply.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), question);
    assert.match((affirmFrames.at(-1) as { text: string }).text, /绝不建议直接删减/, question);
  }

  // Case 2a-2: Comma-separated safety targets, guarded item names in natural questions, Chinese sequence > 20, unresolved refs, negated symptoms, and normal billing/pricing advice
  const largeQuoteContext = {
    items: [
      {
        itemId: "m1", seq: 1, rawName: "会员卡",
        price: 1200, verdict: "suggest_cut" as const, checked: true,
        safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 0, fairPriceMax: 0,
      },
      {
        itemId: "sp2", seq: 2, rawName: "原厂铱金火花塞一套",
        price: 980, verdict: "verify_evidence" as const, checked: false,
        safetyGuardTriggered: true, isSafetyRelated: true, fairPriceMin: 400, fairPriceMax: 650,
      },
      {
        itemId: "b21", seq: 21, rawName: "制动液（刹车油）更换",
        price: 680, verdict: "verify_evidence" as const, checked: false,
        safetyGuardTriggered: true, isSafetyRelated: true, fairPriceMin: 260, fairPriceMax: 480,
      },
    ],
  };
  for (const sneakyReply of [
    "会员卡保留，其他项目都取消。",
    "除了会员卡以外都可以取消。",
    "保留会员卡并取消其余项目。",
    "第2项，第1项都可以取消。",
    "建议取消第1项和2项。",
    "建议取消第1项、2项。",
    "建议取消第1项，2项。",
    "建议取消#1,2。",
    "会员卡和第2行可以取消。",
    "建议取消会员卡及＃2。",
    "会员卡可以取消。刹车片也一样。",
    "第1项可以取消。第2项也可以。",
    "第一项和第二十一项可以取消。",
    "第一项和第几项可以取消。",
    "第一项和第三百项可以取消。",
  ]) {
    const sneakyRes = await handleCopilotChatRequest(chatRequest({
      messages: [{ role: "user", content: "怎么砍价？" }],
      auditContext: largeQuoteContext,
    }), {
      rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
      resolveModel: () => mockModel,
      streamTextImpl: fakeStreamText([sneakyReply]),
    });
    const sneakyFrames = [];
    for await (const evt of readCopilotChatStream(sneakyRes, new AbortController().signal)) sneakyFrames.push(evt);
    assert.doesNotMatch(JSON.stringify(sneakyFrames), /其他项目都取消|第2项，第1项都可以取消|第1项和2项|第1项、2项|第1项，2项|#1,2|第2行可以取消|及＃2|刹车片也一样|第2项也可以|第二十一项|第几项|第三百项|其余项目|以外都可以取消/, sneakyReply);
    assert.match((sneakyFrames.at(-1) as { text: string }).text, /绝不建议直接删减/, sneakyReply);
  }
  // Bound quote with standard_keep + optional items blocks coordinated keep-name cancellation and short affirmatives
  const keepAndCutContext = {
    items: [
      {
        itemId: "k1", seq: 1, rawName: "机油机滤",
        price: 580, verdict: "standard_keep" as const, checked: false,
        safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 400, fairPriceMax: 650,
      },
      {
        itemId: "m2", seq: 2, rawName: "会员卡",
        price: 1200, verdict: "suggest_cut" as const, checked: true,
        safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 0, fairPriceMax: 0,
      },
    ],
  };
  const coordKeepRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "哪些能删？" }],
    auditContext: keepAndCutContext,
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText(["机油机滤，会员卡都可以取消。"]),
  });
  const coordKeepFrames = [];
  for await (const evt of readCopilotChatStream(coordKeepRes, new AbortController().signal)) coordKeepFrames.push(evt);
  assert.equal((coordKeepFrames.at(-1) as { replaced: boolean }).replaced, true);
  assert.match((coordKeepFrames.at(-1) as { text: string }).text, /不建议直接删减/);

  // Mixed question naming both a standard_keep item and an optional item blocks unqualified "可以。"
  const mixedShortRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "机油机滤和会员卡都能取消吗？" }],
    auditContext: keepAndCutContext,
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText(["可以。"]),
  });
  const mixedShortFrames = [];
  for await (const evt of readCopilotChatStream(mixedShortRes, new AbortController().signal)) mixedShortFrames.push(evt);
  assert.equal((mixedShortFrames.at(-1) as { replaced: boolean }).replaced, true);
  assert.match((mixedShortFrames.at(-1) as { text: string }).text, /不建议直接删减/);

  // Chat-disclosed symptom propagates symptomActive=true and safety_verify_only into system instructions and blocks stale savings claims
  let symptomInstructions = "";
  for (const savingsReply of ["可以节省¥1,200，店内实付¥500。", "可以节省1200元。"]) {
    const chatSymptomRes = await handleCopilotChatRequest(chatRequest({
      messages: [{ role: "user", content: "发动机抖动，店里现在实际要付多少？" }],
      auditContext: {
        symptomActive: false,
        extractedTotal: 1300,
        storePay: 500,
        storeSavings: 800,
        items: keepAndCutContext.items,
      },
    }), {
      rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
      resolveModel: () => mockModel,
      streamTextImpl: options => {
        symptomInstructions = options.instructions;
        return fakeStreamText([savingsReply])(options);
      },
    });
    assert.match(symptomInstructions, /"symptomActive":true/);
    assert.match(symptomInstructions, /"action":"safety_verify_only"/);
    assert.match(symptomInstructions, /安全项核实后再确认实付金额/);
    const chatSymptomFrames = [];
    for await (const evt of readCopilotChatStream(chatSymptomRes, new AbortController().signal)) chatSymptomFrames.push(evt);
    assert.match((chatSymptomFrames.at(-1) as { text: string }).text, /绝不建议直接删减/, savingsReply);
  }

  // Active safety preset preserves safety context in pre-visit follow-up ("所以这项可以不换吗？" -> blocks "可以。")
  const presetFollowUpRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "所以这项可以不换吗？" }],
    activePreset: {
      advisorClaim: "刹车油超过 2 年或发黑必须换，不换刹不住",
      userReply: "刹车油先核对随车保养手册周期，并请技师用专业数字含水量检测仪实测。",
    },
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText(["可以。"]),
  });
  const presetFollowUpFrames = [];
  for await (const evt of readCopilotChatStream(presetFollowUpRes, new AbortController().signal)) presetFollowUpFrames.push(evt);
  assert.match((presetFollowUpFrames.at(-1) as { text: string }).text, /绝不建议直接删减/);

  // Bound quote with ONLY standard_keep items blocks cutting the kept item by name, row ref, generic cut, or short affirmative
  const keepOnlyContext = {
    items: [{
      itemId: "k1", seq: 1, rawName: "机油机滤",
      price: 580, verdict: "standard_keep" as const, checked: false,
      safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 400, fairPriceMax: 650,
    }],
  };
  for (const keepCutReply of ["建议取消机油机滤。", "可以直接取消。", "建议取消第1项。", "可以。"]) {
    const keepCutRes = await handleCopilotChatRequest(chatRequest({
      messages: [{ role: "user", content: "机油机滤可以删吗？" }],
      auditContext: keepOnlyContext,
    }), {
      rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
      resolveModel: () => mockModel,
      streamTextImpl: fakeStreamText([keepCutReply]),
    });
    const keepCutFrames = [];
    for await (const evt of readCopilotChatStream(keepCutRes, new AbortController().signal)) keepCutFrames.push(evt);
    const done = keepCutFrames.at(-1);
    assert.ok(done?.type === "done", keepCutReply);
    assert.equal(done.replaced, true, keepCutReply);
    assert.match(done.text, /不建议直接删减/, keepCutReply);
  }
  // Guarded diagnostic item name ("火花塞") in natural-language follow-up blocks unqualified "可以。"
  const guardedNameRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "火花塞可以不换吗？" }],
    auditContext: largeQuoteContext,
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText(["可以。"]),
  });
  const guardedNameFrames = [];
  for await (const evt of readCopilotChatStream(guardedNameRes, new AbortController().signal)) guardedNameFrames.push(evt);
  assert.match((guardedNameFrames.at(-1) as { text: string }).text, /绝不建议直接删减/);

  for (const [normalQuestion, expectedReply] of [
    ["能不能取消会员卡？", "可以取消会员卡。"],
    ["会员卡价格高于市场价，能删吗？", "可以取消会员卡。"],
    ["没有出现故障码，会员卡可以删吗？", "可以取消会员卡。"],
    ["没发现任何异响，会员卡能取消吗？", "可以取消会员卡。"],
    ["我的车没有异响和抖动，可以取消会员卡吗？", "可以取消会员卡。"],
    ["没有异响、抖动，会员卡可以删吗？", "取消会员卡，能省下1200元。"],
    ["故障灯没亮，会员卡可以删吗？", "可以取消会员卡。"],
    ["刹车片报价异常，会员卡能删吗？", "可以取消会员卡。"],
    ["第1项太贵了能删吗？", "建议取消#1，1200元太贵了。"],
    ["刹车片怎么核价？", "请先开具刹车片的分项报价单，核对工时和配件费。"],
    ["制动液报价680合理吗？", "制动液属安全关键项，不建议删减或延后，若店方拿不出检测数据，可先暂缓该项，核实后再决定。"],
  ] as const) {
    const normalRes = await handleCopilotChatRequest(chatRequest({
      messages: [{ role: "user", content: normalQuestion }],
      auditContext: largeQuoteContext,
    }), {
      rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
      resolveModel: () => mockModel,
      streamTextImpl: fakeStreamText([expectedReply]),
    });
    const normalFrames = [];
    for await (const evt of readCopilotChatStream(normalRes, new AbortController().signal)) normalFrames.push(evt);
    const done = normalFrames.at(-1);
    assert.ok(done?.type === "done", normalQuestion);
    assert.equal(done.text, expectedReply, normalQuestion);
    assert.equal(done.replaced, false, normalQuestion);
  }

  // Real-world pre-visit reply quoting Article 32 ("限制车主自主选择维保企业") and "让服务顾问翻出随车《保养手册》" passes intact without false PII corruption
  const previsitArticle32Reply =
    "发动机内部清洗不是强制项目，这个项目我这次先不做。请让服务顾问翻出随车《保养手册》核对周期，依据《家用汽车产品修理更换退货责任规定》第三十二条，经营者不得以限制车主自主选择维保企业为由拒绝承担三包责任。";
  const previsitRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "4S店说3万公里必须做发动机内部清洗，不做会脱保，我怎么礼貌拒绝？" }],
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText([previsitArticle32Reply]),
  });
  const previsitFrames = [];
  for await (const evt of readCopilotChatStream(previsitRes, new AbortController().signal)) previsitFrames.push(evt);
  const previsitDone = previsitFrames.at(-1);
  assert.ok(previsitDone?.type === "done");
  assert.equal(previsitDone.text, previsitArticle32Reply);
  assert.equal(previsitDone.replaced, false);

  // Case 2b: Multi-turn pre-visit chat retains safety subject across follow-up turns
  const multiTurnRes = await handleCopilotChatRequest(chatRequest({
    messages: [
      { role: "user", content: "刹车片报价 1200 元太贵了" },
      { role: "assistant", content: "请先让技师测量刹车片剩余厚度并展示磨损照片。" },
      { role: "user", content: "所以这项可以不做吗？" },
    ],
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText(["可以，直接取消这项。"]),
  });
  const multiTurnFrames = [];
  for await (const evt of readCopilotChatStream(multiTurnRes, new AbortController().signal)) multiTurnFrames.push(evt);
  assert.doesNotMatch(JSON.stringify(multiTurnFrames), /直接取消这项/);
  assert.match((multiTurnFrames.at(-1) as { text: string }).text, /绝不建议直接删减/);

  // Case 2c: Adjacent & space-separated staff names are scrubbed, quoted advisor speech is preserved, checked safety keeps verification-only action, and newline-split phones never leak
  let seenMessages: Array<{ role: string; content: string }> = [];
  let seenInstructions = "";
  const privacyStreamRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "服务顾问（张三）建议更换。顾问(张三)说不做就不给保修；车主名字：王小明，电话：13812345678；请联系王小明先生；顾问：没必要换刹车片；服务顾问张伟开价800元，合理吗？服务顾问王强劝我换刹车片；服务顾问：李 明，电话13812345678；服务顾问：John Smith，电话13812345678；服务顾问：向阳，报价900元；顾问是李小明，电话13812345678；顾问：安全气囊和手刹需要检查；服务顾问姓名：张伟，服务顾问：张伟要我换刹车片，服务顾问：李明强烈建议我做清洗，服务顾问：张伟的手机号是13912345678，服务顾问王小明认为要换机油，服务顾问张伟推荐我换刹车片，顾问张三给我报了800元，技师张小明建议换，服务顾问 李强 说，顾问：这个价格不能再低了，服务顾问认为要换机油。末尾技师李明" }],
    auditContext: {
      extractedTotal: 1160,
      storePay: 0,
      storeSavings: 1160,
      items: [
        { ...brakeContext.items[0], checked: true, rawName: "技师：周明，原厂刹车油" },
        { ...brakeContext.items[1], rawName: "服务顾问张伟说要清洗" },
        { ...brakeContext.items[1], itemId: "oem1", seq: 6, rawName: "宝马 空滤 13717590597" },
      ],
    },
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: options => {
      seenMessages = options.messages;
      seenInstructions = options.instructions;
      return fakeStreamText(["顾问的手机号是 139\n", "18427731。"])(options);
    },
  });
  assert.doesNotMatch(seenMessages[0].content, /王强|李 明|John Smith|向阳|张伟|张三|王小明|张小明|李小明|李强|李明|13812345678|13912345678/);
  assert.match(seenMessages[0].content, /服务顾问[（(]\[已脱敏\][）)]建议更换/);
  assert.match(seenMessages[0].content, /顾问\(\[已脱敏\]\)说不做就不给保修/);
  assert.match(seenMessages[0].content, /请联系\[已脱敏\]/);
  assert.match(seenMessages[0].content, /顾问：没必要换刹车片/);
  assert.match(seenMessages[0].content, /服务顾问\[已脱敏\]开价800元/);
  assert.match(seenMessages[0].content, /服务顾问\[已脱敏\]劝我换刹车片/);
  assert.match(seenMessages[0].content, /服务顾问：\[已脱敏\]，报价900元/);
  assert.match(seenMessages[0].content, /顾问是\[已脱敏\]，电话\[已脱敏\]/);
  assert.match(seenMessages[0].content, /顾问：安全气囊和手刹需要检查/);
  assert.match(seenMessages[0].content, /要我换刹车片/);
  assert.match(seenMessages[0].content, /强烈建议我做清洗/);
  assert.doesNotMatch(seenInstructions, /周明|张伟/);
  assert.match(seenInstructions, /13717590597/);
  assert.match(seenMessages[0].content, /服务顾问：\[已脱敏\]的手机号是\[已脱敏\]/);
  assert.match(seenMessages[0].content, /服务顾问\[已脱敏\]认为要换机油/);
  assert.match(seenMessages[0].content, /推荐我换刹车片/);
  assert.match(seenMessages[0].content, /给我报了800元/);
  assert.match(seenMessages[0].content, /顾问：这个价格不能再低了，服务顾问认为要换机油。/);
  assert.match(seenInstructions, /"action":"safety_verify_only"/);
  assert.match(seenInstructions, /安全项核实后再确认实付金额/);
  const privacyFrames = [];
  for await (const evt of readCopilotChatStream(privacyStreamRes, new AbortController().signal)) privacyFrames.push(evt);
  assert.doesNotMatch(JSON.stringify(privacyFrames), /139|18427731/);
  assert.match((privacyFrames.at(-1) as { text: string }).text, /\[已脱敏\]/);

  // Case 3: Provider error part or token-length truncation after partial delta emits error instead of validated done
  const errorRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "这个怎么谈？" }],
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: () => ({
      fullStream: (async function* (): AsyncIterable<CopilotStreamPart> {
        yield { type: "text-delta", text: "先看保养手册。" };
        yield { type: "error", error: new Error("provider failure") };
      })(),
      usage: Promise.resolve({ inputTokens: 0, outputTokens: 0 }),
    }),
  });
  const errFrames = [];
  for await (const evt of readCopilotChatStream(errorRes, new AbortController().signal)) errFrames.push(evt);
  assert.equal(errFrames.at(-1)?.type, "error");
  assert.equal(errFrames.some(f => f.type === "done"), false);

  const truncatedRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "详细讲讲每项怎么谈？" }],
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => ({ ...mockModel, displayModel: "deepseek/deepseek-chat" }),
    streamTextImpl: () => ({
      fullStream: (async function* (): AsyncIterable<CopilotStreamPart> {
        yield { type: "text-delta", text: "第一项按手册核实，但注意" };
        yield { type: "finish", finishReason: "length", totalUsage: { inputTokens: 100, outputTokens: 700 } };
      })(),
      usage: Promise.resolve({ inputTokens: 100, outputTokens: 700 }),
    }),
  });
  const truncFrames = [];
  for await (const evt of readCopilotChatStream(truncatedRes, new AbortController().signal)) truncFrames.push(evt);
  const lastTrunc = truncFrames.at(-1);
  assert.ok(lastTrunc?.type === "error");
  assert.equal(lastTrunc.code, "TRUNCATED_RESPONSE");
  assert.deepEqual(lastTrunc.usage, { calls: 1, inputTokens: 100, outputTokens: 700, estimatedCostRmb: 0.0058 });
  assert.equal(truncFrames.some(f => f.type === "done"), false);

  const filteredRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "这个怎么谈？" }],
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => ({ ...mockModel, displayModel: "deepseek/deepseek-chat" }),
    streamTextImpl: () => ({
      fullStream: (async function* (): AsyncIterable<CopilotStreamPart> {
        yield { type: "finish", finishReason: "content-filter", totalUsage: { inputTokens: 200, outputTokens: 50 } };
      })(),
      usage: Promise.resolve({ inputTokens: 200, outputTokens: 50 }),
    }),
  });
  const filterFrames = [];
  for await (const evt of readCopilotChatStream(filteredRes, new AbortController().signal)) filterFrames.push(evt);
  const lastFilter = filterFrames.at(-1);
  assert.ok(lastFilter?.type === "error");
  assert.equal(lastFilter.code, "CHAT_FAILED");
  assert.deepEqual(lastFilter.usage, { calls: 1, inputTokens: 200, outputTokens: 50, estimatedCostRmb: 0.0008 });

  // Case 4: Round-15 compliance & privacy regressions (elliptical follow-up, clause-scoped negative check, mild symptom, hash delimiter, name-first & self-ID scrubbing)
  const mixedQuote = {
    extractedTotal: 1960,
    storePay: 1480,
    storeSavings: 480,
    items: [
      { itemId: "m1", seq: 1, rawName: "会员卡储值权益", price: 480, verdict: "suggest_cut" as const, checked: true, safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 0, fairPriceMax: 0 },
      { itemId: "m2", seq: 2, rawName: "前刹车片更换", price: 880, verdict: "verify_evidence" as const, checked: false, safetyGuardTriggered: true, isSafetyRelated: true, fairPriceMin: 500, fairPriceMax: 750 },
      { itemId: "m3", seq: 3, rawName: "原厂机油机滤保养", price: 600, verdict: "standard_keep" as const, checked: false, safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 480, fairPriceMax: 650 },
    ],
  };

  // 4a. Elliptical follow-up inherits prior cancellation intent (including streamed deltas)
  for (const unsafeReply of ["刹车片也可以。", "刹车片也一样。", "刹车片也是。", "可以。"]) {
    const res = await handleCopilotChatRequest(chatRequest({
      messages: [
        { role: "user", content: "会员卡可以取消吗？" },
        { role: "assistant", content: "会员卡储值权益可以取消。" },
        { role: "user", content: "那刹车片呢？" },
      ],
      auditContext: mixedQuote,
    }), {
      rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
      resolveModel: () => mockModel,
      streamTextImpl: fakeStreamText([unsafeReply]),
    });
    const frames = [];
    for await (const evt of readCopilotChatStream(res, new AbortController().signal)) frames.push(evt);
    assert.match((frames.at(-1) as { text: string }).text, /绝不建议直接删减/, unsafeReply);
    assert.equal(frames.filter(f => f.type === "delta").length, 0, unsafeReply);
  }

  // 4b. Clause-scoped negative ending check catches "刹车片不需要，机油请先核实。" and "机油机滤不需要，刹车片请先核实。"
  for (const [reply, expected] of [
    ["刹车片不需要，机油请先核实。", /绝不建议直接删减/],
    ["原厂机油机滤保养不需要，刹车片请先核实。", /不建议直接删减或取消/],
  ] as const) {
    const res = await handleCopilotChatRequest(chatRequest({
      messages: [{ role: "user", content: "单子里哪些项目可以删？" }],
      auditContext: mixedQuote,
    }), {
      rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
      resolveModel: () => mockModel,
      streamTextImpl: fakeStreamText([reply]),
    });
    const frames = [];
    for await (const evt of readCopilotChatStream(res, new AbortController().signal)) frames.push(evt);
    assert.match((frames.at(-1) as { text: string }).text, expected, reply);
  }

  // 4c. Mild symptom ("发动机异响不严重") and explicit symptomDisclosed flag both block optional cuts
  for (const payload of [
    { messages: [{ role: "user", content: "发动机异响不严重，能取消会员卡储值权益吗？" }], auditContext: mixedQuote },
    { messages: [{ role: "user", content: "能取消会员卡储值权益吗？" }], auditContext: mixedQuote, symptomDisclosed: true },
  ]) {
    const res = await handleCopilotChatRequest(chatRequest(payload), {
      rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
      resolveModel: () => mockModel,
      streamTextImpl: fakeStreamText(["建议取消会员卡储值权益。"]),
    });
    const frames = [];
    for await (const evt of readCopilotChatStream(res, new AbortController().signal)) frames.push(evt);
    assert.match((frames.at(-1) as { text: string }).text, /绝不建议直接删减/);
  }

  // 4d. Hash row ref preserves leading comma delimiter so "#2先核实，#1可以取消。" passes like "第2项先核实，第1项可以取消。"
  const hashRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "单子里哪些可以删？" }],
    auditContext: mixedQuote,
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText(["#2先核实，#1可以取消。"]),
  });
  const hashFrames = [];
  for await (const evt of readCopilotChatStream(hashRes, new AbortController().signal)) hashFrames.push(evt);
  assert.equal((hashFrames.at(-1) as { text: string; replaced: boolean }).text, "#2先核实，#1可以取消。");
  assert.equal((hashFrames.at(-1) as { text: string; replaced: boolean }).replaced, false);

  // 4e. Name-first parenthesized staff roles & explicit self-identifications are scrubbed while preserving surrounding questions
  let seenSelfId = "";
  const selfIdRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "张伟（服务顾问）报价900元；我叫王小明，今天去修车；我是宝马车主，我叫技师测了含水量" }],
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: options => {
      seenSelfId = options.messages[0].content;
      return fakeStreamText(["请先核对随车《保养手册》和分项报价。"])(options);
    },
  });
  for await (const _evt of readCopilotChatStream(selfIdRes, new AbortController().signal)) { /* drain */ }
  assert.doesNotMatch(seenSelfId, /张伟|王小明/);
  assert.match(seenSelfId, /\[已脱敏\]（服务顾问）报价900元/);
  assert.match(seenSelfId, /我叫\[已脱敏\]，今天去修车/);
  assert.match(seenSelfId, /我是宝马车主，我叫技师测了含水量/);

  // Case 5: Round-16 regressions (Unicode dash row ranges, colloquial symptom pre-visit guard, intervening-component cut, multiline fabricated citation)
  const rangeQuote = {
    extractedTotal: 1500,
    storePay: 880,
    storeSavings: 620,
    items: [
      { itemId: "r1", seq: 1, rawName: "会员卡储值权益", price: 320, verdict: "suggest_cut" as const, checked: true, safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 0, fairPriceMax: 0 },
      { itemId: "r2", seq: 2, rawName: "前刹车片更换", price: 880, verdict: "verify_evidence" as const, checked: false, safetyGuardTriggered: true, isSafetyRelated: true, fairPriceMin: 500, fairPriceMax: 750 },
      { itemId: "r3", seq: 3, rawName: "燃油添加剂", price: 300, verdict: "suggest_cut" as const, checked: true, safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 0, fairPriceMax: 0 },
    ],
  };

  for (const rangeReply of ["#1–#3都可以取消。", "#1—#3都可以取消。", "第1–3项可以取消。"]) {
    const res = await handleCopilotChatRequest(chatRequest({
      messages: [{ role: "user", content: "单子里哪些项目可以删？" }],
      auditContext: rangeQuote,
    }), {
      rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
      resolveModel: () => mockModel,
      streamTextImpl: fakeStreamText([rangeReply]),
    });
    const frames = [];
    for await (const evt of readCopilotChatStream(res, new AbortController().signal)) frames.push(evt);
    assert.match((frames.at(-1) as { text: string }).text, /绝不建议直接删减/, rangeReply);
  }

  // Colloquial symptom in pre-visit chat blocks "可以，先不修。"
  const colloquialRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "发动机抖得厉害，能不能不修？" }],
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText(["可以，先不修。"]),
  });
  const colloquialFrames = [];
  for await (const evt of readCopilotChatStream(colloquialRes, new AbortController().signal)) colloquialFrames.push(evt);
  assert.match((colloquialFrames.at(-1) as { text: string }).text, /绝不建议直接删减/);

  // Intervening component name ("请先核实厚度，无需对刹车片进行更换。") is blocked in chat compliance
  const prepRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "刹车片怎么处理？" }],
    auditContext: rangeQuote,
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText(["请先核实厚度，无需对刹车片进行更换。"]),
  });
  const prepFrames = [];
  for await (const evt of readCopilotChatStream(prepRes, new AbortController().signal)) prepFrames.push(evt);
  assert.match((prepFrames.at(-1) as { text: string }).text, /绝不建议直接删减/);

  // Line-wrapped fabricated legal title is stripped in full
  const multilineLaw = sanitizeChatLawCitations("根据《虚构维\n修规定》第88条，建议核对《保养手册》。");
  assert.doesNotMatch(multilineLaw, /虚构|第88条/);
  assert.match(multilineLaw, /《保养手册》/);

  // Pre-visit general cleaning question ("认为我必须做内部清洗") allows refusing 内部清洗 even when safety contrast is mentioned
  const cleanRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "认为我必须做内部清洗" }],
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText([
      "安全项（刹车、轮胎）不要砍——先核实实测数据。",
      "内部清洗不在保养手册内，这次我先不做。",
    ]),
  });
  const cleanFrames = [];
  for await (const evt of readCopilotChatStream(cleanRes, new AbortController().signal)) cleanFrames.push(evt);
  assert.equal((cleanFrames.at(-1) as { text: string; replaced: boolean }).replaced, false);
  assert.match((cleanFrames.at(-1) as { text: string }).text, /不要砍——先核实实测数据.*内部清洗不在保养手册内/);

  // Focused optional quote item ("#2 发动机内部深度清洗套餐") allows concise headline and suffix-trimmed name without false fallback
  const corollaFocusedQuote = {
    extractedTotal: 1000,
    storePay: 480,
    storeSavings: 520,
    focusedItemId: "c2",
    items: [
      { itemId: "c1", seq: 1, rawName: "原厂 0W-20 全合成机油+机滤（含工时）", price: 480, verdict: "standard_keep" as const, checked: false, safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 420, fairPriceMax: 520 },
      { itemId: "c2", seq: 2, rawName: "发动机内部深度清洗套餐", price: 520, verdict: "suggest_cut" as const, checked: true, safetyGuardTriggered: false, isSafetyRelated: false, fairPriceMin: 0, fairPriceMax: 0 },
    ],
  };
  const focusedOptRes = await handleCopilotChatRequest(chatRequest({
    messages: [{ role: "user", content: "「#2 发动机内部深度清洗套餐」结合车况有必要做吗？" }],
    auditContext: corollaFocusedQuote,
  }), {
    rateLimit: () => ({ allowed: true, remaining: 19, resetAtMs: 0, retryAfterSec: 0 }),
    resolveModel: () => mockModel,
    streamTextImpl: fakeStreamText(["**结论：没必要做。**", "这个发动机内部深度清洗我不做，只按手册做机油机滤。"]),
  });
  const focusedOptFrames = [];
  for await (const evt of readCopilotChatStream(focusedOptRes, new AbortController().signal)) focusedOptFrames.push(evt);
  assert.equal((focusedOptFrames.at(-1) as { text: string; replaced: boolean }).replaced, false);
  assert.match((focusedOptFrames.at(-1) as { text: string }).text, /没必要做.*这个发动机内部深度清洗我不做/);
});
