"use client";

import { CalendarDays, Camera, Car, ChevronRight, House, Moon, ScanLine, Search, Shield, ShieldCheck, Sun } from "lucide-react";
import { SAMPLE_META, SAMPLES } from "../../data/samples";
import type { AuditRequest, AuditSampleKey, MaintenanceStage, VehicleTier, Verdict } from "@/types/audit";
import type { QuoteRazorTheme } from "./PhoneFrameShell";

export type VehicleContext = AuditRequest["vehicleContext"];
export type HomeUtility = "cycle" | "price" | "garage" | "rebuttal";

export const stageLabels: Record<MaintenanceStage, string> = {
  minor: "小保养节点", major: "大保养窗口", ev_regular: "纯电常规",
};

const shortStageLabels: Record<MaintenanceStage, string> = {
  minor: "小保养", major: "大保养", ev_regular: "纯电常规",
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
  vehicleConfirmed?: boolean;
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
const sampleShortNames: Record<AuditSampleKey, string> = {
  corolla: "卡罗拉", bmw: "宝马", byd: "比亚迪",
};
const toneByVerdict: Record<Verdict, string> = {
  suggest_cut: "cut", negotiate_or_diy: "diy", verify_evidence: "verify", standard_keep: "",
};
const sampleQuotes = sampleKeys.map(sampleKey => {
  const meta = SAMPLE_META[sampleKey];
  const items = SAMPLES[sampleKey].stage2.auditedItems;
  return {
    id: sampleKey, shortName: sampleShortNames[sampleKey], title: `${meta.vehicle} · 4S 保养预估单`,
    subtitle: `${meta.mileageText} · 原单 ¥${meta.printedTotal.toLocaleString("zh-CN")}`,
    pageCount: meta.pages, stage: meta.maintenanceStage, verdicts: items.map(item => item.verdict),
    storeSavings: items.filter(item => item.defaultCheckedToCut).reduce((sum, item) => sum + item.quotedPrice, 0),
  };
});

function QuoteTile({ quote, recent = false, onClick }: { quote: RecentQuote; recent?: boolean; onClick: () => void }) {
  return <button type="button" className={`doc-item ${recent ? "recent" : ""}`} onClick={onClick}>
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
  theme = "ferrari", onThemeChange, vehicleContext, vehicleConfirmed = false, sampleKey = "corolla",
  recentQuotes = [], onCapture, onOpenUtility, onOpenSample, onOpenRecent, scanSamples = false,
}: HomeDashboardProps) {
  const context = vehicleContext ?? SAMPLE_META[sampleKey].vehicleContext;
  const hasRecent = Boolean(onOpenRecent && recentQuotes.length > 0);
  const actions = [
    { Icon: CalendarDays, label: "保养周期查", sub: "查里程应做项", action: () => onOpenUtility("cycle") },
    { Icon: Search, label: "单项比价查", sub: "查常见项参考价", action: () => onOpenUtility("price") },
  ] as const;

  return <section className="screen active" aria-label="首页">
    <div className="home-scroll">
      <header className="cs-topbar">
        <div className="cs-brand">
          <span className="cs-logo"><ShieldCheck size={15} strokeWidth={2.3} aria-hidden="true" /></span>
          <h1 className="cs-name">QuoteRazor</h1>
          <span className="text-[11px] font-medium text-[var(--ink-3)]">维保核价</span>
        </div>
        {onThemeChange && <button type="button" className="icon-pill-btn"
          onClick={() => onThemeChange(theme === "ferrari" ? "porsche" : "ferrari")}
          aria-label={theme === "ferrari" ? "切换保时捷竞速银浅色" : "切换法拉利碳纤红深色"}>
          {theme === "ferrari" ? <Sun size={12} aria-hidden="true" /> : <Moon size={12} aria-hidden="true" />}
          <span>{theme === "ferrari" ? "浅色" : "深色"}</span>
        </button>}
      </header>

      <section className="home-hero" aria-label="拍单核价入口">
        <div className="home-hero-head">
          <h2 className="home-hero-title">4S 报价单<br />签单前逐项核价</h2>
          <span className="home-hero-mark" aria-hidden="true"><ScanLine size={22} strokeWidth={2} /></span>
        </div>
        <button type="button" className="home-hero-cta" onClick={onCapture}>
          <Camera size={19} strokeWidth={2.2} aria-hidden="true" />
          <span>拍照 / 上传报价单</span>
        </button>
      </section>

      {vehicleConfirmed ? <button type="button" className="garage-bar" onClick={() => onOpenUtility("garage")}>
        <span className="garage-left">
          <span className="garage-dot confirmed" aria-hidden="true" />
          <span className="min-w-0 text-left">
            <span className="garage-car block truncate">{context.vehicleModelHint || "我的车辆"} · {stageLabels[previewMaintenanceStage(context)]}</span>
            <span className="garage-meta tabular block truncate">{mileageText(context.mileageKm, context.vehicleAgeYears)} · {tierLabels[context.vehicleTier]}</span>
          </span>
        </span>
        <span className="garage-btn">修改</span>
      </button> : <button type="button" className="garage-bar unset" onClick={() => onOpenUtility("garage")}>
        <span className="garage-left">
          <span className="garage-icon" aria-hidden="true"><Car size={15} /></span>
          <span className="min-w-0 text-left">
            <span className="garage-car block truncate">添加我的车况</span>
            <span className="garage-meta block truncate">按里程与车龄判断大小保养节点</span>
          </span>
        </span>
        <span className="garage-btn">去设置</span>
      </button>}

      <div className="action-grid">
        {actions.map(({ Icon, label, sub, action }) => <button key={label} type="button" className="action-cell" onClick={action}>
          <span className="action-icon"><Icon size={17} aria-hidden="true" /></span>
          <span className="text-left min-w-0">
            <span className="action-label block">{label}</span>
            <span className="block truncate text-[10.5px] text-[var(--ink-3)]">{sub}</span>
          </span>
        </button>)}
      </div>

      {hasRecent ? <>
        <div className="sec-head">
          <h2 className="sec-title">我的核价记录</h2>
          <span className="sec-sub">仅本地内存 · 不存云端</span>
        </div>
        <div className="doc-list">
          {recentQuotes.map(quote => <QuoteTile key={`recent-${quote.id}`} quote={quote} recent onClick={() => onOpenRecent?.(quote.id)} />)}
        </div>
        <div className="sample-trio-wrap">
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="text-[12px] font-semibold text-[var(--ink-2)]">示例报价单</h2>
            <span className="sec-sub">3 份脱敏样本</span>
          </div>
          <div className="sample-trio">
            {sampleQuotes.map(quote => <button key={quote.id} type="button" className="sample-chip"
              onClick={() => onOpenSample(quote.id, scanSamples)}>
              <span className="text-[12px] font-semibold text-[var(--ink-1)]">{quote.shortName}</span>
              <span className="text-[10.5px] text-[var(--ink-3)]">{shortStageLabels[quote.stage]}</span>
              <span className="tabular mt-0.5 text-[11px] font-semibold text-[var(--keep)]">少付 ¥{quote.storeSavings.toLocaleString("zh-CN")}</span>
            </button>)}
          </div>
        </div>
      </> : <>
        <div className="sec-head">
          <h2 className="sec-title">暂无报价单？先看 3 份示例单</h2>
          <span className="sec-sub">仅本地内存</span>
        </div>
        <div className="doc-list">
          {sampleQuotes.map(quote => <QuoteTile key={quote.id} quote={quote} onClick={() => onOpenSample(quote.id, scanSamples)} />)}
        </div>
      </>}
    </div>
    <nav className="cs-bottom-bar" aria-label="主导航">
      <button type="button" className="tab-item active" aria-current="page" onClick={event => event.currentTarget.closest("section")?.querySelector(".home-scroll")?.scrollTo({ top: 0 })}>
        <House size={18} aria-hidden="true" />首页
      </button>
      <div className="fab-slot"><button type="button" className="camera-fab" aria-label="拍照或选择报价单照片" onClick={onCapture}><Camera size={24} strokeWidth={2.1} aria-hidden="true" /></button></div>
      <button type="button" className="tab-item" onClick={() => onOpenUtility("rebuttal")}><Shield size={18} aria-hidden="true" />沟通话术</button>
    </nav>
  </section>;
}

export default HomeDashboard;
