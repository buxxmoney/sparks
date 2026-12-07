import type { Content, TableCell, TDocumentDefinitions } from "pdfmake/interfaces";
import type { BillLine } from "./tariffs";

/**
 * Customer-facing billing report: what a site's electricity cost over one billing
 * period, priced from Sparks' own meter readings against the site's assigned tariff,
 * with an appendix citing every rate that was applied.
 *
 * The figures are NOT computed here. They arrive as the bill lines produced by the
 * dashboard's own pricing path (`readingsBillToDate` → `priceSegments` →
 * `billLines`), so the PDF and the cost card can never disagree. This module only
 * lays them out: `buildBillingReportDoc` is PURE (no DB, no clock) and returns a
 * pdfmake document, which `renderBillingReportPdf` (billing-report.ts) turns into
 * bytes on the server and the public demo renders in the browser. Keep this module
 * free of Node-only imports for that reason.
 */

export interface BillingReportData {
  site: {
    name: string;
    addressLine1?: string | null;
    city?: string | null;
    province?: string | null;
  };
  /** Start of the billing period (inclusive), a UTC instant. */
  periodStart: Date;
  /** End of the billing period (EXCLUSIVE — the instant the next one opens). */
  periodEnd: Date;
  /** Where pricing stopped: `periodEnd` for a closed period, "now" for the open one. */
  pricedTo: Date;
  /** A closed period is a final figure; an open one is an interim, to-date figure. */
  isClosed: boolean;
  tariffName: string;
  /** Publishing utility, e.g. "City Power Johannesburg". */
  distributor: string | null;
  /** Titles of the documents the tariff's rates were transcribed from. */
  tariffDocuments: string[];
  meters: Array<{ serialNumber: string; model: string }>;
  usage: {
    activeEnergyKwh: number;
    reactiveEnergyKvarh: number;
    peakDemandKva: number;
    intervalCount: number;
  };
  lines: BillLine[];
  /** VAT-exclusive total; equals the sum of `lines` by construction. */
  totalCents: number;
  vatCents: number;
  totalInclVatCents: number;
  /** VAT rate as a fraction (0.15). Null when the tariff carries none. */
  vatFraction: number | null;
  /** Minimum billed demand, when the tariff has one. */
  minimumDemandKva: number | null;
  /** Source rules the pricer does not apply — surfaced so the total isn't presented as complete. */
  notApplied: Array<{ rule: string; effect: string }>;
  issuedAt: Date;
  /** IANA zone the issue date is stated in. */
  timezone: string;
}

/** Company particulars printed in every page footer. */
export const SPARKS_COMPANY = {
  legalName: "Sparks Metering (Pty) Ltd",
  registrationNumber: "2026/545072/07",
} as const;

// ── Formatting ───────────────────────────────────────────────────────────────

// Non-breaking space: keeps "R 1 401.44" and "10 223.157 kWh" on one line.
const NBSP = " ";

/** "10 223.157" — space-grouped thousands, dot decimal (matches the dashboard). */
export function formatNumber(value: number, decimals: number): string {
  const [whole, frac] = Math.abs(value).toFixed(decimals).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  return `${value < 0 ? "-" : ""}${grouped}${frac ? `.${frac}` : ""}`;
}

/** "R 26 724.35" from integer cents. */
export function formatRand(cents: number): string {
  return `R${NBSP}${formatNumber(cents / 100, 2)}`;
}

function formatPercent(fraction: number): string {
  const pct = fraction * 100;
  return `${formatNumber(pct, pct % 1 === 0 ? 0 : 2)}%`;
}

/** dd/mm/yyyy, read in `timeZone`. */
function formatDate(date: Date, timeZone: string): string {
  return date.toLocaleDateString("en-GB", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

/**
 * Period boundaries are UTC-midnight instants, so they are READ in UTC (as the
 * dashboard's period selector does). The end is exclusive, so the last day shown
 * is the day before it — the same day the municipal bill states.
 */
export function periodDates(start: Date, endExclusive: Date): { first: string; last: string } {
  return {
    first: formatDate(start, "UTC"),
    last: formatDate(new Date(endExclusive.getTime() - 1), "UTC"),
  };
}

// ── Charge lines ─────────────────────────────────────────────────────────────

const GROUP_LABEL: Record<BillLine["group"], string> = {
  active_energy: "Energy",
  demand: "Demand",
  reactive_energy: "Reactive energy",
  fixed: "Fixed charges",
  ancillary: "Levies & surcharges",
};
const GROUP_ORDER: BillLine["group"][] = [
  "active_energy",
  "demand",
  "reactive_energy",
  "fixed",
  "ancillary",
];

/** Unit column, quoted in Rand like the municipal bill. */
function unitFor(line: BillLine): string {
  switch (line.rateUnit) {
    case "c_per_kwh":
      return "R/kWh";
    case "c_per_kvarh":
      return "R/kVArh";
    case "r_per_kva":
      return "R/kVA";
    case "r_per_month":
      return "R/month";
    case "r_per_day":
      return "R/day";
    case "percent":
      return "R";
    default:
      return line.rateUnit;
  }
}

/**
 * The rate as a Rand figure for the charge table. Rates are stored as published
 * (energy in c/kWh), so cents rates are shown in Rand to four decimals — the
 * precision the schedule's cents figure carries. The appendix states the
 * published cents figure alongside.
 */
export function rateInRandDisplay(line: BillLine): string {
  switch (line.rateUnit) {
    case "c_per_kwh":
    case "c_per_kvarh":
      return `R${NBSP}${(line.rateValue / 100).toFixed(4)}`;
    case "percent":
      return `${formatPercent(line.rateValue / 100)} of tariff charges`;
    default:
      return `R${NBSP}${formatNumber(line.rateValue, 2)}`;
  }
}

function quantityDisplay(line: BillLine): string {
  if (line.quantity === null) return "—";
  if (line.rateUnit === "percent") return formatRand(Math.round(line.quantity * 100));
  // Whole quantities (block widths, a demand floor) read as "500", not "500.000".
  return formatNumber(line.quantity, Number.isInteger(line.quantity) ? 0 : 3);
}

/** The published figure, e.g. "261.41 c/kWh (R 2.6141/kWh)". */
export function publishedRate(line: BillLine): string {
  switch (line.rateUnit) {
    case "c_per_kwh":
      return `${formatNumber(line.rateValue, 2)} c/kWh (R${NBSP}${(line.rateValue / 100).toFixed(4)}/kWh)`;
    case "c_per_kvarh":
      return `${formatNumber(line.rateValue, 2)} c/kVArh (R${NBSP}${(line.rateValue / 100).toFixed(4)}/kVArh)`;
    case "r_per_kva":
      return `R${NBSP}${formatNumber(line.rateValue, 2)} / kVA`;
    case "r_per_month":
      return `R${NBSP}${formatNumber(line.rateValue, 2)} / month`;
    case "r_per_day":
      return `R${NBSP}${formatNumber(line.rateValue, 2)} / day`;
    case "percent":
      return `${formatPercent(line.rateValue / 100)} of tariff charges`;
    default:
      return line.rateDisplay;
  }
}

/** Block number from a label like "Summer · Block 2: 501-1 000 kWh". */
function blockNumber(label: string): number | null {
  const m = /Block\s+(\d+)/i.exec(label);
  return m ? Number(m[1]) : null;
}

/**
 * Lines in the order a bill reads. `billLines` sorts within a group by amount,
 * which suits the dashboard but scrambles inclining blocks on paper — so energy
 * is put back into block order (then rate order, for TOU), and a percentage
 * surcharge goes last because it is levied on the lines above it.
 */
export function orderReportLines(lines: BillLine[]): BillLine[] {
  const out: BillLine[] = [];
  for (const group of GROUP_ORDER) {
    const list = lines.filter((l) => l.group === group);
    if (group === "active_energy") {
      list.sort((a, b) => {
        const ba = blockNumber(a.label);
        const bb = blockNumber(b.label);
        if (ba !== null && bb !== null && ba !== bb) return ba - bb;
        return a.rateValue - b.rateValue;
      });
    } else if (group === "ancillary") {
      list.sort((a, b) => Number(a.rateUnit === "percent") - Number(b.rateUnit === "percent"));
    }
    out.push(...list);
  }
  return out;
}

// ── Document pieces ──────────────────────────────────────────────────────────

/** Points per millimetre: pdfmake measures in points. */
export const MM = 72 / 25.4;

const INK = "#1a1a1a";
const MUTED = "#444444";
const CONTENT_WIDTH = (210 - 30) * MM; // A4 less 15 mm side margins

/**
 * Name the wordmark image is referenced by in every document. The bytes are not in
 * the document itself: whichever renderer prints it registers the PNG under this
 * name (`pdf.ts` on the server reads assets/sparks-wordmark.png; the public demo
 * fetches the same file in the browser). That keeps this module free of file
 * access, so the layout runs unchanged in both places.
 */
export const SPARKS_WORDMARK = "sparksWordmark";

// Geometry of assets/sparks-wordmark.png (1400 x 367 px), measured from the image:
// the "Sparks" lettering starts 578 px in and its descender ends at 249 px, while
// the icon runs to the bottom edge. The slogan sits in that space under the word.
const LOGO_PX = { width: 1400, height: 367, textLeft: 578, sloganTop: 262 };
const SLOGAN = "Utility Intelligence";

/**
 * The Sparks wordmark with the "Utility Intelligence" slogan set beneath the word
 * "Sparks", as on the letterhead. The slogan is real text (Courier, echoing the
 * wordmark's monospaced lettering) rather than part of the image, so it stays
 * crisp at any zoom; it is sized to span the word and pulled up into the image's
 * empty lower-right corner beside the icon.
 */
export function sparksLogo(width: number, margin: [number, number, number, number] = [0, 0, 0, 0]): Content {
  const scale = width / LOGO_PX.width;
  const imageHeight = LOGO_PX.height * scale;
  const wordWidth = (LOGO_PX.width - LOGO_PX.textLeft) * scale;
  // Courier advances 0.6 em per character.
  const fontSize = wordWidth / (SLOGAN.length * 0.6);
  // `width` sizes this block when it sits in a `columns` row; pdfmake's types
  // only declare it on column entries, hence the cast.
  return {
    width,
    margin,
    stack: [
      { image: SPARKS_WORDMARK, width },
      {
        text: SLOGAN,
        font: "Courier",
        fontSize,
        color: "#23492c",
        lineHeight: 1,
        margin: [LOGO_PX.textLeft * scale, -(imageHeight - LOGO_PX.sloganTop * scale), 0, 0],
      },
    ],
  } as Content;
}

function header(data: BillingReportData): Content {
  const { first, last } = periodDates(data.periodStart, data.periodEnd);
  const pricedThrough = formatDate(data.pricedTo, data.timezone);
  const ruleHeight = 54;
  return {
    stack: [
      {
        columns: [
          sparksLogo(44 * MM, [0, 8, 0, 0]),
          {
            width: 14,
            canvas: [
              { type: "line", x1: 7, y1: 0, x2: 7, y2: ruleHeight, lineWidth: 1.2, lineColor: INK },
            ],
          },
          {
            width: "*",
            stack: [
              { text: "Billing Report", bold: true, fontSize: 13 },
              { text: data.site.name, fontSize: 10.5, margin: [0, 1, 0, 6] },
              {
                fontSize: 8,
                color: MUTED,
                text: [
                  `Electrical consumption quantities are measured by Sparks metering at ${data.site.name} for the billing period `,
                  { text: `${first} – ${last}`, bold: true, color: INK },
                  data.isClosed ? "." : `, up to ${pricedThrough}.`,
                ],
              },
            ],
          },
          {
            width: "auto",
            text: `Document issued: ${formatDate(data.issuedAt, data.timezone)}`,
            fontSize: 8,
            color: MUTED,
          },
        ],
        columnGap: 6,
      },
      {
        canvas: [
          { type: "line", x1: 0, y1: 0, x2: CONTENT_WIDTH, y2: 0, lineWidth: 0.8, lineColor: INK },
        ],
        margin: [0, 12, 0, 0],
      },
    ],
  };
}

function interimNotice(data: BillingReportData): Content | null {
  if (data.isClosed) return null;
  const pricedThrough = formatDate(data.pricedTo, data.timezone);
  return {
    margin: [0, 14, 0, 0],
    table: {
      widths: ["*"],
      body: [
        [
          {
            fontSize: 9,
            fillColor: "#fdf6e3",
            margin: [6, 4, 6, 4],
            text: [
              { text: "Interim report. ", bold: true },
              `This billing period is still open. Charges cover consumption up to ${pricedThrough} only; fixed monthly charges are included in full. This is not a forecast of the final bill.`,
            ],
          },
        ],
      ],
    },
    layout: {
      hLineWidth: () => 0,
      vLineWidth: (i) => (i === 0 ? 3 : 0),
      vLineColor: () => "#b7791f",
    },
  };
}

/** Grid lines on every cell, as in the reference report. */
const GRID_LAYOUT = {
  hLineWidth: () => 0.8,
  vLineWidth: () => 0.8,
  hLineColor: () => INK,
  vLineColor: () => INK,
  paddingLeft: () => 5,
  paddingRight: () => 5,
  paddingTop: () => 4,
  paddingBottom: () => 4,
};

function chargesTable(data: BillingReportData): Content {
  const ordered = orderReportLines(data.lines);
  const head = ["Charge type", "Charge", "Unit", "Consumption", "Rate", "Fee"].map(
    (t): TableCell => ({ text: t, bold: true }),
  );
  const body: TableCell[][] = [head];

  for (const group of GROUP_ORDER) {
    const groupLines = ordered.filter((l) => l.group === group);
    groupLines.forEach((line, i) => {
      body.push([
        i === 0 ? { text: GROUP_LABEL[group], rowSpan: groupLines.length } : "",
        line.label,
        { text: unitFor(line), noWrap: true },
        { text: quantityDisplay(line), noWrap: true },
        rateInRandDisplay(line),
        { text: formatRand(line.amountCents), noWrap: true },
      ]);
    });
  }

  const vat = data.vatFraction ? formatPercent(data.vatFraction) : "—";
  body.push(
    [
      { text: "Sub-total", bold: true },
      { text: "Excluding VAT", colSpan: 4 },
      "",
      "",
      "",
      { text: formatRand(data.totalCents), bold: true, noWrap: true },
    ],
    [
      "",
      "VAT",
      "R",
      { text: formatRand(data.totalCents), noWrap: true },
      { text: vat, bold: true },
      { text: formatRand(data.vatCents), noWrap: true },
    ],
    [
      { text: "Total", bold: true },
      { text: "Including VAT", colSpan: 4 },
      "",
      "",
      "",
      { text: formatRand(data.totalInclVatCents), bold: true, noWrap: true },
    ],
  );

  return {
    margin: [0, 6, 0, 0],
    fontSize: 9.5,
    table: {
      headerRows: 1,
      dontBreakRows: true,
      widths: [62, "*", "auto", "auto", 70, "auto"],
      body,
    },
    layout: GRID_LAYOUT,
  };
}

function usageSummary(data: BillingReportData): Content {
  const item = (label: string, value: string) => ({
    width: "auto" as const,
    fontSize: 9,
    color: MUTED,
    text: [`${label} `, { text: value, bold: true, color: INK }],
  });
  return {
    margin: [0, 10, 0, 0],
    columnGap: 24,
    columns: [
      item("Active energy", `${formatNumber(data.usage.activeEnergyKwh, 3)} kWh`),
      item("Reactive energy", `${formatNumber(data.usage.reactiveEnergyKvarh, 3)} kVArh`),
      ...(demandMeasured(data)
        ? [item("Peak demand", `${formatNumber(data.usage.peakDemandKva, 3)} kVA`)]
        : []),
    ],
  };
}

function notAppliedWarning(data: BillingReportData): Content | null {
  if (data.notApplied.length === 0) return null;
  return {
    margin: [0, 12, 0, 0],
    table: {
      widths: ["*"],
      body: [
        [
          {
            fontSize: 8.5,
            margin: [4, 3, 4, 3],
            stack: [
              {
                text: "Tariff provisions not applied in this report. The charges above may be understated by the following:",
                bold: true,
              },
              { ul: data.notApplied.map((n) => n.effect), margin: [0, 3, 0, 0] },
            ],
          },
        ],
      ],
    },
    layout: {
      hLineColor: () => "#c53030",
      vLineColor: () => "#c53030",
      hLineWidth: () => 0.8,
      vLineWidth: () => 0.8,
    },
  };
}

const REF_LAYOUT = {
  hLineWidth: () => 0.6,
  vLineWidth: () => 0.6,
  hLineColor: () => "#555555",
  vLineColor: () => "#555555",
  fillColor: (row: number) => (row === 0 ? "#f0f0f0" : null),
  paddingLeft: () => 4,
  paddingRight: () => 4,
  paddingTop: () => 3,
  paddingBottom: () => 3,
};

function refTable(headings: [string, string, string], rows: TableCell[][]): Content {
  return {
    fontSize: 8.5,
    table: {
      headerRows: 1,
      dontBreakRows: true,
      widths: ["28%", "24%", "*"],
      body: [headings.map((h): TableCell => ({ text: h, bold: true })), ...rows],
    },
    layout: REF_LAYOUT,
  };
}

function appendixRates(data: BillingReportData): TableCell[][] {
  return orderReportLines(data.lines).map((line) => {
    let basis = "";
    if (line.rateUnit === "percent") {
      basis =
        " Levied on the tariff's own charges (energy, demand, reactive, fixed); the per-kWh network surcharge is added after and is not part of the base.";
    } else if (line.group === "demand" && data.minimumDemandKva) {
      basis =
        data.usage.peakDemandKva < data.minimumDemandKva
          ? ` Billed on the ${formatNumber(data.minimumDemandKva, 0)} kVA minimum: measured peak demand of ${formatNumber(data.usage.peakDemandKva, 3)} kVA is below the tariff's floor.`
          : ` Billed on measured peak demand, which exceeds the tariff's ${formatNumber(data.minimumDemandKva, 0)} kVA minimum.`;
    }
    const source = line.source ?? "Source not recorded";
    return [line.label, publishedRate(line), basis ? `${source}.${basis}` : source];
  });
}

function appendixRules(data: BillingReportData): TableCell[][] {
  const rows: TableCell[][] = [];
  if (data.vatFraction) {
    rows.push([
      "VAT",
      formatPercent(data.vatFraction),
      "Published tariff rates are VAT-exclusive. VAT is applied once, to the total of all charges.",
    ]);
  }
  if (data.minimumDemandKva) {
    rows.push([
      "Minimum billed demand",
      `${formatNumber(data.minimumDemandKva, 0)} kVA`,
      "Demand is billed on the greater of measured peak demand and the tariff's minimum.",
    ]);
  }
  const { first, last } = periodDates(data.periodStart, data.periodEnd);
  rows.push([
    "Billing period",
    `${first} – ${last}`,
    "The site's billing cycle as configured in Sparks.",
  ]);
  return rows;
}

function appendixMeasured(data: BillingReportData): TableCell[][] {
  const meterList =
    data.meters.length > 0
      ? data.meters.map((m) => `${m.model} s/n ${m.serialNumber}`).join(", ")
      : "Sparks meter";
  const window = data.isClosed
    ? "over the full billing period"
    : `from ${periodDates(data.periodStart, data.periodEnd).first} up to ${formatDate(data.pricedTo, data.timezone)}`;
  // No interval count: for a tariff that prices totals the energy is the
  // difference between two register readings, so the count is the number of
  // slices the period was cut into (e.g. at a month end) — not something a
  // reader should take as a measure of data coverage.
  const source = `Measured by ${meterList} ${window}.`;
  const rows: Array<[string, string]> = [
    ["Active energy", `${formatNumber(data.usage.activeEnergyKwh, 3)} kWh`],
    ["Reactive energy", `${formatNumber(data.usage.reactiveEnergyKvarh, 3)} kVArh`],
  ];
  if (demandMeasured(data)) {
    rows.push(["Peak demand", `${formatNumber(data.usage.peakDemandKva, 3)} kVA`]);
  }
  return rows.map(([item, value], i): TableCell[] => [
    item,
    value,
    i === 0 ? { text: source, rowSpan: rows.length } : "",
  ]);
}

function appendix(data: BillingReportData): Content {
  const documents =
    data.tariffDocuments.length > 0 ? data.tariffDocuments.join("; ") : "the published tariff schedule";
  const h3 = (text: string): Content => ({ text, bold: true, fontSize: 10, margin: [0, 12, 0, 5] });
  return {
    pageBreak: "before",
    stack: [
      { text: "Appendix — Tariff rates applied", bold: true, fontSize: 13 },
      {
        text: [
          "Every rate used in this report, as published, with the document it was taken from. Tariff rates are from ",
          { text: documents, italics: true },
          ".",
        ],
        fontSize: 8.5,
        color: MUTED,
        margin: [0, 3, 0, 4],
      },
      h3("A. Rates charged"),
      refTable(["Line item", "Rate as published", "Source"], appendixRates(data)),
      h3("B. Calculation rules"),
      refTable(["Rule", "Value", "Basis"], appendixRules(data)),
      h3("C. Measured quantities"),
      refTable(["Quantity", "Value", "Source"], appendixMeasured(data)),
    ],
  };
}

function footer(currentPage: number, pageCount: number): Content {
  return {
    margin: [15 * MM, 8, 15 * MM, 0],
    stack: [
      {
        canvas: [
          { type: "line", x1: 0, y1: 0, x2: CONTENT_WIDTH, y2: 0, lineWidth: 0.6, lineColor: "#999999" },
        ],
      },
      {
        margin: [0, 4, 0, 0],
        columns: [
          { text: SPARKS_COMPANY.legalName, fontSize: 8.5, color: INK },
          {
            text: `Reg no. ${SPARKS_COMPANY.registrationNumber}`,
            fontSize: 7,
            color: MUTED,
            alignment: "right",
          },
        ],
      },
      {
        text: `Prepared by ${SPARKS_COMPANY.legalName} from consumption measured by Sparks metering, priced against the published tariff cited in the appendix. Figures are subject to correction on review.`,
        fontSize: 7,
        color: MUTED,
        margin: [0, 2, 0, 0],
      },
      { text: `${currentPage} / ${pageCount}`, fontSize: 8, alignment: "right", margin: [0, 4, 0, 0] },
    ],
  };
}

// ── Document ─────────────────────────────────────────────────────────────────

/**
 * "City Power Johannesburg ‘Business’ tariff". Library profiles are often named
 * with the utility already in them ("City Power Business Conventional …"), so the
 * distributor is only prefixed when the name doesn't already start with its
 * leading words — otherwise the heading says "City Power" twice.
 */
export function tariffHeading(tariffName: string, distributor: string | null): string {
  if (!distributor) return `‘${tariffName}’ tariff`;
  const lead = distributor.split(/\s+/).slice(0, 2).join(" ").toLowerCase();
  return tariffName.toLowerCase().startsWith(lead)
    ? `‘${tariffName}’ tariff`
    : `${distributor} ‘${tariffName}’ tariff`;
}

/**
 * Whether the report can state a peak demand. Demand is only read from the meter
 * when the tariff bills on it, so for any other tariff the figure is 0 because it
 * was never measured — printing "0.000 kVA" would claim the site drew no power.
 */
function demandMeasured(data: BillingReportData): boolean {
  return data.usage.peakDemandKva > 0 || data.lines.some((l) => l.group === "demand");
}

/** The report as a pdfmake document. PURE. */
export function buildBillingReportDoc(data: BillingReportData): TDocumentDefinitions {
  const { first, last } = periodDates(data.periodStart, data.periodEnd);
  const tariffTitle = tariffHeading(data.tariffName, data.distributor);

  const content: Content[] = [header(data)];
  const notice = interimNotice(data);
  if (notice) content.push(notice);
  content.push(
    {
      text: ["Fees charged on ", { text: tariffTitle, bold: true }],
      fontSize: 10.5,
      margin: [0, 18, 0, 0],
    },
    chargesTable(data),
    usageSummary(data),
  );
  const warning = notAppliedWarning(data);
  if (warning) content.push(warning);
  content.push(appendix(data));

  return {
    pageSize: "A4",
    pageMargins: [15 * MM, 15 * MM, 15 * MM, 32 * MM],
    info: {
      title: `Billing Report — ${data.site.name} — ${first} to ${last}`,
      author: SPARKS_COMPANY.legalName,
      creator: "Sparks",
    },
    defaultStyle: { fontSize: 10, color: INK, lineHeight: 1.15 },
    content,
    footer,
  };
}
