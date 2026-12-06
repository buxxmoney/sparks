import { createHash } from "node:crypto";
import type { Device, Meter, Reconciliation, Site } from "@sparks/db";
import type { Content, TableCell, TDocumentDefinitions } from "pdfmake/interfaces";
import { sparksLogo } from "./billing-report";
import { MM, renderPdf } from "./pdf";

export interface ReportData {
  reconciliation: Reconciliation;
  site: Site;
  meter: Meter;
  /** Legacy gateway hardware — meters now write directly to the database, so this is optional. */
  device?: Device | null;
  landlordTariffName: string;
  ceilingTariffName: string | null;
  generatedAt?: Date; // Optional for testing; defaults to now()
}

const INK = "#1a1a1a";
const MUTED = "#666666";
const ACCENT = "#0066cc";
const OVER = "#d9534f";
const UNDER = "#2e7d32";
const CONTENT_WIDTH = (210 - 30) * MM;

const formatCents = (cents: number | null): string => {
  if (cents === null) return "—";
  return `R${(cents / 100).toFixed(2)}`;
};

const formatNumber = (val: string | number | null, decimals = 3): string => {
  if (val === null) return "—";
  return Number(val).toFixed(decimals);
};

/** "+R12.00" / "-R12.00" / "R0.00", coloured by direction (over-charge is red). */
function discrepancyCell(
  cents: number | null | undefined,
  opts: { bold?: boolean; fillColor?: string } = {},
): TableCell {
  const d = cents ?? 0;
  return {
    text: `${d > 0 ? "+" : d < 0 ? "-" : ""}${formatCents(Math.abs(d))}`,
    color: d > 0 ? OVER : d < 0 ? UNDER : INK,
    ...opts,
  };
}

const SECTION_TABLE_LAYOUT = {
  hLineWidth: () => 0.6,
  vLineWidth: () => 0.6,
  hLineColor: () => "#dddddd",
  vLineColor: () => "#dddddd",
  fillColor: (row: number) => (row === 0 ? "#f0f0f0" : null),
  paddingLeft: () => 6,
  paddingRight: () => 6,
  paddingTop: () => 5,
  paddingBottom: () => 5,
};

/** A titled block with a blue rule down its left edge, as the report has always looked. */
function section(title: string, body: Content[]): Content {
  return {
    margin: [0, 16, 0, 0],
    unbreakable: true,
    table: {
      widths: ["*"],
      body: [
        [
          {
            fillColor: "#f9f9f9",
            margin: [8, 6, 8, 8],
            stack: [{ text: title, bold: true, fontSize: 12, color: ACCENT, margin: [0, 0, 0, 8] }, ...body],
          },
        ],
      ],
    },
    layout: {
      hLineWidth: () => 0,
      vLineWidth: (i) => (i === 0 ? 3 : 0),
      vLineColor: () => ACCENT,
    },
  };
}

/** Label/value pairs laid out two to a row. */
function fieldGrid(fields: Array<[string, string]>): Content {
  const cell = ([label, value]: [string, string]): TableCell => ({
    stack: [
      { text: label, fontSize: 8.5, color: MUTED },
      { text: value || "—", fontSize: 10.5 },
    ],
  });
  const rows: TableCell[][] = [];
  for (let i = 0; i < fields.length; i += 2) {
    rows.push([cell(fields[i]), fields[i + 1] ? cell(fields[i + 1]) : ""]);
  }
  return {
    table: { widths: ["*", "*"], body: rows },
    layout: {
      hLineWidth: () => 0.6,
      vLineWidth: () => 0.6,
      hLineColor: () => "#dddddd",
      vLineColor: () => "#dddddd",
      fillColor: () => "#ffffff",
      paddingLeft: () => 8,
      paddingRight: () => 8,
      paddingTop: () => 6,
      paddingBottom: () => 6,
    },
  };
}

/**
 * The meter-verified bill check report as a pdfmake document. PURE.
 * Includes: site/meter provenance, billing window, measured data,
 * expected vs actual pricing, data-integrity status with gaps flagged,
 * and NERSA recourse path.
 */
export function buildReportDoc(data: ReportData): TDocumentDefinitions {
  const {
    reconciliation: recon,
    site,
    meter,
    device,
    landlordTariffName,
    ceilingTariffName,
  } = data;

  const longDate = (d: Date) =>
    new Date(d).toLocaleDateString("en-ZA", {
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
    });

  // Component-by-component comparison, persisted in the reconciliation breakdown.
  const components =
    (
      recon.breakdown as {
        components?: Array<{
          label: string;
          chargedCents: number;
          expectedLandlordCents: number;
          discrepancyVsLandlordCents: number;
        }>;
      } | null
    )?.components ?? [];

  const pricingRows: TableCell[][] = [
    ["Tariff", "Expected Charge", "Actual Charge", "Discrepancy"].map((t) => ({ text: t, bold: true })),
    [
      `Landlord Stated (${landlordTariffName})`,
      formatCents(recon.expectedLandlordCents),
      formatCents(recon.chargedTotalCents),
      discrepancyCell(recon.discrepancyVsLandlordCents),
    ],
  ];
  if (ceilingTariffName) {
    pricingRows.push([
      `Legal Ceiling (${ceilingTariffName})`,
      formatCents(recon.expectedCeilingCents),
      formatCents(recon.chargedTotalCents),
      discrepancyCell(recon.discrepancyVsCeilingCents),
    ]);
  }

  const componentSection: Content[] = components.length
    ? [
        section("Charge-by-charge comparison", [
          {
            fontSize: 9.5,
            table: {
              headerRows: 1,
              dontBreakRows: true,
              widths: ["*", "auto", "auto", "auto"],
              body: [
                ["Component", "Charged", "Expected (landlord tariff)", "Discrepancy"].map(
                  (t): TableCell => ({ text: t, bold: true }),
                ),
                ...components.map((c): TableCell[] => [
                  c.label,
                  formatCents(c.chargedCents),
                  formatCents(c.expectedLandlordCents),
                  discrepancyCell(c.discrepancyVsLandlordCents),
                ]),
                [
                  { text: "Total", bold: true, fillColor: "#fff8e6" },
                  { text: formatCents(recon.chargedTotalCents), bold: true, fillColor: "#fff8e6" },
                  { text: formatCents(recon.expectedLandlordCents), bold: true, fillColor: "#fff8e6" },
                  discrepancyCell(recon.discrepancyVsLandlordCents, {
                    bold: true,
                    fillColor: "#fff8e6",
                  }),
                ],
              ],
            },
            layout: SECTION_TABLE_LAYOUT,
          },
          {
            text: "A positive discrepancy indicates the amount charged exceeds what the meter reading priced at the landlord tariff supports.",
            fontSize: 8.5,
            color: "#777777",
            margin: [0, 6, 0, 0],
          },
        ]),
      ]
    : [];

  const gaps = recon.dataIntegrityStatus === "gaps_present";
  const integrity: Content = {
    table: {
      widths: ["*"],
      body: [
        [
          {
            text: gaps
              ? `Data contains ${recon.gapCount} gap(s) totaling ${recon.gapMinutesTotal} minutes. Measured data may understate actual usage.`
              : "No data gaps detected during billing period.",
            color: gaps ? "#e65100" : UNDER,
            fillColor: gaps ? "#fff3e0" : "#e8f5e9",
            fontSize: 10,
            margin: [6, 4, 6, 4],
          },
        ],
      ],
    },
    layout: {
      hLineWidth: () => 0,
      vLineWidth: (i) => (i === 0 ? 3 : 0),
      vLineColor: () => (gaps ? "#e65100" : UNDER),
    },
  };

  const boundary =
    recon.boundaryInclusivity === "half_open"
      ? "Half-open (exclusive end)"
      : recon.boundaryInclusivity === "inclusive"
        ? "Inclusive"
        : String(recon.boundaryInclusivity ?? "—");

  const content: Content[] = [
    {
      columns: [sparksLogo(40 * MM)],
    },
    {
      canvas: [{ type: "line", x1: 0, y1: 0, x2: CONTENT_WIDTH, y2: 0, lineWidth: 1.5, lineColor: "#0b1220" }],
      margin: [0, 10, 0, 14],
    },
    { text: "Meter-Verified Bill Check", bold: true, fontSize: 18 },
    {
      text: "Your metered usage checked against the billed amount",
      color: MUTED,
      fontSize: 11,
      margin: [0, 2, 0, 0],
    },

    section("Site & Meter Information", [
      fieldGrid([
        ["Site Name", site.name || "—"],
        ["Address", [site.addressLine1, site.city, site.province].filter(Boolean).join(", ") || "—"],
        ["Meter Serial Number", meter.serialNumber],
        ["Device Serial Number", device?.serialNumber || "—"],
        ["Meter Model", meter.model || "—"],
        [
          "Installed Date",
          meter.installedAt ? new Date(meter.installedAt).toLocaleDateString("en-ZA") : "—",
        ],
      ]),
    ]),

    section("Billing Window & Measurement Interval", [
      fieldGrid([
        ["Period Start", longDate(recon.billingPeriodStart)],
        ["Period End", longDate(recon.billingPeriodEnd)],
        ["Boundary Inclusivity", boundary],
        ["Demand Interval", `${recon.demandIntervalMinutes} minutes`],
      ]),
    ]),

    section("Measured Usage Data", [
      fieldGrid([
        ["Active Energy", `${formatNumber(recon.measuredActiveKwh)} kWh`],
        ["Maximum Demand", `${formatNumber(recon.measuredMaxDemandKva, 2)} kVA`],
        ["Reactive Energy", `${formatNumber(recon.measuredReactiveKvarh)} kVArh`],
        ["Status", recon.status === "final" ? "Final" : "Draft"],
      ]),
    ]),

    section("Pricing Comparison: Expected vs. Charged", [
      {
        fontSize: 9.5,
        table: { headerRows: 1, widths: ["*", "auto", "auto", "auto"], body: pricingRows },
        layout: SECTION_TABLE_LAYOUT,
      },
    ]),

    ...componentSection,

    section("Data Integrity Status", [integrity]),

    section("Consumer Recourse & Regulatory Framework", [
      { text: "If this reconciliation indicates overcharging:", bold: true, fontSize: 9.5 },
      {
        ol: [
          "Report discrepancies to your electricity provider within 30 days of invoice receipt.",
          "Request a detailed breakdown of charges and meter readings.",
          "If unresolved, escalate to your provincial Energy Regulator (NERSA) or local authority.",
          "Preserve this report as evidence of measured vs. billed discrepancies.",
        ],
        fontSize: 9.5,
        color: "#555555",
        margin: [0, 6, 0, 0],
      },
      {
        text: "This report reconciles measured electrical consumption against landlord and legal ceiling tariffs. It provides supporting evidence for any dispute regarding billing accuracy. Legal ceiling tariffs are set under NERSA regulations; landlord tariffs reflect contractual arrangements.",
        fontSize: 8.5,
        color: "#777777",
        margin: [0, 10, 0, 0],
      },
    ]),

    {
      canvas: [{ type: "line", x1: 0, y1: 0, x2: CONTENT_WIDTH, y2: 0, lineWidth: 0.6, lineColor: "#dddddd" }],
      margin: [0, 20, 0, 6],
    },
    {
      text: `Report generated: ${(data.generatedAt || new Date()).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" })}`,
      alignment: "right",
      fontSize: 8.5,
      color: "#999999",
    },
  ];

  return {
    pageSize: "A4",
    pageMargins: [15 * MM, 15 * MM, 15 * MM, 15 * MM],
    info: { title: "Electricity Reconciliation Report", creator: "Sparks" },
    defaultStyle: { fontSize: 10, color: "#333333", lineHeight: 1.2 },
    content,
  };
}

/** Render the bill check report to PDF bytes. */
export function renderReportPdf(data: ReportData): Promise<Buffer> {
  return renderPdf(buildReportDoc(data));
}

/**
 * Compute SHA256 hash of a buffer.
 */
export function hashBuffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}
