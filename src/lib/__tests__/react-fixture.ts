import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import type { TestContext } from "node:test";
import { act, Children, cloneElement, createElement, isValidElement, type JSX, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import ts from "typescript";

// Node runs the engine tests directly. Resolve the app's extensionless imports and compile only JSX.
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@/")) specifier = new URL("../../" + specifier.slice(2), import.meta.url).href;
    if (specifier.startsWith(".") || specifier.startsWith("file:")) {
      for (const ext of [".ts", ".tsx"]) {
        if (existsSync(new URL(specifier + ext, context.parentURL))) return next(specifier + ext, context);
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
export const { CopyButton, CycleGuideSheet, GarageSheet, PmTelemetrySheet, PriceLookupSheet, SharePosterSheet, validateVehicleInputs } = await import("../../components/UtilitySheets.tsx");
export const { clampLightboxZoom, computePinchZoom, OriginalReceiptModal, SpatialReceiptCanvas } = await import("../../components/SpatialReceiptCanvas.tsx");
export const { HomeDashboard } = await import("../../components/HomeDashboard.tsx");
export const { LaserScanTransition } = await import("../../components/LaserScanTransition.tsx");
export const { computeAuditSummary, DraggableAuditDrawer, resolveAuditBadge } = await import("../../components/DraggableAuditDrawer.tsx");
export const { QuoteRazorApp } = await import("../../components/QuoteRazorApp.tsx");
export const { CaptureSheet, rotateStroke90 } = await import("../../components/CaptureSheet.tsx");
export const { buildBoundedAuditContext, CopilotChatSheet } = await import("../../components/CopilotChatSheet.tsx");
loader.deregister();

// Use React's state and effect lifecycles without mounting host elements in Node.
export function renderProbe<T>(t: TestContext, read: () => T) {
  const ownerDocument = { nodeType: 9, addEventListener() {} };
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: { document: ownerDocument, HTMLIFrameElement: class {}, setTimeout, clearTimeout, matchMedia: () => ({ matches: true }) },
  });
  const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument, addEventListener() {} } as unknown as Element);
  let current: T;
  function Probe() { current = read(); return null; }
  const render = () => act(() => root.render(createElement(Probe)));
  t.after(() => {
    act(() => root.unmount());
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  });
  render();
  return { render, get current() { return current; } };
}

export function elements(node: ReactNode): JSX.Element[] {
  return Children.toArray(node).flatMap(child =>
    isValidElement<{ children?: ReactNode }>(child) ? [child, ...elements(child.props.children)] : []);
}

// Run the open sheet's stateful child in the probe, keeping SheetFrame for static markup.
export function renderSheetProbe(t: TestContext, read: () => JSX.Element) {
  return renderProbe(t, () => {
    const sheet = read();
    const child = sheet.props.children;
    return cloneElement(sheet, {}, child.type(child.props));
  });
}
