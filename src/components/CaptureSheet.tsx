"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type PointerEvent } from "react";
import { Camera, Image as ImageIcon, LockKeyhole, Trash2, Undo2 } from "lucide-react";
import { SAMPLE_META, SAMPLES } from "../../data/samples";
import { applyMaskStrokesToPage, MAX_UPLOAD_PAGES, prepareUploadFiles, type PreparedPage } from "@/lib/image-prep";
import type { AuditSampleKey } from "@/types/audit";
import { SheetFrame, type SheetProps } from "./UtilitySheets";
import { ZoomControls, ZOOM_STEP } from "./ZoomControls";

export interface CaptureSheetProps extends SheetProps {
  initialPages?: PreparedPage[];
  sampleKey?: AuditSampleKey;
  passcodeRequired?: boolean;
  demoPasscode?: string;
  onDemoPasscodeChange?: (value: string) => void;
  onSubmitPages: (pages: PreparedPage[]) => void | Promise<void>;
  onTrySample: (key: AuditSampleKey) => void;
}

type Point = { x: number; y: number };
type Stroke = { points: Point[]; width: number };
const sampleChoices = [["corolla", "卡罗拉"], ["bmw", "宝马"], ["byd", "比亚迪"]] as const;
const brushPresets = [["细", 6], ["中", 12], ["粗", 22]] as const;
const emptyStrokes: Stroke[] = [];
const MAX_ZOOM = 3;

function paintStroke(context: CanvasRenderingContext2D, stroke: Stroke, start = 0) {
  const point = stroke.points[start];
  if (!point) return;
  context.strokeStyle = context.fillStyle = "#0F172A";
  context.lineWidth = stroke.width;
  context.lineCap = context.lineJoin = "round";
  context.beginPath();
  if (stroke.points.length === 1) {
    context.arc(point.x, point.y, stroke.width / 2, 0, Math.PI * 2);
    context.fill();
    return;
  }
  context.moveTo(point.x, point.y);
  for (let i = start + 1; i < stroke.points.length; i++) {
    context.lineTo(stroke.points[i].x, stroke.points[i].y);
  }
  context.stroke();
}

export function CaptureSheet(props: CaptureSheetProps) {
  return <SheetFrame open={props.open} onClose={props.onClose} closeLabel="取消"
    title="拍单 / 选图 · 端前涂抹隐私">
    {props.open && <CaptureContent {...props} />}
  </SheetFrame>;
}

function CaptureContent({
  sampleKey = "corolla", passcodeRequired = false, demoPasscode = "", onDemoPasscodeChange,
  initialPages = [], onSubmitPages, onTrySample, onClose,
}: CaptureSheetProps) {
  const [pages, setPages] = useState(initialPages);
  const [activeId, setActiveId] = useState<string | undefined>(initialPages[0]?.id);
  const [zoom, setZoom] = useState(1);
  const [dragMode, setDragMode] = useState(false);
  const canPan = zoom > 1 && dragMode;
  const [brushes, setBrushes] = useState<Record<string, Stroke[]>>({});
  const [brushSize, setBrushSize] = useState(10);
  const [busy, setBusy] = useState<"loading" | "submitting" | null>(null);
  const [error, setError] = useState("");
  const [picker, setPicker] = useState<AuditSampleKey>(sampleKey);
  const cameraInput = useRef<HTMLInputElement>(null);
  const pickerInput = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const pan = useRef<{ id: number; x: number; y: number } | null>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  const liveStroke = useRef<{ pointerId: number; pageId: string; stroke: Stroke } | null>(null);
  const active = pages.find(page => page.id === activeId);
  const activeStrokes = (activeId && brushes[activeId]) || emptyStrokes;
  const maxed = pages.length >= MAX_UPLOAD_PAGES;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const layer = viewport.current;
    if (!layer) return;
    function wheel(event: WheelEvent) {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      if (liveStroke.current || pan.current) return;
      setZoom(value => Math.min(MAX_ZOOM, Math.max(1, value - Math.sign(event.deltaY) * ZOOM_STEP)));
    }
    // React's delegated wheel listener is passive and cannot suppress browser zoom.
    layer.addEventListener("wheel", wheel, { passive: false });
    return () => layer.removeEventListener("wheel", wheel);
  }, [activeId]);

  useLayoutEffect(() => {
    pan.current = null;
    setZoom(1);
    setDragMode(false);
    viewport.current?.scrollTo({ top: 0, left: 0 });
  }, [activeId]);

  useLayoutEffect(() => {
    const surface = canvas.current;
    const context = surface?.getContext("2d");
    liveStroke.current = null;
    if (!surface || !context) return;
    context.clearRect(0, 0, surface.width, surface.height);
    activeStrokes.forEach(stroke => paintStroke(context, stroke));
  }, [activeId, activeStrokes]);

  async function selectFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (pending.current || !files.length || maxed) return;
    if (files.some(file => file.type === "application/pdf" || /\.pdf$/i.test(file.name))) {
      setError("初版暂不支持 PDF 上传，请直接拍照或选择报价单照片/截图。");
      return;
    }
    pending.current = true;
    setBusy("loading");
    setError("");
    try {
      const added = await prepareUploadFiles(files, pages.length, MAX_UPLOAD_PAGES);
      if (!mounted.current || !added.length) return;
      setPages(previous => [...previous, ...added]);
      setActiveId(added[0].id);
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error && /[\u4E00-\u9FFF]/.test(cause.message) ? cause.message
          : "无法读取图片，请尝试清晰的报价单照片或截图。");
      }
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  function removePage() {
    if (!activeId) return;
    setError("");
    const index = pages.findIndex(page => page.id === activeId);
    const remaining = pages.filter(page => page.id !== activeId).map((page, pageIndex) => ({ ...page, pageIndex }));
    setPages(remaining);
    setActiveId(remaining[Math.min(index, remaining.length - 1)]?.id);
    setBrushes(previous => {
      const next = { ...previous };
      delete next[activeId];
      return next;
    });
  }

  function pointerPoint(clientX: number, clientY: number, surface: HTMLCanvasElement): Point {
    const bounds = surface.getBoundingClientRect();
    return {
      x: (clientX - bounds.left) * surface.width / bounds.width,
      y: (clientY - bounds.top) * surface.height / bounds.height,
    };
  }

  function startGesture(event: PointerEvent<HTMLCanvasElement>) {
    if (!active || pending.current || !event.isPrimary || event.button !== 0 || liveStroke.current || pan.current) return;
    const surface = event.currentTarget;
    if (canPan && viewport.current) {
      const { scrollLeft, scrollTop } = viewport.current;
      pan.current = { id: event.pointerId, x: scrollLeft + event.clientX, y: scrollTop + event.clientY };
      surface.setPointerCapture(event.pointerId);
      return;
    }
    const context = surface.getContext("2d");
    if (!context) return;
    const stroke = {
      points: [pointerPoint(event.clientX, event.clientY, surface)],
      width: brushSize * surface.width / surface.getBoundingClientRect().width,
    };
    liveStroke.current = { pointerId: event.pointerId, pageId: active.id, stroke };
    surface.setPointerCapture(event.pointerId);
    paintStroke(context, stroke);
  }

  function moveGesture(event: PointerEvent<HTMLCanvasElement>) {
    if (pan.current?.id === event.pointerId && viewport.current) {
      viewport.current.scrollLeft = pan.current.x - event.clientX;
      viewport.current.scrollTop = pan.current.y - event.clientY;
      return;
    }
    const drawing = liveStroke.current;
    if (!drawing || event.pointerId !== drawing.pointerId) return;
    const surface = event.currentTarget;
    const context = surface.getContext("2d");
    if (!context) return;
    const start = drawing.stroke.points.length - 1;
    const events = event.nativeEvent.getCoalescedEvents?.();
    const points = events?.length ? events : [event];
    points.forEach(point => drawing.stroke.points.push(pointerPoint(point.clientX, point.clientY, surface)));
    paintStroke(context, drawing.stroke, start);
  }

  function finishGesture(event: PointerEvent<HTMLCanvasElement>) {
    if (pan.current?.id === event.pointerId) {
      pan.current = null;
      return;
    }
    const drawing = liveStroke.current;
    if (!drawing || event.pointerId !== drawing.pointerId) return;
    if (event.type === "pointerup") moveGesture(event);
    liveStroke.current = null;
    setBrushes(previous => ({
      ...previous, [drawing.pageId]: [...(previous[drawing.pageId] ?? []), drawing.stroke],
    }));
  }

  async function submit() {
    if (!pages.length || pending.current) return;
    pending.current = true;
    setBusy("submitting");
    setError("");
    try {
      const redacted: PreparedPage[] = [];
      for (const page of pages) {
        const strokes = brushes[page.id] ?? [];
        const unfinished = liveStroke.current?.pageId === page.id ? liveStroke.current.stroke : null;
        if (!strokes.length && !unfinished) {
          redacted.push(page);
          continue;
        }
        const mask = document.createElement("canvas");
        mask.width = page.width;
        mask.height = page.height;
        const context = mask.getContext("2d");
        if (!context) throw new Error("无法应用隐私涂抹。");
        try {
          strokes.forEach(stroke => paintStroke(context, stroke));
          if (unfinished) paintStroke(context, unfinished);
          redacted.push(await applyMaskStrokesToPage(page, mask));
        } finally {
          mask.width = mask.height = 0;
        }
      }
      if (!mounted.current) return;
      await onSubmitPages(redacted);
    } catch {
      if (mounted.current) setError("无法开始审计，请检查图片后重试。");
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  return <>
    <input ref={cameraInput} type="file" className="hidden" disabled={busy !== null || maxed}
      accept="image/*" capture="environment" onChange={selectFiles} />
    <input ref={pickerInput} type="file" className="hidden" disabled={busy !== null || maxed}
      accept="image/*" multiple onChange={selectFiles} />
    <div className="qr-capture-toolbar">
      <div className="flex flex-1 flex-wrap gap-1.5">
        <button type="button" className="custom-file-btn flex-1 justify-center"
          disabled={busy !== null || maxed} onClick={() => cameraInput.current?.click()}>
          <Camera size={14} aria-hidden="true" />
          {busy === "loading" ? "处理中…" : maxed ? "已达 3 页" : pages.length ? `续拍（${pages.length}/${MAX_UPLOAD_PAGES}）` : "直接拍照"}
        </button>
        <button type="button" className="custom-file-btn flex-1 justify-center"
          disabled={busy !== null || maxed} onClick={() => pickerInput.current?.click()}>
          <ImageIcon size={14} aria-hidden="true" />
          {busy === "loading" ? "处理中…" : maxed ? "已达 3 页" : pages.length ? "继续选图" : "选图（最多 3 页）"}
        </button>
      </div>
      {active && <button type="button" className="ms-close inline-flex items-center gap-1" onClick={removePage} disabled={busy !== null}><Trash2 size={12} aria-hidden="true" />移除此页</button>}
    </div>
    {pages.length > 0 && <div className="qr-filter" role="group" aria-label="报价单页码">
      {pages.map(page => <button type="button" key={page.id} aria-pressed={activeId === page.id} className="icon-pill-btn"
        disabled={busy !== null} onClick={() => setActiveId(page.id)}>第 {page.pageIndex + 1} 页</button>)}
    </div>}
    {active ? <>
      <div className="qr-capture-toolbar">
        <span className="doc-stage tabular">{active.width} × {active.height} · {(active.sizeBytes / 1000).toFixed(1)} KB</span>
        <div className="flex gap-1">
          <button type="button" className="ms-close inline-flex items-center gap-1" disabled={busy !== null || activeStrokes.length === 0}
            onClick={() => setBrushes(previous => ({ ...previous, [active.id]: activeStrokes.slice(0, -1) }))}><Undo2 size={12} aria-hidden="true" />撤销</button>
          <button type="button" className="ms-close" disabled={busy !== null || activeStrokes.length === 0}
            onClick={() => setBrushes(previous => ({ ...previous, [active.id]: [] }))}>清空涂抹</button>
        </div>
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-2 rounded-[10px] border border-[var(--line)] bg-[var(--surface-2)] px-2.5 py-1.5" role="group" aria-label="涂抹画笔粗细调节">
        <span className="text-[11px] font-medium text-[var(--ink-2)]">画笔粗细</span>
        <div className="flex gap-1">
          {brushPresets.map(([label, size]) => <button key={label} type="button" className="icon-pill-btn !px-2 !py-0.5 text-[11px]"
            aria-pressed={brushSize === size} disabled={busy !== null} onClick={() => setBrushSize(size)}>{label}</button>)}
        </div>
        <input type="range" min={4} max={28} step={1} value={brushSize} disabled={busy !== null}
          aria-label="涂抹画笔像素粗细"
          onChange={event => setBrushSize(Number(event.target.value))}
          className="h-1.5 min-w-[82px] flex-1 cursor-pointer accent-[var(--brand)]" />
        <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white/90" aria-hidden="true">
          <span className="rounded-full bg-[#0F172A]" style={{ width: `${Math.min(brushSize, 22)}px`, height: `${Math.min(brushSize, 22)}px` }} />
        </span>
        <span className="doc-stage tabular text-[10.5px]">{brushSize}px</span>
      </div>
      <div className="qr-capture-toolbar">
        <ZoomControls zoom={zoom} max={MAX_ZOOM} onChange={setZoom} />
        {zoom > 1 && <div className="qr-filter !mb-0" role="group" aria-label="预览操作">
          <button type="button" className="icon-pill-btn" aria-pressed={!dragMode} onClick={() => setDragMode(false)}>涂抹</button>
          <button type="button" className="icon-pill-btn" aria-pressed={dragMode} onClick={() => setDragMode(true)}>拖动查看</button>
        </div>}
      </div>
      <div ref={viewport} className="max-h-[360px] overflow-auto overscroll-contain">
        <div className="qr-brush-wrap" style={{ width: `min(${zoom * 100}%, ${active.width / active.height * 360 * zoom}px)` }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={active.dataUrl} alt={`待审计报价单第 ${active.pageIndex + 1} 页`} width={active.width} height={active.height} draggable={false} />
          <canvas ref={canvas} className="qr-brush" data-pan={canPan} width={active.width} height={active.height}
            aria-label={`第 ${active.pageIndex + 1} 页隐私涂抹画布`}
            onPointerDown={startGesture} onPointerMove={moveGesture} onPointerUp={finishGesture}
            onPointerCancel={finishGesture} onLostPointerCapture={finishGesture} />
        </div>
      </div>
    </> : <div className="paper-sheet">
      <div className="paper-head"><div className="paper-dealer">{SAMPLE_META[picker].vehicle} · 保养预估单</div></div>
      <div className="paper-meta"><span>车牌：<LockKeyhole size={10} className="inline" aria-label="已脱敏" /></span><span>手机：<LockKeyhole size={10} className="inline" aria-label="已脱敏" /></span></div>
      {SAMPLES[picker].stage1.lineItems.map(item => <div key={item.id} className="p-row">
        <span className="p-name">{item.seq}. {item.rawName}</span><span className="p-price tabular">¥{item.quotedPrice}</span>
      </div>)}
    </div>}
    <p className="mt-1.5 text-[11px] text-[var(--ink-3)]">
      支持单页或连续添加最多 3 页报价单照片，长边自动压缩至 1440px、每页小于 400 KB。
      {active && (canPan ? " 拖动查看细节，切回「涂抹」可遮挡隐私。" : " 在预览图上滑动即可本地涂抹车牌、姓名和手机号，可随时调细画笔。")}
    </p>
    {passcodeRequired && <label className="mt-2.5 block text-[11px] text-[var(--ink-2)]">
      <span>真实审单体验口令（体验下方内置样单免口令）</span>
      <input type="password" autoComplete="off" value={demoPasscode} disabled={busy !== null}
        placeholder="输入简历所附体验口令"
        onChange={event => onDemoPasscodeChange?.(event.target.value)}
        className="mt-1 w-full rounded-[10px] border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--ink-1)] outline-none focus:border-[var(--brand)]" />
    </label>}
    {error && <p className="mt-2 text-xs text-[var(--cut)]" role="alert">{error}</p>}
    <button type="button" className="ms-primary-btn" disabled={!pages.length || busy !== null || (passcodeRequired && !demoPasscode.trim())}
      onClick={submit}>{busy === "submitting" ? "正在合成隐私涂抹…" : "开始 AI 审计"}</button>
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <select aria-label="选择体验样单" className="icon-pill-btn" value={picker} disabled={busy !== null}
        onChange={event => setPicker(event.target.value as AuditSampleKey)}>
        {sampleChoices.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <button type="button" className="ms-close" disabled={busy !== null} onClick={() => { onClose(); onTrySample(picker); }}>体验示例单</button>
    </div>
  </>;
}

export default CaptureSheet;
