import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "QuoteRazor · 养车防宰副驾",
    short_name: "QuoteRazor",
    description: "4S 店签单前汽车维保报价单防宰审计官，逐行核价、安全熔断与现场话术副驾。",
    start_url: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#0E1014",
    theme_color: "#0E1014",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  };
}
