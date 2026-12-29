"use client";

import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { Activity, Check, ChevronDown, ChevronLeft, CircleMinus, Crop, FileSearch, MessageSquare, Moon, Pencil, Share2, ShieldAlert, Sun, Tag } from "lucide-react";
import { evidenceHold, formatMoney, reportVehicle, reviewSumCheck } from "@/lib/audit-review";
import type { PreparedPage } from "@/lib/image-prep";
import type { AuditedItem, Box2D, FinalAuditResult, Verdict } from "@/types/audit";
import { mileageText, stageLabels, type VehicleContext } from "./HomeDashboard";
import type { QuoteRazorTheme } from "./PhoneFrameShell";
import { OriginalReceiptModal, SpatialReceiptCanvas, verdictPresentation } from "./SpatialReceiptCanvas";

export type DrawerDetent = "peek" | "half" | "full";

export interface AuditReviewState {
  checked: Readonly<Partial<Record<string, boolean>>>;
  editedPrices: Readonly<Partial<Record<string, number>>>;
  symptomActive: boolean;
}
export interface ReviewItem extends AuditedItem {
  price: number;
  checked: boolean;
}
export interface AuditReviewSummary {
  symptomActive: boolean;
  items: ReviewItem[];
  checked: ReviewItem[];
  kept: ReviewItem[];
  extractedTotal: number;
  printedTotal: number | null;
  sumMismatch: boolean;
  storePay: number;
  storeSavings: number;
  netSavingsMin: number;
  netSavingsMax: number;
}
export interface DraggableAuditDrawerProps {
  onAdjustBox?: (itemId: string, box2d: Box2D) => void;
  onRecheckItem?: (itemId: string) => void | Promise<boolean>;
  recheckingItemId?: string | null;
  result: FinalAuditResult;
  pages?: readonly PreparedPage[];
  vehicleContext?: VehicleContext;
  auditId?: string;
  suspectItemId?: string;
  notice?: string;
  review?: AuditReviewState;
  onReviewChange?: (review: AuditReviewState, summary: AuditReviewSummary) => void;
  onHeightChange?: (px: number) => void;
  initialDetent?: DrawerDetent;
  maskPii?: boolean;
  onMaskPiiChange?: (mask: boolean) => void;
  fallbackMode?: boolean;
  onEditVehicle?: () => void;
  theme: QuoteRazorTheme;
  onThemeChange: (theme: QuoteRazorTheme) => void;
  onBack: () => void;
  onOpenTelemetry: () => void;
  onOpenShare: (summary: AuditReviewSummary) => void;
  onOpenTeleprompter: (summary: AuditReviewSummary) => void;
  onAskItem?: (item: ReviewItem) => void;
  onToast?: (message: string) => void;
}

const emptyReview: AuditReviewState = { checked: {}, editedPrices: {}, symptomActive: false };
const inCents = (price: number) => Math.round(price * 100);
export { formatMoney };
export function netSavingsText({ netSavingsMin, netSavingsMax }: AuditReviewSummary) {
  return netSavingsMin === netSavingsMax ? formatMoney(netSavingsMax)
    : `${formatMoney(netSavingsMin)}–${formatMoney(netSavingsMax).slice(1)}`;
}

function reviewItem(item: AuditedItem, review: AuditReviewState): ReviewItem {
  const edited = Object.hasOwn(review.editedPrices, item.itemId) ? review.editedPrices[item.itemId] : undefined;
  const price = edited ?? item.quotedPrice;
  const checked = Object.hasOwn(review.checked, item.itemId) ? review.checked[item.itemId] : undefined;
  const current = { ...item, price, checked: checked ?? item.defaultCheckedToCut };

  if (review.symptomActive) {
    return {
      ...current, verdict: "verify_evidence", shortTag: "安全必核",
      safetyGuardTriggered: true, defaultCheckedToCut: false, checked: false,
      plainReason: item.symptomReason ?? (item.verdict === "verify_evidence" ? item.plainReason
        : "车辆有异常症状，请先核对故障码、检测记录和手册要求，再决定是否施工。"),
    };
  }

  if (price === item.quotedPrice) return current;
  if (item.verdict === "negotiate_or_diy" && price <= item.fairPriceMax) {
    return {
      ...current, verdict: "verify_evidence", shortTag: "需重新核价",
      defaultCheckedToCut: false, checked: checked ?? false,
      plainReason: price >= item.fairPriceMin
        ? "已按修改后金额重算，落入参考区间内，建议重新核实。"
        : "已按修改后金额重算，低于参考区间，建议重新核实规格和工时。",
    };
  }
  return { ...current, plainReason: item.verdict === "verify_evidence"
    ? `价格已修改，需重新核实。${item.plainReason}` : "价格已修改，需重新核实项目范围和报价。" };
}

export function computeAuditSummary(result: FinalAuditResult, review: AuditReviewState = emptyReview): AuditReviewSummary {
  const items = result.stage2.auditedItems.map(item => reviewItem(item, review));
  const checked = items.filter(item => item.checked);
  const kept = items.filter(item => !item.checked);
  const sumCheck = reviewSumCheck(items, result.stage2.sumCheck.printedTotal);
  const rawCut = inCents(reviewSumCheck(checked, null).extractedTotal);
  const diy = checked.filter(item => item.verdict === "negotiate_or_diy");
  const diyCost = (field: "fairPriceMin" | "fairPriceMax") => diy.reduce((sum, item) => sum + inCents(item[field]), 0);
  return {
    symptomActive: review.symptomActive, items, checked, kept, ...sumCheck,
    storePay: (inCents(sumCheck.extractedTotal) - rawCut) / 100, storeSavings: rawCut / 100,
    netSavingsMin: Math.max(0, rawCut - diyCost("fairPriceMax")) / 100,
    netSavingsMax: Math.max(0, rawCut - diyCost("fairPriceMin")) / 100,
  };
}

const badgeIcons = {
  cut: CircleMinus, diy: Tag, safety: ShieldAlert, verify: FileSearch, keep: Check,
};
const verdictIcons = {
  suggest_cut: CircleMinus, negotiate_or_diy: Tag, verify_evidence: FileSearch, standard_keep: Check,
};
const GENERIC_VERIFY_TAGS = new Set(["", "需索证核实", "索证核实", "核实", "待核实"]);
const confidenceLabels = { high: "高置信", medium: "中置信", low: "低置信" };
const detents: ReadonlyArray<readonly [DrawerDetent, string]> = [["peek", "看原单"], ["half", "同屏"], ["full", "全屏"]];

export function resolveAuditBadge(
  item: Pick<AuditedItem, "verdict" | "safetyGuardTriggered" | "shortTag">,
): { tone: keyof typeof badgeIcons; label: string } {
  if (item.safetyGuardTriggered) {
    return { tone: "safety", label: "安全必核" };
  }
  if (item.verdict === "verify_evidence") {
    const tag = item.shortTag.trim();
    const label = !GENERIC_VERIFY_TAGS.has(tag) && tag.length <= 10 ? tag : "核对周期/报价";
    return { tone: "verify", label };
  }
  const preset = verdictPresentation[item.verdict];
  return {
    tone: preset.tone as keyof typeof badgeIcons,
    label: preset.label,
  };
}

export function VerdictBadge({ verdict, label, tone }: { verdict: Verdict; label?: string; tone?: keyof typeof badgeIcons }) {
  const preset = verdictPresentation[verdict];
  const resolvedTone = tone ?? (preset.tone as keyof typeof badgeIcons);
  const Icon = tone ? badgeIcons[tone] : verdictIcons[verdict];
  return <span className={`s-pill sp-${resolvedTone} whitespace-nowrap`}><Icon size={11} aria-hidden="true" />{label ?? preset.label}</span>;
}

function PriceEditor({ item, flagged, onCommit }: { item: ReviewItem; flagged: boolean; onCommit: (price: number) => void }) {
  const [editing, setEditing] = useState(false);
  const cancelled = useRef(false);
  if (!editing) return <button type="button" className={`price-btn tabular ${flagged ? "flag" : ""}`}
    title="点击校准金额" onClick={() => { cancelled.current = false; setEditing(true); }}>
    {formatMoney(item.price)}{flagged && <Pencil size={10} aria-hidden="true" />}
  </button>;
  return <input className="inline-inp tabular" aria-label={`校准第 ${item.seq} 项金额`}
    type="text" inputMode="decimal" defaultValue={item.price} autoFocus
    onFocus={event => event.currentTarget.select()}
    onBlur={event => {
      const value = event.currentTarget.value.normalize("NFKC").trim();
      if (!cancelled.current && /^\d+(?:\.\d{0,2})?$/.test(value) && Number.isSafeInteger(inCents(Number(value)))) {
        onCommit(Number(value));
      }
      setEditing(false);
    }}
    onKeyDown={event => {
      if (event.key === "Escape") cancelled.current = true;
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        event.currentTarget.blur();
      }
    }} />;
}

function priceAdvisory(item: ReviewItem, ocrConfidence?: number) {
  if (item.confidence !== "low") return null;
  if (ocrConfidence !== undefined && ocrConfidence < 0.65) return "原图识别置信度偏低，请先核实金额";
  if (!item.matchedStandardId) return "暂无精准公开行情，仅作估算";
  return "行情置信度偏低，仅作估算";
}

function AuditCard({ item, symptomActive, spotlight, flagged, ocrConfidence, onFocusItem, onOpenCrop, onAskCopilot, onCheck, onEdit }: {
  item: ReviewItem; symptomActive: boolean; spotlight: boolean; flagged: boolean; ocrConfidence?: number; onFocusItem: () => void;
  onOpenCrop?: () => void; onAskCopilot?: () => void; onCheck: (checked: boolean) => void; onEdit: (price: number) => void;
}) {
  const checking = item.verdict === "verify_evidence";
  const badge = resolveAuditBadge(item);
  const advisory = priceAdvisory(item, ocrConfidence);
  return <article data-cid={item.itemId} className={`acard ${spotlight ? "spotlight" : ""}`}
    onClick={event => {
      if (!(event.target as Element).closest("input, button, summary, .ac-more-body")) onFocusItem();
    }}>
    <div className="ac-row">
      <input type="checkbox" className="ac-chk" aria-label={`勾选第 ${item.seq} 项 ${item.rawName}`}
        disabled={symptomActive} checked={item.checked} onChange={event => onCheck(event.target.checked)} />
      <div className="ac-main">
        <div className="ac-top">
          <button type="button" className="ac-name text-left" onClick={onFocusItem}>#{item.seq} {item.rawName}</button>
          <PriceEditor item={item} flagged={flagged} onCommit={onEdit} />
        </div>
        <div className="ac-sub">
          <VerdictBadge verdict={item.verdict} tone={badge.tone} label={badge.label} />
          <span className="ac-fair tabular text-right">
            {item.fairPriceMax > 0 ? `参考 ${formatMoney(item.fairPriceMin)}–${formatMoney(item.fairPriceMax).slice(1)}`
              : checking ? "核实后询价" : !advisory && "常规免做 ¥0"}
            {advisory && <span className="block">{advisory}</span>}
          </span>
        </div>
        <p className="ac-brief">{item.plainReason}</p>
        {checking && item.checked && <div className="ac-warn" role="status">
          {item.isSafetyRelated || item.safetyGuardTriggered
            ? `安全件提醒：${evidenceHold}。`
            : "请先核实项目范围、配件规格和工时，再确认是否调整。"}
        </div>}
        <div className="mt-1.5 flex items-start justify-between gap-2">
          <details className="ac-more !mt-0 flex-1 min-w-0">
            <summary>查看依据与置信度 <ChevronDown size={11} aria-hidden="true" /></summary>
            <div className="ac-more-body">
              <p>{item.citationNote}</p>
              <p>{confidenceLabels[item.confidence]} · {item.confidenceReason}</p>
              {item.lawCodes.length > 0 && <p>引用条款：{item.lawCodes.join("、")}</p>}
              {item.evWarrantyTip && <p className="mt-1 text-[var(--diy)]">{item.evWarrantyTip}</p>}
            </div>
          </details>
          <div className="flex shrink-0 items-center gap-1.5">
            {onAskCopilot && <button type="button" className="qr-card-ask-btn"
              aria-label={`就第 ${item.seq} 项 ${item.rawName} 问副驾`} onClick={onAskCopilot}>
              <MessageSquare size={11} aria-hidden="true" />问副驾
            </button>}
            {onOpenCrop && <button type="button" className="qr-card-crop-btn" onClick={onOpenCrop}>
              <Crop size={11} aria-hidden="true" />调框重识
            </button>}
          </div>
        </div>
      </div>
    </div>
  </article>;
}

function detentHeight(detent: DrawerDetent, stageHeight: number) {
  const max = Math.max(0, stageHeight - 6);
  if (detent === "full") return max;
  return Math.min(max, detent === "peek" ? 48 : Math.max(48, Math.round(stageHeight * 0.48)));
}

export function DraggableAuditDrawer(props: DraggableAuditDrawerProps) {
  // Editing a box replaces the result object on every move. Keep the gesture and spotlight mounted.
  return <AuditReport key={props.auditId ?? props.result.sampleKey} {...props} />;
}

function AuditReport({
  result, pages, vehicleContext, suspectItemId, review: controlledReview, onReviewChange, onHeightChange, initialDetent = "half",
  maskPii: controlledMask, onMaskPiiChange, fallbackMode = false, notice, onEditVehicle,
  onAdjustBox, onRecheckItem, recheckingItemId,
  theme, onThemeChange, onBack, onOpenTelemetry, onOpenShare, onOpenTeleprompter, onAskItem, onToast,
}: DraggableAuditDrawerProps) {
  const [localReview, setReview] = useState<AuditReviewState>(emptyReview);
  const [localMask, setMask] = useState(true);
  const [detent, setDetent] = useState<DrawerDetent>(initialDetent);
  const [height, setHeight] = useState(0);
  const [spotlight, setSpotlight] = useState<{ id: string; origin: "paper" | "card"; request: number } | null>(null);
  const [originalModal, setOriginalModal] = useState<{ mode: "view" | "crop"; itemId?: string | null } | null>(null);
  const splitStage = useRef<HTMLDivElement>(null);
  const drawerScroll = useRef<HTMLDivElement>(null);
  const keepFold = useRef<HTMLDetailsElement>(null);
  const previousItems = useRef(result.stage2.auditedItems);
  const heightRef = useRef(0);
  const heightListener = useRef(onHeightChange);
  const frame = useRef(0);
  const currentDetent = useRef(initialDetent);
  const drag = useRef<{ pointer: number; y: number; height: number } | null>(null);

  const draft = controlledReview ?? localReview;
  const vehicleHasSymptoms = vehicleContext?.hasAbnormalSymptom ?? false;
  const review = vehicleHasSymptoms ? { ...draft, symptomActive: true } : draft;
  const mask = controlledMask ?? localMask;
  const summary = computeAuditSummary(result, review);
  const lineItems = result.stage1.lineItems;
  const ocrById = new Map(lineItems.map(line => [line.id, line.ocrConfidence]));
  const suspectLine = summary.sumMismatch
    ? lineItems.find(line => line.id === suspectItemId) ??
      lineItems.filter(line => line.ocrConfidence < 0.75).sort((a, b) => a.ocrConfidence - b.ocrConfidence)[0]
    : undefined;
  const priority = summary.items.filter(item => item.verdict === "suggest_cut" || item.verdict === "negotiate_or_diy");
  const verify = summary.items.filter(item => item.verdict === "verify_evidence");
  const normal = summary.items.filter(item => item.verdict === "standard_keep");
  const { model: vehicle, mileageKm, vehicleAgeYears } = reportVehicle(vehicleContext, result.stage1.detectedMeta);
  const stage = stageLabels[result.stage2.maintenanceStage];
  const mileage = mileageText(mileageKm, vehicleAgeYears);
  const vehicleMeta = mileage ? `${stage} · ${mileage}` : stage;

  useLayoutEffect(() => { heightListener.current = onHeightChange; }, [onHeightChange]);
  useLayoutEffect(() => { heightListener.current?.(height); }, [height]);

  useLayoutEffect(() => {
    const element = splitStage.current;
    if (!element) return;
    const resize = () => {
      if (drag.current) return;
      cancelAnimationFrame(frame.current);
      const next = detentHeight(currentDetent.current, element.clientHeight);
      heightRef.current = next;
      setHeight(next);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => { cancelAnimationFrame(frame.current); observer.disconnect(); };
  }, []);

  useEffect(() => {
    // A recheck can move the focused card to another group, including the collapsed keep list.
    const refreshed = previousItems.current !== result.stage2.auditedItems;
    previousItems.current = result.stage2.auditedItems;
    if (!spotlight || (!refreshed && spotlight.origin !== "paper")) return;
    const card = Array.from(drawerScroll.current?.querySelectorAll<HTMLElement>("[data-cid]") ?? [])
      .find(element => element.dataset.cid === spotlight.id);
    const scroll = drawerScroll.current;
    if (!card || !scroll) return;
    if (keepFold.current?.contains(card)) keepFold.current.open = true;
    function centerCard() {
      if (!scroll || !card || scroll.clientHeight === 0) return;
      const top = scroll.scrollTop + card.getBoundingClientRect().top - scroll.getBoundingClientRect().top -
        (scroll.clientHeight - card.clientHeight) / 2;
      scroll.scrollTo({
        top, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
    }
    centerCard();
    let settleTimer: number | undefined;
    const observer = new ResizeObserver(() => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(centerCard, 80);
    });
    observer.observe(scroll);
    return () => {
      window.clearTimeout(settleTimer);
      observer.disconnect();
    };
  }, [spotlight, detent, result.stage2.auditedItems]);

  function publishHeight(next: number) {
    heightRef.current = next;
    setHeight(next);
  }

  function snap(next: DrawerDetent) {
    currentDetent.current = next;
    setDetent(next);
    cancelAnimationFrame(frame.current);
    const target = detentHeight(next, splitStage.current?.clientHeight ?? 0);
    const from = heightRef.current;
    if (from === target || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      publishHeight(target);
      return;
    }
    const start = performance.now();
    const animate = (now: number) => {
      const progress = Math.min(1, (now - start) / 220);
      publishHeight(from + (target - from) * (1 - (1 - progress) ** 3));
      if (progress < 1) frame.current = requestAnimationFrame(animate);
    };
    frame.current = requestAnimationFrame(animate);
  }

  function gripStart(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest("button")) return;
    cancelAnimationFrame(frame.current);
    drag.current = { y: event.clientY, height: heightRef.current, pointer: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function gripMove(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!active || active.pointer !== event.pointerId) return;
    const stageHeight = splitStage.current?.clientHeight ?? 0;
    const next = active.height + active.y - event.clientY;
    publishHeight(Math.min(detentHeight("full", stageHeight), Math.max(detentHeight("peek", stageHeight), next)));
  }

  function gripEnd(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    const ratio = heightRef.current / Math.max(1, splitStage.current?.clientHeight ?? 0);
    snap(event.type === "pointercancel" ? currentDetent.current : ratio < 0.28 ? "peek" : ratio < 0.74 ? "half" : "full");
  }

  function updateReview(next: AuditReviewState) {
    if (!controlledReview) setReview(next);
    onReviewChange?.(next, computeAuditSummary(result, next));
  }

  function toggleSymptoms() {
    const symptomActive = !review.symptomActive;
    updateReview({ ...review, checked: {}, symptomActive });
    drawerScroll.current?.scrollTo({ top: 0, behavior: "smooth" });
    onToast?.(symptomActive ? "已启安全熔断，全部项目需索证核实" : "已关闭熔断并恢复默认勾选");
  }

  function changeSpotlight(id: string, origin: "paper" | "card") {
    if ((origin === "paper" && detent === "peek") || (origin === "card" && detent === "full")) snap("half");
    setSpotlight(previous => ({ id, origin, request: (previous?.request ?? 0) + 1 }));
  }

  function clearSpotlight() {
    setSpotlight(null);
  }

  const canOpenOriginal = Boolean(pages && pages.length > 0);
  const canCropItems = canOpenOriginal && !fallbackMode && Boolean(onAdjustBox && onRecheckItem);

  function renderCard(item: ReviewItem) {
    return <AuditCard key={item.itemId} item={item} symptomActive={review.symptomActive} spotlight={spotlight?.id === item.itemId}
      flagged={suspectLine?.id === item.itemId} ocrConfidence={ocrById.get(item.itemId)}
      onFocusItem={() => changeSpotlight(item.itemId, "card")}
      onAskCopilot={onAskItem ? () => onAskItem(item) : undefined}
      onOpenCrop={canCropItems ? () => {
        setSpotlight(previous => ({ id: item.itemId, origin: "card", request: (previous?.request ?? 0) + 1 }));
        setOriginalModal({ mode: "crop", itemId: item.itemId });
      } : undefined}
      onCheck={checked => updateReview({ ...review, checked: { ...review.checked, [item.itemId]: checked } })}
      onEdit={price => {
        if (price === item.price) return;
        const checked = { ...review.checked };
        if (item.verdict === "negotiate_or_diy" && price <= item.fairPriceMax) delete checked[item.itemId];
        updateReview({ ...review, checked, editedPrices: { ...review.editedPrices, [item.itemId]: price } });
        onToast?.("已校准金额并重算");
      }} />;
  }

  return <section className="screen active" aria-label="审计报告">
    <header className="rep-nav">
      <button type="button" className="rep-nav-btn whitespace-nowrap" onClick={onBack}><ChevronLeft size={16} aria-hidden="true" />首页</button>
      <h1 className="rep-nav-title qr-report-title" title={`${vehicle} · 审计单`}>{vehicle} · 审计单</h1>
      <div className="rep-nav-actions">
        <button type="button" className="icon-pill-btn qr-report-telemetry" onClick={onOpenTelemetry} aria-label="查看 PM 评测轨迹"><Activity size={12} aria-hidden="true" />AI 轨迹</button>
        <button type="button" className="icon-pill-btn" onClick={() => onThemeChange(theme === "ferrari" ? "porsche" : "ferrari")}
          aria-label={theme === "ferrari" ? "切换保时捷竞速银" : "切换法拉利碳纤红"}>
          {theme === "ferrari" ? <Sun size={12} aria-hidden="true" /> : <Moon size={12} aria-hidden="true" />}
        </button>
      </div>
    </header>
    {notice && <div role="status" className="shrink-0 bg-verify-bg px-3 py-1 text-center text-[11px] text-verify">{notice}</div>}
    <div className="rep-kpi" style={{ borderBottom: 0 }}>
      <div>
        {onEditVehicle ? <button type="button" className="kpi-meta inline-flex items-center gap-1 hover:text-[var(--ink-1)]"
          onClick={onEditVehicle} aria-label={`${vehicleMeta}，修改车况信息`}>
          {vehicleMeta}<Pencil size={11} aria-hidden="true" />
        </button> : <div className="kpi-meta">{vehicleMeta}</div>}
        <div className="kpi-nums">
          <span className="kpi-net tabular" aria-label={`店内实付 ${formatMoney(summary.storePay)}`}>{formatMoney(summary.storePay)}</span>
          {summary.storePay < summary.extractedTotal && <span className="kpi-orig tabular">原单 {formatMoney(summary.extractedTotal)}</span>}
        </div>
      </div>
      <div className="kpi-save-box"><div className="kpi-save-k">扣自购预计净省</div><div className="kpi-save-v tabular">{netSavingsText(summary)}</div></div>
    </div>
    <div className="qr-kpi-controls">
      <button type="button" className={`r-pill ${review.symptomActive ? "active" : ""}`}
        disabled={vehicleHasSymptoms} title={vehicleHasSymptoms ? "车况已标记异常，全部项目需索证核实" : undefined}
        aria-pressed={review.symptomActive} onClick={toggleSymptoms}>{review.symptomActive ? "已按异常车况逐项核实" : "有异响/抖动/故障灯？"}</button>
      <label className="r-pill"><input type="checkbox" checked={mask} onChange={event => {
        if (controlledMask === undefined) setMask(event.target.checked);
        onMaskPiiChange?.(event.target.checked);
      }} />隐私脱敏</label>
    </div>
    <div ref={splitStage} className="split-stage">
      <SpatialReceiptCanvas drawerHeight={height} pages={pages} stage1={result.stage1} items={summary.items}
        sampleKey={result.sampleKey} spotlightId={spotlight?.id} spotlightRequest={spotlight?.request}
        onSpotlight={id => changeSpotlight(id, "paper")}
        onClearSpotlight={clearSpotlight}
        onOpenOriginal={canOpenOriginal ? (mode = "view", itemId) => setOriginalModal({ mode, itemId: itemId ?? spotlight?.id }) : undefined}
        maskPii={mask} fallbackMode={fallbackMode} />
      <div className="detent-drawer" style={{ height }}>
        <div className="drawer-grip" onPointerDown={gripStart} onPointerMove={gripMove}
          onPointerUp={gripEnd} onPointerCancel={gripEnd} onLostPointerCapture={gripEnd}>
          <div className="drawer-handle" />
          <div className="drawer-bar">
            <h2 className="drawer-title">待处理 {priority.length + verify.length} 项</h2>
            <div className="detent-pills" aria-label="清单高度">
              {detents.map(([key, label]) => <button type="button" key={key} aria-pressed={detent === key}
                className={`detent-btn ${detent === key ? "active" : ""}`} onClick={() => snap(key)}>{label}</button>)}
            </div>
          </div>
        </div>
        <div className="drawer-scroll" ref={drawerScroll} inert={detent === "peek" && height <= 48}>
          {summary.sumMismatch && summary.printedTotal !== null && <div className="sum-alert visible" role="status">
            <span>合计自检：明细相加 {formatMoney(summary.extractedTotal)} 与底栏 {formatMoney(summary.printedTotal)} 不符。
              {suspectLine ? `请先核对第 ${suspectLine.seq} 项，点击报价金额即可校准。` : "请核对下方明细，点击任意报价金额即可校准。"}
            </span>
            {Object.keys(review.editedPrices).length > 0 && <button type="button" className="icon-pill-btn" onClick={() => {
              updateReview({ ...review, editedPrices: {} });
              onToast?.("已恢复识别金额");
            }}>恢复</button>}
          </div>}
          {priority.length > 0 && <><h3 className="grp-title">优先处理 · 建议删减或自购（{priority.length}）</h3>{priority.map(renderCard)}</>}
          {verify.length > 0 && <><h3 className="grp-title mt-2">需进一步核实（{verify.length}）</h3>{verify.map(renderCard)}</>}
          {normal.length > 0 && <details className="normal-fold" ref={keepFold}>
            <summary>
              <span>手册常规必做（{normal.length} 项）</span>
              <span className="tabular font-semibold text-[var(--keep)]">
                {formatMoney(normal.reduce((sum, item) => sum + inCents(item.price), 0) / 100)} · <span className="lbl-open">展开</span><span className="lbl-close">收起</span>
              </span>
            </summary>
            <div className="px-2 pb-2 pt-1">{normal.map(renderCard)}</div>
          </details>}
          <p className="qr-disclaimer">本报告仅供消费比价与决策辅助。最终维保决定请以随车《保养手册》及实车检测数据为准。</p>
        </div>
      </div>
    </div>
    <footer className="report-dock">
      <div>
        <div className="text-[13px] font-semibold">已勾选删减 / 替换 {summary.checked.length} 项</div>
        <div className="tabular text-[11px] text-[var(--ink-3)]">店内当场少付 {formatMoney(summary.storeSavings)}</div>
      </div>
      <div className="qr-dock-actions">
        <button type="button" className="icon-pill-btn" aria-label="分享脱敏核价清单" onClick={() => onOpenShare(summary)}><Share2 size={14} aria-hidden="true" /></button>
        <button type="button" className="dock-cta" onClick={() => onOpenTeleprompter(summary)}><MessageSquare size={14} aria-hidden="true" />现场沟通副驾</button>
      </div>
    </footer>
    <OriginalReceiptModal
      open={Boolean(originalModal && pages && pages.length > 0)}
      initialMode={originalModal?.mode ?? "view"}
      initialItemId={originalModal?.itemId}
      pages={pages ?? []}
      stage1={result.stage1}
      defaultMaskPii={mask}
      fallbackMode={fallbackMode}
      onAdjustBox={onAdjustBox}
      onRecheckItem={onRecheckItem}
      recheckingItemId={recheckingItemId}
      onSelectSpotlight={id => changeSpotlight(id, "paper")}
      onClose={() => setOriginalModal(null)}
    />
  </section>;
}

export default DraggableAuditDrawer;
