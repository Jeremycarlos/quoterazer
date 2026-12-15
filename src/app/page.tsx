import { QuoteRazorApp } from "@/components/QuoteRazorApp";

export const dynamic = "force-dynamic";

export default function HomePage() {
  return <QuoteRazorApp passcodeRequired={Boolean(process.env.QUOTERAZOR_DEMO_PASSCODE?.trim())} />;
}
