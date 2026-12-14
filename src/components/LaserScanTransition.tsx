"use client";

import { Check, FileQuestion, LockKeyhole } from "lucide-react";
import { SAMPLE_META, SAMPLES } from "../../data/samples";
import type { PreparedPage } from "@/lib/image-prep";
import type { AuditedItem, AuditSampleKey, Stage1Output, Verdict } from "@/types/audit";
import { boxStyle } from "./SpatialReceiptCanvas";

export type ScanStep = 1 | 2 | 3;
export interface LaserScanTransitionProps {
  step: ScanStep;
  sampleKey?: AuditSampleKey;
  pages?: readonly PreparedPage[];
  stage1?: Stage1Output;
  auditedItems?: readonly AuditedItem[];
  shortCircuitReason?: string | null;
  onRetry?: () => void;
  onTrySample?: () => void;
}

const labels = ["视觉定位与隐私脱敏", "基准行情比对与按需核价", "安全熔断校验与合计自检"];
const highlight: Record<Verdict, string> = {
  suggest_cut: "lit-cut", negotiate_or_diy: "lit-diy", verify_evidence: "lit-verify", standard_keep: "",
};

export function LaserScanTransition({
  step, sampleKey, pages, stage1, auditedItems, shortCircuitReason, onRetry, onTrySample,
}: LaserScanTransitionProps) {
  const page = pages?.[0];
  const key = sampleKey ?? "corolla";
  const sample = SAMPLES[key];
  const rows = auditedItems ?? (page ? [] : sample.stage2.auditedItems);
  const byId = new Map(rows.map(item => [item.itemId, item.verdict]));
  const title = page ? "报价单预览" : `${SAMPLE_META[key].vehicle} · 保养预估单`;

  return <section className="screen active" aria-label="扫描审计">
    <div className="scan-screen">
      <div className="text-[12px] tracking-[.06em] text-[#94A3B8]">QUOTERAZOR · 实时视觉审计</div>
      {shortCircuitReason != null ? <div className="qr-info qr-scan-reject" role="alert">
        <FileQuestion size={22} className="mb-2 text-[var(--brand)]" aria-hidden="true" />
        <h2 className="text-sm font-bold text-[var(--ink-1)]">没有识别到汽车报价单</h2>
        <p className="mt-2">{shortCircuitReason || "请拍摄包含维保项目和价格的清晰工单。"}</p>
        {onRetry && <button type="button" className="ms-primary-btn" onClick={onRetry}>重新拍单</button>}
        {onTrySample && <button type="button" className="ms-close" onClick={onTrySample}>体验示例单</button>}
      </div> : <>
        <div className={`scan-frame ${page ? "qr-scan-photo" : ""}`}>
          <div className="laser-line" aria-hidden="true" />
          {page ? <>
            {/* The JPEG has already been resized and redacted in the capture flow. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="qr-scan-image" src={page.dataUrl} alt={title} />
            {step === 2 && stage1?.lineItems.filter(line => line.pageIndex === page.pageIndex && line.boxConfidence >= 0.6).map(line => {
              const verdict = byId.get(line.id);
              return verdict && highlight[verdict] ? <span key={line.id} aria-hidden="true"
                className={`qr-box scan-row-mock ${highlight[verdict]}`} style={boxStyle(line.box2d)} /> : null;
            })}
            {stage1?.privacyBoxes.filter(box => box.pageIndex === page.pageIndex).map((box, i) =>
              <span key={i} className="qr-pii" style={boxStyle(box.box2d)}><span className="pii-tag"><LockKeyhole size={9} aria-hidden="true" /><span className="sr-only">已脱敏</span></span></span>)}
          </> : <>
            <div className="mb-1.5 border-b border-[#0F172A] pb-[5px] text-center text-[11px] font-bold">{title}</div>
            <div className="mb-2 text-[9.5px] text-[#64748B]">车牌：████████ · 手机：████████</div>
            <div className="flex flex-col gap-1.5">{rows.map(row =>
              <div key={row.itemId} className={`scan-row-mock ${step === 2 ? highlight[row.verdict] : ""}`}>
                <span>{row.seq}. {row.rawName.slice(0, 14)}</span><strong className="tabular">¥{row.quotedPrice}</strong>
              </div>)}</div>
          </>}
        </div>
        <ol className="step-list" aria-label="审计进度" aria-live="polite">
          {labels.map((label, i) => <li key={label} aria-current={i + 1 === step ? "step" : undefined}
            className={`step-row ${i + 1 === step ? "active" : i + 1 < step ? "done" : ""}`}>
            <span className="step-dot">{i + 1 < step ? <Check size={11} aria-label="已完成" /> : i + 1}</span><span>{label}</span>
          </li>)}
        </ol>
      </>}
    </div>
  </section>;
}

export default LaserScanTransition;
