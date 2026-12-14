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

// A role can introduce a name, a service request or a part location.
// Preserve the latter two even when a name runs directly into a symptom.
const service = /自带|自购|自备|自供|来料|提供|要求|委托|反馈|反映|自述|主诉|表示|投诉|确认|手册|更换|检查|维修|保养|行驶|空调|车辆|冷车|热车|刹车|制动|发动机|转向|轮胎|异响|抖动/;
const driverPart = /侧|座|位|席|门|窗|安全气囊|气囊|安全带|扶手|脚垫|腰部|腿部|膝部|脚部|视野/;
const role = String.raw`(?:车\s*主|客\s*户|驾\s*驶\s*[员人](?!\s*(?:${driverPart.source})))`;
const contact = new RegExp([
  String.raw`(?:${role}(?!\s*[:=/-]?\s*(?:${service.source}))(?:姓名|名称|名|签名)?|联系人|联络人|送修人|姓名|owner(?:name)?)`,
  String.raw`\s*[:=/-]?\s*`,
  String.raw`(?:\([^()\n]+\)|\p{Script=Han}(?:[ ·]*\p{Script=Han}){1,3}?(?=\s*(?:${service.source}))|[^,，。;；|\n]+)`,
].join(""), "giu");

export function scrubText(value: string): string {
  return value.normalize("NFKC")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/[‐-―−]/g, "-")
    .replace(/d\s*a\s*t\s*a\s*:\s*image\s*\/.*|base64,\S*|[A-Za-z0-9+/]{80,}={0,2}/gi, "")
    .replace(contact, "")
    .replace(/(?:V\s*I\s*N|车架号|底盘号|车辆识别代号)\s*[:=#-]?\s*(?:[A-Z0-9][\s-]*){17}|[A-HJ-NPR-Z0-9]{17}/gi, "")
    .replace(/[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼][\s-]*[A-Z](?:[\s·•.・-]*[A-Z0-9学警港澳挂试领使]){5,6}/gi, "")
    .replace(/(?:\+?86[\s.-]*)?(?:1[\s.·_/-]*[3-9](?:[\s.·_/-]*\d){9}|(?:\(?0\d{2,3}\)?|400|800)[\s.-]*\d{3,4}[\s.-]*\d{4})/g, "")
    .trim();
}

const fallback = (reason: string): SearchResult => ({ snippets: [], degraded: true, reason });

export async function searchMaintenancePrice({
  itemName, vehicleModelHint, vehicleTier, fetchImpl = fetch, signal,
}: SearchOptions): Promise<SearchResult> {
  const key = process.env.TAVILY_API_KEY?.trim();
  if (!key) return fallback("TAVILY_API_KEY 未配置，已优雅降级至本地基准库");
  const tier = { mainstream_ice: "燃油车", luxury_bba: "豪华车", new_energy_ev: "纯电车" }[vehicleTier];
  const query = [tier, scrubText(vehicleModelHint ?? ""), scrubText(itemName), "汽车保养 价格 工时费 元"].join(" ");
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
        .map((row: { content?: string }) => scrubText(row.content ?? "").slice(0, 400)).filter(Boolean);
      return { snippets, degraded: false };
    }
  } catch {
    // Never expose the query, credentials or provider errors.
  }
  return fallback("联网核价失败，已优雅降级至本地基准库");
}
