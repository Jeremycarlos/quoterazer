"use client";

import { Fragment, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { Crop, Eye, EyeOff, LockKeyhole, Maximize2, Minus, Plus, RotateCcw, X } from "lucide-react";
import { ReactCrop, type PercentCrop } from "react-image-crop";
import "react-image-crop/dist/ReactCrop.css";
import { SAMPLE_META, SAMPLES } from "../../data/samples";
import { box2dToPercentCrop, percentCropToBox2d, type PreparedPage } from "@/lib/image-prep";
import type { AuditSampleKey, Box2D, Stage1Output, Verdict } from "@/types/audit";
import type { ReviewItem } from "./DraggableAuditDrawer";
import { trapDialogTabKey } from "./UtilitySheets";

export const verdictPresentation: Record<Verdict, { tone: string; label: string }> = {
  suggest_cut: { tone: "cut", label: "建议删减" },
  negotiate_or_diy: { tone: "diy", label: "可自购" },
  verify_evidence: { tone: "verify", label: "需索证核实" },
  standard_keep: { tone: "keep", label: "手册常规" },
};

export function boxStyle([yMin, xMin, yMax, xMax]: Box2D): CSSProperties {
  return {
    top: `${yMin / 10}%`, left: `${xMin / 10}%`,
    width: `${(xMax - xMin) / 10}%`, height: `${(yMax - yMin) / 10}%`,
  };
}

export interface SpatialReceiptCanvasProps {
  drawerHeight: number;
  pages?: readonly PreparedPage[];
  stage1?: Stage1Output;
  items?: readonly ReviewItem[];
  sampleKey?: AuditSampleKey;
  spotlightId?: string | null;
  spotlightRequest?: number;
  onSpotlight?: (itemId: string) => void;
  onClearSpotlight?: () => void;
  onOpenOriginal?: (mode?: "view" | "crop", itemId?: string | null) => void;
  maskPii?: boolean;
  fallbackMode?: boolean;
}

function SamplePii({ value, masked }: { value: string; masked: boolean }) {
  return <span className={`pii-box ${masked ? "masked" : ""}`}>
    <span className="pii-t tabular" aria-hidden={masked}>{masked ? "██████" : value}</span>
    {masked && <span className="pii-tag"><LockKeyhole size={9} aria-hidden="true" />脱敏</span>}
  </span>;
}

export function SpatialReceiptCanvas({
  drawerHeight, pages = [], stage1, items = [], sampleKey, spotlightId, spotlightRequest, onSpotlight,
  onClearSpotlight, onOpenOriginal, maskPii = true, fallbackMode = false,
}: SpatialReceiptCanvasProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const topSpacer = useRef<HTMLDivElement>(null);
  const bottomSpacer = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; y: number; top: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [panning, setPanning] = useState(false);
  const sample = sampleKey ? SAMPLE_META[sampleKey] : undefined;
  const lines = stage1?.lineItems ?? (sampleKey ? SAMPLES[sampleKey].stage1.lineItems : []);
  const byId = new Map(items.map(item => [item.itemId, item]));
  const hasSpotlight = Boolean(spotlightId);

  useEffect(() => {
    const layer = viewport.current;
    const before = topSpacer.current;
    const after = bottomSpacer.current;
    if (!layer || !before || !after) return;
    if (!spotlightId) {
      before.style.height = after.style.height = "";
      return;
    }
    function scrollPaperRowIntoView() {
      if (!layer || !before || !after || layer.clientHeight < 20) return;
      const row = Array.from(layer.querySelectorAll<HTMLElement>("[data-pid]"))
        .find(node => node.dataset.pid === spotlightId);
      if (!row) {
        before.style.height = after.style.height = "";
        return;
      }
      const bounds = row.getBoundingClientRect();
      const midpoint = layer.clientHeight / 2;
      const center = layer.scrollTop + bounds.top - layer.getBoundingClientRect().top +
        bounds.height / 2 - before.getBoundingClientRect().height;
      const topSpace = Math.max(0, midpoint - center);
      before.style.height = `${topSpace}px`;
      const target = Math.max(0, center + topSpace - midpoint);
      const padding = Number.parseFloat(window.getComputedStyle(layer).paddingBottom) || 0;
      after.style.height = `${Math.max(0, Math.ceil(target + layer.clientHeight - after.offsetTop - padding))}px`;
      layer.scrollTo({
        top: target,
        left: 0,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
    }
    const initialFrame = requestAnimationFrame(scrollPaperRowIntoView);
    let settleTimer: number | undefined;
    const observer = new ResizeObserver(() => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(scrollPaperRowIntoView, 80);
    });
    observer.observe(layer);
    return () => {
      cancelAnimationFrame(initialFrame);
      window.clearTimeout(settleTimer);
      observer.disconnect();
    };
  }, [spotlightId, spotlightRequest, fallbackMode, pages.length, sampleKey, lines.length]);

  // Mouse-only vertical pan; touch relies on native iOS momentum scrolling (`touch-action: pan-y`).
  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "mouse" || !event.isPrimary || event.button !== 0) return;
    suppressClick.current = false;
    drag.current = { id: event.pointerId, y: event.clientY, top: event.currentTarget.scrollTop, moved: false };
  }
  function movePan(event: PointerEvent<HTMLDivElement>) {
    const state = drag.current;
    if (!state || state.id !== event.pointerId) return;
    const dy = event.clientY - state.y;
    if (!state.moved && Math.abs(dy) > 5) {
      state.moved = true;
      suppressClick.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setPanning(true);
    }
    if (state.moved) event.currentTarget.scrollTop = state.top - dy;
  }
  function endPan(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setPanning(false);
  }

  function handleCanvasClick(event: React.MouseEvent<HTMLDivElement>) {
    if (!spotlightId || !onClearSpotlight) return;
    if ((event.target as Element).closest("[data-pid], button")) return;
    onClearSpotlight();
  }

  return <>
    <div ref={viewport} className={`receipt-layer ${panning ? "dragging" : ""}`}
      style={{ bottom: drawerHeight }} tabIndex={0} role="region" aria-label="原始报价单"
      onPointerDown={startPan} onPointerMove={movePan} onPointerUp={endPan} onPointerCancel={endPan}
      onPointerLeave={event => { if (event.pointerType === "mouse" && !drag.current?.moved) endPan(event); }}
      onLostPointerCapture={event => {
        if (event.target !== event.currentTarget) return;
        endPan(event);
      }}
      onClickCapture={event => {
        if (suppressClick.current && event.detail > 0) {
          event.preventDefault();
          event.stopPropagation();
          suppressClick.current = false;
        }
      }}
      onClick={handleCanvasClick}>
      {fallbackMode && <div className="fallback-strip visible" role="status">
        {pages.length > 0
          ? "低置信降级演示：识别置信度偏低时，请点击右下角「查看原图」放大人工核对每项金额。"
          : "低置信降级演示：识别置信度偏低时，请核对原单每项金额。"}
      </div>}
      <div ref={topSpacer} aria-hidden="true" />
      {pages.length > 0 ? [...pages].sort((a, b) => a.pageIndex - b.pageIndex).map((page, index) =>
        <Fragment key={page.id}>
          {index > 0 && <div className="qr-page-break">—— 第 {page.pageIndex + 1} 页 ——</div>}
          <div className="qr-photo" data-page={page.pageIndex}>
            {/* Keep the displayed pixels identical to those sent to Stage 1. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={page.dataUrl} alt={`报价单第 ${page.pageIndex + 1} 页`} width={page.width} height={page.height} draggable={false} />
            {!fallbackMode && lines.filter(line => line.pageIndex === page.pageIndex).map(line => {
              const focused = line.id === spotlightId;
              return <button type="button" key={line.id} data-pid={line.id}
                className={focused ? "qr-box qr-box-focus" : `qr-box qr-box-muted ${hasSpotlight ? "qr-box-dim" : ""}`}
                style={boxStyle(line.box2d)}
                aria-pressed={focused}
                aria-label={`第 ${line.seq} 项，${line.rawName}`}
                onClick={event => {
                  event.stopPropagation();
                  if (focused) onClearSpotlight?.();
                  else onSpotlight?.(line.id);
                }}>
                <span className="qr-box-tag">#{line.seq}</span>
              </button>;
            })}
            {maskPii && stage1?.privacyBoxes.filter(box => box.pageIndex === page.pageIndex).map((box, i) =>
              <span key={i} className="qr-pii" style={boxStyle(box.box2d)}>
                <span className="pii-tag" title="隐私已遮蔽"><LockKeyhole size={9} aria-label="已脱敏" /></span>
              </span>)}
          </div>
        </Fragment>
      ) : <div className="paper-sheet r-paper">
        <div className="paper-head">
          <div className="paper-dealer">{sample?.dealer ?? stage1?.detectedMeta.dealerName ?? "汽车维保报价单"}</div>
          <div className="paper-sub">
            {[sample?.docNo ?? stage1?.detectedMeta.docNo, sample?.date ?? stage1?.detectedMeta.docDate,
              `共 ${sample?.pages ?? stage1?.detectedMeta.pageCount ?? 1} 页`].filter(Boolean).join(" · ")}
          </div>
        </div>
        {sample && <div className="paper-meta">
          <span>车牌：<SamplePii value={sample.plate} masked={maskPii} /></span>
          <span>里程：<span className="tabular">{sample.mileageText.split(" · ")[0]}</span></span>
          <span>车主：<SamplePii value={sample.owner} masked={maskPii} /></span>
          <span>手机：<SamplePii value={sample.phone} masked={maskPii} /></span>
        </div>}
        {lines.map((line, i) => {
          const item = byId.get(line.id);
          const pageBreak = i > 0 && lines[i - 1].pageIndex !== line.pageIndex;
          const focused = spotlightId === line.id;
          return <Fragment key={line.id}>
            {pageBreak && <div className="qr-page-break">—— 第 {line.pageIndex + 1} 页（工时与耗材续页 · 自动拼接） ——</div>}
            <button type="button" className={focused ? "p-row spotlight" : "p-row"}
              data-pid={line.id} onClick={event => {
                event.stopPropagation();
                if (focused) onClearSpotlight?.();
                else onSpotlight?.(line.id);
              }}>
              <span className="p-name">{line.seq}. {line.rawName}</span>
              <span className="p-price tabular">¥{item?.price ?? line.quotedPrice}</span>
            </button>
          </Fragment>;
        })}
        <div className="paper-total"><span>工单底栏印刷合计</span>
          <span className="tabular">{(sample?.printedTotal ?? stage1?.detectedMeta.totalQuotedOnSheet) == null
            ? "未识别" : `¥${(sample?.printedTotal ?? stage1?.detectedMeta.totalQuotedOnSheet)?.toLocaleString("zh-CN")}`}</span>
        </div>
      </div>}
      <div ref={bottomSpacer} aria-hidden="true" />
    </div>
    {pages.length > 0 && onOpenOriginal && <button type="button" className="qr-view-original-btn"
      style={{ bottom: drawerHeight + 10 }}
      aria-label="全屏查看原图或框选重识"
      onClick={() => onOpenOriginal("view", spotlightId)}>
      <Maximize2 size={12} aria-hidden="true" />查看原图
    </button>}
  </>;
}

export interface OriginalReceiptModalProps {
  open: boolean;
  initialMode: "view" | "crop";
  initialItemId?: string | null;
  pages: readonly PreparedPage[];
  stage1?: Stage1Output;
  defaultMaskPii: boolean;
  fallbackMode?: boolean;
  onAdjustBox?: (itemId: string, box2d: Box2D) => void;
  onRecheckItem?: (itemId: string) => void | Promise<boolean>;
  recheckingItemId?: string | null;
  onSelectSpotlight?: (itemId: string) => void;
  onClose: () => void;
}

const MAX_LIGHTBOX_ZOOM = 2.5;
const LIGHTBOX_ZOOM_STEP = 0.5;

export function OriginalReceiptModal(props: OriginalReceiptModalProps) {
  if (!props.open || !props.pages.length) return null;
  return <OriginalReceiptModalBody {...props} />;
}

function OriginalReceiptModalBody({
  initialMode, initialItemId, pages, stage1, defaultMaskPii, fallbackMode = false,
  onAdjustBox, onRecheckItem, recheckingItemId, onSelectSpotlight, onClose,
}: OriginalReceiptModalProps) {
  const sortedPages = [...pages].sort((a, b) => a.pageIndex - b.pageIndex);
  const lines = stage1?.lineItems ?? [];
  const canCrop = !fallbackMode && Boolean(onAdjustBox && onRecheckItem && lines.length > 0);
  const defaultItemId = initialItemId && lines.some(line => line.id === initialItemId)
    ? initialItemId : lines[0]?.id ?? null;
  const initialLine = lines.find(line => line.id === defaultItemId);

  const [mode, setMode] = useState<"view" | "crop">(canCrop ? initialMode : "view");
  const [cropItemId, setCropItemId] = useState<string | null>(defaultItemId);
  const [pageIndex, setPageIndex] = useState<number>(initialLine?.pageIndex ?? sortedPages[0].pageIndex);
  const [localMask, setLocalMask] = useState(defaultMaskPii);
  const [zoom, setZoom] = useState(1);
  const [draft, setDraft] = useState<{ id: string; crop: PercentCrop } | null>(null);
  const [initialBoxes, setInitialBoxes] = useState<Record<string, Box2D>>(() =>
    Object.fromEntries(lines.map(line => [line.id, [...line.box2d] as Box2D])));

  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const lastTap = useRef(0);

  useEffect(() => {
    const previous = typeof document === "undefined" ? null : document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (typeof HTMLElement !== "undefined" && previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  const activePage = sortedPages.find(page => page.pageIndex === pageIndex) ?? sortedPages[0];
  const pageLines = lines.filter(line => line.pageIndex === activePage.pageIndex);
  const effectiveMode: "view" | "crop" = canCrop ? mode : "view";
  // Strictly resolve crop selection against the currently displayed page so confirmation never rechecks a hidden page.
  const activeLine = effectiveMode === "crop" ? pageLines.find(line => line.id === cropItemId) : undefined;
  const isBusy = Boolean(recheckingItemId);

  useEffect(() => {
    if (effectiveMode !== "crop" || !activeLine?.id) return;
    const stage = stageRef.current;
    if (!stage) return;
    const frame = requestAnimationFrame(() => {
      const target = Array.from(stage.querySelectorAll<HTMLElement>("[data-pid]"))
        .find(node => node.dataset.pid === activeLine.id);
      if (!target || stage.clientHeight < 20) return;
      const bounds = target.getBoundingClientRect();
      const stageBounds = stage.getBoundingClientRect();
      const top = Math.max(0, stage.scrollTop + bounds.top - stageBounds.top - (stage.clientHeight - bounds.height) / 2);
      stage.scrollTo({
        top,
        behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? "instant" : "smooth",
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [effectiveMode, activeLine?.id, activePage.pageIndex]);

  function enterCropFor(itemId: string) {
    if (!canCrop || isBusy) return;
    const target = lines.find(line => line.id === itemId);
    if (!target) return;
    setCropItemId(target.id);
    setPageIndex(target.pageIndex);
    setMode("crop");
    setZoom(1);
    setDraft(null);
    setInitialBoxes(prev => prev[target.id] ? prev : { ...prev, [target.id]: [...target.box2d] as Box2D });
    onSelectSpotlight?.(target.id);
  }

  function toggleMode() {
    if (!canCrop || isBusy) return;
    if (effectiveMode === "crop") {
      setMode("view");
      setDraft(null);
      return;
    }
    // Prefer an item on the currently displayed page before falling back to another page.
    const targetOnPage = pageLines.find(line => line.id === cropItemId) ?? pageLines[0];
    if (targetOnPage) {
      enterCropFor(targetOnPage.id);
      return;
    }
    setCropItemId(null);
    setMode("crop");
    setZoom(1);
    setDraft(null);
  }

  function switchPage(nextPageIndex: number) {
    setPageIndex(nextPageIndex);
    setDraft(null);
    const nextPageLines = lines.filter(line => line.pageIndex === nextPageIndex);
    const matched = nextPageLines.find(line => line.id === cropItemId) ?? nextPageLines[0] ?? null;
    setCropItemId(matched?.id ?? null);
    if (effectiveMode === "crop" && matched) {
      setInitialBoxes(prev => prev[matched.id] ? prev : { ...prev, [matched.id]: [...matched.box2d] as Box2D });
      onSelectSpotlight?.(matched.id);
    }
  }

  function resetCurrentBox() {
    if (!activeLine || isBusy) return;
    const saved = initialBoxes[activeLine.id];
    if (!saved) return;
    setDraft(null);
    onAdjustBox?.(activeLine.id, saved);
  }

  async function confirmRecheck() {
    if (!activeLine || !onRecheckItem || isBusy) return;
    const ok = await onRecheckItem(activeLine.id);
    if (ok) onClose();
  }

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape" && !isBusy) {
      event.stopPropagation();
      onClose();
    }
    trapDialogTabKey(event, dialogRef.current);
  }

  function handleStageClick() {
    if (effectiveMode !== "view") return;
    const now = Date.now();
    if (now - lastTap.current < 280) {
      setZoom(value => value > 1 ? 1 : 2);
      stageRef.current?.scrollTo({ top: 0, left: 0 });
    }
    lastTap.current = now;
  }

  const hasPrivacyBoxes = (stage1?.privacyBoxes.length ?? 0) > 0;
  const activeCrop: PercentCrop | undefined = activeLine
    ? (draft?.id === activeLine.id ? draft.crop : { unit: "%", ...box2dToPercentCrop(activeLine.box2d) })
    : undefined;

  return <div ref={dialogRef} className="qr-lightbox" role="dialog" aria-modal="true" aria-label={effectiveMode === "crop" ? "全屏框选重识" : "全屏查看原图"} onKeyDown={handleKeys}>
    <header className="qr-lightbox-head">
      <button ref={closeRef} type="button" className="qr-lb-btn" disabled={isBusy} onClick={onClose}>
        <X size={14} aria-hidden="true" />关闭
      </button>
      <div className="flex items-center gap-1.5">
        {hasPrivacyBoxes && <button type="button" className={`qr-lb-btn ${localMask ? "qr-lb-btn-safe" : "qr-lb-btn-warn"}`}
          aria-pressed={localMask} onClick={() => setLocalMask(value => !value)}>
          {localMask ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />}
          {localMask ? "隐私已遮" : "显示原字"}
        </button>}
        {canCrop && <button type="button" className={`qr-lb-btn ${effectiveMode === "crop" ? "qr-lb-btn-active" : ""}`}
          disabled={isBusy} aria-pressed={effectiveMode === "crop"} onClick={toggleMode}>
          <Crop size={12} aria-hidden="true" />{effectiveMode === "crop" ? "纯看原图" : "框选重识"}
        </button>}
      </div>
    </header>

    {sortedPages.length > 1 && <div className="qr-lightbox-pages" role="group" aria-label="切换原单页码">
      {sortedPages.map(page => <button key={page.id} type="button"
        className={`qr-lb-btn ${page.pageIndex === activePage.pageIndex ? "qr-lb-btn-active" : ""}`}
        aria-pressed={page.pageIndex === activePage.pageIndex}
        disabled={isBusy}
        onClick={() => switchPage(page.pageIndex)}>第 {page.pageIndex + 1} 页</button>)}
    </div>}

    {effectiveMode === "crop" && <div className="qr-lightbox-hint" role="status">
      {activeLine
        ? <>正在调整 <strong>#{activeLine.seq} {activeLine.rawName}</strong> · 拖动四角精准框住该项目后点击确认重识</>
        : "当前页暂无可框选的识别项，请切换至含明细页或返回纯看原图"}
    </div>}

    <div ref={stageRef} className="qr-lightbox-stage" onClick={handleStageClick}>
      <div className="qr-photo qr-lightbox-photo" data-page={activePage.pageIndex}
        style={{ width: effectiveMode === "view" ? `${zoom * 100}%` : "100%" }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={activePage.dataUrl} alt={`原图第 ${activePage.pageIndex + 1} 页`}
          width={activePage.width} height={activePage.height} draggable={false} />
        {effectiveMode === "crop" && pageLines.map(line => {
          if (line.id !== activeLine?.id) {
            return <button key={line.id} type="button" data-pid={line.id}
              className="qr-box qr-box-muted qr-box-dim" style={boxStyle(line.box2d)}
              disabled={isBusy} aria-label={`切换框选第 ${line.seq} 项`}
              onClick={event => {
                event.stopPropagation();
                enterCropFor(line.id);
              }}>
              <span className="qr-box-tag">#{line.seq}</span>
            </button>;
          }
          return activeCrop ? <ReactCrop key={line.id} className="qr-active-crop" crop={activeCrop}
            keepSelection minWidth={1} minHeight={1} disabled={isBusy}
            onChange={(_, nextPercent) => {
              setDraft({ id: line.id, crop: nextPercent });
              onAdjustBox?.(line.id, percentCropToBox2d(nextPercent));
            }}
            renderSelectionAddon={() => <span className="qr-active-label" data-pid={line.id}>
              <span className="qr-box-tag">#{line.seq}</span>
            </span>} /> : null;
        })}
        {localMask && stage1?.privacyBoxes.filter(box => box.pageIndex === activePage.pageIndex).map((box, i) =>
          <span key={i} className="qr-pii" style={boxStyle(box.box2d)}>
            <span className="pii-tag" title="隐私已遮蔽"><LockKeyhole size={9} aria-label="已脱敏" /></span>
          </span>)}
      </div>
    </div>

    <footer className="qr-lightbox-foot">
      {effectiveMode === "crop" ? <>
        <button type="button" className="qr-lb-btn" disabled={isBusy || !activeLine} onClick={resetCurrentBox}>
          <RotateCcw size={12} aria-hidden="true" />重置选框
        </button>
        <button type="button" className="qr-lb-primary" disabled={isBusy || !activeLine} onClick={() => void confirmRecheck()}>
          {!activeLine ? "本页无可重识项" : recheckingItemId === activeLine.id ? "重识中…" : `确认重识 #${activeLine.seq}`}
        </button>
      </> : <>
        <div className="flex items-center gap-1.5" role="group" aria-label="原图缩放">
          <button type="button" className="qr-lb-btn" aria-label="缩小" disabled={zoom <= 1}
            onClick={() => setZoom(v => Math.max(1, +(v - LIGHTBOX_ZOOM_STEP).toFixed(1)))}>
            <Minus size={13} aria-hidden="true" />
          </button>
          <span className="tabular w-11 text-center text-[11.5px] text-slate-200">{Math.round(zoom * 100)}%</span>
          <button type="button" className="qr-lb-btn" aria-label="放大" disabled={zoom >= MAX_LIGHTBOX_ZOOM}
            onClick={() => setZoom(v => Math.min(MAX_LIGHTBOX_ZOOM, +(v + LIGHTBOX_ZOOM_STEP).toFixed(1)))}>
            <Plus size={13} aria-hidden="true" />
          </button>
        </div>
        {canCrop ? <button type="button" className="qr-lb-primary" onClick={toggleMode}>
          <Crop size={13} aria-hidden="true" />框选重识
        </button> : <span className="text-[11px] text-slate-400">双击图片可快速缩放</span>}
      </>}
    </footer>
  </div>;
}

export default SpatialReceiptCanvas;
