"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { AuditSampleKey } from "@/types/audit";

export type QuoteRazorTheme = "ferrari" | "porsche";
export type QuoteRazorScreen = "home" | "scan" | "report";
export type StageAction = "home" | "scan" | "sum-mismatch" | "fallback";

export interface PhoneFrameShellProps {
  children: ReactNode;
  theme: QuoteRazorTheme;
  onThemeChange: (theme: QuoteRazorTheme) => void;
  screen: QuoteRazorScreen;
  sampleKey?: AuditSampleKey;
  onSampleChange?: (key: AuditSampleKey) => void;
  onStageAction?: (action: StageAction) => void;
  fallbackMode?: boolean;
  toast?: string | { message: string; id: string | number } | null;
}

const themes = [
  { key: "ferrari", label: "法拉利碳纤红", color: "#E11D2E" },
  { key: "porsche", label: "保时捷竞速银(强光浅色)", color: "#E2E5EB" },
] as const;
const actions = [
  ["home", "首页"], ["scan", "3步扫描"], ["sum-mismatch", "触发合计偏差"], ["fallback", "低置信降级"],
] as const;

export function PhoneFrameShell({
  children, theme, onThemeChange, screen, sampleKey = "corolla", onSampleChange, onStageAction,
  fallbackMode, toast,
}: PhoneFrameShellProps) {
  const message = typeof toast === "string" ? toast : toast?.message;
  const toastId = typeof toast === "object" ? toast?.id : toast;
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    const initial = root.getAttribute("data-theme");
    root.dataset.theme = theme;
    const themeColor = theme === "porsche" ? "#EFEFEF" : "#0E1014";
    const metas = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
    const previousColors = metas.map(meta => meta.getAttribute("content"));
    metas.forEach(meta => meta.setAttribute("content", themeColor));
    return () => {
      if (root.dataset.theme !== theme) return;
      if (initial === null) delete root.dataset.theme;
      else root.dataset.theme = initial;
      metas.forEach((meta, idx) => {
        const prev = previousColors[idx];
        if (prev !== null && prev !== undefined) meta.setAttribute("content", prev);
      });
    };
  }, [theme]);

  useEffect(() => {
    if (!message) {
      setVisible(false);
      return;
    }
    setVisible(true);
    const timer = window.setTimeout(() => setVisible(false), 1900);
    return () => window.clearTimeout(timer);
  }, [message, toastId]);

  return (
    <main className="qr-stage" data-theme={theme}>
      <style>{prototypeStyles}</style>
      <div className="stage-bar">
        <div className="stage-group" aria-label="赛车配色">
          <span className="stage-label">赛车配色：</span>
          {themes.map(({ key, label, color }) => (
            <button key={key} type="button" className={`stage-btn ${theme === key ? "active" : ""}`}
              aria-pressed={theme === key} onClick={() => onThemeChange(key)}>
              <span className="swatch" style={{ background: color, border: key === "porsche" ? "1px solid #D5001C" : undefined }} />
              {label}
            </button>
          ))}
        </div>
        {onStageAction && <div className="stage-group" aria-label="交互演练">
          <span className="stage-label">交互演练：</span>
          {actions.map(([action, label]) => {
            const active = action === screen || (action === "fallback" && fallbackMode);
            return <button type="button" key={action} className={`stage-btn ${active ? "active" : ""}`}
              aria-pressed={active} onClick={() => onStageAction(action)}>{label}</button>;
          })}
          {onSampleChange && <select className="stage-btn" aria-label="演练样单" value={sampleKey}
            onChange={event => onSampleChange(event.target.value as AuditSampleKey)}>
            <option value="corolla">卡罗拉</option>
            <option value="bmw">宝马</option>
            <option value="byd">比亚迪</option>
          </select>}
        </div>}
      </div>
      <div className="phone-bezel">
        <div className="phone-screen">
          <div className="ios-status-bar" aria-hidden="true">
            <span className="tabular">22:13</span>
            <div className="dynamic-island" />
            <div className="qr-status-icons">
              <span>5G</span>
              <svg width="20" height="10" viewBox="0 0 24 12" fill="none">
                <rect x="1" y="1" width="18" height="10" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
                <rect x="3" y="3" width="13" height="6" rx="1" fill="currentColor" />
                <path d="M21 4v4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            </div>
          </div>
          {children}
          <div className="home-indicator-wrap" aria-hidden="true"><div className="home-indicator" /></div>
          <div className={`app-toast ${visible && message ? "show" : ""}`} role="status">
            {visible ? message : null}
          </div>
        </div>
      </div>
    </main>
  );
}

export default PhoneFrameShell;

const prototypeStyles = `
:where(.qr-stage, .qr-stage *) { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }

.qr-stage {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  background: var(--bg-stage);
  color: var(--ink-1);
  height: 100vh;
  overflow: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: safe center;
  padding: 10px 14px;
  gap: 10px;
  transition: background 0.2s ease;
  -webkit-font-smoothing: antialiased;
}

.qr-stage .tabular { font-variant-numeric: tabular-nums; }

/* Compact Desktop Stage Bar — guarantees entire phone fits 100% inside 1440x900 viewport! */
.qr-stage .stage-bar {
  width: 100%;
  max-width: 860px;
  background: rgba(23, 26, 33, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.11);
  color: #F1F5F9;
  border-radius: 10px;
  padding: 7px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  flex-shrink: 0;
}
.qr-stage .stage-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.qr-stage .stage-label { font-size: 11px; color: #94A3B8; }
.qr-stage .stage-btn {
  font-size: 11px;
  font-weight: 500;
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.06);
  color: #CBD5E1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.qr-stage .stage-btn:hover { color: #FFFFFF; background: rgba(255, 255, 255, 0.12); }
.qr-stage .stage-btn.active { background: #FFFFFF; color: #0F172A; border-color: #FFFFFF; font-weight: 600; }
.qr-stage .swatch { width: 8px; height: 8px; border-radius: 999px; display: inline-block; }

/* Responsive Phone Bezel: always fits within desktop viewport with zero clipping */
.qr-stage .phone-bezel {
  width: 392px;
  height: min(812px, calc(100vh - 70px));
  background: #090A0D;
  border-radius: 46px;
  padding: 10px;
  box-shadow:
    0 24px 56px rgba(0, 0, 0, 0.45),
    inset 0 0 0 2px #2D323D;
  position: relative;
  flex-shrink: 0;
}
.qr-stage .phone-screen {
  width: 100%;
  height: 100%;
  background: var(--bg-app);
  border-radius: 37px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  position: relative;
}

@media (max-width: 480px) {
  .qr-stage { padding: 0; height: 100dvh; background: var(--bg-app); overscroll-behavior: none; }
  .qr-stage .stage-bar { display: none; }
  .qr-stage .phone-bezel {
    width: 100vw;
    height: 100dvh;
    min-height: 0;
    border-radius: 0;
    padding: 0;
    background: transparent;
    box-shadow: none;
  }
  .qr-stage .phone-screen { border-radius: 0; }
  .qr-stage .ios-status-bar, .qr-stage .home-indicator-wrap { display: none !important; }
}

/* Status Bar */
.qr-stage .ios-status-bar {
  height: 40px;
  padding: 0 22px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-1);
  flex-shrink: 0;
  position: relative;
  z-index: 30;
}
.qr-stage .dynamic-island {
  width: 90px;
  height: 22px;
  background: #000000;
  border-radius: 999px;
  position: absolute;
  left: 50%;
  top: 9px;
  transform: translateX(-50%);
}

.qr-stage .screen {
  display: none;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  position: relative;
}
.qr-stage .screen.active { display: flex; }

/* ==================== SCREEN 1: HOME (CLEAN, DE-DUPLICATED) ==================== */
.qr-stage .home-scroll {
  flex: 1;
  overflow-y: auto;
  background-image: var(--bg-header-glow);
  background-repeat: no-repeat;
  background-size: 100% 300px;
  padding-bottom: 84px;
}
.qr-stage .home-scroll::-webkit-scrollbar { width: 0; }

.qr-stage .cs-topbar {
  padding: 2px 16px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.qr-stage .cs-brand { display: flex; align-items: center; gap: 8px; }
.qr-stage .cs-logo {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: var(--brand);
  color: #FFFFFF;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 3px 10px var(--brand-glow);
}
.qr-stage .cs-name { font-size: 16.5px; font-weight: 700; letter-spacing: -0.02em; color: var(--ink-1); }
.qr-stage .cs-pill {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--brand);
  background: var(--brand-soft);
  border: 1px solid var(--brand-glow);
  padding: 2px 8px;
  border-radius: 999px;
}

/* Spacious 2-Layer Hero Capture Card */
.qr-stage .home-hero {
  margin: 2px 14px 12px;
  padding: 22px 18px 20px;
  border-radius: 18px;
  background:
    radial-gradient(125% 115% at 90% -18%, rgba(225, 29, 46, 0.28) 0%, rgba(225, 29, 46, 0.07) 46%, rgba(23, 26, 33, 0) 76%),
    linear-gradient(155deg, #1E212A 0%, #15181F 60%, #12151B 100%);
  border: 1px solid rgba(225, 29, 46, 0.34);
  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.2);
}
.qr-stage[data-theme="porsche"] .home-hero {
  background:
    radial-gradient(120% 110% at 92% -14%, rgba(213, 0, 28, 0.1) 0%, rgba(213, 0, 28, 0.02) 48%, rgba(255, 255, 255, 0) 76%),
    linear-gradient(160deg, #FFFFFF 0%, #F7F8FB 100%);
  border-color: rgba(213, 0, 28, 0.24);
  box-shadow: 0 8px 22px rgba(15, 23, 42, 0.08);
}
.qr-stage .home-hero-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.qr-stage .home-hero-title {
  margin: 0;
  font-size: 22px;
  line-height: 1.32;
  font-weight: 800;
  letter-spacing: -0.025em;
  color: var(--ink-1);
}
.qr-stage .home-hero-mark {
  width: 44px;
  height: 44px;
  border-radius: 12px;
  background: var(--brand-soft);
  border: 1px solid rgba(225, 29, 46, 0.34);
  color: var(--brand);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 2px;
}
.qr-stage[data-theme="porsche"] .home-hero-mark { border-color: rgba(213, 0, 28, 0.24); }
.qr-stage .home-hero-cta {
  width: 100%;
  height: 48px;
  margin-top: 20px;
  border-radius: 13px;
  border: none;
  background: var(--brand);
  color: #FFFFFF;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.01em;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  cursor: pointer;
  box-shadow: 0 8px 20px var(--brand-glow);
  transition: background 0.15s ease, transform 0.12s ease;
}
.qr-stage .home-hero-cta:hover { background: var(--brand-hover); }
.qr-stage .home-hero-cta:active { transform: scale(0.985); }

/* Compact Garage Bar */
.qr-stage .garage-bar {
  margin: 0 14px 11px;
  width: calc(100% - 28px);
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 10px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  cursor: pointer;
}
.qr-stage .garage-bar:hover { border-color: var(--border-strong); }
.qr-stage .garage-bar.unset {
  background: rgba(23, 26, 33, 0.65);
  border-style: dashed;
  border-color: var(--border-strong);
}
.qr-stage[data-theme="porsche"] .garage-bar.unset { background: #F7F8FA; }
.qr-stage .garage-left { display: flex; align-items: center; gap: 9px; min-width: 0; }
.qr-stage .garage-icon {
  width: 30px;
  height: 30px;
  border-radius: 9px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  color: var(--ink-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.qr-stage .garage-dot { width: 7px; height: 7px; border-radius: 999px; background: var(--brand); flex-shrink: 0; }
.qr-stage .garage-dot.confirmed { background: var(--keep); box-shadow: 0 0 0 3px var(--keep-bg); margin-left: 2px; }
.qr-stage .garage-car { font-size: 13px; font-weight: 600; color: var(--ink-1); }
.qr-stage .garage-meta { font-size: 11px; color: var(--ink-3); margin-top: 1px; }
.qr-stage .garage-btn {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-2);
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  padding: 4px 10px;
  border-radius: 7px;
  flex-shrink: 0;
  white-space: nowrap;
}
.qr-stage .garage-bar.unset .garage-btn { color: var(--ink-1); }

/* Clean 2-Up Utility Action Grid (100% live, zero dead placeholders) */
.qr-stage .action-grid {
  margin: 0 14px 15px;
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 8px;
}
.qr-stage .action-cell {
  border: 1px solid var(--border);
  background: var(--bg-surface);
  border-radius: 12px;
  padding: 10px 11px;
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 9px;
  cursor: pointer;
  position: relative;
  min-width: 0;
}
.qr-stage .action-cell:hover { border-color: var(--border-strong); }
.qr-stage .action-cell:active { transform: scale(0.97); }
.qr-stage .action-icon {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--ink-2);
  flex-shrink: 0;
}
.qr-stage .action-label { font-size: 12.5px; font-weight: 600; color: var(--ink-1); }

/* Recent Audited Documents */
.qr-stage .sec-head {
  padding: 0 16px 8px;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.qr-stage .sec-title { font-size: 13px; font-weight: 700; color: var(--ink-1); }
.qr-stage .sec-sub { font-size: 11px; color: var(--ink-3); white-space: nowrap; }

.qr-stage .doc-list { padding: 0 14px; display: flex; flex-direction: column; gap: 8px; }
.qr-stage .doc-item {
  width: 100%;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 10px 11px;
  display: flex;
  align-items: center;
  gap: 11px;
  cursor: pointer;
  text-align: left;
}
.qr-stage .doc-item:hover { border-color: var(--border-strong); }
.qr-stage .doc-item.recent { border-left: 3px solid var(--brand); }
.qr-stage .sample-trio-wrap {
  margin: 14px 14px 0;
  padding-top: 12px;
  border-top: 1px dashed var(--border-strong);
}
.qr-stage .sample-trio {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 7px;
  margin-top: 8px;
}
.qr-stage .sample-chip {
  padding: 9px 8px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  cursor: pointer;
  text-align: left;
}
.qr-stage .sample-chip:hover { border-color: var(--border-strong); }
.qr-stage .doc-thumb {
  width: 44px;
  height: 56px;
  border-radius: 6px;
  background: #F8FAFC;
  border: 1px solid #CBD5E1;
  padding: 5px 4px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  flex-shrink: 0;
  position: relative;
}
.qr-stage .dt-head { height: 3.5px; width: 68%; background: #334155; border-radius: 1px; margin: 0 auto; }
.qr-stage .dt-blur { height: 4.5px; width: 88%; background: #CBD5E1; border-radius: 2px; }
.qr-stage .dt-row { height: 3px; border-radius: 1px; background: #94A3B8; width: 100%; }
.qr-stage .dt-row.cut { background: #EF4444; width: 92%; }
.qr-stage .dt-row.diy { background: #F59E0B; width: 82%; }
.qr-stage .dt-row.verify { background: #3B82F6; width: 86%; }
.qr-stage .dt-pages {
  position: absolute; bottom: 2px; right: 2px;
  font-size: 8px; font-weight: 700;
  background: rgba(15, 23, 42, 0.8); color: #FFF;
  padding: 0 3px; border-radius: 2px;
}
.qr-stage .doc-info { flex: 1; min-width: 0; }
.qr-stage .doc-title { font-size: 13px; font-weight: 600; color: var(--ink-1); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.qr-stage .doc-sub { font-size: 11px; color: var(--ink-3); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.qr-stage .doc-tags { margin-top: 5px; display: flex; align-items: center; gap: 6px; }
.qr-stage .doc-save {
  font-size: 11px; font-weight: 700;
  color: var(--keep); background: var(--keep-bg); border: 1px solid var(--keep-border);
  padding: 1px 6px; border-radius: 5px;
}
.qr-stage .doc-stage {
  font-size: 10px; color: var(--ink-3);
  background: var(--bg-elevated); border: 1px solid var(--border);
  padding: 1px 6px; border-radius: 5px;
}

/* Minimal 3-Slot Single-Hand Bottom Bar with Raised Center Camera FAB */
.qr-stage .cs-bottom-bar {
  position: absolute;
  left: 0; right: 0; bottom: 0;
  height: 56px;
  background: var(--nav-bg);
  backdrop-filter: blur(12px);
  border-top: 1px solid var(--border);
  display: grid;
  grid-template-columns: 1fr 84px 1fr;
  align-items: center;
  z-index: 25;
}
.qr-stage .tab-item {
  border: none;
  background: transparent;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  color: var(--ink-3);
  font-size: 10px;
  font-weight: 500;
  cursor: pointer;
  height: 100%;
}
.qr-stage .tab-item.active { color: var(--brand); font-weight: 600; }
.qr-stage .fab-slot { position: relative; display: flex; justify-content: center; height: 100%; }
.qr-stage .camera-fab {
  position: absolute;
  top: -20px;
  width: 56px;
  height: 56px;
  border-radius: 999px;
  border: 4px solid var(--bg-app);
  background: var(--brand);
  color: #FFFFFF;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  box-shadow: 0 8px 20px var(--brand-glow);
  transition: transform 0.15s ease;
}
.qr-stage .camera-fab:active { transform: scale(0.93); }

/* ==================== SCREEN 2: 3-STEP LASER SCANNING ==================== */
.qr-stage .scan-screen {
  flex: 1;
  background: #090A0D;
  color: #FFFFFF;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 20px;
  gap: 18px;
}
.qr-stage .scan-frame {
  width: 256px;
  border-radius: 11px;
  background: #FFFFFF;
  padding: 14px 12px;
  position: relative;
  overflow: hidden;
  border: 2px solid var(--brand);
  box-shadow: 0 0 28px var(--brand-glow);
  color: #0F172A;
}
.qr-stage .laser-line {
  position: absolute;
  left: 0; right: 0;
  height: 3px;
  background: var(--brand);
  box-shadow: 0 0 14px 4px var(--brand-glow);
  animation: qr-laserScan 1.3s ease-in-out infinite;
}
@keyframes qr-laserScan { 0% { top: 6%; } 50% { top: 90%; } 100% { top: 6%; } }
.qr-stage .scan-row-mock {
  display: flex;
  justify-content: space-between;
  font-size: 10.5px;
  padding: 4px 5px;
  border-left: 2px solid transparent;
  transition: all 0.3s ease;
}
.qr-stage .scan-row-mock.lit-cut { background: rgba(220, 38, 38, 0.12); border-left-color: #DC2626; }
.qr-stage .scan-row-mock.lit-diy { background: rgba(217, 119, 6, 0.12); border-left-color: #D97706; }
.qr-stage .scan-row-mock.lit-verify { background: rgba(37, 99, 235, 0.12); border-left-color: #2563EB; }

.qr-stage .step-list { width: 100%; max-width: 280px; display: flex; flex-direction: column; gap: 9px; }
.qr-stage .step-row { display: flex; align-items: center; gap: 9px; font-size: 12.5px; color: #64748B; }
.qr-stage .step-row.active { color: #FFFFFF; font-weight: 600; }
.qr-stage .step-row.done { color: #34D399; }
.qr-stage .step-dot {
  width: 18px; height: 18px; border-radius: 999px;
  border: 1.5px solid currentColor;
  display: flex; align-items: center; justify-content: center;
  font-size: 10px; flex-shrink: 0;
}

/* ==================== SCREEN 3: REPORT (DRAGGABLE RECEIPT + CONTINUOUS DRAGGABLE DRAWER) ==================== */
.qr-stage .rep-nav {
  height: 42px;
  padding: 0 12px;
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  z-index: 25;
}
.qr-stage .rep-nav-btn {
  border: none; background: transparent; color: var(--ink-1);
  font-size: 12.5px; font-weight: 500;
  display: inline-flex; align-items: center; gap: 3px; cursor: pointer;
}
.qr-stage .rep-nav-title { font-size: 13.5px; font-weight: 600; color: var(--ink-1); }
.qr-stage .rep-nav-actions { display: flex; align-items: center; gap: 6px; }
.qr-stage .icon-pill-btn {
  height: 26px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--ink-2);
  font-size: 11px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}
.qr-stage .icon-pill-btn:hover { color: var(--ink-1); border-color: var(--border-strong); }

/* Compact Low-Noise KPI Strip */
.qr-stage .rep-kpi {
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border);
  padding: 8px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
  z-index: 24;
}
.qr-stage .kpi-meta { font-size: 11px; color: var(--ink-3); }
.qr-stage .kpi-nums { display: flex; align-items: baseline; gap: 7px; margin-top: 1px; }
.qr-stage .kpi-net { font-size: 20px; font-weight: 700; color: var(--ink-1); letter-spacing: -0.02em; }
.qr-stage .kpi-orig { font-size: 11.5px; color: var(--ink-4); text-decoration: line-through; }
.qr-stage .kpi-save-box {
  background: var(--keep-bg);
  border: 1px solid var(--keep-border);
  border-radius: 8px;
  padding: 4px 10px;
  text-align: right;
}
.qr-stage .kpi-save-k { font-size: 9.5px; color: var(--keep); opacity: 0.9; }
.qr-stage .kpi-save-v { font-size: 15px; font-weight: 700; color: var(--keep); }

/* Split Stage: strictly contained between KPI bar & Bottom Dock (NEVER traps full-screen drawer!) */
.qr-stage .split-stage {
  flex: 1;
  min-height: 0;
  position: relative;
  overflow: hidden;
  background: var(--bg-app);
}

/* Top Layer: Draggable / Scrollable Original Receipt Viewport (dynamically bounded above drawer!) */
.qr-stage .receipt-layer {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  overflow: auto;
  padding: 8px 12px 24px;
  cursor: grab;
  user-select: none;
  -webkit-overflow-scrolling: touch;
}
.qr-stage .receipt-layer.dragging { cursor: grabbing; }
.qr-stage .receipt-layer::-webkit-scrollbar { width: 4px; height: 4px; }
.qr-stage .receipt-layer::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.25); border-radius: 999px; }

.qr-stage .receipt-tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 7px;
}
.qr-stage .r-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--ink-2);
  background: var(--bg-surface);
  border: 1px solid var(--border);
  padding: 3px 8px;
  border-radius: 7px;
  cursor: pointer;
}
.qr-stage .r-pill input { accent-color: var(--brand); }
.qr-stage .r-pill.active {
  background: var(--verify-bg);
  border-color: var(--verify-border);
  color: var(--verify);
  font-weight: 600;
}

.qr-stage .fallback-strip {
  display: none;
  margin-bottom: 7px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--diy-bg);
  border: 1px solid var(--diy-border);
  color: var(--diy);
  font-size: 11px;
  line-height: 1.4;
}
.qr-stage .fallback-strip.visible { display: block; }

.qr-stage .paper-sheet {
  background: #FFFFFF;
  color: #0F172A;
  border-radius: 10px;
  padding: 12px 11px 14px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.24);
  border: 1px solid #CBD5E1;
}
.qr-stage .paper-head {
  text-align: center;
  border-bottom: 1.5px solid #0F172A;
  padding-bottom: 5px;
  margin-bottom: 7px;
}
.qr-stage .paper-dealer { font-size: 12px; font-weight: 700; color: #0F172A; }
.qr-stage .paper-sub { font-size: 10px; color: #64748B; }
.qr-stage .paper-meta {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px 6px;
  font-size: 10.5px;
  color: #334155;
  padding-bottom: 6px;
  margin-bottom: 6px;
  border-bottom: 1px dashed #CBD5E1;
}
.qr-stage .pii-box { position: relative; display: inline-flex; align-items: center; }
.qr-stage .pii-box.masked .pii-t { filter: blur(4px); opacity: 0.45; }
.qr-stage .pii-tag {
  display: none;
  position: absolute; inset: -1px -3px;
  background: rgba(241, 245, 249, 0.85);
  backdrop-filter: blur(4px);
  border: 1px solid #CBD5E1;
  border-radius: 3px;
  align-items: center; justify-content: center; gap: 2px;
  font-size: 9px; font-weight: 600; color: #475569;
}
.qr-stage .pii-box.masked .pii-tag { display: inline-flex; }

.qr-stage .p-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  padding: 7px 6px;
  border-bottom: 1px solid #EEF2F6;
  cursor: pointer;
}
.qr-stage .p-row.spotlight {
  box-shadow: inset 0 0 0 2px #1E293B;
  background: #F1F5F9;
  border-radius: 4px;
}
.qr-stage .p-name { font-size: 11.5px; color: #0F172A; line-height: 1.3; }
.qr-stage .p-price { font-size: 12px; font-weight: 700; color: #0F172A; flex-shrink: 0; }
.qr-stage .paper-total {
  display: flex; justify-content: space-between;
  padding-top: 7px; margin-top: 3px;
  border-top: 1.5px solid #0F172A;
  font-size: 11.5px; font-weight: 700;
}

/* ==================== REAL-TIME DRAGGABLE 3-DETENT DRAWER ==================== */
.qr-stage .detent-drawer {
  position: absolute;
  left: 0; right: 0; bottom: 0;
  background: var(--sheet-bg);
  border-top: 1px solid var(--border-strong);
  border-radius: 16px 16px 0 0;
  box-shadow: 0 -10px 28px rgba(0, 0, 0, 0.34);
  display: flex;
  flex-direction: column;
  z-index: 20;
  overflow: hidden;
}

.qr-stage .drawer-grip {
  height: 48px;
  padding: 7px 14px 6px;
  border-bottom: 1px solid var(--border);
  cursor: ns-resize;
  flex-shrink: 0;
  user-select: none;
  touch-action: none;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
}
.qr-stage .drawer-handle {
  width: 36px;
  height: 4px;
  border-radius: 999px;
  background: var(--border-strong);
  margin: 0 auto;
}
.qr-stage .drawer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.qr-stage .drawer-title { font-size: 12.5px; font-weight: 600; color: var(--ink-1); }
.qr-stage .detent-pills {
  display: inline-flex;
  background: var(--bg-app);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 2px;
  gap: 2px;
}
.qr-stage .detent-btn {
  border: none; background: transparent; color: var(--ink-3);
  font-size: 10.5px; font-weight: 500;
  padding: 2px 7px; border-radius: 4px; cursor: pointer;
}
.qr-stage .detent-btn.active { background: var(--bg-elevated); color: var(--ink-1); font-weight: 600; }
.qr-stage[data-theme="porsche"] .detent-btn.active { background: #FFFFFF; color: #111317; box-shadow: 0 1px 3px rgba(15, 23, 42, 0.14); }

.qr-stage .drawer-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 12px 18px;
  -webkit-overflow-scrolling: touch;
}
.qr-stage .drawer-scroll::-webkit-scrollbar { width: 4px; }
.qr-stage .drawer-scroll::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.25); border-radius: 999px; }

/* Sum Check Banner */
.qr-stage .sum-alert {
  display: none;
  margin-bottom: 9px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--diy-bg);
  border: 1px solid var(--diy-border);
  color: var(--diy);
  font-size: 11px;
  line-height: 1.45;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.qr-stage .sum-alert.visible { display: flex; }

/* Low-Noise Clean Cards (NO strikethrough on titles, short 1-sentence reason, expandable citation!) */
.qr-stage .grp-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--ink-3);
  margin: 2px 2px 6px;
}

.qr-stage .acard {
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: 11px;
  padding: 10px 11px;
  margin-bottom: 8px;
}
.qr-stage .acard.spotlight { border-color: var(--brand); }
.qr-stage .ac-row { display: flex; align-items: flex-start; gap: 9px; }
.qr-stage .ac-chk {
  width: 17px; height: 17px; margin-top: 2px;
  accent-color: var(--brand); flex-shrink: 0; cursor: pointer;
}
.qr-stage .ac-main { flex: 1; min-width: 0; }
.qr-stage .ac-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 6px; }
.qr-stage .ac-name { font-size: 13px; font-weight: 600; color: var(--ink-1); line-height: 1.35; }

/* Clean Inline Price Editor (no clunky number spinners) */
.qr-stage .price-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink-1);
  font-size: 14px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 5px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}
.qr-stage .price-btn:hover, .qr-stage .price-btn.flag {
  border-color: var(--diy-border);
  background: var(--diy-bg);
  color: var(--diy);
}
.qr-stage .inline-inp {
  width: 72px;
  font-size: 13.5px;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 5px;
  border: 1.5px solid var(--brand);
  background: var(--bg-app);
  color: var(--ink-1);
  text-align: right;
  outline: none;
}
.qr-stage .inline-inp::-webkit-outer-spin-button,
.qr-stage .inline-inp::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }

.qr-stage .ac-sub {
  margin-top: 5px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.qr-stage .s-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid transparent;
}
.qr-stage .sp-cut { color: var(--cut); background: var(--cut-bg); border-color: var(--cut-border); }
.qr-stage .sp-diy { color: var(--diy); background: var(--diy-bg); border-color: var(--diy-border); }
.qr-stage .sp-verify { color: var(--verify); background: var(--verify-bg); border-color: var(--verify-border); }
.qr-stage .sp-safety { color: var(--safety); background: var(--safety-bg); border-color: var(--safety-border); }
.qr-stage .sp-keep { color: var(--keep); background: var(--keep-bg); border-color: var(--keep-border); }

.qr-stage .ac-fair { font-size: 11px; color: var(--ink-3); }
.qr-stage .ac-brief { margin-top: 6px; font-size: 12px; color: var(--ink-2); line-height: 1.48; }

.qr-stage .ac-warn {
  margin-top: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--verify-bg);
  border: 1px solid var(--verify-border);
  color: var(--verify);
  font-size: 11px;
}

/* Progressive Disclosure: Evidence & Confidence tucked cleanly inside toggle */
.qr-stage details.ac-more { margin-top: 6px; }
.qr-stage details.ac-more summary {
  list-style: none;
  font-size: 11px;
  color: var(--ink-3);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.qr-stage details.ac-more summary::-webkit-details-marker { display: none; }
.qr-stage details.ac-more summary svg { transition: transform 0.16s ease; }
.qr-stage details.ac-more[open] summary svg { transform: rotate(180deg); }
.qr-stage .ac-more-body {
  margin-top: 6px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--bg-elevated);
  font-size: 11px;
  color: var(--ink-2);
  line-height: 1.5;
}

/* Collapsed Normal Items Strip (Dynamic Expand/Collapse Text!) */
.qr-stage details.normal-fold {
  margin-top: 6px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-surface);
  overflow: hidden;
}
.qr-stage details.normal-fold summary {
  list-style: none;
  padding: 9px 11px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-2);
  display: flex;
  justify-content: space-between;
  align-items: center;
  cursor: pointer;
}
.qr-stage details.normal-fold summary::-webkit-details-marker { display: none; }
.qr-stage details.normal-fold .lbl-close { display: none; }
.qr-stage details.normal-fold[open] .lbl-open { display: none; }
.qr-stage details.normal-fold[open] .lbl-close { display: inline; }

/* Sticky Bottom Dock (De-duplicated — zero repeated savings number!) */
.qr-stage .report-dock {
  height: 58px;
  background: var(--nav-bg);
  border-top: 1px solid var(--border);
  padding: 0 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-shrink: 0;
  z-index: 26;
}
.qr-stage .dock-cta {
  height: 38px;
  padding: 0 16px;
  border: none;
  border-radius: 10px;
  background: var(--brand);
  color: #FFFFFF;
  font-size: 13px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  box-shadow: 0 4px 14px var(--brand-glow);
}

.qr-stage .home-indicator-wrap {
  height: 18px;
  background: var(--nav-bg);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  z-index: 30;
}
.qr-stage .home-indicator { width: 120px; height: 4px; border-radius: 999px; background: var(--ink-3); opacity: 0.55; }

/* ==================== MODAL SHEETS ==================== */
.qr-stage .sheet-mask {
  display: none;
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.72);
  backdrop-filter: blur(4px);
  z-index: 60;
  align-items: flex-end;
}
.qr-stage .sheet-mask.open { display: flex; }
.qr-stage .modal-sheet {
  width: 100%;
  max-height: 86%;
  background: var(--sheet-bg);
  border-top: 1px solid var(--border-strong);
  border-radius: 20px 20px 0 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  animation: qr-up 0.2s ease-out;
}
@keyframes qr-up { from { transform: translateY(28px); opacity: 0.7; } to { transform: translateY(0); opacity: 1; } }
.qr-stage .ms-head {
  flex-shrink: 0;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 14px;
  font-weight: 600;
  color: var(--ink-1);
}
.qr-stage .ms-close {
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--ink-2);
  font-size: 11.5px;
  padding: 4px 10px;
  border-radius: 999px;
  cursor: pointer;
}
.qr-stage .ms-body { padding: 14px 16px 22px; overflow-y: auto; }

/* Mode Tabs inside Unified Camera Sheet (单页拍单 | 多页连拍 | 相册选图) */
.qr-stage .seg-3 {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  background: var(--bg-app);
  border: 1px solid var(--border);
  border-radius: 9px;
  padding: 3px;
  gap: 3px;
  margin-bottom: 11px;
}
.qr-stage .seg-opt {
  border: none; background: transparent;
  height: 30px; border-radius: 6px;
  font-size: 12px; font-weight: 600; color: var(--ink-3); cursor: pointer;
}
.qr-stage .seg-opt.active { background: var(--bg-elevated); color: var(--ink-1); }

.qr-stage .custom-file-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  color: var(--ink-1);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.qr-stage .custom-file-btn input { display: none; }

.qr-stage .qr-brush {
  width: 100%;
  height: auto;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  touch-action: none;
  cursor: crosshair;
  display: block;
}

.qr-stage .modal-sheet:has(.qr-chat-shell) {
  height: 86%; max-height: 88%;
}
.qr-stage .ms-body:has(.qr-chat-shell) {
  display: flex; flex-direction: column; flex: 1 1 0; min-height: 0;
  overflow: hidden; padding-bottom: 10px;
}
.qr-stage .qr-chat-shell {
  display: flex; flex-direction: column; flex: 1 1 0; min-height: 0; overflow: hidden;
}
.qr-stage .qr-chat-thread, .qr-stage .qr-chat-replies {
  display: flex; flex-direction: column; align-items: flex-start; gap: 8px;
}
.qr-stage .qr-chat-thread {
  flex: 1 1 0; min-height: 0; overflow: hidden;
}
.qr-stage .qr-chat-opening { display: flex; gap: 8px; flex-shrink: 0; max-height: 86px; }
.qr-stage .qr-chat-opening p, .qr-stage .qr-chat-replies {
  overflow-y: auto; overscroll-behavior: contain;
}
.qr-stage .qr-chat-replies {
  width: 100%; flex: 1 1 0; min-height: 0; max-height: none;
  padding: 2px 2px 16px 0; outline: none;
}
.qr-stage .qr-chat-replies:focus-visible {
  outline: 1.5px solid var(--brand); outline-offset: -2px; border-radius: 10px;
}
.qr-stage .qr-chat-dock {
  flex-shrink: 0; background: var(--sheet-bg);
  border-top: 1px solid var(--border); margin-top: 6px; padding-top: 6px;
}
.qr-stage .qr-chat-bubble {
  max-width: 95%; padding: 9px 11px; border-radius: 12px 12px 12px 3px;
  background: var(--bg-surface); border: 1px solid var(--border);
  color: var(--ink-1); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere;
}
.qr-stage .qr-chat-error { border-color: var(--diy-border); background: var(--diy-bg); color: var(--diy); }
.qr-stage .qr-chat-replies button { margin-top: 6px; }
.qr-stage .qr-chat-claim {
  align-self: flex-end; background: var(--brand-soft); border-color: var(--brand-glow); border-radius: 12px 12px 3px 12px;
}
.qr-stage .qr-chat-cursor {
  display: inline-block; width: 6px; height: 13px; margin-left: 3px; vertical-align: -2px;
  border-radius: 1px; background: var(--brand); animation: qr-blink 0.9s steps(2, start) infinite;
}
@keyframes qr-blink { to { opacity: 0; } }
.qr-stage .qr-chat-focus-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 7px 10px; border-radius: 10px;
  background: var(--bg-surface); border: 1px solid var(--brand-glow);
}
.qr-stage .qr-chat-chips {
  display: flex; flex-wrap: nowrap; gap: 6px;
  overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain;
  scrollbar-width: none; padding-bottom: 2px;
}
.qr-stage .qr-chat-chips::-webkit-scrollbar { display: none; }
.qr-stage .qr-chat-focus-chips { margin-bottom: 5px; }
.qr-stage .qr-chat-chips button {
  flex-shrink: 0; white-space: nowrap; max-width: 240px;
  overflow: hidden; text-overflow: ellipsis;
  background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 14px;
  padding: 5px 10px; text-align: left; font-size: 11.5px; color: var(--ink-2); cursor: pointer;
}
.qr-stage .qr-chat-focus-chips button {
  border-color: var(--brand-glow); background: var(--brand-soft); color: var(--ink-1);
}
.qr-stage .qr-chat-chips button:is(:hover, :focus-visible) { background: var(--brand-soft); color: var(--ink-1); }
.qr-stage .qr-chat-passcode {
  margin-top: 8px; display: flex; align-items: center; gap: 6px;
}
.qr-stage .qr-chat-composer {
  margin-top: 6px; display: flex; align-items: center; gap: 8px;
  padding: 5px 6px 5px 12px; border-radius: 12px;
  background: var(--bg-app); border: 1px solid var(--border-strong);
}
.qr-stage .qr-chat-composer:focus-within { border-color: var(--brand); }
.qr-stage .qr-chat-input {
  flex: 1; min-width: 0; height: 28px; min-height: 28px; max-height: 84px;
  padding: 3px 0; resize: none; overflow-y: hidden;
  border: none; background: transparent; color: var(--ink-1);
  font-size: 13.5px; line-height: 22px; outline: none; font-family: inherit;
}
.qr-stage .qr-chat-input::placeholder { color: var(--ink-4); white-space: nowrap; }
.qr-stage .qr-chat-send {
  width: 32px; height: 32px; border-radius: 9px; border: none; flex-shrink: 0;
  background: var(--brand); color: #FFFFFF;
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
  box-shadow: 0 3px 10px var(--brand-glow);
}
.qr-stage .qr-chat-stop {
  background: var(--bg-elevated); color: var(--ink-1); border: 1px solid var(--border-strong); box-shadow: none;
}
.qr-stage .ms-primary-btn {
  margin-top: 12px;
  width: 100%;
  height: 42px;
  border: none;
  border-radius: 10px;
  background: var(--brand);
  color: #FFFFFF;
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  box-shadow: 0 4px 14px var(--brand-glow);
}
.qr-stage .ms-secondary-btn {
  margin-top: 8px;
  width: 100%;
  height: 40px;
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  background: var(--bg-elevated);
  color: var(--ink-1);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
.qr-stage .ms-secondary-btn:hover { border-color: var(--ink-3); }
.qr-stage .qr-report-telemetry { background: transparent; color: var(--ink-3); font-weight: 500; }
.qr-stage .qr-chat-status {
  padding: 6px 10px; border-radius: 8px;
  background: var(--verify-bg); border: 1px solid var(--verify-border);
  color: var(--verify); font-size: 11px; line-height: 1.4;
}
.qr-stage .qr-search-wrap { position: relative; }
.qr-stage .qr-search-icon {
  position: absolute; left: 10px; top: 50%; transform: translateY(-50%);
  color: var(--ink-3); pointer-events: none;
}
.qr-stage .qr-search-clear {
  position: absolute; right: 7px; top: 50%; transform: translateY(-50%);
  width: 22px; height: 22px; border-radius: 999px; border: none;
  background: var(--bg-elevated); color: var(--ink-2);
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
}

.qr-stage details.reb-card {
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-surface);
  margin-top: 8px;
  overflow: hidden;
}
.qr-stage details.reb-card summary {
  list-style: none;
  padding: 9px 11px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-1);
  cursor: pointer;
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.qr-stage details.reb-card summary::-webkit-details-marker { display: none; }
.qr-stage .reb-body { padding: 9px 11px; border-top: 1px solid var(--border); font-size: 12px; color: var(--ink-2); line-height: 1.55; }

.qr-stage .app-toast {
  position: absolute;
  bottom: 80px;
  left: 50%;
  transform: translateX(-50%) translateY(8px);
  background: #0F172A;
  border: 1px solid #334155;
  color: #FFFFFF;
  font-size: 11.5px;
  padding: 6px 13px;
  border-radius: 999px;
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
  transition: all 0.2s ease;
  z-index: 95;
}
.qr-stage .app-toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

.qr-stage button:focus-visible, .qr-stage summary:focus-visible, .qr-stage a:focus-visible {
  outline: 2px solid var(--verify); outline-offset: 2px;
}
.qr-stage button:disabled { opacity: .5; cursor: not-allowed; }
.qr-stage .qr-status-icons { display: flex; align-items: center; gap: 5px; font-size: 11px; }
.qr-stage select option { color: #0F172A; background: #fff; }
.qr-stage .garage-bar { width: calc(100% - 28px); text-align: left; }
.qr-stage .doc-item { width: 100%; text-align: left; }
.qr-stage .scan-screen { min-height: 0; overflow: auto; justify-content: safe center; }
.qr-stage .scan-frame { max-width: 100%; flex-shrink: 0; }
.qr-stage .qr-scan-image { display: block; max-height: min(46vh, 320px); max-width: 100%; width: auto; height: auto; }
.qr-stage .qr-scan-photo { width: fit-content; padding: 0; }
.qr-stage .laser-line { pointer-events: none; z-index: 3; }
.qr-stage .qr-scan-reject { width: 100%; max-width: 280px; }
.qr-stage .qr-scan-reject .ms-close { margin-top: 8px; width: 100%; }
.qr-stage .receipt-layer { touch-action: pan-y; overscroll-behavior: contain; overflow-anchor: none; padding-bottom: 52px; }
.qr-stage .p-row { width: 100%; text-align: left; }
.qr-stage .p-row:focus-visible { outline: 2px solid #1D4ED8; outline-offset: 1px; }
.qr-stage .qr-photo { position: relative; isolation: isolate; border-radius: 7px; background: #fff; }
.qr-stage .qr-photo > img { display: block; width: 100%; height: auto; border-radius: inherit; pointer-events: none; }
.qr-stage .qr-box-muted {
  position: absolute; padding: 0; cursor: pointer; background: transparent; opacity: .48;
  border: 1px solid #64748B; border-radius: 2px; --box-color: #475569; transition: opacity .15s ease;
}
.qr-stage .qr-box-muted.qr-box-dim { opacity: .24; }
.qr-stage .qr-box-muted:focus-visible { opacity: 1; }
/* Unified focus highlight color across all verdicts on half-screen & full-screen crop */
.qr-stage .qr-box-focus {
  position: absolute; padding: 0; cursor: pointer; border-radius: 3px; z-index: 1;
  --box-color: var(--brand);
  background: var(--brand-soft);
  box-shadow: inset 0 0 0 2px var(--brand), 0 0 0 1px #fff;
}
.qr-stage .qr-box-tag {
  position: absolute; top: 0; left: 0; pointer-events: none; border-radius: 2px; padding: 0 3px;
  font: 600 9px/13px system-ui; color: white; background: var(--box-color);
}
/* High-contrast opaque floating "查看原图" capsule — stays crisp even over bright white printed paper */
.qr-stage .qr-view-original-btn {
  position: absolute; right: 12px; z-index: 18;
  display: inline-flex; align-items: center; gap: 5px;
  padding: 6px 12px; border-radius: 999px;
  background: #0B0E14; color: #FFFFFF;
  border: 1.5px solid rgba(255, 255, 255, 0.88);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.52), 0 0 0 1px rgba(15, 23, 42, 0.25);
  font-size: 11px; font-weight: 600; cursor: pointer;
}
.qr-stage .qr-view-original-btn:active { transform: scale(0.95); }
.qr-stage .qr-card-crop-btn,
.qr-stage .qr-card-ask-btn {
  display: inline-flex; align-items: center; gap: 3px;
  border: 1px solid var(--border); background: var(--bg-elevated); color: var(--ink-2);
  border-radius: 999px; padding: 2px 7px; font-size: 10.5px; font-weight: 500; cursor: pointer; white-space: nowrap;
}
.qr-stage .qr-card-crop-btn:hover { color: var(--ink-1); border-color: var(--border-strong); }
.qr-stage .qr-card-ask-btn { color: var(--brand); background: var(--brand-soft); border-color: var(--brand-glow); }
.qr-stage .qr-card-ask-btn:hover { filter: brightness(1.08); }
/* Size the transparent crop surface to the page. Only the selection receives pointer events. */
.qr-stage .qr-active-crop { position: absolute; inset: 0; z-index: 1; pointer-events: none; --box-color: var(--brand); }
.qr-stage .qr-active-crop .ReactCrop__child-wrapper { height: 100%; }
.qr-stage .qr-active-crop .ReactCrop__crop-mask { display: none; }
.qr-stage .qr-photo .qr-active-crop .ReactCrop__crop-selection {
  pointer-events: auto; animation: none; background: var(--brand-soft); border-radius: 3px;
  box-shadow: inset 0 0 0 2px var(--box-color), 0 0 0 1px #fff;
}
.qr-stage .qr-active-crop .ReactCrop__drag-handle {
  display: block; width: 11px; height: 11px; border-radius: 50%;
  background: var(--box-color); border: 2px solid white; box-shadow: 0 1px 4px #0F172A99;
}
.qr-stage .qr-active-crop .ReactCrop__drag-handle.ord-n,
.qr-stage .qr-active-crop .ReactCrop__drag-handle.ord-s,
.qr-stage .qr-active-crop .ReactCrop__drag-handle.ord-e,
.qr-stage .qr-active-crop .ReactCrop__drag-handle.ord-w { display: none; }
.qr-stage .qr-active-crop .ReactCrop__drag-handle:focus-visible,
.qr-stage .qr-active-crop .ReactCrop__crop-selection:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
@media (pointer: coarse) {
  .qr-stage .qr-active-crop .ReactCrop__drag-handle::before { content: ""; position: absolute; inset: -10px; }
}
.qr-stage .qr-active-crop .ReactCrop__selection-addon { pointer-events: none; }
.qr-stage .qr-active-label { position: absolute; inset: 0; }
.qr-stage .qr-active-label .qr-box-tag { top: -14px; left: 8px; font-size: 10px; }
.qr-stage .qr-pii { position: absolute; z-index: 2; overflow: hidden; pointer-events: none; }
.qr-stage .qr-pii .pii-tag { display: flex; inset: 0; background: rgba(241,245,249,.93); backdrop-filter: blur(8px); }
.qr-stage .qr-page-break {
  margin: 6px 0; padding: 3px 0; border-block: 1px dashed #94A3B8;
  text-align: center; font-size: 9.5px; color: #64748B; background: #F8FAFC;
}
/* Full-screen Original Receipt Viewer & Crop Modal */
.qr-stage .qr-lightbox {
  position: absolute; inset: 0; z-index: 70;
  background: #06080C; color: #F8FAFC;
  display: flex; flex-direction: column; overflow: hidden;
}
.qr-stage .qr-lightbox-head {
  padding: 10px 12px; border-bottom: 1px solid rgba(255, 255, 255, 0.1);
  display: grid; grid-template-columns: minmax(auto, 1fr) auto minmax(auto, 1fr); align-items: center; gap: 6px; flex-shrink: 0;
}
.qr-stage .qr-lb-seg {
  height: 30px; padding: 2px; border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(255, 255, 255, 0.08);
  display: inline-flex; align-items: center; gap: 2px;
}
.qr-stage .qr-lb-seg-btn {
  height: 24px; padding: 0 9px; border-radius: 999px; border: none; background: transparent;
  color: #CBD5E1; font-size: 11.5px; font-weight: 500;
  display: inline-flex; align-items: center; gap: 4px; cursor: pointer; white-space: nowrap;
  transition: background .15s ease, color .15s ease;
}
.qr-stage .qr-lb-seg-btn.active {
  background: var(--brand); color: #FFFFFF; font-weight: 600; box-shadow: 0 2px 8px var(--brand-glow);
}
.qr-stage .qr-lightbox-pages {
  padding: 7px 12px; border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  display: flex; align-items: center; gap: 6px; overflow-x: auto; flex-shrink: 0;
}
.qr-stage .qr-lightbox-empty-note {
  padding: 7px 12px; background: rgba(255, 255, 255, 0.06); border-bottom: 1px solid rgba(255, 255, 255, 0.1);
  color: #CBD5E1; font-size: 11px; line-height: 1.4; flex-shrink: 0; text-align: center;
}
.qr-stage .qr-lightbox-stage {
  flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain;
  padding: 12px; -webkit-overflow-scrolling: touch; touch-action: pan-x pan-y;
}
.qr-stage .qr-lightbox-photo { margin: auto; }
.qr-stage .qr-lightbox-foot {
  padding: 10px 14px; border-top: 1px solid rgba(255, 255, 255, 0.1);
  background: #0B0E14; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-shrink: 0;
}
.qr-stage .qr-lb-btn {
  height: 30px; padding: 0 10px; border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.18); background: rgba(255, 255, 255, 0.08);
  color: #F1F5F9; font-size: 11.5px; font-weight: 500;
  display: inline-flex; align-items: center; gap: 4px; cursor: pointer; white-space: nowrap;
}
.qr-stage .qr-lb-btn-safe { border-color: rgba(52, 211, 153, 0.4); background: rgba(16, 185, 129, 0.18); color: #6EE7B7; }
.qr-stage .qr-lb-btn-warn { border-color: rgba(251, 191, 36, 0.4); background: rgba(245, 158, 11, 0.18); color: #FDE68A; }
.qr-stage .qr-lb-btn-active { border-color: var(--brand); background: var(--brand); color: #FFFFFF; font-weight: 600; }
.qr-stage .qr-lb-primary {
  height: 34px; padding: 0 15px; border-radius: 10px; border: none;
  background: var(--brand); color: #FFFFFF; font-size: 12.5px; font-weight: 600;
  display: inline-flex; align-items: center; gap: 5px; cursor: pointer;
  box-shadow: 0 4px 14px var(--brand-glow);
}
/* Full-screen Zuoyebang-style Camera Capture & Post-Capture Confirm */
.qr-stage .qr-camera-overlay {
  position: absolute; inset: 0; z-index: 65;
  background: #07090D; color: #F8FAFC;
  display: flex; flex-direction: column; overflow: hidden;
}
.qr-stage .qr-cam-head {
  padding: 10px 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  flex-shrink: 0; border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.qr-stage .qr-cam-icon-btn {
  width: 32px; height: 32px; border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(255, 255, 255, 0.1);
  color: #FFFFFF; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0;
}
.qr-stage .qr-cam-hint {
  font-size: 11px; color: #E2E8F0; background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 999px; padding: 4px 10px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
}
.qr-stage .qr-cam-pill-btn {
  height: 28px; padding: 0 10px; border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.18); background: rgba(255, 255, 255, 0.1);
  color: #F1F5F9; font-size: 11.5px; font-weight: 500;
  display: inline-flex; align-items: center; gap: 4px; cursor: pointer; white-space: nowrap; flex-shrink: 0;
}
.qr-stage .qr-cam-pill-btn.active { background: var(--brand); border-color: var(--brand); color: #FFFFFF; font-weight: 600; }
.qr-stage .qr-cam-stage {
  flex: 1; min-height: 0; margin: 10px 12px 6px; border-radius: 16px;
  border: 1px solid rgba(255, 255, 255, 0.14); background: #10141D;
  position: relative; overflow: hidden; display: flex; align-items: center; justify-content: center;
}
.qr-stage .qr-cam-stage.drag-over { border-color: var(--brand); box-shadow: inset 0 0 0 2px var(--brand); }
.qr-stage .qr-cam-video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #07090D; opacity: 0; pointer-events: none; }
.qr-stage .qr-cam-video.visible { opacity: 1; }
.qr-stage .qr-cam-grid { position: absolute; inset: 0; display: grid; grid-template-columns: repeat(3, 1fr); grid-template-rows: repeat(3, 1fr); pointer-events: none; }
.qr-stage .qr-cam-grid span { border: 1px solid rgba(255, 255, 255, 0.1); }
.qr-stage .qr-cam-brackets { position: absolute; inset: 14px; pointer-events: none; }
.qr-stage .qr-cam-brackets span { position: absolute; width: 20px; height: 20px; border-color: var(--brand); border-style: solid; border-width: 0; }
.qr-stage .qr-cam-brackets.muted span { border-color: rgba(148, 163, 184, 0.45); }
.qr-stage .qr-cam-brackets .b-tl { top: 0; left: 0; border-top-width: 2.5px; border-left-width: 2.5px; border-top-left-radius: 5px; }
.qr-stage .qr-cam-brackets .b-tr { top: 0; right: 0; border-top-width: 2.5px; border-right-width: 2.5px; border-top-right-radius: 5px; }
.qr-stage .qr-cam-brackets .b-bl { bottom: 0; left: 0; border-bottom-width: 2.5px; border-left-width: 2.5px; border-bottom-left-radius: 5px; }
.qr-stage .qr-cam-brackets .b-br { bottom: 0; right: 0; border-bottom-width: 2.5px; border-right-width: 2.5px; border-bottom-right-radius: 5px; }
.qr-stage .qr-cam-sys-fallback {
  position: absolute; bottom: 12px; z-index: 4; padding: 5px 12px; border-radius: 999px;
  background: rgba(7, 9, 13, 0.78); border: 1px solid rgba(255, 255, 255, 0.22);
  color: #E2E8F0; font-size: 11px; cursor: pointer;
}
.qr-stage .qr-cam-fallback-card {
  position: relative; z-index: 3; max-width: 270px; padding: 0 16px;
  display: flex; flex-direction: column; align-items: center; text-align: center; gap: 8px;
}
.qr-stage .qr-cam-fallback-icon {
  width: 46px; height: 46px; border-radius: 14px; background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.14); color: #E2E8F0;
  display: flex; align-items: center; justify-content: center;
}
.qr-stage .qr-cam-primary-sm {
  height: 34px; padding: 0 14px; border-radius: 10px; border: none;
  background: var(--brand); color: #FFFFFF; font-size: 12px; font-weight: 600;
  display: inline-flex; align-items: center; gap: 5px; cursor: pointer;
}
.qr-stage .qr-cam-flash { position: absolute; inset: 0; background: #FFFFFF; opacity: 0.85; pointer-events: none; z-index: 6; }
.qr-stage .qr-cam-dock {
  padding: 12px 26px 14px; display: flex; align-items: center; justify-content: space-between; flex-shrink: 0;
}
.qr-stage .qr-cam-side-btn {
  border: none; background: transparent; color: #CBD5E1; font-size: 10.5px;
  display: flex; flex-direction: column; align-items: center; gap: 4px; cursor: pointer;
}
.qr-stage .qr-cam-side-box {
  width: 44px; height: 44px; border-radius: 12px;
  border: 1px solid rgba(255, 255, 255, 0.2); background: rgba(255, 255, 255, 0.1);
  color: #FFFFFF; font-size: 12.5px; display: flex; align-items: center; justify-content: center;
}
.qr-stage .qr-cam-shutter {
  width: 66px; height: 66px; border-radius: 999px; padding: 4px;
  border: 4px solid rgba(255, 255, 255, 0.86); background: transparent; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
}
.qr-stage .qr-cam-shutter span { width: 100%; height: 100%; border-radius: 999px; background: var(--brand); box-shadow: 0 4px 16px var(--brand-glow); }
.qr-stage .qr-cam-shutter:active { transform: scale(0.94); }
.qr-stage .qr-cam-pages { padding: 7px 12px; display: flex; gap: 6px; border-bottom: 1px solid rgba(255, 255, 255, 0.08); flex-shrink: 0; }
.qr-stage .qr-cam-brush-panel {
  padding: 8px 12px; background: #131722; border-bottom: 1px solid rgba(255, 255, 255, 0.1); flex-shrink: 0;
}
.qr-stage .qr-cam-preview-scroll {
  flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 12px;
  display: flex; align-items: safe center; justify-content: safe center;
}
.qr-stage .qr-cam-preview-scroll .qr-brush-wrap { flex-shrink: 0; }
.qr-stage .qr-cam-passcode {
  display: block; padding: 6px 14px 4px; font-size: 11px; color: #CBD5E1; flex-shrink: 0;
}
.qr-stage .qr-cam-passcode-input {
  margin-top: 4px; width: 100%; height: 36px; border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.18); background: #121620; color: #F8FAFC;
  padding: 0 11px; font-size: 13px; outline: none;
}
.qr-stage .qr-cam-passcode-input:focus { border-color: var(--brand); }
.qr-stage .qr-cam-confirm-foot {
  padding: 10px 12px 12px; border-top: 1px solid rgba(255, 255, 255, 0.1);
  background: #0B0E14; display: grid; grid-template-columns: 1fr 1.15fr 1.35fr; gap: 8px; flex-shrink: 0;
}
.qr-stage .qr-cam-foot-sec {
  height: 40px; border-radius: 10px; border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.08); color: #F1F5F9; font-size: 12px; font-weight: 500;
  display: inline-flex; align-items: center; justify-content: center; gap: 4px; cursor: pointer;
}
.qr-stage .qr-cam-foot-cta {
  height: 40px; border-radius: 10px; border: none; background: var(--brand); color: #FFFFFF;
  font-size: 13px; font-weight: 600; cursor: pointer; box-shadow: 0 4px 14px var(--brand-glow);
}
.qr-stage .qr-kpi-controls { display: flex; gap: 5px; flex-wrap: wrap; padding: 0 14px 7px; background: var(--bg-surface); flex-shrink: 0; border-bottom: 1px solid var(--border); }
.qr-stage .qr-kpi-controls .r-pill { white-space: nowrap; }
.qr-stage .qr-report-title { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; margin-inline: 5px; }
.qr-stage .qr-dock-actions { display: flex; align-items: center; gap: 6px; }
.qr-stage .dock-cta { padding: 0 10px; white-space: nowrap; }
.qr-stage .qr-disclaimer { color: var(--ink-3); font-size: 10.5px; line-height: 1.5; margin-top: 10px; }
.qr-stage .qr-input {
  -webkit-appearance: none; appearance: none; box-sizing: border-box; display: block;
  width: 100%; height: 38px; min-height: 38px; padding: 0 11px; border-radius: 8px; border: 1px solid var(--border-strong);
  background: var(--bg-app); color: var(--ink-1); font-size: 13px; line-height: 1.2; outline: none;
  transition: border-color .15s ease, box-shadow .15s ease;
}
.qr-stage .qr-input:focus { border-color: var(--verify); }
.qr-stage .qr-input::-webkit-outer-spin-button,
.qr-stage .qr-input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.qr-stage .qr-input[type="number"] { -moz-appearance: textfield; }
.qr-stage .qr-input.qr-input-error { border-color: var(--cut); box-shadow: 0 0 0 2px var(--cut-bg); }
.qr-stage .qr-field-unit {
  position: absolute; right: 10px; top: 50%; transform: translateY(-50%);
  font-size: 11.5px; font-weight: 500; color: var(--ink-3); pointer-events: none;
}
/* Fixed 16px error slot eliminates vertical jitter / layout shift on validation */
.qr-stage .qr-field-err {
  height: 16px; margin-top: 3px; font-size: 10.5px; line-height: 16px;
  color: var(--cut); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.qr-stage select.qr-input { display: inline-flex; align-items: center; }
.qr-stage select.qr-input::picker-icon { display: none; }
.qr-stage .qr-info {
  background: var(--bg-surface); border: 1px solid var(--border); border-radius: 10px;
  padding: 10px 11px; color: var(--ink-2); font-size: 12px; line-height: 1.55;
}
.qr-stage .qr-boundary-note {
  margin-bottom: 10px;
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-left: 3px solid var(--brand);
  color: var(--ink-2);
  font-size: 11.5px;
  line-height: 1.45;
}
.qr-stage .qr-brush-wrap { position: relative; margin: auto; }
.qr-stage .qr-brush-wrap img { width: 100%; height: auto; display: block; border-radius: 8px; }
.qr-stage .qr-brush-wrap canvas { position: absolute; inset: 0; height: 100%; border: 0; }
.qr-stage .qr-brush[data-pan="true"] { cursor: grab; }
.qr-stage .qr-brush[data-pan="true"]:active { cursor: grabbing; }
.qr-stage .qr-capture-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; margin-bottom: 9px; }
.qr-stage .qr-filter { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; margin-bottom: 10px; }
.qr-stage .qr-filter button[aria-pressed="true"] { background: var(--brand); color: #fff; border-color: var(--brand); }
.qr-stage .qr-pm-mask { justify-content: flex-end; align-items: flex-start; }
.qr-stage .qr-pm-mask .modal-sheet { border-radius: 0 0 18px 18px; animation: qr-pm-in .2s ease-out; }
@keyframes qr-pm-in { from { opacity: .7; transform: translateY(-18px); } }
.qr-stage .qr-poster-canvas { width: min(248px, 100%); height: auto; aspect-ratio: 9/16; display: block; margin: auto; border: 1px solid #2A303C; border-radius: 14px; }
.qr-stage .app-toast { max-width: calc(100% - 24px); white-space: normal; text-align: center; }
/* Placed last so mobile safe-area and 16px anti-zoom overrides always win the CSS cascade. */
@media (max-width: 480px) {
  .qr-stage .cs-topbar { padding-top: calc(10px + env(safe-area-inset-top)); }
  .qr-stage .rep-nav { height: calc(44px + env(safe-area-inset-top)); padding-top: env(safe-area-inset-top); }
  .qr-stage .cs-bottom-bar { height: calc(56px + env(safe-area-inset-bottom)); padding-bottom: env(safe-area-inset-bottom); }
  .qr-stage .home-scroll { padding-bottom: calc(88px + env(safe-area-inset-bottom)); }
  .qr-stage .report-dock { height: calc(58px + env(safe-area-inset-bottom)); padding-bottom: env(safe-area-inset-bottom); }
  .qr-stage .ms-body { padding-bottom: calc(22px + env(safe-area-inset-bottom)); }
  .qr-stage .ms-body:has(.qr-chat-shell) { padding-bottom: calc(12px + env(safe-area-inset-bottom)); }
  .qr-stage .qr-lightbox-head, .qr-stage .qr-cam-head { padding-top: calc(10px + env(safe-area-inset-top)); }
  .qr-stage .qr-pm-mask .ms-head { padding-top: calc(12px + env(safe-area-inset-top)); }
  .qr-stage .qr-lightbox-foot, .qr-stage .qr-cam-dock, .qr-stage .qr-cam-confirm-foot { padding-bottom: calc(12px + env(safe-area-inset-bottom)); }
}
@media (pointer: coarse), (max-width: 480px) {
  /* Prevent iOS Safari auto-zoom on inputs < 16px */
  .qr-stage .qr-input, .qr-stage .inline-inp, .qr-stage .qr-cam-passcode-input, .qr-stage .qr-chat-input { font-size: 16px; }
}
@media (prefers-reduced-motion: reduce) {
  .qr-stage *, .qr-stage *::before { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
}
`;
