"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, Clipboard, Download, X } from "lucide-react";
import { CYCLE_GUIDES, PRICE_BENCHMARKS, SAMPLE_META, SAMPLES, STANDALONE_REBUTTALS } from "../../data/samples";
import type { AuditSampleKey, FinalAuditResult, Stage2Output, VehicleTier } from "@/types/audit";
import {
  buildDynamicRebuttals, buildTeleprompterScript, cycleGuideParts, formatMoney, inferVehicleTierFromModel, reportVehicle,
  teleprompterStatus, type DetectedVehicle, type DetectionUsage, type RebuttalCard as Rebuttal, type TeleprompterSummary, type TeleprompterTone,
} from "@/lib/audit-review";
import { netSavingsText, VerdictBadge, type AuditReviewSummary } from "./DraggableAuditDrawer";
import { mileageText, previewMaintenanceStage, stageLabels, tierLabels, type VehicleContext } from "./HomeDashboard";

export interface SheetProps {
  open: boolean;
  onClose: () => void;
}

export function SheetFrame({
  open, onClose, title, closeLabel = "关闭", fromTop = false, dismissOnBackdrop = true, children,
}: SheetProps & { title: string; closeLabel?: string; fromTop?: boolean; dismissOnBackdrop?: boolean; children: ReactNode }) {
  const titleId = useId();
  const dialog = useRef<HTMLElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    dismiss.current?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [open]);

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      if (dismissOnBackdrop) onClose();
    }
    if (event.key !== "Tab") return;
    const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, a[href], [tabindex="0"]',
    ) ?? []).filter(element => element.getClientRects().length > 0);
    const target = event.shiftKey ? controls.at(-1) : controls[0];
    const edge = event.shiftKey ? controls[0] : controls.at(-1);
    if (target && (document.activeElement === edge || !dialog.current?.contains(document.activeElement))) {
      event.preventDefault();
      target.focus();
    }
  }

  if (!open) return null;
  return <div className={`sheet-mask open ${fromTop ? "qr-pm-mask" : ""}`} onClick={event => {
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

function CopyButton({ value, label = "复制", primary = false }: { value: string; label?: string; primary?: boolean }) {
  const [feedback, setFeedback] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (feedback === "idle") return;
    const timer = window.setTimeout(() => setFeedback("idle"), 1900);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  return <button type="button" className={primary ? "ms-primary-btn" : "icon-pill-btn"} onClick={async () => {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("copied");
    } catch {
      setFeedback("failed");
    }
  }}>
    {primary && (feedback === "copied" ? <Check size={14} aria-hidden="true" /> :
      feedback === "failed" ? <X size={14} aria-hidden="true" /> : <Clipboard size={14} aria-hidden="true" />)}
    <span aria-live="polite">{feedback === "copied" ? "已复制" : feedback === "failed" ? "复制失败，请长按文字复制" : label}</span>
  </button>;
}

function RebuttalCard({ card, first, copy }: { card: Rebuttal; first: boolean; copy?: boolean }) {
  return <details className="reb-card" open={first || undefined}>
    <summary><span>{card.advisorClaim}</span><ChevronDown size={13} className="shrink-0" aria-hidden="true" /></summary>
    <div className="reb-body">
      <p className="mb-1 font-medium text-[var(--ink-1)]">{card.userReply}</p>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] text-[var(--ink-3)]">依据：{card.legalOrTechBasis}</p>
        {copy && <CopyButton value={card.userReply} />}
      </div>
    </div>
  </details>;
}

const tones = [["gentle", "温和体面"], ["insider", "礼貌内行"], ["firmLegal", "法规硬刚"]] as const;

export function TeleprompterSheet({ summary, rebuttalCards, ...sheet }: SheetProps & {
  summary: TeleprompterSummary; rebuttalCards: readonly Rebuttal[];
}) {
  const [tone, setTone] = useState<TeleprompterTone>("gentle");
  if (!sheet.open) return null;
  const text = buildTeleprompterScript(summary, tone);
  const cards = buildDynamicRebuttals(summary, rebuttalCards);
  return <SheetFrame {...sheet} title="现场沟通提词器">
    <Segments options={tones} value={tone} onChange={setTone} label="话术语气" />
    <p role="status" className="tabular mb-2 w-fit rounded-full bg-[var(--verify-bg)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--verify)]">
      {teleprompterStatus(summary)}
    </p>
    <div className="script-tele">{text}</div>
    <CopyButton primary value={text} label={summary.symptomActive ? "复制索证话术" : "复制现场话术"} />
    {cards.length > 0 && <h3 className="mt-3.5 text-[11.5px] font-semibold text-[var(--ink-3)]">顾问常见恐吓 1 句话反击</h3>}
    {cards.map((card, i) => <RebuttalCard key={card.advisorClaim} card={card} first={i === 0} copy />)}
  </SheetFrame>;
}

const categories = [["all", "全部"], ["warranty", "脱保恐吓"], ["clean", "清洗套路"], ["parts", "配件/油液"], ["ev", "新能源"]] as const;

export function StandaloneRebuttalSheet(sheet: SheetProps) {
  const [category, setCategory] = useState<typeof categories[number][0]>("all");
  const cards = STANDALONE_REBUTTALS.filter(card => category === "all" || card.cat === category);
  return <SheetFrame {...sheet} title="4S 常见恐吓反击与法规库">
    <div className="qr-filter" aria-label="反击库分类">
      {categories.map(([key, label]) => <button type="button" key={key} aria-pressed={category === key}
        className="icon-pill-btn" onClick={() => setCategory(key)}>{label}</button>)}
    </div>
    {cards.map((card, i) => <RebuttalCard key={`${category}-${card.advisorClaim}`} card={card} first={i === 0} copy />)}
  </SheetFrame>;
}

const cycleTiers = [["mainstream", "普通合资"], ["luxury", "豪华 BBA"], ["ev", "新能源纯电"]] as const;
const cycleTierByVehicle = { mainstream_ice: "mainstream", luxury_bba: "luxury", new_energy_ev: "ev" } as const;

export function CycleGuideSheet({ vehicleTier = "mainstream_ice", ...sheet }: SheetProps & { vehicleTier?: VehicleTier }) {
  return <SheetFrame {...sheet} title="进店前速查 · 本次只需做什么">
    {sheet.open && <CycleGuideContent initialTier={cycleTierByVehicle[vehicleTier]} />}
  </SheetFrame>;
}

function CycleGuideContent({ initialTier }: { initialTier: keyof typeof CYCLE_GUIDES }) {
  const [tier, setTier] = useState(initialTier);
  return <>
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
    <input type="search" className="qr-input mb-2.5" aria-label="搜索保养项目"
      placeholder="搜项目名，如空调滤芯、积碳、刹车油…" value={query}
      onChange={event => setQuery(event.target.value)} />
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
  return <SheetFrame {...sheet} title="单项比价速查（防顾问口头虚报）">
    {sheet.open && <PriceLookupContent />}
  </SheetFrame>;
}

export interface GarageSheetProps extends SheetProps {
  vehicleContext: VehicleContext;
  pendingAudit?: boolean;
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

function GarageForm({ vehicleContext, onSave, pendingAudit, detectedVehicle }: GarageSheetProps) {
  // Undefined means untouched. Even a deliberately cleared field wins over a late prediction.
  const [editedName, setName] = useState<string>();
  const [editedMileage, setMileage] = useState<string>();
  const [editedAge, setAge] = useState<string>();
  const [editedTier, setTier] = useState<VehicleTier>();
  const name = editedName ?? detectedVehicle?.vehicleModelHint ?? vehicleContext.vehicleModelHint ?? "";
  const mileage = editedMileage ?? String(detectedVehicle?.mileageKm ?? (pendingAudit ? "" : vehicleContext.mileageKm));
  const age = editedAge ?? String(detectedVehicle?.vehicleAgeYears ?? (pendingAudit ? "" : vehicleContext.vehicleAgeYears));
  const inferredTier = editedName !== undefined ? inferVehicleTierFromModel(editedName) : null;
  const tier = editedTier ?? inferredTier ?? detectedVehicle?.vehicleTier ?? vehicleContext.vehicleTier;
  const draft = { ...vehicleContext, vehicleModelHint: name.trim() || undefined,
    mileageKm: Number(mileage), vehicleAgeYears: Number(age), vehicleTier: tier };
  const stage = stageLabels[previewMaintenanceStage(draft)];

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSave(draft);
  }

  return <form className="flex flex-col gap-2" onSubmit={save}>
    {pendingAudit && <div className="qr-info" role="status">{detectionStatus(detectedVehicle)}</div>}
    <label className="text-xs text-[var(--ink-2)]">车型
      <input className="qr-input mt-1" value={name} maxLength={120} placeholder="输入车型" onChange={event => setName(event.target.value)} />
    </label>
    <div className="grid grid-cols-2 gap-2">
      <label className="text-xs text-[var(--ink-2)]">里程（km）
        <input className="qr-input mt-1" type="number" inputMode="numeric" min={0} step={1} required value={mileage} onChange={event => setMileage(event.target.value)} />
      </label>
      <label className="text-xs text-[var(--ink-2)]">车龄（年）
        <input className="qr-input mt-1" type="number" inputMode="decimal" min={0} step="any" required value={age} onChange={event => setAge(event.target.value)} />
      </label>
    </div>
    <label className="text-xs text-[var(--ink-2)]">车系档位
      <span className="relative mt-1 block">
        <select className="qr-input !pr-8" value={tier} onChange={event => setTier(event.target.value as VehicleTier)}>
          <option value="mainstream_ice">普通合资</option><option value="luxury_bba">豪华 BBA</option><option value="new_energy_ev">新能源纯电</option>
        </select>
        <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--ink-3)]" />
      </span>
    </label>
    <span className="doc-stage self-start" role="status">当前节点 · {mileage !== "" && age !== "" && Number(mileage) >= 0 && Number(age) >= 0 ? stage : "待补全车况"}</span>
    <button type="submit" className="ms-primary-btn !mt-1">{pendingAudit ? "确认车况并开始 AI 审单" : "保存车况"}</button>
    {pendingAudit && <p className="text-[11px] text-[var(--ink-3)]">选择下方预设车况，将直接开始审查已上传的报价单。</p>}
    {(Object.keys(SAMPLE_META) as AuditSampleKey[]).map(key => {
      const sample = SAMPLE_META[key];
      return <button type="button" key={key} className="ms-close !rounded-[9px] !px-3 !py-2.5 text-left"
        onClick={() => onSave(sample.vehicleContext, key)}>
        {sample.vehicle} · {sample.mileageText}（{sample.stageChip}）
      </button>;
    })}
  </form>;
}

export function GarageSheet(props: GarageSheetProps) {
  return <SheetFrame {...props} dismissOnBackdrop={!props.pendingAudit}
    closeLabel={props.pendingAudit ? "返回改图" : "关闭"}
    title={props.pendingAudit ? "确认车辆信息后开始审单" : "切换真实车型样单 / 车况"}>
    {props.open && <GarageForm {...props} />}
  </SheetFrame>;
}

function wrapText(context: CanvasRenderingContext2D, text: string, maxWidth: number) {
  const lines: string[] = [];
  let line = "";
  for (const glyph of text) {
    if (line && context.measureText(line + glyph).width > maxWidth) {
      lines.push(line);
      line = glyph;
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
    draw("QUOTERAZOR · 4S 防宰战报", 27, "#94A3B8", 10);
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
    draw("车牌 / 车主 / 手机号已脱敏 · 9:16 晒单", 449, "#94A3B8", 10);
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
        link.download = "QuoteRazor-战报.png";
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }, "image/png");
    }}><Download size={15} aria-hidden="true" />下载脱敏战报 PNG</button>
    {exportFailed && <p className="mt-2 text-xs text-[var(--cut)]" role="alert">无法导出战报，请重试。</p>}
    <CopyButton primary value={`【4S 店保养防宰实录】${vehicle}（${mileage || stage}）。店内少付 ${formatMoney(summary.storeSavings)}，扣除自购耗材净省 ${net}。`} label="复制小红书避坑晒单文案" />
  </>;
}

export function SharePosterSheet({ result, summary, vehicleContext, ...sheet }: SheetProps & PosterProps) {
  return <SheetFrame {...sheet} title="9:16 脱敏防宰战报（适配小红书）">
    {sheet.open && <SharePoster result={result} summary={summary} vehicleContext={vehicleContext} />}
  </SheetFrame>;
}

export function PmTelemetrySheet({ stage2, detectionUsage, ...sheet }: SheetProps & {
  stage2?: Stage2Output; detectionUsage?: DetectionUsage;
}) {
  const telemetry = stage2?.telemetry;
  const trace = stage2?.trace;
  const { calls = 0, inputTokens = 0, outputTokens = 0, estimatedCostRmb = 0 } = detectionUsage ?? {};
  const cost = (amount: number) => `¥${amount.toLocaleString("zh-CN", { maximumFractionDigits: 6 })}`;
  const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
  return <SheetFrame {...sheet} fromTop title="PM 评测轨迹与单次成本透视">
    {telemetry && trace ? <>
      <dl className="mb-2.5 grid grid-cols-2 gap-2">
        <div className="qr-info"><dt className="text-[10.5px] text-[var(--ink-3)]">Stage 1 视觉定位</dt><dd className="tabular break-words font-semibold">{telemetry.stage1Model} ({seconds(telemetry.stage1LatencyMs)})</dd></div>
        <div className="qr-info"><dt className="text-[10.5px] text-[var(--ink-3)]">Stage 2 审计推理</dt><dd className="tabular break-words font-semibold">{telemetry.stage2Model} ({seconds(telemetry.stage2LatencyMs)})</dd></div>
        <div className="qr-info"><dt className="text-[10.5px] text-[var(--ink-3)]">单次 API 成本</dt>
          <dd className="tabular font-bold text-[var(--keep)]">{cost(telemetry.estimatedCostRmb + estimatedCostRmb)} / 单</dd>
          {calls > 0 && <dd className="tabular text-[10.5px] text-[var(--ink-3)]">含车况预识别 {calls} 次 · {cost(estimatedCostRmb)}</dd>}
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
