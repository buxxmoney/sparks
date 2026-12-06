import pdfmake from "pdfmake";
import type { TDocumentDefinitions } from "pdfmake/interfaces";

/**
 * PDF rendering for every document the server produces (bill-check reports,
 * billing reports).
 *
 * pdfmake lays out a declarative document — text, tables, images — in pure
 * JavaScript and writes the PDF with pdfkit. There is no browser involved, which
 * is why it replaced the Playwright/Chromium HTML-to-PDF path: that pulled a
 * whole Chromium build (and the ~2 GB Playwright base image) into the server only
 * to print two documents.
 *
 * Fonts are the PDF standard-14 Helvetica family, which every PDF reader has
 * built in, so no font files are shipped or embedded. They are WinAnsi-encoded:
 * stick to Latin-1 plus typographic punctuation (– — ‘ ’ “ ” •) in document text;
 * symbols outside that set (✓, ⚠, ≤) do not render.
 */

let configured = false;

const HELVETICA = {
  normal: "Helvetica",
  bold: "Helvetica-Bold",
  italics: "Helvetica-Oblique",
  bolditalics: "Helvetica-BoldOblique",
};
// Monospace, for the "Utility Intelligence" slogan under the wordmark.
const COURIER = {
  normal: "Courier",
  bold: "Courier-Bold",
  italics: "Courier-Oblique",
  bolditalics: "Courier-BoldOblique",
};
const STANDARD_FONT_NAMES = new Set([...Object.values(HELVETICA), ...Object.values(COURIER)]);

function configure(): void {
  if (configured) return;
  pdfmake.setFonts({ Helvetica: HELVETICA, Courier: COURIER });
  // Documents carry everything they need inline (images as data URIs). Refuse
  // every URL and local path so customer-supplied text can never make the
  // renderer fetch a remote resource or read a server file. The only "paths"
  // allowed are the built-in font names, which pdfmake routes through the same
  // check but which pdfkit resolves internally rather than from disk.
  pdfmake.setUrlAccessPolicy(() => false);
  pdfmake.setLocalAccessPolicy((path) => STANDARD_FONT_NAMES.has(path));
  configured = true;
}

/** Render a pdfmake document definition to PDF bytes. */
export async function renderPdf(doc: TDocumentDefinitions): Promise<Buffer> {
  configure();
  const bytes = await pdfmake
    .createPdf({ ...doc, defaultStyle: { font: "Helvetica", ...(doc.defaultStyle ?? {}) } })
    .getBuffer();
  return Buffer.from(bytes);
}

/** A4 in points, and the conversion from millimetres pdfmake measures in. */
export const MM = 72 / 25.4;
