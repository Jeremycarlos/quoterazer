import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { SAMPLE_META, SAMPLES } from "../../../data/samples.ts";
import { handleAuditRequest, POST } from "../../app/api/audit/route.ts";
import { GET as getSample, POST as postSample } from "../../app/api/audit/sample/route.ts";
import {
  AgentTraceSchema, AuditStreamEventSchema, FinalAuditResultSchema,
  type AuditStreamEvent, type Stage1Output,
} from "../../types/audit.ts";
import { STAGE1_SYSTEM_PROMPT } from "../../prompts/stage1.ts";
import { hasConfiguredModelKeys, resolveStage1Model, resolveStage2Model, type ResolvedModel } from "../providers.ts";
import { searchMaintenancePrice } from "../search-tool.ts";
import { runStage1Vision } from "../stage1-vision.ts";
import { createRateLimiter, defaultEngine } from "../stage2-audit.ts";

type Deps = NonNullable<Parameters<typeof handleAuditRequest>[1]>;
const env = process.env;
afterEach(() => { process.env = env; });
function isolatedEnv(settings: Record<string, string> = {}) {
  process.env = { ...env };
  for (const name of Object.keys(process.env)) {
    if (/^(QUOTERAZOR_STAGE|OPENAI_BASE_URL)|_API_KEY$/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, settings);
}

const url = "http://localhost/api/audit";
const image = { dataUrl: "data:image/jpeg;base64,aW1hZ2U=" };
const body = { images: [image], vehicleContext: SAMPLE_META.corolla.vehicleContext };
const request = (data: unknown = body, headers: Record<string, string> = {}) => new Request(url, {
  method: "POST", headers, body: typeof data === "string" ? data : JSON.stringify(data),
});
const mockModel: ResolvedModel = { provider: "mock", model: "mock/test", modelId: "test", displayModel: "mock/test" };
function mocks(quote: Stage1Output = SAMPLES.corolla.stage1, decisions: unknown = SAMPLES.corolla.stage2): Deps {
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

test("live SSE validates every frame, reconstructs totals, and records all eleven trace steps", async () => {
  const decisions = structuredClone(SAMPLES.corolla.stage2);
  decisions.auditedItems[0].quotedPrice = 9999;
  decisions.auditedItems.reverse();
  const deps = mocks(SAMPLES.corolla.stage1, decisions);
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
  assert.ok(stage2.telemetry.estimatedCostRmb > 0);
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

test("PII in free text, diagnostics, metadata, hints and search results stays out of the model prompt", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  const privateText = "沪A·69K2E LHGCM82633A004352 139-1842-7731 车主：林思远";
  quote.detectedMeta.docNo = "PRIVATE-DOC";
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
  assert.ok(result.stage2.trace.piiScrubbed && result.stage2.trace.stage2PromptContextRedacted);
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

test("an unattributed alert guards every candidate even when the model says to cut", async () => {
  const quote = structuredClone(SAMPLES.corolla.stage1);
  quote.detectedMeta.hasFaultOrSafetyAlert = true;
  const { stage2 } = await completed(await handleAuditRequest(request(), mocks(quote)));
  assert.ok(stage2.auditedItems.every(i => i.safetyGuardTriggered && i.verdict === "verify_evidence" && !i.defaultCheckedToCut));
  assert.equal(stage2.summary.estimatedSavingsMax, 0);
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

test("search thresholds are strict and confidence needs matching evidence and legible OCR", async () => {
  assert.deepEqual([[500, 200], [600, 400], [601, 400], [600, 0], [10, undefined]]
    .map(([price, max]) => defaultEngine.shouldSearch(price!, max)), [false, false, true, false, true]);
  const quote = structuredClone(SAMPLES.corolla.stage1);
  quote.lineItems.forEach((row, i) => { row.rawName = "未知配件" + i; });
  quote.lineItems[3].ocrConfidence = 0.84;
  quote.lineItems[4].quotedPrice += 0.01;
  const deps = mocks(quote);
  deps.searchImpl = async ({ itemName }) => ({
    snippets: [["120 元", "工时 130 元"], ["120 元"], [], ["120 元", "130 元"], ["100 元", "900 元"]][Number(itemName.at(-1))],
    degraded: false,
  });
  const { stage2 } = await completed(await handleAuditRequest(request(), deps));
  assert.deepEqual(stage2.auditedItems.map(row => row.confidence), ["high", "medium", "low", "low", "medium"]);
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
  assert.match(success.snippets[0], /200 元/);
  assert.doesNotMatch(success.snippets[0], /010|139/);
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
    "https://api.deepseek.com/v1/chat/completions",
  ]);
  assert.equal(stage2.telemetry.inputTokens, 64);
  assert.equal(stage2.telemetry.outputTokens, 32);
  assert.equal(JSON.parse(payloads[0]).messages.at(-1).content[1].image_url.url, image.dataUrl);
  assert.equal(JSON.parse(payloads[1]).response_format.type, "json_object");
  assert.doesNotMatch(payloads[1], /aW1hZ2U=|image_url/);
  assert.doesNotMatch(JSON.stringify(stage2), /placeholder/);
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
