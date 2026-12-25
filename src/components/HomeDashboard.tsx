"use client";

import { CalendarDays, Camera, ChevronRight, House, Moon, Search, Shield, ShieldCheck, Sun } from "lucide-react";
import { SAMPLE_META, SAMPLES } from "../../data/samples";
import type { AuditRequest, AuditSampleKey, MaintenanceStage, VehicleTier, Verdict } from "@/types/audit";
import type { QuoteRazorTheme } from "./PhoneFrameShell";

export type VehicleContext = AuditRequest["vehicleContext"];
export type HomeUtility = "cycle" | "price" | "garage" | "rebuttal";

export const stageLabels: Record<MaintenanceStage, string> = {
  minor: "小保养节点", major: "大保养窗口", ev_regular: "纯电常规",
};

export const tierLabels: Record<VehicleTier, string> = {
  mainstream_ice: "普通合资燃油", luxury_bba: "豪华品牌 BBA", new_energy_ev: "新能源纯电",
};

export function previewMaintenanceStage({ vehicleTier, mileageKm, vehicleAgeYears }: VehicleContext): MaintenanceStage {
  if (mileageKm >= 40_000 || vehicleAgeYears >= 3) return "major";
  return vehicleTier === "new_energy_ev" ? "ev_regular" : "minor";
}

export function mileageText(mileageKm?: number, vehicleAgeYears?: number) {
  return [
    mileageKm == null ? null : `${mileageKm.toLocaleString("zh-CN")} km`,
    vehicleAgeYears == null ? null : `${vehicleAgeYears}年`,
  ].filter(Boolean).join(" · ");
}

export interface RecentQuote {
  id: string;
  title: string;
  subtitle: string;
  pageCount: number;
  stage: MaintenanceStage;
  storeSavings: number;
  verdicts: readonly Verdict[];
}

export interface HomeDashboardProps {
  theme?: QuoteRazorTheme;
  onThemeChange?: (theme: QuoteRazorTheme) => void;
  vehicleContext?: VehicleContext;
  sampleKey?: AuditSampleKey;
  recentQuotes?: readonly RecentQuote[];
  onCapture: () => void;
  onOpenUtility: (sheet: HomeUtility) => void;
  onOpenSample: (key: AuditSampleKey, withScan: boolean) => void;
  onOpenRecent?: (id: string) => void;
  onToast?: (message: string) => void;
  scanSamples?: boolean;
}

const sampleKeys = ["corolla", "bmw", "byd"] as const;
const toneByVerdict: Record<Verdict, string> = {
  suggest_cut: "cut", negotiate_or_diy: "diy", verify_evidence: "verify", standard_keep: "",
};
const sampleQuotes = sampleKeys.map(sampleKey => {
  const meta = SAMPLE_META[sampleKey];
  const items = SAMPLES[sampleKey].stage2.auditedItems;
  return {
    id: sampleKey, title: `${meta.vehicle} · 4S 保养预估单`,
    subtitle: `${meta.mileageText} · 原单 ¥${meta.printedTotal.toLocaleString("zh-CN")}`,
    pageCount: meta.pages, stage: meta.maintenanceStage, verdicts: items.map(item => item.verdict),
    storeSavings: items.filter(item => item.defaultCheckedToCut).reduce((sum, item) => sum + item.quotedPrice, 0),
  };
});
const sampleSavings = sampleQuotes.reduce((sum, quote) => sum + quote.storeSavings, 0);

function QuoteTile({ quote, onClick }: { quote: RecentQuote; onClick: () => void }) {
  return <button type="button" className="doc-item" onClick={onClick}>
    <span className="doc-thumb" aria-hidden="true">
      <span className="dt-head" /><span className="dt-blur" />
      {quote.verdicts.slice(0, 4).map((verdict, i) => <span key={i} className={`dt-row ${toneByVerdict[verdict]}`} />)}
      <span className="dt-pages">{quote.pageCount}P</span>
    </span>
    <span className="doc-info">
      <span className="doc-title block">{quote.title}</span>
      <span className="doc-sub tabular block">{quote.subtitle}</span>
      <span className="doc-tags">
        <span className="doc-save tabular">当场少付 ¥{quote.storeSavings.toLocaleString("zh-CN")}</span>
        <span className="doc-stage">{stageLabels[quote.stage]}</span>
      </span>
    </span>
    <ChevronRight size={15} style={{ color: "var(--ink-4)", flexShrink: 0 }} aria-hidden="true" />
  </button>;
}

export function HomeDashboard({
  theme = "ferrari", onThemeChange, vehicleContext, sampleKey = "corolla", recentQuotes = [], onCapture, onOpenUtility,
  onOpenSample, onOpenRecent, scanSamples = false,
}: HomeDashboardProps) {
  const context = vehicleContext ?? SAMPLE_META[sampleKey].vehicleContext;
  const actions = [
    { Icon: CalendarDays, label: "保养周期查", sub: "进店只需做什么", action: () => onOpenUtility("cycle") },
    { Icon: Search, label: "单项比价查", sub: "防顾问口头虚报", action: () => onOpenUtility("price") },
  ] as const;

  return <section className="screen active" aria-label="首页">
    <div className="home-scroll">
      <header className="cs-topbar">
        <div className="cs-brand">
          <span className="cs-logo"><ShieldCheck size={15} strokeWidth={2.3} aria-hidden="true" /></span>
          <h1 className="cs-name">QuoteRazor</h1>
          <span className="text-[11px] font-medium text-[var(--ink-3)]">养车防宰</span>
        </div>
        {onThemeChange && <button type="button" className="icon-pill-btn"
          onClick={() => onThemeChange(theme === "ferrari" ? "porsche" : "ferrari")}
          aria-label={theme === "ferrari" ? "切换保时捷竞速银浅色" : "切换法拉利碳纤红深色"}>
          {theme === "ferrari" ? <Sun size={12} aria-hidden="true" /> : <Moon size={12} aria-hidden="true" />}
          <span>{theme === "ferrari" ? "浅色" : "深色"}</span>
        </button>}
      </header>
      <button type="button" className="garage-bar" onClick={() => onOpenUtility("garage")}>
        <span className="garage-left">
          <span className="garage-dot" />
          <span>
            <span className="garage-car block">{context.vehicleModelHint || "我的车辆"} · {stageLabels[previewMaintenanceStage(context)]}</span>
            <span className="garage-meta tabular block">{mileageText(context.mileageKm, context.vehicleAgeYears)} · {tierLabels[context.vehicleTier]}</span>
          </span>
        </span>
        <span className="garage-btn">切车型</span>
      </button>
      <div className="action-grid">
        {actions.map(({ Icon, label, sub, action }) => <button key={label} type="button" className="action-cell" onClick={action}>
          <span className="action-icon"><Icon size={18} aria-hidden="true" /></span>
          <span className="text-left min-w-0">
            <span className="action-label block">{label}</span>
            <span className="block truncate text-[10px] text-[var(--ink-3)]">{sub}</span>
          </span>
        </button>)}
      </div>
      <div className="savings-hero">
        <div><div className="sh-k">热门车型实测单累计可拦截水分</div><div className="sh-v tabular">¥{sampleSavings.toLocaleString("zh-CN")}</div></div>
        <div className="sh-r">
          <div>3 份实测样单</div>
          <div className="mt-0.5 text-[10px] font-normal text-[var(--ink-3)]">点下方单据即刻体验</div>
        </div>
      </div>
      <div className="sec-head">
        <h2 className="sec-title">{recentQuotes.length ? "最近实拍 · 体验样单" : "热门车型体验样单"}</h2>
        <span className="sec-sub">仅本地内存 · 不存云端</span>
      </div>
      <div className="doc-list">
        {onOpenRecent && recentQuotes.map(quote => <QuoteTile key={`recent-${quote.id}`} quote={quote} onClick={() => onOpenRecent(quote.id)} />)}
        {sampleQuotes.map(quote => <QuoteTile key={quote.id} quote={quote} onClick={() => onOpenSample(quote.id, scanSamples)} />)}
      </div>
    </div>
    <nav className="cs-bottom-bar" aria-label="主导航">
      <button type="button" className="tab-item active" aria-current="page" onClick={event => event.currentTarget.closest("section")?.querySelector(".home-scroll")?.scrollTo({ top: 0 })}>
        <House size={18} aria-hidden="true" />首页
      </button>
      <div className="fab-slot"><button type="button" className="camera-fab" aria-label="拍照或选择报价单照片" onClick={onCapture}><Camera size={24} strokeWidth={2.1} aria-hidden="true" /></button></div>
      <button type="button" className="tab-item" onClick={() => onOpenUtility("rebuttal")}><Shield size={18} aria-hidden="true" />反击库</button>
    </nav>
  </section>;
}

export default HomeDashboard;
