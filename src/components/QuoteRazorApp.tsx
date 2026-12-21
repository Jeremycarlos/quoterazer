"use client";

import { Camera, ChevronLeft, Settings, Shield } from "lucide-react";
import { CaptureSheet } from "@/components/CaptureSheet";
import { DraggableAuditDrawer } from "@/components/DraggableAuditDrawer";
import { HomeDashboard } from "@/components/HomeDashboard";
import { LaserScanTransition } from "@/components/LaserScanTransition";
import { PhoneFrameShell } from "@/components/PhoneFrameShell";
import {
  CycleGuideSheet, GarageSheet, PmTelemetrySheet, PriceLookupSheet, SharePosterSheet,
  StandaloneRebuttalSheet, TeleprompterSheet,
} from "@/components/UtilitySheets";
import { useAuditWorkflow } from "@/hooks/useAuditWorkflow";

export function QuoteRazorApp({ passcodeRequired = false }: { passcodeRequired?: boolean }) {
  const workflow = useAuditWorkflow();
  const {
    theme, setTheme, screen, sampleKey, vehicleContext, activePages, activeResult, summary,
    startLiveAudit, startSampleAudit, handleStageAction, activeUtility, setActiveUtility,
    openCapture, captureOpen, closeUtility, showToast, demoPasscode, setDemoPasscode, pendingPages,
  } = workflow;
  const goHome = () => handleStageAction("home");
  const trySample = () => startSampleAudit(sampleKey);
  const isMismatchDemo = Boolean(workflow.suspectItemId);
  const showPasscodePrompt = passcodeRequired || workflow.scanPasscodeError;

  function openShare() {
    if (isMismatchDemo) {
      showToast("合计偏差演练模式下不支持导出战报，请先校准或返回真实工单");
      return;
    }
    workflow.setShareOpen(true);
  }

  return <PhoneFrameShell theme={theme} onThemeChange={setTheme} screen={screen}
    sampleKey={sampleKey} onSampleChange={key => startSampleAudit(key, false)}
    onStageAction={handleStageAction} fallbackMode={workflow.fallbackMode} toast={workflow.toast}>
    {screen === "home" && <HomeDashboard vehicleContext={vehicleContext} sampleKey={sampleKey}
      recentQuotes={workflow.recentQuotes} onOpenRecent={workflow.openRecent}
      onCapture={openCapture} onOpenUtility={setActiveUtility} onOpenSample={startSampleAudit} onToast={showToast} />}

    {screen === "scan" && <>
      <style>{`
        @media (prefers-reduced-motion: no-preference) {
          @keyframes audit-row-light { from { opacity: 0; } to { opacity: 1; } }
          .qr-scan-photo .scan-row-mock { animation: audit-row-light 150ms ease-out both; }
          .qr-scan-photo .scan-row-mock:nth-of-type(2) { animation-delay: 50ms; }
          .qr-scan-photo .scan-row-mock:nth-of-type(3) { animation-delay: 100ms; }
          .qr-scan-photo .scan-row-mock:nth-of-type(4) { animation-delay: 150ms; }
          .qr-scan-photo .scan-row-mock:nth-of-type(n+5) { animation-delay: 200ms; }
        }
      `}</style>
      <header className="rep-nav">
        <button type="button" className="rep-nav-btn" onClick={goHome}><ChevronLeft size={16} aria-hidden="true" />首页</button>
        <span className="doc-stage" role="status">
          {activePages.length ? "实时审单" : "脱敏样单体验"}
          {workflow.stage1Preview?.isValidAutoQuote && ` · 已定位 ${workflow.stage1Preview.lineItems.length} 项`}
        </span>
      </header>
      {workflow.scanError ? <section className="screen active" aria-label="审单失败">
        <div className="scan-screen">
          <div className="qr-info qr-scan-reject" role="alert">
            <h2 className="text-sm font-bold text-ink-1">{workflow.scanPasscodeError ? "需要体验口令" : "暂时无法完成审单"}</h2>
            <p className="mt-2">{workflow.scanError}</p>
            {workflow.scanPasscodeError && activePages.length > 0 && <input
              type="password" autoComplete="off" value={demoPasscode}
              placeholder="输入简历所附体验口令"
              onChange={event => setDemoPasscode(event.target.value)}
              className="mt-3 w-full rounded-[10px] border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--ink-1)] outline-none focus:border-[var(--brand)]" />}
            <button type="button" className="ms-primary-btn"
              disabled={workflow.scanPasscodeError && !demoPasscode.trim()}
              onClick={() => activePages.length ? startLiveAudit(activePages) : trySample()}>
              {workflow.scanPasscodeError ? "验证口令并开始审单" : "重试"}
            </button>
            <button type="button" className="ms-close" onClick={openCapture}>重新拍单</button>
            {activePages.length > 0 && <button type="button" className="ms-close" onClick={trySample}>体验示例单</button>}
          </div>
        </div>
      </section> : workflow.fast ? <div className="scan-screen" role="status">正在加载脱敏样单…</div>
        : <LaserScanTransition step={workflow.scanStep} sampleKey={sampleKey} pages={activePages}
          stage1={workflow.stage1Preview} auditedItems={workflow.scanAuditedItems}
          shortCircuitReason={workflow.shortCircuitReason}
          onRetry={openCapture} onTrySample={trySample} />}
    </>}

    {screen === "report" && activeResult && summary && <>
      <nav className="flex shrink-0 items-center gap-1.5 bg-surface px-3 py-1" aria-label="审单工具">
        <span className="doc-stage mr-auto" role="status">
          {isMismatchDemo ? "合计偏差演练" : workflow.isSampleFallback ? "脱敏样单体验" : "实时审单"}
        </span>
        <button type="button" className="icon-pill-btn" onClick={openCapture}>
          <Camera size={13} aria-hidden="true" />拍单
        </button>
        <button type="button" className="icon-pill-btn" onClick={() => setActiveUtility("rebuttal")}>
          <Shield size={13} aria-hidden="true" />反击库
        </button>
        <button type="button" className="icon-pill-btn" onClick={() => setActiveUtility("garage")}>
          <Settings size={13} aria-hidden="true" />车况
        </button>
      </nav>
      <DraggableAuditDrawer auditId={workflow.auditId} result={activeResult} pages={activePages}
        vehicleContext={workflow.reportVehicle} review={workflow.review} onReviewChange={workflow.updateReview}
        suspectItemId={workflow.suspectItemId} fallbackMode={workflow.fallbackMode} onFallbackModeChange={workflow.setFallbackMode}
        theme={theme} onThemeChange={setTheme} onBack={goHome} onToast={showToast}
        onOpenTelemetry={() => workflow.setTelemetryOpen(true)} onOpenShare={openShare}
        onOpenTeleprompter={() => workflow.setTeleprompterOpen(true)} />
      <TeleprompterSheet open={workflow.teleprompterOpen} onClose={() => workflow.setTeleprompterOpen(false)}
        summary={summary} rebuttalCards={activeResult.stage2.rebuttalCards} />
      <SharePosterSheet open={!isMismatchDemo && workflow.shareOpen} onClose={() => workflow.setShareOpen(false)}
        result={activeResult} summary={summary} vehicleContext={workflow.reportVehicle} />
      <PmTelemetrySheet open={workflow.telemetryOpen} onClose={() => workflow.setTelemetryOpen(false)}
        stage2={activeResult.stage2} detectionUsage={workflow.detectionUsage} />
    </>}

    <CaptureSheet open={captureOpen} onClose={workflow.closeCapture} sampleKey={sampleKey} initialPages={pendingPages}
      passcodeRequired={showPasscodePrompt} demoPasscode={demoPasscode} onDemoPasscodeChange={setDemoPasscode}
      onSubmitPages={startLiveAudit} onTrySample={startSampleAudit} />
    <CycleGuideSheet open={activeUtility === "cycle"} onClose={closeUtility} vehicleTier={vehicleContext.vehicleTier} />
    <PriceLookupSheet open={activeUtility === "price"} onClose={closeUtility} />
    <GarageSheet open={activeUtility === "garage"} onClose={closeUtility}
      pendingAudit={pendingPages.length > 0} detectedVehicle={workflow.detectedVehicle}
      vehicleContext={vehicleContext} onSave={workflow.saveVehicle} />
    <StandaloneRebuttalSheet open={activeUtility === "rebuttal"} onClose={closeUtility} />
  </PhoneFrameShell>;
}
