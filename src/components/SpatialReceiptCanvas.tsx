"use client";

import { Fragment, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { LockKeyhole } from "lucide-react";
import { SAMPLE_META, SAMPLES } from "../../data/samples";
import type { PreparedPage } from "@/lib/image-prep";
import type { AuditSampleKey, Box2D, Stage1Output, Verdict } from "@/types/audit";
import type { ReviewItem } from "./DraggableAuditDrawer";
import { ZoomControls } from "./ZoomControls";

export const verdictPresentation: Record<Verdict, { tone: string; label: string }> = {
  suggest_cut: { tone: "cut", label: "建议删减" },
  negotiate_or_diy: { tone: "diy", label: "可自购" },
  verify_evidence: { tone: "verify", label: "需索证核实" },
  standard_keep: { tone: "keep", label: "手册常规" },
};

const chipColors: Record<string, CSSProperties> = {
  cut: { background: "#FEF2F2", color: "#B91C1C" },
  diy: { background: "#FFFBEB", color: "#B45309" },
  verify: { background: "#EFF6FF", color: "#1D4ED8" },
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
  maskPii = true, fallbackMode = false,
}: SpatialReceiptCanvasProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const topSpacer = useRef<HTMLDivElement>(null);
  const bottomSpacer = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [panning, setPanning] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [showOverlays, setShowOverlays] = useState(true);
  const sample = sampleKey ? SAMPLE_META[sampleKey] : undefined;
  const lines = stage1?.lineItems ?? (sampleKey ? SAMPLES[sampleKey].stage1.lineItems : []);
  const byId = new Map(items.map(item => [item.itemId, item]));
  const sampleItems = sampleKey ? new Map(SAMPLES[sampleKey].stage2.auditedItems.map(item => [item.itemId, item])) : undefined;
  const lowConfidence = lines.some(line => line.boxConfidence < 0.6);
  const fallback = fallbackMode || lowConfidence;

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
        left: zoom > 1 ? layer.scrollLeft + bounds.left - layer.getBoundingClientRect().left +
          (bounds.width - layer.clientWidth) / 2 : 0,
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
  }, [spotlightId, spotlightRequest, fallback, pages.length, sampleKey, lines.length, zoom, showOverlays]);

  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    suppressClick.current = false;
    if ((event.target as Element).closest(".receipt-tools")) return;
    drag.current = {
      id: event.pointerId, x: event.clientX, y: event.clientY, moved: false,
      left: event.currentTarget.scrollLeft, top: event.currentTarget.scrollTop,
    };
  }
  function movePan(event: PointerEvent<HTMLDivElement>) {
    const state = drag.current;
    if (!state || state.id !== event.pointerId) return;
    const dx = zoom > 1 ? event.clientX - state.x : 0;
    const dy = event.clientY - state.y;
    if (!state.moved && Math.hypot(dx, dy) > 5) {
      state.moved = true;
      suppressClick.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setPanning(true);
    }
    if (state.moved) {
      event.currentTarget.scrollTop = state.top - dy;
      event.currentTarget.scrollLeft = state.left - dx;
    }
  }
  function endPan(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setPanning(false);
  }

  return <div ref={viewport} className={`receipt-layer ${panning ? "dragging" : ""}`}
    style={{ bottom: drawerHeight }} tabIndex={0} role="region" aria-label="原始报价单"
    onPointerDown={startPan} onPointerMove={movePan} onPointerUp={endPan} onPointerCancel={endPan}
    onPointerLeave={event => { if (event.pointerType === "mouse" && !drag.current?.moved) endPan(event); }}
    onLostPointerCapture={event => {
      // Touch capture transfers from the pressed row to the viewport once panning starts.
      if (event.target !== event.currentTarget) return;
      endPan(event);
    }} onClickCapture={event => {
      if (suppressClick.current && event.detail > 0) {
        event.preventDefault();
        event.stopPropagation();
        suppressClick.current = false;
      }
    }}>
    <div className={`receipt-tools ${pages.length ? "sticky left-3 top-0 z-10 flex-wrap bg-[var(--bg-app)]" : ""}`}>
      {pages.length > 0 && <ZoomControls zoom={zoom} max={2.5} onChange={setZoom} />}
      {pages.length > 0 && !fallback && <button type="button" className="icon-pill-btn"
        aria-pressed={showOverlays} onClick={() => setShowOverlays(visible => !visible)}>
        {showOverlays ? "隐藏叠框" : "显示叠框"}
      </button>}
      <span className="text-[10.5px] text-[var(--ink-3)]">
        {pages.length > 1 && `共 ${pages.length} 页 · `}{zoom > 1 ? "拖动查看原单" : "可按住原单上下拖动"}
      </span>
    </div>
    {fallback && <div className="fallback-strip visible" role="status">
      {lowConfidence
        ? <><strong>定位防错位降级：</strong>该单明细密集或框位置信度偏低，已关闭叠框防误导，可放大原单或上拉清单核价。</>
        : <><strong>兜底模式：</strong>已关闭叠框防错位，请上拉清单核价。</>}
    </div>}
    <div ref={topSpacer} aria-hidden="true" />
    {pages.length > 0 ? [...pages].sort((a, b) => a.pageIndex - b.pageIndex).map((page, index) =>
      <Fragment key={page.id}>
        {index > 0 && <div className="qr-page-break">—— 第 {page.pageIndex + 1} 页 ——</div>}
        <div className="qr-photo" style={{ width: `${zoom * 100}%` }}>
          {/* Keep the displayed pixels identical to those sent to Stage 1. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={page.dataUrl} alt={`报价单第 ${page.pageIndex + 1} 页`} width={page.width} height={page.height} draggable={false} />
          {!fallback && showOverlays && lines.filter(line => line.pageIndex === page.pageIndex).map(line => {
            const item = byId.get(line.id);
            const verdict = item?.verdict ?? "standard_keep";
            const { tone, label } = verdictPresentation[verdict];
            return <button type="button" key={line.id} data-pid={line.id}
              className={`p-row qr-box hl-${tone} ${spotlightId === line.id ? "spotlight" : ""}`}
              style={{ ...boxStyle(line.box2d), bottom: "auto", borderBottom: 0 }}
              aria-label={`第 ${line.seq} 项，${line.rawName}`} onClick={() => onSpotlight?.(line.id)}>
              {verdict !== "standard_keep" && <span className="p-chip" style={chipColors[tone]}>#{line.seq}</span>}
              <span className="sr-only">{label}</span>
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
        const verdict = item?.verdict ?? sampleItems?.get(line.id)?.verdict ?? "standard_keep";
        const { tone, label } = verdictPresentation[verdict];
        const pageBreak = i > 0 && lines[i - 1].pageIndex !== line.pageIndex;
        return <Fragment key={line.id}>
          {pageBreak && <div className="qr-page-break">—— 第 {line.pageIndex + 1} 页（工时与耗材续页 · 自动拼接） ——</div>}
          <button type="button" className={`p-row ${fallback ? "no-hl" : `hl-${tone}`} ${spotlightId === line.id ? "spotlight" : ""}`}
            data-pid={line.id} onClick={() => onSpotlight?.(line.id)}>
            <span className="p-name">{line.seq}. {line.rawName}
              {!fallback && verdict !== "standard_keep" && <span className="p-chip" style={chipColors[tone]}>#{line.seq} {label}</span>}
            </span>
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
  </div>;
}

export default SpatialReceiptCanvas;
