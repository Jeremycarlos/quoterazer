import type { Config } from "tailwindcss";

export default {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        stage: "var(--bg-stage)",
        app: "var(--bg-app)",
        surface: "var(--bg-surface)",
        elevated: "var(--bg-elevated)",
        border: { DEFAULT: "var(--border)", strong: "var(--border-strong)" },
        ink: {
          1: "var(--ink-1)",
          2: "var(--ink-2)",
          3: "var(--ink-3)",
          4: "var(--ink-4)",
        },
        brand: { DEFAULT: "var(--brand)", hover: "var(--brand-hover)", soft: "var(--brand-soft)" },
        cut: { DEFAULT: "var(--cut)", bg: "var(--cut-bg)", border: "var(--cut-border)" },
        diy: { DEFAULT: "var(--diy)", bg: "var(--diy-bg)", border: "var(--diy-border)" },
        verify: { DEFAULT: "var(--verify)", bg: "var(--verify-bg)", border: "var(--verify-border)" },
        keep: { DEFAULT: "var(--keep)", bg: "var(--keep-bg)", border: "var(--keep-border)" },
        nav: "var(--nav-bg)",
        sheet: "var(--sheet-bg)",
      },
    },
  },
} satisfies Config;
