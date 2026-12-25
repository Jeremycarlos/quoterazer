"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent, type PointerEvent } from "react";
import { Camera, ChevronLeft, Eraser, Image as ImageIcon, Plus, RotateCw, Trash2, Undo2, Upload, X } from "lucide-react";
import {
  applyMaskStrokesToPage, captureVideoFrameToPage, MAX_UPLOAD_PAGES, prepareImageFile,
  prepareUploadFiles, rotatePage90, type PreparedPage,
} from "@/lib/image-prep";
import { trapDialogTabKey, type SheetProps } from "./UtilitySheets";
import { ZoomControls, ZOOM_STEP } from "./ZoomControls";

export interface CaptureSheetProps extends SheetProps {
  initialPages?: PreparedPage[];
  passcodeRequired?: boolean;
  demoPasscode?: string;
  onDemoPasscodeChange?: (value: string) => void;
  onTrySample?: () => void;
  onSubmitPages: (pages: PreparedPage[]) => void | Promise<void>;
}

type Point = { x: number; y: number };
type Stroke = { points: Point[]; width: number };
type CameraStatus = "desktop" | "starting" | "live" | "native_only";

const brushPresets = [["细", 6], ["中", 12], ["粗", 22]] as const;
const emptyStrokes: Stroke[] = [];
const MAX_ZOOM = 3;

export function rotateStroke90(
  stroke: Stroke, oldWidth: number, oldHeight: number, newWidth: number, newHeight: number,
): Stroke {
  const scaleX = oldHeight > 0 ? newWidth / oldHeight : 1;
  const scaleY = oldWidth > 0 ? newHeight / oldWidth : 1;
  const scaleW = (scaleX + scaleY) / 2;
  return {
    width: Math.max(1, stroke.width * scaleW),
    points: stroke.points.map(point => ({
      x: (oldHeight - point.y) * scaleX,
      y: point.x * scaleY,
    })),
  };
}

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

function isCoarsePointerDevice(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia?.("(pointer: coarse)")?.matches ?? false;
}

function canAttemptLiveRearCamera(): boolean {
  if (!isCoarsePointerDevice() || typeof navigator === "undefined") return false;
  return Boolean(navigator.mediaDevices?.getUserMedia);
}

export function CaptureSheet(props: CaptureSheetProps) {
  if (!props.open) return null;
  return <CaptureFullscreen {...props} />;
}

function CaptureFullscreen({
  onClose, passcodeRequired = false, demoPasscode = "", onDemoPasscodeChange,
  initialPages = [], onTrySample, onSubmitPages,
}: CaptureSheetProps) {
  const [pages, setPages] = useState(initialPages);
  const [activeId, setActiveId] = useState<string | undefined>(initialPages[0]?.id);
  const [view, setView] = useState<"viewfinder" | "confirm">(initialPages.length > 0 ? "confirm" : "viewfinder");
  const [cameraStatus, setCameraStatus] = useState<CameraStatus>("desktop");
  const [shutterFlash, setShutterFlash] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [maskMode, setMaskMode] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [dragMode, setDragMode] = useState(false);
  const [brushes, setBrushes] = useState<Record<string, Stroke[]>>({});
  const [brushSize, setBrushSize] = useState(10);
  const [busy, setBusy] = useState<"loading" | "rotating" | "submitting" | null>(null);
  const [error, setError] = useState("");

  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const pickerInput = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const pan = useRef<{ id: number; x: number; y: number } | null>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  const liveStroke = useRef<{ pointerId: number; pageId: string; stroke: Stroke } | null>(null);

  const active = pages.find(page => page.id === activeId) ?? pages[0];
  const activeStrokes = (active && brushes[active.id]) || emptyStrokes;
  const maxed = pages.length >= MAX_UPLOAD_PAGES;
  const canPan = maskMode && zoom > 1 && dragMode;

  useEffect(() => {
    mounted.current = true;
    const previous = typeof document === "undefined" ? null : document.activeElement;
    return () => {
      mounted.current = false;
      if (typeof HTMLElement !== "undefined" && previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    closeRef.current?.focus();
  }, [view]);

  // Manage live rear camera stream strictly on touch/coarse devices while retaining native camera capture fallback.
  useEffect(() => {
    function stopStream() {
      streamRef.current?.getTracks().forEach(track => track.stop());
      streamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
    }

    if (view !== "viewfinder") {
      stopStream();
      return;
    }
    if (!isCoarsePointerDevice()) {
      stopStream();
      setCameraStatus("desktop");
      return;
    }
    if (!canAttemptLiveRearCamera()) {
      stopStream();
      setCameraStatus("native_only");
      return;
    }

    let cancelled = false;
    setCameraStatus("starting");

    async function startCamera() {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { exact: "environment" },
            width: { ideal: 2560 },
            height: { ideal: 1920 },
          },
        });
        if (cancelled) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        streamRef.current = stream;
        if (!videoRef.current) throw new Error("Camera preview element unavailable");
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        if (!cancelled) setCameraStatus("live");
      } catch {
        stopStream();
        if (!cancelled) setCameraStatus("native_only");
      }
    }

    void startCamera();
    return () => {
      cancelled = true;
      stopStream();
    };
  }, [view]);

  useEffect(() => {
    const layer = viewport.current;
    if (!layer || !maskMode) return;
    function wheel(event: WheelEvent) {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      if (liveStroke.current || pan.current) return;
      setZoom(value => Math.min(MAX_ZOOM, Math.max(1, value - Math.sign(event.deltaY) * ZOOM_STEP)));
    }
    layer.addEventListener("wheel", wheel, { passive: false });
    return () => layer.removeEventListener("wheel", wheel);
  }, [active?.id, maskMode]);

  useLayoutEffect(() => {
    pan.current = null;
    setZoom(1);
    setDragMode(false);
    viewport.current?.scrollTo({ top: 0, left: 0 });
  }, [active?.id, maskMode]);

  useLayoutEffect(() => {
    const surface = canvas.current;
    const context = surface?.getContext("2d");
    liveStroke.current = null;
    if (!surface || !context) return;
    context.clearRect(0, 0, surface.width, surface.height);
    activeStrokes.forEach(stroke => paintStroke(context, stroke));
  }, [active?.id, active?.width, active?.height, activeStrokes, view]);

  async function ingestFiles(files: File[]) {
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
      setMaskMode(false);
      setView("confirm");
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

  function selectFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    void ingestFiles(files);
  }

  async function handleShutter() {
    if (busy !== null || maxed) return;
    if (cameraStatus !== "live" || !videoRef.current) {
      if (cameraStatus === "native_only" || cameraStatus === "starting") cameraInput.current?.click();
      else pickerInput.current?.click();
      return;
    }
    pending.current = true;
    setBusy("loading");
    setError("");
    setShutterFlash(true);
    window.setTimeout(() => { if (mounted.current) setShutterFlash(false); }, 200);
    try {
      const track = streamRef.current?.getVideoTracks()[0];
      const ImageCaptureCtor = (globalThis as { ImageCapture?: new (t: MediaStreamTrack) => { takePhoto?: () => Promise<Blob> } }).ImageCapture;
      let captured: PreparedPage | undefined;
      if (track && ImageCaptureCtor) {
        try {
          const cap = new ImageCaptureCtor(track);
          if (cap.takePhoto) {
            const blob = await cap.takePhoto();
            const file = new File([blob], `capture-${pages.length + 1}.jpg`, { type: blob.type || "image/jpeg" });
            captured = await prepareImageFile(file, pages.length);
          }
        } catch {
          // Fall back cleanly to video frame capture.
        }
      }
      if (!captured && videoRef.current) {
        captured = captureVideoFrameToPage(videoRef.current, pages.length);
      }
      if (!mounted.current || !captured) return;
      setPages(previous => [...previous, captured]);
      setActiveId(captured.id);
      setMaskMode(false);
      setView("confirm");
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error && /[\u4E00-\u9FFF]/.test(cause.message) ? cause.message : "拍照失败，请重试或改用系统相机。");
      }
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  async function handleRotate() {
    if (!active || pending.current || busy !== null) return;
    pending.current = true;
    setBusy("rotating");
    setError("");
    const oldWidth = active.width;
    const oldHeight = active.height;
    try {
      const rotated = await rotatePage90(active);
      if (!mounted.current) return;
      setPages(previous => previous.map(page => page.id === active.id ? rotated : page));
      setBrushes(previous => {
        const existing = previous[active.id];
        if (!existing?.length) return previous;
        return {
          ...previous,
          [active.id]: existing.map(stroke => rotateStroke90(stroke, oldWidth, oldHeight, rotated.width, rotated.height)),
        };
      });
    } catch {
      if (mounted.current) setError("旋转图片失败，请重试。");
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  function removePage() {
    if (!active) return;
    setError("");
    const index = pages.findIndex(page => page.id === active.id);
    const remaining = pages.filter(page => page.id !== active.id).map((page, pageIndex) => ({ ...page, pageIndex }));
    setPages(remaining);
    setActiveId(remaining[Math.min(index, remaining.length - 1)]?.id);
    setBrushes(previous => {
      const next = { ...previous };
      delete next[active.id];
      return next;
    });
    if (!remaining.length) {
      setMaskMode(false);
      setView("viewfinder");
    }
  }

  function pointerPoint(clientX: number, clientY: number, surface: HTMLCanvasElement): Point {
    const bounds = surface.getBoundingClientRect();
    return {
      x: (clientX - bounds.left) * surface.width / bounds.width,
      y: (clientY - bounds.top) * surface.height / bounds.height,
    };
  }

  function startGesture(event: PointerEvent<HTMLCanvasElement>) {
    if (!maskMode || !active || pending.current || !event.isPrimary || event.button !== 0 || liveStroke.current || pan.current) return;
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

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragOver(false);
    const files = Array.from(event.dataTransfer.files ?? []).filter(file => file.type.startsWith("image/") || /\.pdf$/i.test(file.name));
    if (files.length) void ingestFiles(files);
  }

  function handleKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && busy === null) {
      event.stopPropagation();
      onClose();
    }
    trapDialogTabKey(event, dialogRef.current);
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

  const passcodeBar = passcodeRequired && <label className="qr-cam-passcode">
    <span>真实审单体验口令</span>
    <input type="password" autoComplete="off" value={demoPasscode} disabled={busy !== null}
      placeholder="输入简历所附体验口令"
      onChange={event => onDemoPasscodeChange?.(event.target.value)}
      className="qr-cam-passcode-input" />
  </label>;

  return <div ref={dialogRef} className="qr-camera-overlay" role="dialog" aria-modal="true"
    aria-label={view === "viewfinder" ? "全屏拍单取景" : "报价单确认与隐私打码"}
    onKeyDown={handleKeys}>
    <input ref={cameraInput} type="file" className="hidden" disabled={busy !== null || maxed}
      accept="image/*" capture="environment" onChange={selectFiles} />
    <input ref={pickerInput} type="file" className="hidden" disabled={busy !== null || maxed}
      accept="image/*" multiple onChange={selectFiles} />

    {view === "viewfinder" ? <>
      <header className="qr-cam-head">
        <button ref={closeRef} type="button" className="qr-cam-icon-btn" aria-label="关闭拍单" disabled={busy !== null} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
        <span className="qr-cam-hint" role="status">
          {cameraStatus === "live" ? "对准整张报价单 · 保持文字清晰"
            : cameraStatus === "starting" ? "正在启动后置镜头…"
              : cameraStatus === "native_only" ? "点快门调用系统原相机 · 或左下角选图"
                : "桌面端不开启前置镜头 · 请选图或拖入报价单"}
        </span>
        {onTrySample ? <button type="button" className="qr-cam-pill-btn" disabled={busy !== null} onClick={onTrySample}>示例单</button>
          : <span className="w-8" aria-hidden="true" />}
      </header>

      <div className={`qr-cam-stage ${dragOver ? "drag-over" : ""}`}
        onDragOver={event => { event.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}>
        {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
        <video ref={videoRef} autoPlay playsInline muted
          className={`qr-cam-video ${cameraStatus === "live" ? "visible" : ""}`} />

        {cameraStatus === "live" ? <>
          <div className="qr-cam-grid" aria-hidden="true">
            {Array.from({ length: 9 }).map((_, idx) => <span key={idx} />)}
          </div>
          <div className="qr-cam-brackets" aria-hidden="true">
            <span className="b-tl" /><span className="b-tr" /><span className="b-bl" /><span className="b-br" />
          </div>
          <button type="button" className="qr-cam-sys-fallback" disabled={busy !== null || maxed}
            onClick={() => cameraInput.current?.click()}>
            拍不清？切系统原相机
          </button>
        </> : <>
          <div className="qr-cam-brackets muted" aria-hidden="true">
            <span className="b-tl" /><span className="b-tr" /><span className="b-bl" /><span className="b-br" />
          </div>
          <div className="qr-cam-fallback-card">
            <div className="qr-cam-fallback-icon"><Upload size={22} aria-hidden="true" /></div>
            <div className="text-[14px] font-semibold text-white">
              {cameraStatus === "native_only" ? "用系统原相机拍单或从相册选图" : "选择或拖拽报价单照片"}
            </div>
            <p className="text-[11.5px] leading-relaxed text-slate-400">
              {cameraStatus === "native_only"
                ? "当前环境未开启网页取景，点下方快门或按钮可直接调用系统原相机拍摄（画质更清晰）。"
                : "电脑端不擅自打开前置摄像头；支持点击选图、直接拖拽图片至此，最多 3 页。"}
            </p>
            <div className="mt-2 flex flex-wrap justify-center gap-2">
              {cameraStatus === "native_only" && <button type="button" className="qr-cam-primary-sm"
                disabled={busy !== null || maxed} onClick={() => cameraInput.current?.click()}>
                <Camera size={14} aria-hidden="true" />系统相机拍照
              </button>}
              <button type="button" className={cameraStatus === "native_only" ? "qr-cam-pill-btn" : "qr-cam-primary-sm"}
                disabled={busy !== null || maxed} onClick={() => pickerInput.current?.click()}>
                <ImageIcon size={14} aria-hidden="true" />{busy === "loading" ? "处理中…" : "选择报价单照片"}
              </button>
            </div>
          </div>
        </>}
        {shutterFlash && <div className="qr-cam-flash" aria-hidden="true" />}
      </div>

      {error && <p className="px-4 pb-1 text-center text-xs text-[var(--cut)]" role="alert">{error}</p>}
      {passcodeBar}

      <footer className="qr-cam-dock">
        <button type="button" className="qr-cam-side-btn" disabled={busy !== null || maxed}
          onClick={() => pickerInput.current?.click()}>
          <span className="qr-cam-side-box"><ImageIcon size={19} aria-hidden="true" /></span>
          <span>相册</span>
        </button>

        <button type="button" className="qr-cam-shutter" disabled={busy !== null || maxed}
          aria-label={cameraStatus === "live" ? "拍摄报价单" : "拍照或选择报价单"}
          onClick={() => void handleShutter()}>
          <span />
        </button>

        <button type="button" className="qr-cam-side-btn" disabled={busy !== null || !pages.length}
          onClick={() => setView("confirm")}>
          <span className="qr-cam-side-box tabular font-bold">{pages.length}/{MAX_UPLOAD_PAGES}</span>
          <span>{pages.length ? "去确认" : `最多${MAX_UPLOAD_PAGES}页`}</span>
        </button>
      </footer>
    </> : active && <>
      <header className="qr-cam-head">
        <button ref={closeRef} type="button" className="qr-cam-pill-btn" disabled={busy !== null}
          onClick={() => { setMaskMode(false); setView("viewfinder"); }}>
          <ChevronLeft size={14} aria-hidden="true" />取景
        </button>
        <span className="tabular text-[12px] font-semibold text-white">
          第 {active.pageIndex + 1}/{pages.length} 页 · {(active.sizeBytes / 1000).toFixed(0)} KB
        </span>
        <div className="flex items-center gap-1.5">
          <button type="button" className="qr-cam-pill-btn" disabled={busy !== null}
            aria-label="顺时针旋转 90 度" onClick={() => void handleRotate()}>
            <RotateCw size={12} aria-hidden="true" />{busy === "rotating" ? "旋转…" : "90°"}
          </button>
          <button type="button" className={`qr-cam-pill-btn ${maskMode ? "active" : ""}`}
            disabled={busy !== null} aria-pressed={maskMode}
            onClick={() => setMaskMode(value => !value)}>
            <Eraser size={12} aria-hidden="true" />{maskMode ? "完成打码" : "手动打码"}
          </button>
        </div>
      </header>

      {pages.length > 1 && <div className="qr-cam-pages" role="group" aria-label="报价单页码">
        {pages.map(page => <button key={page.id} type="button" aria-pressed={active.id === page.id}
          className={`qr-cam-pill-btn ${active.id === page.id ? "active" : ""}`}
          disabled={busy !== null} onClick={() => setActiveId(page.id)}>第 {page.pageIndex + 1} 页</button>)}
      </div>}

      {maskMode ? <div className="qr-cam-brush-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1" role="group" aria-label="涂抹画笔粗细调节">
            <span className="text-[11px] text-slate-300">画笔</span>
            {brushPresets.map(([label, size]) => <button key={label} type="button"
              className={`qr-cam-pill-btn !px-2 !py-0.5 text-[11px] ${brushSize === size ? "active" : ""}`}
              aria-pressed={brushSize === size} disabled={busy !== null} onClick={() => setBrushSize(size)}>{label}</button>)}
          </div>
          <div className="flex items-center gap-1">
            <button type="button" className="qr-cam-pill-btn !px-2 !py-0.5 text-[11px]"
              disabled={busy !== null || activeStrokes.length === 0}
              onClick={() => setBrushes(previous => ({ ...previous, [active.id]: activeStrokes.slice(0, -1) }))}>
              <Undo2 size={11} aria-hidden="true" />撤销
            </button>
            <button type="button" className="qr-cam-pill-btn !px-2 !py-0.5 text-[11px]"
              disabled={busy !== null || activeStrokes.length === 0}
              onClick={() => setBrushes(previous => ({ ...previous, [active.id]: [] }))}>清空</button>
          </div>
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-2">
          <input type="range" min={4} max={28} step={1} value={brushSize} disabled={busy !== null}
            aria-label="涂抹画笔像素粗细"
            onChange={event => setBrushSize(Number(event.target.value))}
            className="h-1.5 min-w-[72px] flex-1 cursor-pointer accent-[var(--brand)]" />
          <span className="tabular text-[10.5px] text-slate-300">{brushSize}px</span>
          <ZoomControls zoom={zoom} max={MAX_ZOOM} onChange={setZoom} />
          {zoom > 1 && <button type="button" className={`qr-cam-pill-btn !px-2 !py-0.5 text-[11px] ${dragMode ? "active" : ""}`}
            aria-pressed={dragMode} onClick={() => setDragMode(v => !v)}>{dragMode ? "拖动中" : "拖动"}</button>}
        </div>
      </div> : <div className="qr-cam-auto-privacy">
        上传前可点右上角「手动打码」遮挡车牌、姓名与手机号；报告展示时系统也将尽力自动遮蔽隐私字段
      </div>}

      <div ref={viewport} className="qr-cam-preview-scroll">
        <div className="qr-brush-wrap" style={{ width: `min(${zoom * 100}%, ${active.width / active.height * 460 * zoom}px)` }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={active.dataUrl} alt={`待审计报价单第 ${active.pageIndex + 1} 页`} width={active.width} height={active.height} draggable={false} />
          <canvas ref={canvas} className={`qr-brush ${maskMode ? "" : "pointer-events-none"}`}
            data-pan={canPan} width={active.width} height={active.height}
            aria-label={`第 ${active.pageIndex + 1} 页隐私涂抹画布`}
            onPointerDown={startGesture} onPointerMove={moveGesture} onPointerUp={finishGesture}
            onPointerCancel={finishGesture} onLostPointerCapture={finishGesture} />
        </div>
      </div>

      {error && <p className="px-4 pb-1 text-center text-xs text-[var(--cut)]" role="alert">{error}</p>}
      {passcodeBar}

      <footer className="qr-cam-confirm-foot">
        <button type="button" className="qr-cam-foot-sec" disabled={busy !== null} onClick={removePage}>
          <Trash2 size={13} aria-hidden="true" />{pages.length > 1 ? "移除此页" : "重拍"}
        </button>
        <button type="button" className="qr-cam-foot-sec" disabled={busy !== null || maxed}
          onClick={() => { setMaskMode(false); setView("viewfinder"); }}>
          <Plus size={13} aria-hidden="true" />{maxed ? `已满 ${MAX_UPLOAD_PAGES} 页` : `续拍 (${pages.length}/${MAX_UPLOAD_PAGES})`}
        </button>
        <button type="button" className="qr-cam-foot-cta"
          disabled={busy !== null || (passcodeRequired && !demoPasscode.trim())}
          onClick={() => void submit()}>
          {busy === "submitting" ? "合成中…" : "去审单"}
        </button>
      </footer>
    </>}
  </div>;
}

export default CaptureSheet;
