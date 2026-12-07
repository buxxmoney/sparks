import {
  type BillingReportData,
  SPARKS_WORDMARK,
  buildBillingReportDoc,
} from "@sparks/server/src/billing-report-doc";

/**
 * Render the billing report in the browser, for the public demo. The layout is the
 * server's own (`buildBillingReportDoc`); only the renderer differs: pdfmake's
 * browser build with the same standard Helvetica and Courier fonts. Loaded on
 * demand, so its ~1 MB only downloads when a visitor asks for a report.
 *
 * Returns an object URL for the PDF.
 */
export async function renderBillingReport(data: BillingReportData): Promise<string> {
  const [{ default: pdfMake }, helvetica, courier, logo] = await Promise.all([
    import("pdfmake/build/pdfmake"),
    import("pdfmake/build/standard-fonts/Helvetica"),
    import("pdfmake/build/standard-fonts/Courier"),
    wordmarkDataUri(),
  ]);
  const make = pdfMake as unknown as {
    addFontContainer(container: unknown): void;
    createPdf(doc: unknown): { getBlob(): Promise<Blob> };
  };
  make.addFontContainer((helvetica as { default?: unknown }).default ?? helvetica);
  make.addFontContainer((courier as { default?: unknown }).default ?? courier);

  const doc = buildBillingReportDoc(data);
  const blob = await make
    .createPdf({
      ...doc,
      images: { [SPARKS_WORDMARK]: logo },
      defaultStyle: { font: "Helvetica", ...(doc.defaultStyle ?? {}) },
    })
    .getBlob();
  return URL.createObjectURL(blob);
}

/** The same wordmark the server embeds (a copy of apps/server/assets/sparks-wordmark.png). */
async function wordmarkDataUri(): Promise<string> {
  const res = await fetch("/brand/sparks-wordmark.png");
  const blob = await res.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
