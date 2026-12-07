import type { SparksClient } from "@sparks/api";
import { recentPeriods, resolveCurrentPeriod } from "@sparks/server/src/billing";
import type { BillingReportData } from "@sparks/server/src/billing-report-doc";
import { type CojSchedule, convertTariff } from "@sparks/server/src/tariff-import";
import { billLines, priceUsage, rateDisplayFor } from "@sparks/server/src/tariffs";
import schedule from "../../../../../tariffs/2026/2027-COJ.json";
import {
  DATA_START_MS,
  DEMO_ORG,
  DEMO_SITES,
  DEMO_TIMEZONE,
  DEMO_USER,
  type DemoSite,
  INTERVAL_MINUTES,
  INTERVAL_MS,
  completeIntervals,
  demandKvaFor,
  demoSite,
  energyBetween,
  intervalKwh,
  localMidnight,
  localParts,
  reactiveFor,
} from "./data";

/**
 * The API as the public demo sees it: every procedure the demo's pages call,
 * answered in the browser from the simulated estate in data.ts. No request leaves
 * the page, so the demo can never reach — or leak — a real customer's data.
 *
 * Each answer has the exact shape the server returns (checked against the server's
 * types below), and the cost figures come from the server's own pricing engine run
 * against City Power's published Business tariff. Only the meter readings are made
 * up.
 */

// ── The tariff ───────────────────────────────────────────────────────────────

const SCHEDULE = schedule as unknown as CojSchedule;
const DISTRIBUTOR = SCHEDULE.meta.issuer;
const TARIFF_DOCUMENT = `${DISTRIBUTOR} — ${SCHEDULE.meta.title ?? "Schedule of Approved Tariffs"}`;

/** Each site's published tariff, converted once — as `tariff-catalogue` stores it. */
const tariffs = new Map<string, ReturnType<typeof loadTariff>>();
function loadTariff(tariffId: string) {
  const converted = convertTariff(SCHEDULE, tariffId);
  return {
    rates: converted.profile.rates,
    profile: { ...converted.profile, vatFraction: 0.15 },
    name: `City Power ${converted.name} FY26/27`,
  };
}
function tariffFor(site: DemoSite) {
  let t = tariffs.get(site.tariffId);
  if (!t) {
    t = loadTariff(site.tariffId);
    tariffs.set(site.tariffId, t);
  }
  return t;
}

const policyFor = (site: DemoSite) => ({
  recurrence: "day_of_month" as const,
  anchorDay: site.anchorDay,
});

// ── Typing against the real API ──────────────────────────────────────────────

type Proc = (input: never, ...rest: never[]) => Promise<unknown>;
type In<F> = F extends (input: infer I, ...rest: never[]) => unknown ? I : never;
type Out<F> = F extends (...args: never[]) => Promise<infer O> ? O : never;
type DemoImpl<N extends keyof SparksClient, P extends keyof SparksClient[N]> = (
  input: In<SparksClient[N][P]>,
) => Promise<Out<SparksClient[N][P]>>;
type Namespace<N extends keyof SparksClient> = {
  [P in keyof SparksClient[N]]?: SparksClient[N][P] extends Proc ? DemoImpl<N, P> : never;
};
type DemoApi = { [N in keyof SparksClient]?: Namespace<N> };

// ── Shared computations ──────────────────────────────────────────────────────

const toFixed3 = (n: number) => n.toFixed(3);

function siteRow(site: DemoSite) {
  const created = new Date(DATA_START_MS);
  return {
    id: site.id,
    organizationId: DEMO_ORG.id,
    name: site.name,
    addressLine1: site.addressLine1,
    city: site.city,
    province: site.province,
    supplyZone: "City Power Johannesburg",
    timezone: DEMO_TIMEZONE,
    demandIntervalMinutes: INTERVAL_MINUTES,
    status: "active",
    createdAt: created,
    updatedAt: created,
  };
}

/**
 * The cost card's figure for the period containing `asOf` — the same steps as the
 * server's `readingsBillToDate`: resolve the period from the site's cycle, price
 * the complete intervals up to now (or the whole period, once closed).
 */
function billToDate(site: DemoSite, asOf?: Date) {
  const nowMs = Date.now();
  const at = asOf ?? new Date(nowMs);
  const { periodStart, periodEnd } = resolveCurrentPeriod(policyFor(site), at);
  const isClosed = periodEnd.getTime() <= nowMs;
  const pricedTo = isClosed ? periodEnd : at;

  const starts = completeIntervals(periodStart.getTime(), pricedTo.getTime(), nowMs);
  const kwh = starts.map((s) => intervalKwh(site, s));
  const activeKwh = kwh.reduce((sum, k) => sum + k, 0);
  const reactiveKvarh = reactiveFor(site, activeKwh);
  const maxDemandKva = kwh.reduce((max, k) => Math.max(max, demandKvaFor(site, k)), 0);

  const base = {
    periodStart: periodStart.toISOString(),
    periodEnd: periodEnd.toISOString(),
    asOf: pricedTo.toISOString(),
    isClosed,
    currency: "ZAR",
  };

  if (starts.length === 0) {
    return {
      ...base,
      status: "no_data" as const,
      tariffName: null as string | null,
      totalCents: null as number | null,
      vatCents: null as number | null,
      totalInclVatCents: null as number | null,
      breakdown: null,
      usage: null,
      lines: [],
      notApplied: [] as Array<{ rule: string; effect: string }>,
      intervalCount: 0,
    };
  }

  const pricing = priceUsage(
    {
      activeKwh,
      reactiveKvarh,
      maxDemandKva,
      intervalStarts: starts.map((s) => new Date(s)),
      intervalActiveKwh: kwh,
      timezone: DEMO_TIMEZONE,
    },
    tariffFor(site).profile,
  );
  return {
    ...base,
    status: "priced" as const,
    tariffName: tariffFor(site).name as string | null,
    totalCents: pricing.totalCents,
    vatCents: pricing.vatCents,
    totalInclVatCents: pricing.totalInclVatCents,
    breakdown: {
      activeEnergyCents: pricing.activeEnergyCents,
      demandCents: pricing.demandCents,
      reactiveEnergyCents: pricing.reactiveEnergyCents,
      fixedCents: pricing.fixedCents,
      ancillaryCents: pricing.ancillaryCents,
    },
    usage: {
      activeEnergyKwh: toFixed3(activeKwh),
      reactiveEnergyKvarh: toFixed3(reactiveKvarh),
      peakDemandKva: toFixed3(maxDemandKva),
    },
    lines: billLines(pricing),
    // As on the server, which reports none here either.
    notApplied: [],
    intervalCount: starts.length,
  };
}

/** Day / Monday-start week / month buckets in local time, as the server's `calendarWindows`. */
function calendarBuckets(from: number, to: number, unit: "day" | "week" | "month") {
  const first = localParts(from);
  let start =
    unit === "month"
      ? localMidnight(first.y, first.m, 1)
      : unit === "week"
        ? localMidnight(first.y, first.m, first.d - ((first.dow + 6) % 7))
        : localMidnight(first.y, first.m, first.d);
  const out: Array<{ from: number; periodStart: number; periodEnd: number; label: string }> = [];
  while (start <= to) {
    const p = localParts(start);
    const end =
      unit === "month"
        ? localMidnight(p.y, p.m + 1, 1)
        : localMidnight(p.y, p.m, p.d + (unit === "week" ? 7 : 1));
    out.push({
      from: Math.max(start, from),
      periodStart: start,
      periodEnd: end,
      label: new Date(start).toLocaleDateString(
        "en-ZA",
        unit === "month"
          ? { month: "short", year: "2-digit", timeZone: DEMO_TIMEZONE }
          : { day: "numeric", month: "short", timeZone: DEMO_TIMEZONE },
      ),
    });
    start = end;
  }
  return out;
}

/** Inputs for the billing report, from the cost card's own figures. */
export function billingReportData(siteId: string, asOf?: Date): BillingReportData {
  const site = demoSite(siteId);
  const bill = billToDate(site, asOf);
  if (bill.status !== "priced" || !bill.usage) {
    throw new Error("No readings were recorded in this billing period, so there is nothing to report.");
  }
  return {
    site: {
      name: site.name,
      addressLine1: site.addressLine1,
      city: site.city,
      province: site.province,
    },
    periodStart: new Date(bill.periodStart),
    periodEnd: new Date(bill.periodEnd),
    pricedTo: new Date(bill.asOf),
    isClosed: bill.isClosed,
    tariffName: tariffFor(site).name,
    distributor: DISTRIBUTOR,
    tariffDocuments: [TARIFF_DOCUMENT],
    meters: [{ serialNumber: site.meter.serialNumber, model: site.meter.model }],
    usage: {
      activeEnergyKwh: Number(bill.usage.activeEnergyKwh),
      reactiveEnergyKvarh: Number(bill.usage.reactiveEnergyKvarh),
      peakDemandKva: Number(bill.usage.peakDemandKva),
      intervalCount: bill.intervalCount,
    },
    lines: bill.lines,
    totalCents: bill.totalCents,
    vatCents: bill.vatCents,
    totalInclVatCents: bill.totalInclVatCents,
    vatFraction: tariffFor(site).profile.vatFraction,
    minimumDemandKva: tariffFor(site).profile.minimumDemandKva ?? null,
    notApplied: [],
    issuedAt: new Date(),
    timezone: DEMO_TIMEZONE,
  };
}

// ── The procedures ───────────────────────────────────────────────────────────

const api: DemoApi = {
  session: {
    me: async () => ({
      userId: DEMO_USER.id,
      organizationId: DEMO_ORG.id,
      isPlatformOperator: false,
      orgRole: "member",
      phone: null,
    }),
    listMemberships: async () => [
      { organizationId: DEMO_ORG.id, organizationName: DEMO_ORG.name, role: "member" },
    ],
  },

  alerts: {
    unreadCount: async () => ({ count: 0 }),
  },

  sites: {
    list: async () => {
      const sites = DEMO_SITES.map(siteRow);
      return { sites, total: sites.length };
    },
    get: async ({ siteId }) => ({ ...siteRow(demoSite(siteId)), myLevel: "viewer" }),
  },

  devices: {
    list: async ({ siteId }) => {
      if (!siteId) return { devices: [], total: 0 };
      const site = demoSite(siteId);
      // Gateways upload in batches; "seen" lags a little, as it does on a live site.
      const lastSeen = new Date(Date.now() - (40 + (Date.now() / 1000) % 80) * 1000);
      const devices = [
        {
          id: site.meter.id,
          serialNumber: site.meter.serialNumber,
          connectivityMode: "lte",
          status: "online" as const,
          lastSeenAt: lastSeen,
        },
      ];
      return { devices, total: devices.length };
    },
  },

  readings: {
    monthToDate: async ({ siteId, asOf }) => {
      const site = demoSite(siteId);
      const now = asOf ?? new Date();
      const { periodStart } = resolveCurrentPeriod(policyFor(site), now);
      const e = energyBetween(site, periodStart.getTime(), now.getTime());
      const starts = completeIntervals(periodStart.getTime(), now.getTime());
      const peak = starts.reduce((m, s) => Math.max(m, demandKvaFor(site, intervalKwh(site, s))), 0);
      return {
        periodStart: periodStart.toISOString(),
        activeEnergyKwh: toFixed3(e.activeKwh),
        reactiveEnergyKvarh: toFixed3(e.reactiveKvarh),
        peakDemandKva: toFixed3(peak),
        intervalCount: starts.length,
      };
    },

    billToDate: async ({ siteId, asOf }) => billToDate(demoSite(siteId), asOf),

    billPeriods: async ({ siteId, limit }) => {
      const site = demoSite(siteId);
      const now = new Date();
      return {
        periods: recentPeriods(policyFor(site), now, limit ?? 6)
          .filter((p) => p.periodEnd.getTime() > DATA_START_MS)
          .reverse()
          .map((p) => ({
            periodStart: p.periodStart.toISOString(),
            periodEnd: p.periodEnd.toISOString(),
            asOf: new Date(Math.min(p.periodEnd.getTime() - 1, now.getTime())).toISOString(),
            isCurrent:
              p.periodStart.getTime() <= now.getTime() && p.periodEnd.getTime() > now.getTime(),
            isClosed: p.periodEnd.getTime() <= now.getTime(),
          })),
      };
    },

    tariffSheet: async ({ siteId }) => ({
      status: "ok" as const,
      tariffName: tariffFor(demoSite(siteId)).name,
      rates: tariffFor(demoSite(siteId)).rates.map((r) => ({
        chargeType: r.chargeType,
        label: r.label ?? r.chargeType,
        source: r.source ?? null,
        unit: r.unit,
        rateValue: r.rateValue,
        rateDisplay: rateDisplayFor(r.rateValue, r.unit),
        season: r.season,
        touPeriod: r.touPeriod,
        blockThresholdKwh: r.blockThresholdKwh ?? null,
      })),
      document: null,
    }),

    energyByPeriod: async ({ siteId, granularity = "billing_period", limit = 12 }) => {
      const site = demoSite(siteId);
      const now = Date.now();
      if (granularity === "billing_period") {
        const periods = recentPeriods(policyFor(site), new Date(now), limit).map((p) => {
          const e = energyBetween(site, p.periodStart.getTime(), p.periodEnd.getTime(), now);
          return {
            label: p.periodStart.toLocaleDateString("en-ZA", { day: "numeric", month: "short" }),
            periodStart: p.periodStart.toISOString(),
            periodEnd: p.periodEnd.toISOString(),
            activeEnergyKwh: toFixed3(e.activeKwh),
            reactiveEnergyKvarh: toFixed3(e.reactiveKvarh),
          };
        });
        return { basis: "billing_period" as const, periods };
      }
      const nowDate = new Date(now);
      const from =
        granularity === "month"
          ? Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() - limit, 1)
          : now - limit * (granularity === "week" ? 7 : 1) * 24 * 60 * 60 * 1000;
      const periods = calendarBuckets(from, now, granularity)
        .map((w) => ({ w, e: energyBetween(site, w.from, w.periodEnd, now) }))
        .filter(({ e }) => e.hasData)
        .map(({ w, e }) => ({
          label: w.label,
          periodStart: new Date(w.periodStart).toISOString(),
          periodEnd: new Date(w.periodEnd).toISOString(),
          activeEnergyKwh: toFixed3(e.activeKwh),
          reactiveEnergyKvarh: toFixed3(e.reactiveKvarh),
        }))
        .slice(-limit);
      return { basis: granularity, periods };
    },
  },

  demand: {
    listIntervals: async ({ siteId, from, to }) => {
      const site = demoSite(siteId);
      const end = to ?? new Date();
      const start = from ?? new Date(end.getTime() - 24 * 60 * 60 * 1000);
      const intervals = completeIntervals(start.getTime(), end.getTime()).map((s) => {
        const kwh = intervalKwh(site, s);
        const kw = kwh / (INTERVAL_MS / 3_600_000);
        return {
          intervalStart: new Date(s).toISOString(),
          intervalMinutes: INTERVAL_MINUTES,
          activeEnergyKwh: toFixed3(kwh),
          reactiveEnergyKvarh: toFixed3(reactiveFor(site, kwh)),
          avgDemandKw: toFixed3(kw),
          avgDemandKva: toFixed3(demandKvaFor(site, kwh)),
          isComplete: true,
        };
      });
      return { from: start.toISOString(), to: end.toISOString(), intervals };
    },
  },

  report: {
    // The real report layout, rendered in the browser (see report.ts).
    billingReport: async ({ siteId, asOf }) => {
      const data = billingReportData(siteId, asOf);
      const { renderBillingReport } = await import("./report");
      const url = await renderBillingReport(data);
      const day = data.periodStart.toISOString().slice(0, 10);
      return {
        url,
        filename: `Sparks-Billing-Report_${data.site.name.replace(/[^A-Za-z0-9]+/g, "-")}_${day}.pdf`,
        periodStart: data.periodStart.toISOString(),
        periodEnd: data.periodEnd.toISOString(),
        isClosed: data.isClosed,
      };
    },
  },
};

/** Answer one procedure call in the demo. Anything the demo doesn't cover is refused. */
export function callDemo(namespace: string, procedure: string, input: unknown): Promise<unknown> {
  const ns = (api as Record<string, Record<string, (i: unknown) => Promise<unknown>> | undefined>)[
    namespace
  ];
  const fn = ns?.[procedure];
  if (!fn) {
    return Promise.reject(new Error("That isn't available in the demo."));
  }
  return fn(input ?? {});
}
