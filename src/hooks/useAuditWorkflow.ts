"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { SAMPLE_META } from "../../data/samples";
import { computeAuditSummary, formatMoney, type AuditReviewState, type AuditReviewSummary } from "@/components/DraggableAuditDrawer";
import { mileageText, type CaptureSource, type HomeUtility, type RecentQuote, type VehicleContext } from "@/components/HomeDashboard";
import type { ScanStep } from "@/components/LaserScanTransition";
import type { QuoteRazorScreen, QuoteRazorTheme, StageAction } from "@/components/PhoneFrameShell";
import type { PreparedPage } from "@/lib/image-prep";
import {
  AuditStreamEventSchema, type AuditedItem, type AuditRequest, type AuditSampleKey, type AuditStreamEvent,
  type FinalAuditResult, type Stage1Output, type VehicleTier,
} from "@/types/audit";

const MAX_HISTORY = 5;
const sampleByTier: Record<VehicleTier, AuditSampleKey> = {
  mainstream_ice: "corolla", luxury_bba: "bmw", new_energy_ev: "byd",
};

interface Scan {
  pages: PreparedPage[];
  step: ScanStep;
  fast: boolean;
  stage1?: Stage1Output;
  auditedItems?: AuditedItem[];
  rejection?: string;
  error?: string;
}

interface Quote {
  id: string;
  pages: PreparedPage[];
  vehicle: VehicleContext;
  result: FinalAuditResult;
  review: AuditReviewState;
}

type Demo = "sum-mismatch" | "fallback";
type AuditSource = { pages: PreparedPage[] } | { key: AuditSampleKey; withScan: boolean; demo?: Demo };

async function* readAuditStream(response: Response, signal: AbortSignal): AsyncGenerator<AuditStreamEvent> {
  if (!response.body) throw new Error("Missing audit stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      buffer = (buffer + decoder.decode(value, { stream: !done })).replace(/\r\n/g, "\n");
      const frames = buffer.split("\n\n");
      buffer = done ? "" : frames.pop()!;
      for (const frame of frames) {
        const data = frame.split("\n").filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const parsed = AuditStreamEventSchema.safeParse(JSON.parse(data));
        if (!parsed.success) throw new Error("Invalid audit event");
        yield parsed.data;
      }
      if (done) return;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function recentQuote({ id, result, vehicle, pages, review }: Quote, summary = computeAuditSummary(result, review)): RecentQuote {
  const { detectedMeta: meta } = result.stage1;
  const model = meta.vehicleModelHint || vehicle.vehicleModelHint || "车辆维保";
  const mileage = mileageText(meta.mileageKm ?? vehicle.mileageKm, meta.vehicleAgeYears ?? vehicle.vehicleAgeYears);
  return {
    id, title: `${model} · ${result.isSampleFallback ? "体验样单" : "拍单审计"}`,
    subtitle: `${mileage} · 原单 ${formatMoney(summary.extractedTotal)}`,
    pageCount: pages.length || meta.pageCount || 1, stage: result.stage2.maintenanceStage,
    storeSavings: summary.storeSavings, verdicts: summary.items.map(item => item.verdict),
  };
}

// Keep the simulated OCR error and any subsequent corrections out of session history.
function simulateMismatch({ result, review }: Quote) {
  const summary = computeAuditSummary(result, review);
  const target = summary.items.find(item => item.verdict === "suggest_cut" || item.verdict === "negotiate_or_diy")
    ?? summary.items.find(item => item.verdict === "verify_evidence") ?? summary.items[0];
  if (!target) return null;
  const { itemId } = target;
  const printedTotal = summary.printedTotal ?? summary.extractedTotal;
  // Simulate an extra zero, even if the real sheet already has a discrepancy.
  const originalCents = Math.round(target.price * 100);
  let simulatedCents = originalCents > 0 ? originalCents * 10 : 10_000;
  if (Math.round(summary.extractedTotal * 100) - originalCents + simulatedCents === Math.round(printedTotal * 100)) {
    simulatedCents += 10_000;
  }
  const quotedPrice = simulatedCents / 100;
  const { stage1, stage2 } = result;
  const auditedItems = stage2.auditedItems.map(item => item.itemId === itemId ? { ...item, quotedPrice } : item);
  const extractedTotal = auditedItems.reduce((sum, item) => sum + Math.round(item.quotedPrice * 100), 0) / 100;
  const editedPrices = { ...review.editedPrices };
  delete editedPrices[itemId];
  return {
    suspectItemId: itemId, review: { ...review, editedPrices },
    result: {
      ...result,
      stage1: {
        ...stage1,
        lineItems: stage1.lineItems.map(line => line.id === itemId ? { ...line, quotedPrice } : line),
      },
      stage2: {
        ...stage2, auditedItems,
        summary: { ...stage2.summary, totalQuoted: extractedTotal },
        sumCheck: { extractedTotal, printedTotal, sumMismatch: true },
      },
    },
  };
}

export function useAuditWorkflow() {
  const [theme, setTheme] = useState<QuoteRazorTheme>("ferrari");
  const [vehicleContext, setVehicleContext] = useState<VehicleContext>({
    ...SAMPLE_META.corolla.vehicleContext, vehicleModelHint: undefined,
  });
  const [vehicleConfirmed, setVehicleConfirmed] = useState(false);
  const pendingLivePages = useRef<PreparedPage[] | null>(null);
  const [sampleKey, setSampleKey] = useState<AuditSampleKey>("corolla");
  const [scan, setScan] = useState<Scan | null>(null);
  const [history, setHistory] = useState<(Quote & { recent: RecentQuote })[]>([]);
  const [auditId, setAuditId] = useState("");
  const [mismatch, setMismatch] = useState<ReturnType<typeof simulateMismatch>>(null);
  const [fallbackMode, setFallbackMode] = useState(false);
  const [captureSheet, setCaptureSheet] = useState<{ open: boolean; source: CaptureSource }>({ open: false, source: "camera" });
  const [activeUtility, setActiveUtility] = useState<HomeUtility | null>(null);
  const [teleprompterOpen, setTeleprompterOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [telemetryOpen, setTelemetryOpen] = useState(false);
  const [toast, setToast] = useState<{ message: string; id: number } | null>(null);
  const request = useRef<AbortController | null>(null);
  const auditSequence = useRef(0);
  const toastSequence = useRef(0);

  useEffect(() => () => request.current?.abort(), []);

  const quote = history.find(entry => entry.id === auditId);
  const screen: QuoteRazorScreen = scan ? "scan" : quote ? "report" : "home";
  const activeResult = mismatch?.result ?? quote?.result ?? null;
  const review = mismatch?.review ?? quote?.review;
  const summary = useMemo(() => activeResult && review ? computeAuditSummary(activeResult, review) : null, [activeResult, review]);
  const recentQuotes = useMemo(() => history.map(entry => entry.recent), [history]);

  function showToast(message: string) {
    setToast({ message, id: ++toastSequence.current });
  }

  function saveVehicle(context: VehicleContext, key = sampleByTier[context.vehicleTier]) {
    setVehicleContext(context);
    setVehicleConfirmed(true);
    setSampleKey(key);
    const pages = pendingLivePages.current;
    if (pages) {
      pendingLivePages.current = null;
      void runAudit({ pages }, context);
    } else if (screen === "report") {
      showToast("已保存车况，下次拍单时生效。");
    }
  }

  function closeUtility() {
    if (pendingLivePages.current) {
      pendingLivePages.current = null;
      setToast(null);
    }
    setActiveUtility(null);
  }

  function openCapture(source: CaptureSource) {
    setCaptureSheet({ open: true, source });
  }

  function closeCapture() {
    setCaptureSheet(previous => ({ ...previous, open: false }));
  }

  function closeSheets() {
    closeCapture();
    closeUtility();
    setTeleprompterOpen(false);
    setShareOpen(false);
    setTelemetryOpen(false);
  }

  function changeAudit(id: string) {
    request.current?.abort();
    closeSheets();
    setToast(null);
    setScan(null);
    setAuditId(id);
    setFallbackMode(false);
    setMismatch(null);
  }

  function openRecent(id: string) {
    const entry = history.find(item => item.id === id);
    if (!entry) return;
    changeAudit(id);
    setSampleKey(entry.result.sampleKey ?? sampleByTier[entry.vehicle.vehicleTier]);
  }

  function updateReview(next: AuditReviewState, nextSummary: AuditReviewSummary) {
    if (mismatch) setMismatch({ ...mismatch, review: next });
    else if (quote && quote.review !== next) {
      const updated = { ...quote, review: next };
      const recent = recentQuote(updated, nextSummary);
      setHistory(previous => previous.map(item => item.id === auditId ? { ...updated, recent } : item));
    }
  }

  function showMismatch(entry: Quote) {
    const demo = simulateMismatch(entry);
    setMismatch(demo);
    if (!demo) showToast("本单没有可校准的明细，请选择样单演练。");
  }

  async function runAudit(source: AuditSource, vehicle = vehicleContext) {
    const id = String(++auditSequence.current);
    changeAudit(id);
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    let pages = "pages" in source ? source.pages : [];
    const fast = "key" in source && !source.withScan;
    if ("pages" in source) setScan({ pages, step: 1, fast });

    function post(path: string, body: AuditRequest | { sampleKey: AuditSampleKey; fast: boolean }) {
      return fetch(path, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(body), signal,
      });
    }

    function replay(key: AuditSampleKey) {
      vehicle = SAMPLE_META[key].vehicleContext;
      setSampleKey(key);
      pages = [];
      setScan({ pages, step: 1, fast });
      return post("/api/audit/sample", { sampleKey: key, fast });
    }

    function fail(message: string) {
      setScan({ pages, step: 1, fast, error: message });
      showToast(message);
    }

    const timer = window.setTimeout(() => {
      if (signal.aborted) return;
      controller.abort();
      fail("审单超时，请重试或体验示例单。");
    }, 120_000);
    try {
      let response = "key" in source ? await replay(source.key) : await post("/api/audit", {
        images: pages.map(({ dataUrl, width, height, pageIndex, userMasked }) =>
          ({ dataUrl, width, height, pageIndex, userMasked })),
        vehicleContext: vehicle,
      });
      while (!response.ok) {
        const error = await response.json().catch(() => null);
        if (signal.aborted) return;
        // replay() drops the uploaded pages, so a failed sample can never trigger another fallback.
        if (pages.length > 0 && response.status === 503 && error?.code === "NO_API_KEY") {
          showToast("未配置实时 API Key，正在回放同档车型的脱敏样单。");
          response = await replay(sampleByTier[vehicle.vehicleTier]);
          continue;
        }
        fail(typeof error?.message === "string" && error.message ? error.message : "审单服务暂不可用，请稍后重试。");
        return;
      }
      if (signal.aborted) return;
      for await (const event of readAuditStream(response, signal)) {
        if (signal.aborted) return;
        switch (event.type) {
          case "step":
            setScan(previous => previous && { ...previous, step: event.step });
            break;
          case "stage1":
            setScan(previous => previous && { ...previous, stage1: event.stage1 });
            break;
          case "short_circuit":
            setScan(previous => previous && { ...previous, rejection: event.reason, stage1: event.stage1 ?? previous.stage1 });
            return;
          case "error":
            fail(event.message || "审单未完成，请重试或体验示例单。");
            return;
          case "complete": {
            window.clearTimeout(timer);
            if (pages.length && !fast && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
              setScan({ pages, step: 2, fast, stage1: event.result.stage1, auditedItems: event.result.stage2.auditedItems });
              await new Promise<void>(resolve => window.setTimeout(resolve, 380));
              if (signal.aborted) return;
            }
            const entry: Quote = {
              id, pages, vehicle, result: event.result,
              review: { checked: {}, editedPrices: {}, symptomActive: vehicle.hasAbnormalSymptom },
            };
            const record = { ...entry, recent: recentQuote(entry) };
            // Only retained records own page data. Dropping the oldest releases its data URLs.
            setHistory(previous => [record, ...previous.slice(0, MAX_HISTORY - 1)]);
            setScan(null);
            if ("demo" in source && source.demo === "sum-mismatch") showMismatch(entry);
            if ("demo" in source && source.demo === "fallback") setFallbackMode(true);
            return;
          }
        }
      }
      if (!signal.aborted) fail("审单连接已中断，请重试或体验示例单。");
    } catch {
      if (!signal.aborted) fail("暂时无法获取审单结果，请检查网络后重试或体验示例单。");
    } finally {
      window.clearTimeout(timer);
      if (request.current === controller) request.current = null;
    }
  }

  function startLiveAudit(pages: PreparedPage[]) {
    if (!vehicleConfirmed) {
      closeCapture();
      pendingLivePages.current = pages;
      setActiveUtility("garage");
      showToast("请先确认您的车系、里程与车龄，保存后立即开始实单审计");
      return;
    }
    return runAudit({ pages });
  }

  function startSampleAudit(key: AuditSampleKey, withScan = true) {
    return runAudit({ key, withScan });
  }

  function handleStageAction(action: StageAction) {
    if (action === "home") return changeAudit("");
    if (action === "scan") return startSampleAudit(sampleKey, true);
    if (!quote) return runAudit({ key: sampleKey, withScan: false, demo: action });
    closeSheets();
    if (action === "fallback") setFallbackMode(previous => !previous);
    else showMismatch(quote);
  }

  return {
    theme, setTheme, screen, vehicleContext, vehicleConfirmed, saveVehicle, sampleKey, auditId,
    scanStep: scan?.step ?? (quote ? 3 : 1), stage1Preview: scan?.stage1 ?? activeResult?.stage1,
    scanAuditedItems: scan?.auditedItems,
    shortCircuitReason: scan?.rejection ?? null, scanError: scan?.error, fast: scan?.fast,
    activePages: scan?.pages ?? quote?.pages ?? [], activeResult, reportVehicle: quote?.vehicle,
    isSampleFallback: activeResult?.isSampleFallback ?? false,
    fallbackMode, setFallbackMode, suspectItemId: mismatch?.suspectItemId,
    review, updateReview, summary, recentQuotes, openRecent,
    captureSheet, openCapture, closeCapture, activeUtility, setActiveUtility, closeUtility,
    teleprompterOpen, setTeleprompterOpen, shareOpen, setShareOpen, telemetryOpen, setTelemetryOpen,
    toast, showToast, startLiveAudit, startSampleAudit, handleStageAction,
  };
}
