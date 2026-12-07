import { type BillingReportData, buildBillingReportDoc } from "./billing-report-doc";
import { renderPdf } from "./pdf";

// The layout lives in billing-report-doc.ts, which has no Node-only imports so the
// public demo can render the same report in the browser. This module adds the
// server-side renderer.
export * from "./billing-report-doc";

export function renderBillingReportPdf(data: BillingReportData): Promise<Buffer> {
  return renderPdf(buildBillingReportDoc(data));
}
