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

export default function HomePage() {
  const workflow = useAuditWorkflow();
  const {
    theme, setTheme, screen, sampleKey, vehicleContext, activePages, activeResult, summary,
    startLiveAudit, startSampleAudit, handleStageAction, activeUtility, setActiveUtility,
    openCapture, captureSheet, showToast,
  } = workflow;
  const goHome = () => handleStageAction("home");
  const closeUtility = () => setActiveUtility(null);
  const trySample = () => startSampleAudit(sampleKey);

  return <PhoneFrameShell theme={theme} onThemeChange={setTheme} screen={screen}
    sampleKey={sampleKey} onSampleChange={key => startSampleAudit(key, false)}
    onStageAction={handleStageAction} fallbackMode={workflow.fallbackMode} toast={workflow.toast}>
    {screen === "home" && <HomeDashboard vehicleContext={vehicleContext} sampleKey={sampleKey}
      recentQuotes={workflow.recentQuotes} onOpenRecent={workflow.openRecent}
      onCapture={openCapture} onOpenUtility={setActiveUtility} onOpenSample={startSampleAudit} onToast={showToast} />}

    {screen === "scan" && <>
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
            <h2 className="text-sm font-bold text-ink-1">暂时无法完成审单</h2>
            <p className="mt-2">{workflow.scanError}</p>
            <button type="button" className="ms-primary-btn"
              onClick={() => activePages.length ? startLiveAudit(activePages) : trySample()}>重试</button>
            <button type="button" className="ms-close" onClick={() => openCapture(captureSheet.source)}>
              {captureSheet.source === "document" ? "重新导入文档" : "重新拍单"}
            </button>
            {activePages.length > 0 && <button type="button" className="ms-close" onClick={trySample}>体验示例单</button>}
          </div>
        </div>
      </section> : workflow.fast ? <div className="scan-screen" role="status">正在加载脱敏样单…</div>
        : <LaserScanTransition step={workflow.scanStep} sampleKey={sampleKey} pages={activePages}
          stage1={workflow.stage1Preview} shortCircuitReason={workflow.shortCircuitReason}
          onRetry={() => openCapture("camera")} onTrySample={trySample} />}
    </>}

    {screen === "report" && activeResult && summary && <>
      <nav className="flex shrink-0 items-center gap-1.5 bg-surface px-3 py-1" aria-label="审单工具">
        <span className="doc-stage mr-auto" role="status">
          {workflow.suspectItemId ? "合计偏差演练" : workflow.isSampleFallback ? "脱敏样单体验" : "实时审单"}
        </span>
        <button type="button" className="icon-pill-btn" onClick={() => openCapture("camera")}>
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
        onOpenTelemetry={() => workflow.setTelemetryOpen(true)} onOpenShare={() => workflow.setShareOpen(true)}
        onOpenTeleprompter={() => workflow.setTeleprompterOpen(true)} />
      <TeleprompterSheet open={workflow.teleprompterOpen} onClose={() => workflow.setTeleprompterOpen(false)}
        summary={summary} rebuttalCards={activeResult.stage2.rebuttalCards} />
      <SharePosterSheet open={workflow.shareOpen} onClose={() => workflow.setShareOpen(false)}
        result={activeResult} summary={summary} />
      <PmTelemetrySheet open={workflow.telemetryOpen} onClose={() => workflow.setTelemetryOpen(false)}
        stage2={activeResult.stage2} />
    </>}

    <CaptureSheet {...captureSheet} onClose={workflow.closeCapture} sampleKey={sampleKey}
      onSubmitPages={startLiveAudit} onTrySample={startSampleAudit} />
    <CycleGuideSheet open={activeUtility === "cycle"} onClose={closeUtility} vehicleTier={vehicleContext.vehicleTier} />
    <PriceLookupSheet open={activeUtility === "price"} onClose={closeUtility} />
    <GarageSheet open={activeUtility === "garage"} onClose={closeUtility}
      vehicleContext={vehicleContext} onSave={(context, key) => {
        workflow.saveVehicle(context, key);
        if (screen === "report") showToast("已保存车况，下次拍单时生效。");
      }} />
    <StandaloneRebuttalSheet open={activeUtility === "rebuttal"} onClose={closeUtility} />
  </PhoneFrameShell>;
}
