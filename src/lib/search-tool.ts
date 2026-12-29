import { scrubPiiText } from "./guardrails.ts";
import type { VehicleTier } from "../types/audit.ts";

export interface SearchOptions {
  itemName: string;
  vehicleModelHint?: string;
  vehicleTier: VehicleTier;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface SearchResult {
  snippets: string[];
  degraded: boolean;
  reason?: string;
}

export function scrubText(value: string, allowPartNumber = true): string {
  return scrubPiiText(value.normalize("NFKC"), { allowPartNumber, replacement: " " }).scrubbed.trim();
}

const fallback = (reason: string): SearchResult => ({ snippets: [], degraded: true, reason });

export async function searchMaintenancePrice({
  itemName, vehicleModelHint, vehicleTier, fetchImpl = fetch, signal,
}: SearchOptions): Promise<SearchResult> {
  const key = process.env.TAVILY_API_KEY?.trim();
  if (!key) return fallback("TAVILY_API_KEY 未配置，已优雅降级至本地基准库");
  const tier = { mainstream_ice: "燃油车", luxury_bba: "豪华车", new_energy_ev: "纯电车" }[vehicleTier];
  const query = [
    tier,
    scrubText(vehicleModelHint ?? "", false),
    scrubText(itemName),
    "保养周期 更换里程 价格 工时费 元",
  ].filter(Boolean).join(" ");
  const timeout = AbortSignal.timeout(6000);
  try {
    const response = await fetchImpl("https://api.tavily.com/search", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, search_depth: "basic", max_results: 3 }),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      cache: "no-store",
    });
    if (response.ok) {
      const data = await response.json();
      const snippets: string[] = data.results.slice(0, 3)
        .map((row: { content?: string }) => scrubText(row.content ?? "").slice(0, 400))
        .filter(Boolean);
      return { snippets, degraded: false };
    }
  } catch {
    // Never expose the query, credentials or provider errors.
  }
  return fallback("联网核价失败，已优雅降级至本地基准库");
}
