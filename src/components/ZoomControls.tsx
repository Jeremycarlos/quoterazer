import { Minus, Plus } from "lucide-react";

export const ZOOM_STEP = 0.25;

export function ZoomControls({ zoom, max, onChange }: {
  zoom: number; max: number; onChange: (zoom: number) => void;
}) {
  return <div role="group" aria-label="报价单缩放" className="flex items-center gap-1">
    <button type="button" className="icon-pill-btn disabled:opacity-40" aria-label="缩小"
      disabled={zoom <= 1} onClick={() => onChange(zoom - ZOOM_STEP)}><Minus size={13} aria-hidden="true" /></button>
    <span className="tabular w-10 text-center text-[11px] text-[var(--ink-2)]">{Math.round(zoom * 100)}%</span>
    <button type="button" className="icon-pill-btn disabled:opacity-40" aria-label="放大"
      disabled={zoom >= max} onClick={() => onChange(zoom + ZOOM_STEP)}><Plus size={13} aria-hidden="true" /></button>
    <button type="button" className="icon-pill-btn disabled:opacity-40" disabled={zoom === 1}
      onClick={() => onChange(1)}>重置</button>
  </div>;
}
