import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "QuoteRazor 养车防宰副驾",
  description: "面向 4S 店签单前的汽车维保单据防宰副驾：逐行核价、隐私自动脱敏、安全熔断与现场话术。",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "QuoteRazor",
  },
  icons: {
    icon: [
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#0E1014",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN" data-theme="ferrari">
      <body>{children}</body>
    </html>
  );
}
