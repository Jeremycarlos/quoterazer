import type { AuditRequest, Stage1Output } from "../types/audit.ts";
import { computeSumCheck } from "./pricing.ts";
import { scrubText } from "./search-tool.ts";

export function reportVehicle(
  context: AuditRequest["vehicleContext"] | undefined, meta: Stage1Output["detectedMeta"],
  mode: "report" | "livePoster" = "report",
) {
  return {
    model: mode === "livePoster" ? "实拍脱敏维保单" :
      scrubText(context?.vehicleModelHint?.trim() || meta.vehicleModelHint || "", false) || "车辆维保",
    mileageKm: context?.mileageKm ?? meta.mileageKm,
    vehicleAgeYears: context?.vehicleAgeYears ?? meta.vehicleAgeYears,
  };
}

export function reviewSumCheck(items: readonly { price: number }[], printedTotal: number | null) {
  return computeSumCheck(items.map(({ price }) => ({ quotedPrice: price })), printedTotal, { toleranceCents: 0 });
}

// Only the two formatting tags in the cycle guide are recognized. Everything else stays text.
export function cycleGuideParts(guide: string) {
  return guide.split(/(<br\/>|<strong>[^<]*<\/strong>)/).filter(Boolean).map(part => {
    if (part === "<br/>") return { kind: "break" as const };
    if (/^<strong>[^<]*<\/strong>$/.test(part)) return { kind: "strong" as const, text: part.slice(8, -9) };
    return { kind: "text" as const, text: part };
  });
}
