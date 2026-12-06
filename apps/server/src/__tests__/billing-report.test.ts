import { describe, expect, it } from "bun:test";
import {
  type BillingReportData,
  buildBillingReportDoc,
  formatNumber,
  formatRand,
  orderReportLines,
  periodDates,
  publishedRate,
  rateInRandDisplay,
  renderBillingReportPdf,
  tariffHeading,
} from "../billing-report";
import type { BillLine } from "../tariffs";

const SOURCE = "City Power Johannesburg — Schedule of Approved Tariffs for FY26/27 (2026-07-01)";

function line(
  group: BillLine["group"],
  label: string,
  quantity: number | null,
  rateValue: number,
  rateUnit: string,
  amountCents: number,
): BillLine {
  return {
    key: label,
    group,
    label,
    quantity,
    quantityUnit: null,
    rateValue,
    rateUnit,
    rateDisplay: "",
    amountCents,
    source: SOURCE,
    season: "low",
    touPeriod: "all",
  };
}

// Life Grand Cafe, Business tariff, as in the reference report — in the order
// `billLines` emits them (largest first within a group).
const LINES: BillLine[] = [
  line("active_energy", "Summer · Block 5: above 3 000 kWh", 7223.157, 429.95, "c_per_kwh", 3105596),
  line("active_energy", "Summer · Block 3: 1 001-2 000 kWh", 1000, 401.79, "c_per_kwh", 401790),
  line("active_energy", "Summer · Block 1: 1-500 kWh", 500, 349.07, "c_per_kwh", 174535),
  line("fixed", "Service charge", null, 816.85, "r_per_month", 81685),
  line("ancillary", "2% surcharge", 44499.37, 2, "percent", 88999),
  line("ancillary", "Network surcharge", 10223.157, 6, "c_per_kwh", 61339),
];
const TOTAL = LINES.reduce((sum, l) => sum + l.amountCents, 0);
const VAT = Math.round(TOTAL * 0.15);

function data(overrides: Partial<BillingReportData> = {}): BillingReportData {
  return {
    site: { name: "Life Grand Cafe - Mall of the South" },
    periodStart: new Date("2026-11-23T00:00:00Z"),
    periodEnd: new Date("2026-12-23T00:00:00Z"),
    pricedTo: new Date("2026-12-23T00:00:00Z"),
    isClosed: true,
    tariffName: "Business Conventional/Prepaid (FY26/27)",
    distributor: "City Power Johannesburg",
    tariffDocuments: ["City Power Johannesburg — Schedule of Approved Tariffs for FY26/27"],
    meters: [{ serialNumber: "SN-1", model: "SDM630MCT" }],
    usage: { activeEnergyKwh: 10223.157, reactiveEnergyKvarh: 4959.141, peakDemandKva: 17.847, intervalCount: 1440 },
    lines: LINES,
    totalCents: TOTAL,
    vatCents: VAT,
    totalInclVatCents: TOTAL + VAT,
    vatFraction: 0.15,
    minimumDemandKva: null,
    notApplied: [],
    issuedAt: new Date("2026-12-23T08:00:00Z"),
    timezone: "Africa/Johannesburg",
    ...overrides,
  };
}

/** Every string in a pdfmake document, flattened — enough to assert what it says. */
function allText(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(allText).join(" ");
  if (node && typeof node === "object") {
    return Object.entries(node as Record<string, unknown>)
      .filter(([k]) => k !== "image" && k !== "layout")
      .map(([, v]) => allText(v))
      .join(" ");
  }
  return "";
}

describe("billing report", () => {
  it("formats figures the way the dashboard does", () => {
    expect(formatNumber(10223.157, 3)).toBe("10 223.157");
    expect(formatRand(2672435)).toBe("R 26 724.35");
    expect(rateInRandDisplay(LINES[0])).toBe("R 4.2995");
    expect(publishedRate(LINES[0])).toBe("429.95 c/kWh (R 4.2995/kWh)");
    expect(rateInRandDisplay(LINES[4])).toBe("2% of tariff charges");
  });

  it("states the period's last day, not the exclusive end instant", () => {
    const { first, last } = periodDates(
      new Date("2026-11-23T00:00:00Z"),
      new Date("2026-12-23T00:00:00Z"),
    );
    expect(first).toBe("23/11/2026");
    expect(last).toBe("22/12/2026");
  });

  it("puts inclining blocks back in block order and the percentage surcharge last", () => {
    const labels = orderReportLines(LINES).map((l) => l.label);
    expect(labels).toEqual([
      "Summer · Block 1: 1-500 kWh",
      "Summer · Block 3: 1 001-2 000 kWh",
      "Summer · Block 5: above 3 000 kWh",
      "Service charge",
      "Network surcharge",
      "2% surcharge",
    ]);
  });

  it("prints every line, the totals it was given, and cites each rate", () => {
    const text = allText(buildBillingReportDoc(data()).content);
    for (const l of LINES) {
      expect(text).toContain(l.label);
      expect(text).toContain(formatRand(l.amountCents));
    }
    expect(text).toContain(formatRand(TOTAL));
    expect(text).toContain(formatRand(VAT));
    expect(text).toContain(formatRand(TOTAL + VAT));
    expect(text).toContain(SOURCE);
    expect(text).toContain("City Power Johannesburg ‘Business Conventional/Prepaid (FY26/27)’ tariff");
    expect(text).not.toContain("Interim report");
  });

  it("marks an open period as interim and surfaces provisions not applied", () => {
    const text = allText(
      buildBillingReportDoc(
        data({
          isClosed: false,
          pricedTo: new Date("2026-12-06T09:00:00Z"),
          notApplied: [{ rule: "reactive", effect: "No reactive charge is applied." }],
        }),
      ).content,
    );
    expect(text).toContain("Interim report.");
    expect(text).toContain("06/12/2026");
    expect(text).toContain("No reactive charge is applied.");
  });

  it("explains a demand charge billed on the tariff's minimum", () => {
    const demand = line("demand", "Demand charge", 70, 423.1, "r_per_kva", 2961700);
    const text = allText(
      buildBillingReportDoc(data({ lines: [demand], minimumDemandKva: 70 })).content,
    );
    expect(text).toContain("Billed on the 70 kVA minimum");
  });

  it("does not repeat the utility when the tariff name already carries it", () => {
    expect(tariffHeading("Business", "City Power Johannesburg")).toBe(
      "City Power Johannesburg ‘Business’ tariff",
    );
    expect(
      tariffHeading("City Power Business Conventional Reseller FY26/27", "City Power Johannesburg"),
    ).toBe("‘City Power Business Conventional Reseller FY26/27’ tariff");
  });

  it("omits peak demand when the tariff never measured it", () => {
    const text = allText(
      buildBillingReportDoc(
        data({ usage: { activeEnergyKwh: 1, reactiveEnergyKvarh: 1, peakDemandKva: 0, intervalCount: 2 } }),
      ).content,
    );
    expect(text).not.toContain("Peak demand");
    expect(text).not.toContain("metering intervals");
  });

  it("renders a PDF without a browser", async () => {
    const pdf = await renderBillingReportPdf(data());
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(10_000); // the embedded wordmark alone is ~70 KB
  });
});
