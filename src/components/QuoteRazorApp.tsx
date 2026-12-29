"use client";

import { ChevronLeft } from "lucide-react";
import { CaptureSheet } from "@/components/CaptureSheet";
import { CopilotChatSheet } from "@/components/CopilotChatSheet";
import { DraggableAuditDrawer } from "@/components/DraggableAuditDrawer";
import { HomeDashboard } from "@/components/HomeDashboard";
import { LaserScanTransition } from "@/components/LaserScanTransition";
import { PhoneFrameShell } from "@/components/PhoneFrameShell";
import {
  CycleGuideSheet, GarageSheet, PmTelemetrySheet, PriceLookupSheet, SharePosterSheet,
} from "@/components/UtilitySheets";
import { reportVehicle } from "@/lib/audit-review";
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
  const canAdjust = workflow.editingLiveReport && !isMismatchDemo;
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
    {screen === "home" && <HomeDashboard theme={theme} onThemeChange={setTheme} vehicleContext={vehicleContext}
      vehicleConfirmed={workflow.vehicleConfirmed} sampleKey={sampleKey}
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
          stage1={workflow.stage1Preview}
          shortCircuitReason={workflow.shortCircuitReason}
          onRetry={openCapture} onTrySample={trySample} />}
    </>}

    {screen === "report" && activeResult && summary && <>
      <DraggableAuditDrawer auditId={workflow.auditId} result={activeResult} pages={activePages}
        onAdjustBox={canAdjust ? workflow.adjustItemBox : undefined}
        onRecheckItem={canAdjust ? workflow.recheckItem : undefined} recheckingItemId={workflow.recheckingItemId}
        vehicleContext={workflow.reportVehicle} review={workflow.review} onReviewChange={workflow.updateReview}
        suspectItemId={workflow.suspectItemId} fallbackMode={workflow.fallbackMode}
        notice={isMismatchDemo ? "合计偏差演练模式 · 当前金额为模拟演示"
          : workflow.isSampleFallback ? "未配置实时审单模型 · 当前展示示例样单仅供参考" : undefined}
        theme={theme} onThemeChange={setTheme} onBack={goHome} onToast={showToast}
        onEditVehicle={() => setActiveUtility("garage")}
        onOpenTelemetry={() => workflow.setTelemetryOpen(true)} onOpenShare={openShare}
        onOpenTeleprompter={workflow.openCopilotGeneral}
        onAskItem={workflow.openCopilotForItem} />
      <SharePosterSheet open={!isMismatchDemo && workflow.shareOpen} onClose={() => workflow.setShareOpen(false)}
        result={activeResult} summary={summary} vehicleContext={workflow.reportVehicle} />
      <PmTelemetrySheet open={workflow.telemetryOpen} onClose={() => workflow.setTelemetryOpen(false)}
        stage2={activeResult.stage2} detectionUsage={workflow.detectionUsage}
        recheckUsage={workflow.recheckUsage} chatUsage={workflow.chatUsage} />
    </>}

    <CaptureSheet open={captureOpen} onClose={workflow.closeCapture} initialPages={pendingPages}
      passcodeRequired={showPasscodePrompt} demoPasscode={demoPasscode} onDemoPasscodeChange={setDemoPasscode}
      onTrySample={() => { workflow.closeCapture(); startSampleAudit(sampleKey); }}
      onSubmitPages={startLiveAudit} />
    <CycleGuideSheet open={activeUtility === "cycle"} onClose={closeUtility} vehicleTier={vehicleContext.vehicleTier} />
    <PriceLookupSheet open={activeUtility === "price"} onClose={closeUtility} />
    <GarageSheet open={activeUtility === "garage"} onClose={closeUtility}
      vehicleConfirmed={workflow.vehicleConfirmed} pendingAudit={pendingPages.length > 0} detectedVehicle={workflow.detectedVehicle}
      editingLiveReport={workflow.editingLiveReport}
      viewingSampleReport={screen === "report" && !workflow.editingLiveReport}
      vehicleContext={workflow.reportVehicle ?? vehicleContext}
      onSave={workflow.saveVehicle} />
    <CopilotChatSheet open={activeUtility === "rebuttal"} onClose={closeUtility}
      summary={summary ?? undefined} rebuttalCards={activeResult?.stage2.rebuttalCards}
      auditMeta={activeResult ? {
        ...reportVehicle(workflow.reportVehicle, activeResult.stage1.detectedMeta),
        vehicleTier: (workflow.reportVehicle ?? vehicleContext).vehicleTier,
        maintenanceStage: activeResult.stage2.maintenanceStage,
      } : undefined}
      focusedItem={workflow.focusedChatItem}
      onClearFocusedItem={workflow.clearFocusedChatItem}
      demoPasscode={demoPasscode}
      onDemoPasscodeChange={setDemoPasscode}
      onChatUsage={workflow.recordChatUsage} />
  </PhoneFrameShell>;
}
