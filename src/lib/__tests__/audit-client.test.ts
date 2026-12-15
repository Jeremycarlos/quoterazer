import assert from "node:assert/strict";
import test from "node:test";
import { CYCLE_GUIDES, SAMPLE_META, SAMPLES } from "../../../data/samples.ts";
import nextConfig from "../../../next.config.ts";
import { cycleGuideParts, reportVehicle, reviewSumCheck } from "../audit-review.ts";
import { readAuditStream } from "../audit-stream.ts";
import { auditStream } from "../stage2-audit.ts";

test("report and history use the saved audit context with per-field OCR fallback", () => {
  const context = { ...SAMPLE_META.corolla.vehicleContext, mileageKm: 0, vehicleAgeYears: 0, vehicleModelHint: "丰田 13812345678" };
  const meta = { vehicleModelHint: "宝马", mileageKm: 90000, vehicleAgeYears: 8 };
  assert.deepEqual(reportVehicle(context, meta), { model: "丰田", mileageKm: 0, vehicleAgeYears: 0 });
  assert.equal(reportVehicle({ ...context, vehicleModelHint: "" }, meta).model, "宝马");
  assert.deepEqual(reportVehicle(undefined, meta), { model: "宝马", mileageKm: 90000, vehicleAgeYears: 8 });
});

test("the live poster and social caption never use free-form vehicle names from input or OCR", () => {
  const context = { ...SAMPLE_META.corolla.vehicleContext, vehicleModelHint: "丰田卡罗拉（张三）" };
  const meta = { vehicleModelHint: "宝马 李四", mileageKm: 90000 };
  for (const source of [context, undefined]) {
    const vehicle = reportVehicle(source, meta, "livePoster");
    assert.equal(vehicle.model, "实拍脱敏维保单");
    assert.equal(vehicle.mileageKm, source ? 20410 : 90000);
  }
});

test("review recalculates edited prices with the same exact, zero-tolerance sum as the API", () => {
  const items = [{ price: 1.004 }, { price: 2.004 }];
  assert.deepEqual(reviewSumCheck(items, 3.01), { extractedTotal: 3.01, printedTotal: 3.01, sumMismatch: true });
  assert.equal(reviewSumCheck(items, 3.008).sumMismatch, false);
  items[0].price = 1;
  assert.equal(reviewSumCheck(items, 3).sumMismatch, true);
  assert.equal(reviewSumCheck(items, null).sumMismatch, false);
});

test("cycle guides render only strong and break tags, preserving other input as text", () => {
  for (const guide of Object.values(CYCLE_GUIDES)) {
    const parts = cycleGuideParts(guide);
    assert.equal(parts.filter(p => p.kind === "break").length, 3);
    assert.equal(parts.map(p => p.kind === "break" ? "\n" : p.text).join(""), guide.replaceAll("<br/>", "\n").replace(/<\/?strong>/g, ""));
  }
  assert.deepEqual(cycleGuideParts("<em>text</em>"), [{ kind: "text", text: "<em>text</em>" }]);
});

test("all routes have the required browser security headers", async () => {
  const [rule] = await nextConfig.headers!();
  assert.equal(rule.source, "/:path*");
  assert.deepEqual(Object.fromEntries(rule.headers.map(h => [h.key, h.value])), {
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(self), microphone=(), geolocation=()",
  });
});

test("leaving the stream on a terminal yield does not cancel the network reader", async () => {
  for (const event of [{ type: "complete", result: SAMPLES.bmw }, { type: "short_circuit", reason: "非工单" },
    { type: "error", message: "重试" }, { type: "step", step: 1, message: "识别" }]) {
    let cancellations = 0;
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n")); },
      cancel() { cancellations++; },
    }));
    const stream = readAuditStream(response, new AbortController().signal);
    assert.deepEqual((await stream.next()).value, event);
    await stream.return(undefined);
    assert.equal(cancellations, event.type === "step" ? 1 : 0);
    assert.equal(response.body?.locked, false);
  }
});

test("a client abort closes an in-flight server stream cleanly", async () => {
  const abort = new AbortController();
  let serverSignal: AbortSignal | undefined;
  const response = auditStream(new Request("http://localhost"), async (_, step, signal) => {
    serverSignal = signal;
    step(1);
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  });
  const stream = readAuditStream(response, abort.signal);
  assert.equal((await stream.next()).value?.type, "step");
  abort.abort();
  assert.equal((await stream.next()).done, true);
  assert.equal(serverSignal?.aborted, true);
  assert.equal(response.body?.locked, false);
});
