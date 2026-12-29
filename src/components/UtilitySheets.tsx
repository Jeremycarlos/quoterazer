"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, Clipboard, Download, Search, X } from "lucide-react";
import { CYCLE_GUIDES, PRICE_BENCHMARKS, SAMPLE_META, SAMPLES } from "../../data/samples";
import type { AuditSampleKey, FinalAuditResult, Stage2Output, VehicleTier } from "@/types/audit";
import {
  cycleGuideParts, formatMoney, inferVehicleTierFromModel, reportVehicle,
  type DetectedVehicle, type DetectionUsage,
} from "@/lib/audit-review";
import { netSavingsText, VerdictBadge, type AuditReviewSummary } from "./DraggableAuditDrawer";
import { mileageText, previewMaintenanceStage, stageLabels, tierLabels, type VehicleContext } from "./HomeDashboard";

export interface SheetProps {
  open: boolean;
  onClose: () => void;
}

export function trapDialogTabKey(event: KeyboardEvent<HTMLElement>, container: HTMLElement | null) {
  if (event.key !== "Tab" || !container) return;
  const controls = Array.from(container.querySelectorAll<HTMLElement>(
    'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, a[href], [tabindex="0"]',
  )).filter(element => element.getClientRects().length > 0);
  const target = event.shiftKey ? controls.at(-1) : controls[0];
  const edge = event.shiftKey ? controls[0] : controls.at(-1);
  if (target && (document.activeElement === edge || !container.contains(document.activeElement))) {
    event.preventDefault();
    target.focus();
  }
}

export function SheetFrame({
  open, onClose, title, closeLabel = "关闭", fromTop = false, dismissOnBackdrop = true, children,
}: SheetProps & { title: string; closeLabel?: string; fromTop?: boolean; dismissOnBackdrop?: boolean; children: ReactNode }) {
  const titleId = useId();
  const dialog = useRef<HTMLElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const [keyboardInset, setKeyboardInset] = useState(0);
  useEffect(() => {
    if (!open) return;
    const previous = typeof document === "undefined" ? null : document.activeElement;
    dismiss.current?.focus();
    return () => { if (typeof HTMLElement !== "undefined" && previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [open]);

  useEffect(() => {
    if (!open || fromTop || typeof window === "undefined") {
      setKeyboardInset(0);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;
    const updateInset = () => {
      const inset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      setKeyboardInset(inset > 80 ? inset : 0);
    };
    updateInset();
    vv.addEventListener("resize", updateInset);
    vv.addEventListener("scroll", updateInset);
    return () => {
      vv.removeEventListener("resize", updateInset);
      vv.removeEventListener("scroll", updateInset);
      setKeyboardInset(0);
    };
  }, [open, fromTop]);

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      if (dismissOnBackdrop) onClose();
    }
    trapDialogTabKey(event, dialog.current);
  }

  if (!open) return null;
  return <div className={`sheet-mask open ${fromTop ? "qr-pm-mask" : ""}`}
    style={keyboardInset > 0 ? { paddingBottom: keyboardInset } : undefined}
    onClick={event => {
      if (dismissOnBackdrop && event.target === event.currentTarget) onClose();
    }}>
    <section className="modal-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={dialog} onKeyDown={handleKeys}>
      <header className="ms-head">
        <h2 id={titleId}>{title}</h2>
        <button ref={dismiss} type="button" className="ms-close shrink-0" onClick={onClose}>{closeLabel}</button>
      </header>
      <div className="ms-body">{children}</div>
    </section>
  </div>;
}

export function Segments<T extends string>({ options, value, onChange, label }: {
  options: ReadonlyArray<readonly [T, string]>; value: T; onChange: (value: T) => void; label: string;
}) {
  return <div className="seg-3" role="group" aria-label={label}>
    {options.map(([key, text]) => <button type="button" key={key} aria-pressed={value === key}
      className={`seg-opt ${value === key ? "active" : ""}`} onClick={() => onChange(key)}>{text}</button>)}
  </div>;
}

export function CopyButton({ value, label = "复制", primary = false, secondary = false }: {
  value: string; label?: string; primary?: boolean; secondary?: boolean;
}) {
  const [feedback, setFeedback] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (feedback === "idle") return;
    const timer = window.setTimeout(() => setFeedback("idle"), 1900);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  const showIcon = primary || secondary;
  return <button type="button" className={primary ? "ms-primary-btn" : secondary ? "ms-secondary-btn" : "icon-pill-btn"} onClick={async () => {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("copied");
    } catch {
      setFeedback("failed");
    }
  }}>
    {showIcon && (feedback === "copied" ? <Check size={14} aria-hidden="true" /> :
      feedback === "failed" ? <X size={14} aria-hidden="true" /> : <Clipboard size={14} aria-hidden="true" />)}
    <span aria-live="polite">{feedback === "copied" ? "已复制" : feedback === "failed" ? "复制失败，请长按文字复制" : label}</span>
  </button>;
}

const TIER_REFERENCE_NOTE = "仅提供常见车系档位参考；想结合里程车龄逐行核对实际报价，直接拍报价单。";
const cycleTiers = [["mainstream", "普通合资"], ["luxury", "豪华 BBA"], ["ev", "新能源纯电"]] as const;
const cycleTierByVehicle = { mainstream_ice: "mainstream", luxury_bba: "luxury", new_energy_ev: "ev" } as const;

export function CycleGuideSheet({ vehicleTier = "mainstream_ice", ...sheet }: SheetProps & { vehicleTier?: VehicleTier }) {
  return <SheetFrame {...sheet} title="保养周期参考">
    {sheet.open && <CycleGuideContent initialTier={cycleTierByVehicle[vehicleTier]} />}
  </SheetFrame>;
}

function CycleGuideContent({ initialTier }: { initialTier: keyof typeof CYCLE_GUIDES }) {
  const [tier, setTier] = useState(initialTier);
  return <>
    <p className="qr-boundary-note">{TIER_REFERENCE_NOTE}</p>
    <Segments options={cycleTiers} value={tier} onChange={setTier} label="保养周期车型档位" />
    <div className="qr-info">
      {cycleGuideParts(CYCLE_GUIDES[tier]).map((part, index) => {
        if (part.kind === "break") return <br key={index} />;
        if (part.kind === "strong") return <strong key={index}>{part.text}</strong>;
        return part.text;
      })}
    </div>
  </>;
}

function PriceLookupContent() {
  const [query, setQuery] = useState("");
  const normalized = query.normalize("NFKC").trim().toLowerCase();
  const rows = PRICE_BENCHMARKS.filter(item =>
    `${item.name} ${item.tip} ${item.tag}`.normalize("NFKC").toLowerCase().includes(normalized));
  return <>
    <p className="qr-boundary-note">{TIER_REFERENCE_NOTE}</p>
    <div className="qr-search-wrap mb-2.5">
      <Search size={14} aria-hidden="true" className="qr-search-icon" />
      <input type="search" className="qr-input !pl-8 !pr-8" aria-label="搜索保养项目"
        placeholder="搜项目名，如空调滤芯、积碳、刹车油…" value={query}
        onChange={event => setQuery(event.target.value)} />
      {query && <button type="button" className="qr-search-clear" aria-label="清空搜索" onClick={() => setQuery("")}>
        <X size={13} aria-hidden="true" />
      </button>}
    </div>
    <div className="flex flex-col gap-2">
      {rows.map(item => <article key={item.name} className="qr-info">
        <div className="flex items-center justify-between gap-1.5">
          <h3 className="text-[12.5px] font-semibold text-[var(--ink-1)]">{item.name}</h3>
          <VerdictBadge verdict={item.verdict} label={item.tag} />
        </div>
        <div className="tabular mt-[5px] flex flex-wrap gap-x-3 text-[11.5px]">
          <span className="text-[var(--ink-3)]">4S 常见价 <strong className="text-[var(--ink-1)]">{item.shop}</strong></span>
          <span className="text-[var(--keep)]">市场合理价 <strong>{item.fair}</strong></span>
        </div>
        <p className="mt-[5px] text-[11.5px]">{item.tip}</p>
      </article>)}
      {!rows.length && <p className="p-5 text-center text-xs text-[var(--ink-3)]" role="status">未命中本地基准项，可拍照审单按需核价。</p>}
    </div>
  </>;
}

export function PriceLookupSheet(sheet: SheetProps) {
  return <SheetFrame {...sheet} title="单项参考价查询">
    {sheet.open && <PriceLookupContent />}
  </SheetFrame>;
}

export interface GarageSheetProps extends SheetProps {
  vehicleContext: VehicleContext;
  vehicleConfirmed?: boolean;
  pendingAudit?: boolean;
  editingLiveReport?: boolean;
  viewingSampleReport?: boolean;
  detectedVehicle?: DetectedVehicle;
  onSave: (vehicleContext: VehicleContext, sampleKey?: AuditSampleKey) => void;
}

function detectionStatus(vehicle?: DetectedVehicle) {
  if (!vehicle) return "正在从报价单自动识别车型与里程…";
  const details = [
    vehicle.vehicleModelHint, mileageText(vehicle.mileageKm, vehicle.vehicleAgeYears),
    vehicle.vehicleTier && tierLabels[vehicle.vehicleTier],
  ].filter(Boolean).join(" · ");
  return details ? `已自动识别：${details}（缺失项请确认或补填）` : "未能自动识别车况，请手动填写并确认。";
}

export const MAX_VEHICLE_MILEAGE_KM = 999_999;
export const MAX_VEHICLE_AGE_YEARS = 30;

export function validateVehicleInputs(mileageRaw: string, ageRaw: string): {
  mileage?: string;
  age?: string;
  mileageKm?: number;
  vehicleAgeYears?: number;
} {
  const mileageTrimmed = mileageRaw.normalize("NFKC").trim();
  const ageTrimmed = ageRaw.normalize("NFKC").trim();
  let mileage: string | undefined;
  let age: string | undefined;
  let mileageKm: number | undefined;
  let vehicleAgeYears: number | undefined;

  if (!mileageTrimmed) {
    mileage = "请填写里程";
  } else if (!/^\d+$/.test(mileageTrimmed)) {
    mileage = "限 0–99 万 km";
  } else {
    const parsed = Number(mileageTrimmed);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_VEHICLE_MILEAGE_KM) {
      mileage = "限 0–99 万 km";
    } else {
      mileageKm = parsed;
    }
  }

  if (!ageTrimmed) {
    age = "请填写车龄";
  } else if (!/^\d+(?:\.\d{1,2})?$/.test(ageTrimmed)) {
    age = "限 0–30 年";
  } else {
    const parsed = Number(ageTrimmed);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_VEHICLE_AGE_YEARS) {
      age = "限 0–30 年";
    } else {
      vehicleAgeYears = parsed;
    }
  }

  return { mileage, age, mileageKm, vehicleAgeYears };
}

function GarageForm({ vehicleContext, vehicleConfirmed = true, onSave, pendingAudit, editingLiveReport, viewingSampleReport, detectedVehicle }: GarageSheetProps) {
  // Undefined means untouched. Even a deliberately cleared field wins over a late prediction.
  const [editedName, setName] = useState<string>();
  const [editedMileage, setMileage] = useState<string>();
  const [editedAge, setAge] = useState<string>();
  const [editedTier, setTier] = useState<VehicleTier>();
  const [touched, setTouched] = useState<{ mileage: boolean; age: boolean }>({ mileage: false, age: false });
  const [submitted, setSubmitted] = useState(false);
  const mileageInput = useRef<HTMLInputElement>(null);
  const ageInput = useRef<HTMLInputElement>(null);
  const mileageErrId = useId();
  const ageErrId = useId();

  const blankInitial = pendingAudit || (!vehicleConfirmed && !editingLiveReport && !viewingSampleReport);
  const name = editedName ?? detectedVehicle?.vehicleModelHint ?? (blankInitial ? "" : vehicleContext.vehicleModelHint ?? "");
  const mileage = editedMileage ?? String(detectedVehicle?.mileageKm ?? (blankInitial ? "" : vehicleContext.mileageKm));
  const age = editedAge ?? String(detectedVehicle?.vehicleAgeYears ?? (blankInitial ? "" : vehicleContext.vehicleAgeYears));
  const inferredTier = editedName !== undefined ? inferVehicleTierFromModel(editedName) : null;
  const tier = editedTier ?? inferredTier ?? detectedVehicle?.vehicleTier ?? vehicleContext.vehicleTier;

  const validation = validateVehicleInputs(mileage, age);
  const showMileageError = Boolean((submitted || touched.mileage) && validation.mileage);
  const showAgeError = Boolean((submitted || touched.age) && validation.age);
  const canPreviewStage = validation.mileageKm !== undefined && validation.vehicleAgeYears !== undefined;
  const stage = canPreviewStage
    ? stageLabels[previewMaintenanceStage({
      ...vehicleContext,
      mileageKm: validation.mileageKm!,
      vehicleAgeYears: validation.vehicleAgeYears!,
      vehicleTier: tier,
    })]
    : "待补全车况";

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitted(true);
    if (validation.mileage) {
      mileageInput.current?.focus();
      return;
    }
    if (validation.age) {
      ageInput.current?.focus();
      return;
    }
    onSave({
      ...vehicleContext,
      vehicleModelHint: name.trim() || undefined,
      mileageKm: validation.mileageKm!,
      vehicleAgeYears: validation.vehicleAgeYears!,
      vehicleTier: tier,
    });
  }

  return <form className="flex flex-col gap-2" noValidate onSubmit={save}>
    {pendingAudit && <div className="qr-info" role="status">{detectionStatus(detectedVehicle)}</div>}
    <label className="text-xs text-[var(--ink-2)]">车型
      <input className="qr-input mt-1" value={name} maxLength={120} placeholder="输入车型" onChange={event => setName(event.target.value)} />
    </label>
    <div className="grid grid-cols-2 gap-2.5 items-start">
      <div className="min-w-0">
        <label className="block text-xs text-[var(--ink-2)]">里程
          <span className="relative mt-1 block">
            <input ref={mileageInput}
              className={`qr-input tabular !pr-8 ${showMileageError ? "qr-input-error" : ""}`}
              type="text" inputMode="numeric" autoComplete="off" placeholder="如 38500"
              aria-invalid={showMileageError || undefined}
              aria-describedby={showMileageError ? mileageErrId : undefined}
              value={mileage}
              onChange={event => setMileage(event.target.value)}
              onBlur={() => setTouched(prev => prev.mileage ? prev : { ...prev, mileage: true })} />
            <span className="qr-field-unit" aria-hidden="true">km</span>
          </span>
        </label>
        <p id={mileageErrId} className="qr-field-err" role={showMileageError ? "alert" : undefined} aria-live="polite">
          {showMileageError ? validation.mileage : ""}
        </p>
      </div>
      <div className="min-w-0">
        <label className="block text-xs text-[var(--ink-2)]">车龄
          <span className="relative mt-1 block">
            <input ref={ageInput}
              className={`qr-input tabular !pr-7 ${showAgeError ? "qr-input-error" : ""}`}
              type="text" inputMode="decimal" autoComplete="off" placeholder="如 3"
              aria-invalid={showAgeError || undefined}
              aria-describedby={showAgeError ? ageErrId : undefined}
              value={age}
              onChange={event => setAge(event.target.value)}
              onBlur={() => setTouched(prev => prev.age ? prev : { ...prev, age: true })} />
            <span className="qr-field-unit" aria-hidden="true">年</span>
          </span>
        </label>
        <p id={ageErrId} className="qr-field-err" role={showAgeError ? "alert" : undefined} aria-live="polite">
          {showAgeError ? validation.age : ""}
        </p>
      </div>
    </div>
    <label className="text-xs text-[var(--ink-2)]">车系档位
      <span className="relative mt-1 block">
        <select className="qr-input !pr-8" value={tier} onChange={event => setTier(event.target.value as VehicleTier)}>
          <option value="mainstream_ice">普通合资</option><option value="luxury_bba">豪华 BBA</option><option value="new_energy_ev">新能源纯电</option>
        </select>
        <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--ink-3)]" />
      </span>
    </label>
    <span className="doc-stage self-start" role="status">当前节点 · {stage}</span>
    <button type="submit" className="ms-primary-btn !mt-1">
      {pendingAudit ? "确认车况并开始 AI 审单" : editingLiveReport ? "保存并重新审单" : "保存车况"}
    </button>
    {/* Only expose sample vehicle shortcuts on Home to prevent overwriting a real uploaded bill by mistake. */}
    {!pendingAudit && !editingLiveReport && <>
      <p className="mt-1 text-[11px] text-[var(--ink-3)]">或一键套用示例车况：</p>
      {(Object.keys(SAMPLE_META) as AuditSampleKey[]).map(key => {
        const sample = SAMPLE_META[key];
        return <button type="button" key={key} className="ms-close !rounded-[9px] !px-3 !py-2.5 text-left"
          onClick={() => onSave(sample.vehicleContext, key)}>
          {sample.vehicle} · {sample.mileageText}（{sample.stageChip}）
        </button>;
      })}
    </>}
  </form>;
}

export function GarageSheet(props: GarageSheetProps) {
  const title = props.pendingAudit ? "确认车辆信息后开始核价"
    : props.editingLiveReport ? "修改车况并重新审单"
      : props.viewingSampleReport ? "示例车况 · 保存后用于下次拍单"
        : props.vehicleConfirmed === false ? "添加我的车况"
          : "我的车辆信息";
  return <SheetFrame {...props} dismissOnBackdrop={!props.pendingAudit}
    closeLabel={props.pendingAudit ? "返回改图" : "关闭"}
    title={title}>
    {props.open && <GarageForm {...props} />}
  </SheetFrame>;
}

const NO_LINE_START_PUNCT = /^[）)，。、：；！？》」』\)\.,:;!?]$/;

function wrapText(context: CanvasRenderingContext2D, text: string, maxWidth: number) {
  const lines: string[] = [];
  let line = "";
  for (const glyph of text) {
    if (line && context.measureText(line + glyph).width > maxWidth) {
      if (NO_LINE_START_PUNCT.test(glyph) && line.length > 1) {
        const carry = line.slice(-1);
        lines.push(line.slice(0, -1));
        line = carry + glyph;
      } else {
        lines.push(line);
        line = glyph;
      }
    } else line += glyph;
  }
  if (line) lines.push(line);
  return lines;
}

interface PosterProps {
  result: FinalAuditResult;
  summary: AuditReviewSummary;
  vehicleContext?: VehicleContext;
}

function SharePoster({ result, summary, vehicleContext }: PosterProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [exportFailed, setExportFailed] = useState(false);
  const sample = result.sampleKey ? SAMPLE_META[result.sampleKey] : null;
  const meta = result.stage1.detectedMeta;
  const { model: vehicle, mileageKm, vehicleAgeYears } = reportVehicle(
    sample?.vehicleContext ?? vehicleContext, meta, sample ? "report" : "livePoster",
  );
  const mileage = mileageText(mileageKm, vehicleAgeYears);
  const stage = stageLabels[result.stage2.maintenanceStage];
  const net = netSavingsText(summary);
  const figures = `原单 ${formatMoney(summary.extractedTotal)} → 店内实付 ${formatMoney(summary.storePay)}`;
  const fixtureItems = result.sampleKey ? SAMPLES[result.sampleKey].stage2.auditedItems : [];
  const rows = summary.checked.map(item => {
    const fixture = fixtureItems.find(original => original.itemId === item.itemId);
    const label = fixture?.rawName.split("（")[0] ?? `第 ${item.seq} 项`;
    return `· ${label}（店内少付 ${formatMoney(item.price)}）`;
  });

  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    const width = 270;
    const height = 480;
    // A 4× bitmap uses the same layout for preview and download.
    context.setTransform(4, 0, 0, 4, 0, 0);
    context.fillStyle = "#0B0D11";
    context.fillRect(0, 0, width, height);
    context.fillStyle = canvas.current ? getComputedStyle(canvas.current).getPropertyValue("--brand").trim() || "#E11D2E" : "#E11D2E";
    context.fillRect(0, 0, width, 3);
    const font = '-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    const draw = (text: string, y: number, color: string, size: number, weight = 400, x = 16) => {
      context.fillStyle = color;
      context.font = `${weight} ${size}px ${font}`;
      context.fillText(text, x, y, width - x - 16);
    };
    draw("QUOTERAZOR · 4S 维保核价清单", 27, "#94A3B8", 10);
    draw(vehicle, 53, "#F8FAFC", 16, 700);
    draw([mileage, stage].filter(Boolean).join(" · "), 72, "#94A3B8", 11);
    draw("扣除自购耗材预计净省", 107, "#94A3B8", 11);
    draw(net, 141, "#34D399", 30, 700);
    draw(figures, 163, "#CBD5E1", 11);
    draw(`店内当场少付 ${formatMoney(summary.storeSavings)}`, 182, "#CBD5E1", 11);

    context.font = `400 11px ${font}`;
    const displayRows: string[] = [];
    let displayed = 0;
    for (const row of rows) {
      const wrapped = wrapText(context, row, 218);
      if (displayRows.length + wrapped.length > 11) break;
      displayRows.push(...wrapped);
      displayed++;
    }
    if (!rows.length) displayRows.push("本次全项保留");
    if (displayed < rows.length) displayRows.push(`另有 ${rows.length - displayed} 项已勾选`);
    context.fillStyle = "#171A21";
    context.strokeStyle = "#262B36";
    context.beginPath();
    context.roundRect(16, 198, 238, displayRows.length * 17 + 16, 9);
    context.fill();
    context.stroke();
    displayRows.forEach((text, i) => draw(text, 217 + i * 17, "#E2E8F0", 11, 400, 25));
    context.beginPath();
    context.setLineDash([3, 3]);
    context.moveTo(16, 427);
    context.lineTo(254, 427);
    context.stroke();
    context.setLineDash([]);
    draw("车牌 / 车主 / 手机号已脱敏 · QuoteRazor", 449, "#94A3B8", 10);
  }, [vehicle, mileage, stage, net, figures, summary.storeSavings, rows]);

  return <>
    <canvas ref={canvas} className="qr-poster-canvas" width={1080} height={1920} role="img"
      aria-label={`QuoteRazor 战报，${vehicle}，预计净省 ${net}，${figures}`} />
    <button type="button" className="ms-primary-btn" onClick={() => {
      setExportFailed(false);
      canvas.current?.toBlob(file => {
        if (!file) { setExportFailed(true); return; }
        const url = URL.createObjectURL(file);
        const link = document.createElement("a");
        link.href = url;
        link.download = "QuoteRazor-核价清单.png";
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }, "image/png");
    }}><Download size={15} aria-hidden="true" />保存核价清单</button>
    {exportFailed && <p className="mt-2 text-xs text-[var(--cut)]" role="alert">无法导出清单，请重试。</p>}
    <CopyButton secondary value={`【4S 店维保核价清单】${vehicle}（${mileage || stage}）。店内少付 ${formatMoney(summary.storeSavings)}，扣除自购耗材净省 ${net}。`} label="复制文字摘要" />
  </>;
}

export function SharePosterSheet({ result, summary, vehicleContext, ...sheet }: SheetProps & PosterProps) {
  return <SheetFrame {...sheet} title="脱敏核价清单">
    {sheet.open && <SharePoster result={result} summary={summary} vehicleContext={vehicleContext} />}
  </SheetFrame>;
}

export function PmTelemetrySheet({ stage2, detectionUsage, recheckUsage, chatUsage, ...sheet }: SheetProps & {
  stage2?: Stage2Output; detectionUsage?: DetectionUsage; recheckUsage?: DetectionUsage; chatUsage?: DetectionUsage;
}) {
  const telemetry = stage2?.telemetry;
  const trace = stage2?.trace;
  const inputTokens = (detectionUsage?.inputTokens ?? 0) + (recheckUsage?.inputTokens ?? 0) + (chatUsage?.inputTokens ?? 0);
  const outputTokens = (detectionUsage?.outputTokens ?? 0) + (recheckUsage?.outputTokens ?? 0) + (chatUsage?.outputTokens ?? 0);
  const estimatedCostRmb = (detectionUsage?.estimatedCostRmb ?? 0) + (recheckUsage?.estimatedCostRmb ?? 0) + (chatUsage?.estimatedCostRmb ?? 0);
  const cost = (amount: number) => `¥${amount.toLocaleString("zh-CN", { maximumFractionDigits: 6 })}`;
  const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
  return <SheetFrame {...sheet} fromTop title="PM 评测轨迹与单次成本透视">
    {telemetry && trace ? <>
      <dl className="mb-2.5 grid grid-cols-2 gap-2">
        <div className="qr-info"><dt className="text-[10.5px] text-[var(--ink-3)]">Stage 1 视觉定位</dt><dd className="tabular break-words font-semibold">{telemetry.stage1Model} ({seconds(telemetry.stage1LatencyMs)})</dd></div>
        <div className="qr-info"><dt className="text-[10.5px] text-[var(--ink-3)]">Stage 2 审计推理</dt><dd className="tabular break-words font-semibold">{telemetry.stage2Model} ({seconds(telemetry.stage2LatencyMs)})</dd></div>
        <div className="qr-info"><dt className="text-[10.5px] text-[var(--ink-3)]">单次 API 成本</dt>
          <dd className="tabular font-bold text-[var(--keep)]">{cost(telemetry.estimatedCostRmb + estimatedCostRmb)} / 单</dd>
          {detectionUsage && <dd className="tabular text-[10.5px] text-[var(--ink-3)]">含车况预识别 {detectionUsage.calls} 次 · {cost(detectionUsage.estimatedCostRmb)}</dd>}
          {recheckUsage && <dd className="tabular text-[10.5px] text-[var(--ink-3)]">含单项重识 {recheckUsage.calls} 次模型调用 · {cost(recheckUsage.estimatedCostRmb)}</dd>}
          {chatUsage && <dd className="tabular text-[10.5px] text-[var(--ink-3)]">含副驾对话 {chatUsage.calls} 轮 · {cost(chatUsage.estimatedCostRmb)}</dd>}
        </div>
        <div className="qr-info"><dt className="text-[10.5px] text-[var(--ink-3)]">总耗时</dt><dd className="tabular font-semibold">{seconds(telemetry.stage1LatencyMs + telemetry.stage2LatencyMs)}</dd></div>
        <div className="qr-info col-span-2"><dt className="text-[10.5px] text-[var(--ink-3)]">核价路由命中 · Token</dt><dd className="tabular font-semibold">
          基准库 {telemetry.kbHits}/{stage2.auditedItems.length} · 联网 {telemetry.liveSearchCalls} 次 · {(telemetry.inputTokens + inputTokens).toLocaleString("zh-CN")} in / {(telemetry.outputTokens + outputTokens).toLocaleString("zh-CN")} out
        </dd></div>
        <div className="qr-info col-span-2"><dt className="text-[10.5px] text-[var(--ink-3)]">版本</dt><dd>Prompt {stage2.promptVersion} · KB {stage2.kbVersion}</dd></div>
      </dl>
      <div className="flex flex-wrap gap-1.5">
        {([
          ["L2 PII 剥离", telemetry.guardrailChecks.piiScrubbed],
          ["L2 安全熔断", telemetry.guardrailChecks.safetyCircuitPassed],
          ["Stage 2 上下文脱敏", trace.stage2PromptContextRedacted],
        ] as const).map(([label, passed]) => <span key={label} className={`s-pill ${passed ? "sp-keep" : "sp-cut"}`}>{label} {passed ? "PASS" : "FAIL"}</span>)}
      </div>
      <details className="reb-card">
        <summary>AgentTrace 时间线（{trace.events.length}）<ChevronDown size={13} aria-hidden="true" /></summary>
        <div className="reb-body">
          {trace.liveSearchReason && <p className="mb-2">{trace.liveSearchReason}</p>}
          <ol>{trace.events.map((event, i) => <li key={`${event.step}-${i}`}>
            <details className="reb-card">
              <summary className="gap-2">
                <span className="break-all">{event.step} · {event.status}</span>
                <span className="tabular shrink-0">+{event.timestampMs} ms{event.durationMs === undefined ? "" : ` / ${event.durationMs} ms`}</span>
              </summary>
              <pre className="reb-body whitespace-pre-wrap break-words">{JSON.stringify(event.detail, null, 2)}</pre>
            </details>
          </li>)}</ol>
        </div>
      </details>
    </> : <p className="qr-info">等待审计完成后显示评测轨迹。</p>}
  </SheetFrame>;
}
