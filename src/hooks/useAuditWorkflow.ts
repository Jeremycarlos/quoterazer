"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { SAMPLE_META } from "../../data/samples";
import { computeAuditSummary, formatMoney, type AuditReviewState, type AuditReviewSummary } from "@/components/DraggableAuditDrawer";
import { mileageText, type HomeUtility, type RecentQuote, type VehicleContext } from "@/components/HomeDashboard";
import type { ScanStep } from "@/components/LaserScanTransition";
import type { QuoteRazorScreen, QuoteRazorTheme, StageAction } from "@/components/PhoneFrameShell";
import type { PreparedPage } from "@/lib/image-prep";
import { readAuditStream } from "@/lib/audit-stream";
import { DetectedVehicleSchema, reportVehicle, type DetectedVehicle, type DetectionUsage } from "@/lib/audit-review";
import type {
  AuditedItem, AuditRequest, AuditSampleKey, FinalAuditResult, Stage1Output, VehicleTier,
} from "@/types/audit";

const MAX_HISTORY = 5;
const sampleByTier: Record<VehicleTier, AuditSampleKey> = {
  mainstream_ice: "corolla", luxury_bba: "bmw", new_energy_ev: "byd",
};

interface Upload {
  pages: PreparedPage[];
  detectionUsage?: DetectionUsage;
}

interface Scan extends Upload {
  step: ScanStep;
  fast: boolean;
  stage1?: Stage1Output;
  auditedItems?: AuditedItem[];
  rejection?: string;
  error?: string;
  passcodeError?: boolean;
}

interface Quote extends Upload {
  id: string;
  vehicle: VehicleContext;
  result: FinalAuditResult;
  noApiKeyFallback: boolean;
  review: AuditReviewState;
}

type Demo = "sum-mismatch" | "fallback";
type AuditSource = Upload | { key: AuditSampleKey; withScan: boolean; demo?: Demo };

function jsonHeaders(passcode = ""): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (passcode.trim()) headers["x-demo-passcode"] = encodeURIComponent(passcode.trim());
  return headers;
}

function recentQuote({ id, result, vehicle, pages, review }: Quote, summary = computeAuditSummary(result, review)): RecentQuote {
  const { detectedMeta: meta } = result.stage1;
  const { model, mileageKm, vehicleAgeYears } = reportVehicle(vehicle, meta);
  const mileage = mileageText(mileageKm, vehicleAgeYears);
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
  const [pendingPages, setPendingPages] = useState<PreparedPage[]>([]);
  const [pendingUsage, setPendingUsage] = useState<DetectionUsage>();
  const [detectedVehicle, setDetectedVehicle] = useState<DetectedVehicle>();
  const [sampleKey, setSampleKey] = useState<AuditSampleKey>("corolla");
  const [scan, setScan] = useState<Scan | null>(null);
  const [history, setHistory] = useState<(Quote & { recent: RecentQuote })[]>([]);
  const [auditId, setAuditId] = useState("");
  const [mismatch, setMismatch] = useState<ReturnType<typeof simulateMismatch>>(null);
  const [fallbackMode, setFallbackMode] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [activeUtility, setActiveUtility] = useState<HomeUtility | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [telemetryOpen, setTelemetryOpen] = useState(false);
  const [toast, setToast] = useState<{ message: string; id: number } | null>(null);
  const [demoPasscode, setDemoPasscode] = useState("");
  const request = useRef<AbortController | null>(null);
  const auditSequence = useRef(0);
  const toastSequence = useRef(0);

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (activeUtility !== "garage" || !pendingPages.length) {
      setDetectedVehicle(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    async function detectVehicle() {
      try {
        const { dataUrl } = pendingPages.find(page => page.pageIndex === 0) ?? pendingPages[0];
        const response = await fetch("/api/audit/detect-vehicle", {
          method: "POST", headers: jsonHeaders(demoPasscode), signal,
          body: JSON.stringify({ images: [{ dataUrl }] }),
        });
        const detected: DetectedVehicle = response.ok ? DetectedVehicleSchema.parse(await response.json()) : {};
        if (signal.aborted) return;
        const { usage } = detected;
        if (usage) setPendingUsage(previous => previous ? {
          calls: previous.calls + usage.calls,
          inputTokens: previous.inputTokens + usage.inputTokens,
          outputTokens: previous.outputTokens + usage.outputTokens,
          estimatedCostRmb: previous.estimatedCostRmb + usage.estimatedCostRmb,
        } : usage);
        setDetectedVehicle(detected);
      } catch {
        if (!signal.aborted) setDetectedVehicle({});
      }
    }
    void detectVehicle();
    return () => controller.abort();
  }, [activeUtility, pendingPages, demoPasscode]);

  const quote = history.find(entry => entry.id === auditId);
  const screen: QuoteRazorScreen = scan ? "scan" : quote ? "report" : "home";
  const editingLiveReport = screen === "report" && Boolean(quote && !quote.result.isSampleFallback && quote.pages.length > 0);
  const activeResult = mismatch?.result ?? quote?.result ?? null;
  const review = mismatch?.review ?? quote?.review;
  const summary = useMemo(() => activeResult && review ? computeAuditSummary(activeResult, review) : null, [activeResult, review]);
  const recentQuotes = useMemo(() => history.map(entry => entry.recent), [history]);

  function showToast(message: string) {
    setToast({ message, id: ++toastSequence.current });
  }

  function saveVehicle(context: VehicleContext, key = sampleByTier[context.vehicleTier]) {
    const nextContext = editingLiveReport && quote?.review.symptomActive
      ? { ...context, hasAbnormalSymptom: true } : context;
    setVehicleContext(nextContext);
    setVehicleConfirmed(true);
    setSampleKey(key);
    setActiveUtility(null);
    if (pendingPages.length) {
      void runAudit({ pages: pendingPages, detectionUsage: pendingUsage }, context);
    } else if (editingLiveReport && quote) {
      void runAudit({ pages: quote.pages, detectionUsage: quote.detectionUsage }, nextContext);
      showToast("已更新车况，正在重新审单…");
    } else if (screen === "report") {
      showToast("已保存车况，下次拍单时生效。");
    }
  }

  function closeUtility() {
    setActiveUtility(null);
    // Returning to edit the same upload keeps its detection calls.
    if (pendingPages.length) setCaptureOpen(true);
  }

  function openCapture() {
    setPendingUsage(undefined);
    setCaptureOpen(true);
  }

  function closeCapture() {
    setCaptureOpen(false);
    setPendingPages([]);
    setPendingUsage(undefined);
  }

  function closeSheets() {
    closeCapture();
    setActiveUtility(null);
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
    let noApiKeyFallback = false;
    const detectionUsage = "pages" in source ? source.detectionUsage : undefined;
    const fast = "key" in source && !source.withScan;
    if ("pages" in source) setScan({ pages, step: 1, fast });

    function post(path: string, body: AuditRequest | { sampleKey: AuditSampleKey; fast: boolean }) {
      const headers = jsonHeaders(path === "/api/audit" ? demoPasscode : "");
      headers.Accept = "text/event-stream";
      return fetch(path, { method: "POST", headers, body: JSON.stringify(body), signal });
    }

    function replay(key: AuditSampleKey) {
      vehicle = SAMPLE_META[key].vehicleContext;
      setSampleKey(key);
      pages = [];
      setScan({ pages, step: 1, fast });
      return post("/api/audit/sample", { sampleKey: key, fast });
    }

    function fail(message: string, passcodeError = false) {
      setScan({ pages, detectionUsage, step: 1, fast, error: message, passcodeError });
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
          noApiKeyFallback = true;
          showToast("未配置实时 API Key，正在回放同档车型的脱敏样单。");
          response = await replay(sampleByTier[vehicle.vehicleTier]);
          continue;
        }
        const isPasscodeError = response.status === 401 && error?.code === "PASSCODE_REQUIRED";
        fail(typeof error?.message === "string" && error.message ? error.message : "审单服务暂不可用，请稍后重试。", isPasscodeError);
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
              id, pages, detectionUsage, vehicle, result: event.result, noApiKeyFallback,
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
      setCaptureOpen(false);
      setPendingPages(pages);
      setActiveUtility("garage");
      return;
    }
    // Retry reuses the failed scan's pages. A new submission has its own array.
    return runAudit({ pages, detectionUsage: pages === scan?.pages ? scan.detectionUsage : undefined });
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
    shortCircuitReason: scan?.rejection ?? null, scanError: scan?.error, scanPasscodeError: Boolean(scan?.passcodeError), fast: scan?.fast,
    demoPasscode, setDemoPasscode,
    activePages: scan?.pages ?? quote?.pages ?? [], activeResult, reportVehicle: quote?.vehicle, detectionUsage: quote?.detectionUsage,
    editingLiveReport, isSampleFallback: quote?.noApiKeyFallback ?? false, fallbackMode, suspectItemId: mismatch?.suspectItemId,
    review, updateReview, summary, recentQuotes, openRecent,
    captureOpen, openCapture, closeCapture, pendingPages, detectedVehicle, activeUtility, setActiveUtility, closeUtility,
    shareOpen, setShareOpen, telemetryOpen, setTelemetryOpen,
    toast, showToast, startLiveAudit, startSampleAudit, handleStageAction,
  };
}
