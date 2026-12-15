"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type PointerEvent } from "react";
import { FileUp, Image as ImageIcon, LockKeyhole, Trash2, Undo2 } from "lucide-react";
import { SAMPLE_META, SAMPLES } from "../../data/samples";
import { applyMaskStrokesToPage, MAX_UPLOAD_PAGES, prepareUploadFiles, type PreparedPage } from "@/lib/image-prep";
import type { AuditSampleKey } from "@/types/audit";
import type { CaptureSource } from "./HomeDashboard";
import { Segments, SheetFrame, type SheetProps } from "./UtilitySheets";

export interface CaptureSheetProps extends SheetProps {
  source?: CaptureSource;
  sampleKey?: AuditSampleKey;
  passcodeRequired?: boolean;
  demoPasscode?: string;
  onDemoPasscodeChange?: (value: string) => void;
  onSubmitPages: (pages: PreparedPage[]) => void | Promise<void>;
  onTrySample: (key: AuditSampleKey) => void;
}

type Point = { x: number; y: number };
type Stroke = { points: Point[]; width: number };
type Mode = "single" | "multi" | "album";
const modes = [["single", "单页拍单"], ["multi", "多页连拍"], ["album", "相册选图"]] as const;
const sampleChoices = [["corolla", "卡罗拉"], ["bmw", "宝马"], ["byd", "比亚迪"]] as const;
const emptyStrokes: Stroke[] = [];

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

export function CaptureSheet({ source = "camera", ...props }: CaptureSheetProps) {
  return <SheetFrame open={props.open} onClose={props.onClose} closeLabel="取消"
    title={source === "document" ? "导入微信电子报价单 / PDF" : "拍照扫描 · 端前涂抹隐私"}>
    {props.open && <CaptureContent key={source} source={source} {...props} />}
  </SheetFrame>;
}

function CaptureContent({
  source, sampleKey = "corolla", passcodeRequired = false, demoPasscode = "", onDemoPasscodeChange,
  onSubmitPages, onTrySample, onClose,
}: CaptureSheetProps) {
  const [mode, setMode] = useState<Mode>("single");
  const [pages, setPages] = useState<PreparedPage[]>([]);
  const [activeId, setActiveId] = useState<string>();
  const [brushes, setBrushes] = useState<Record<string, Stroke[]>>({});
  const [busy, setBusy] = useState<"loading" | "submitting" | null>(null);
  const [error, setError] = useState("");
  const [picker, setPicker] = useState<AuditSampleKey>(source === "document" ? "bmw" : sampleKey);
  const input = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  const liveStroke = useRef<{ pointerId: number; pageId: string; stroke: Stroke } | null>(null);
  const active = pages.find(page => page.id === activeId);
  const activeStrokes = (activeId && brushes[activeId]) || emptyStrokes;
  const isDocument = source === "document";
  const isSingle = !isDocument && mode === "single";
  const isCamera = !isDocument && mode !== "album";
  const maxed = !isSingle && pages.length === MAX_UPLOAD_PAGES;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useLayoutEffect(() => {
    const surface = canvas.current;
    const context = surface?.getContext("2d");
    liveStroke.current = null;
    if (!surface || !context) return;
    context.clearRect(0, 0, surface.width, surface.height);
    activeStrokes.forEach(stroke => paintStroke(context, stroke));
  }, [activeId, activeStrokes]);

  function changeMode(next: Mode) {
    if (pending.current || next === mode) return;
    if (next === "single" && pages.length > 1) {
      const keep = active ?? pages[0];
      if (!window.confirm(`切换到单页拍单将仅保留第 ${keep.pageIndex + 1} 页，其他 ${pages.length - 1} 页及其涂抹将被移除。确认切换？`)) return;
      setPages([{ ...keep, pageIndex: 0 }]);
      setActiveId(keep.id);
      setBrushes({ [keep.id]: brushes[keep.id] ?? [] });
    }
    setError("");
    setMode(next);
  }

  async function selectFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (pending.current || !files.length || maxed) return;
    pending.current = true;
    setBusy("loading");
    setError("");
    try {
      const added = await prepareUploadFiles(files, isSingle ? 0 : pages.length, isSingle ? 1 : MAX_UPLOAD_PAGES);
      if (!mounted.current || !added.length) return;
      if (isSingle && activeStrokes.length && !window.confirm("重新拍摄将替换当前页并清除该页的隐私涂抹。确认替换？")) return;
      setPages(isSingle ? added : [...pages, ...added]);
      if (isSingle) setBrushes({});
      setActiveId(added[0].id);
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error && /[\u4E00-\u9FFF]/.test(cause.message) ? cause.message
          : "无法读取文件。请尝试清晰的照片或未加密的 PDF。");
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

  function startStroke(event: PointerEvent<HTMLCanvasElement>) {
    if (!active || pending.current || !event.isPrimary || event.button !== 0 || liveStroke.current) return;
    const surface = event.currentTarget;
    const context = surface.getContext("2d");
    if (!context) return;
    const stroke = {
      points: [pointerPoint(event.clientX, event.clientY, surface)],
      width: 22 * surface.width / surface.getBoundingClientRect().width,
    };
    liveStroke.current = { pointerId: event.pointerId, pageId: active.id, stroke };
    surface.setPointerCapture(event.pointerId);
    paintStroke(context, stroke);
  }

  function moveStroke(event: PointerEvent<HTMLCanvasElement>) {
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

  function finishStroke(event: PointerEvent<HTMLCanvasElement>) {
    const drawing = liveStroke.current;
    if (!drawing || event.pointerId !== drawing.pointerId) return;
    if (event.type === "pointerup") moveStroke(event);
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
      if (mounted.current) onClose();
    } catch {
      if (mounted.current) setError("无法开始审计，请检查文件后重试。");
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  return <>
    {!isDocument && <Segments options={modes} value={mode} onChange={changeMode} label="拍单方式" />}
    {isDocument && <p className="mb-3 text-xs leading-relaxed text-[var(--ink-2)]">
      支持直接导入 4S 店发来的 PDF 预估单或电子长图，最多 3 页。可在本地涂抹隐私后再审计。
    </p>}
    <input ref={input} type="file" className="hidden" disabled={busy !== null || maxed}
      accept={isCamera ? "image/*" : "image/*,application/pdf"} capture={isCamera ? "environment" : undefined}
      multiple={!isSingle && !isCamera} onChange={selectFiles} />
    <div className="qr-capture-toolbar">
      <button type="button" className={`custom-file-btn ${isDocument && !pages.length ? "w-full justify-center !border-dashed !py-[18px]" : ""}`}
        disabled={busy !== null || maxed} onClick={() => input.current?.click()}>
        {isDocument ? <FileUp size={16} aria-hidden="true" /> : <ImageIcon size={14} aria-hidden="true" />}
        {busy === "loading" ? "正在处理文件…" : maxed ? "已达到 3 页上限" : isDocument ? (pages.length ? "添加 PDF / 电子报价单" : "点击选择 PDF / 电子报价单")
          : mode === "multi" ? "拍摄下一页" : mode === "album" ? "从相册选图 / PDF" : pages.length ? "重新拍摄" : "拍摄 / 选择单页工单"}
      </button>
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
      <div className="qr-brush-wrap" style={{ width: `min(100%, ${active.width / active.height * 360}px)` }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={active.dataUrl} alt={`待审计报价单第 ${active.pageIndex + 1} 页`} width={active.width} height={active.height} draggable={false} />
        <canvas ref={canvas} className="qr-brush" width={active.width} height={active.height}
          aria-label={`第 ${active.pageIndex + 1} 页隐私涂抹画布`}
          onPointerDown={startStroke} onPointerMove={moveStroke} onPointerUp={finishStroke}
          onPointerCancel={finishStroke} onLostPointerCapture={finishStroke} />
      </div>
    </> : !isDocument && <div className="paper-sheet">
      <div className="paper-head"><div className="paper-dealer">{SAMPLE_META[picker].vehicle} · 保养预估单</div></div>
      <div className="paper-meta"><span>车牌：<LockKeyhole size={10} className="inline" aria-label="已脱敏" /></span><span>手机：<LockKeyhole size={10} className="inline" aria-label="已脱敏" /></span></div>
      {SAMPLES[picker].stage1.lineItems.map(item => <div key={item.id} className="p-row">
        <span className="p-name">{item.seq}. {item.rawName}</span><span className="p-price tabular">¥{item.quotedPrice}</span>
      </div>)}
    </div>}
    <p className="mt-1.5 text-[11px] text-[var(--ink-3)]">
      {mode === "multi" && !isDocument ? "可连续拍摄工时单和配件单，最多合并 3 页。" : "长边压缩至 1440px 以内，每页小于 400 KB。"}
      {active && " 在预览上连续滑动可遮蔽车牌和手机号，涂抹在本地完成。"}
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
