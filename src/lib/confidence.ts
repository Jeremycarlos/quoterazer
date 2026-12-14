import type { ConfidenceLevel } from "../types/audit.ts";

export function computeDeterministicConfidence(params: {
  ocrConfidence: number;
  matchedBenchmark: boolean;
  liveSearchCount: number;
  hasCompleteVehicleContext: boolean;
}): { confidence: ConfidenceLevel; confidenceReason: string } {
  const { ocrConfidence, matchedBenchmark, liveSearchCount, hasCompleteVehicleContext } = params;
  let confidence: ConfidenceLevel = "low";
  if (ocrConfidence >= 0.85 && (matchedBenchmark || liveSearchCount >= 2) && hasCompleteVehicleContext) {
    confidence = "high";
  } else if (ocrConfidence >= 0.65 && (matchedBenchmark || liveSearchCount >= 1)) {
    confidence = "medium";
  }

  const confidenceReason = [
    `OCR 置信度 ${ocrConfidence}`,
    matchedBenchmark ? "命中本地基准库" : "未命中本地基准库",
    `联网核价取得 ${liveSearchCount} 条报价`,
    `里程、车龄和车系信息${hasCompleteVehicleContext ? "齐全" : "不完整"}`,
  ].join("，") + "。";
  return { confidence, confidenceReason };
}
