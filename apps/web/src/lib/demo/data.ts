/**
 * The public demo's simulated estate: one account with a restaurant and the
 * owner's home, one meter each, and a year of half-hourly load generated from a
 * model of each one's day.
 *
 * Nothing here is real customer data. The load is a deterministic function of the
 * timestamp, so every figure is stable across reloads and the visitor sees one
 * consistent history: the energy card, the cost card, the chart and the billing
 * report all read the same numbers, and a closed period never changes.
 *
 * Only the TARIFFS are real: each site is on one of City Power's published tariffs
 * (Business for the restaurant, Residential for the home), priced by the same
 * engine the live dashboard uses (see demo/client.ts).
 */

/** SAST is UTC+2 all year (no daylight saving), so local time is a fixed offset. */
export const DEMO_TIMEZONE = "Africa/Johannesburg";
const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const INTERVAL_MINUTES = 30;
export const INTERVAL_MS = INTERVAL_MINUTES * 60 * 1000;
const INTERVALS_PER_DAY = DAY_MS / INTERVAL_MS;

export const DEMO_ORG = { id: "demo-organization", name: "James Maxwell" };
export const DEMO_USER = {
  id: "demo-user",
  name: "James Maxwell",
  email: "james.maxwell@example.com",
};

/** A restaurant's working day, in kW, local hours. */
interface RestaurantLoad {
  kind: "restaurant";
  /** Always-on load: cold rooms, fridges, extraction on standby. */
  baseKw: number;
  /** Extra load whenever the kitchen is open. */
  openKw: number;
  /** Peak above `openKw` at lunch and at dinner. */
  lunchKw: number;
  dinnerKw: number;
  opensAt: number;
  closesAt: number;
  /** Power factor: sets reactive energy and apparent demand. */
  powerFactor: number;
  seed: number;
}

/** A household: geyser, cooking and lighting around the family's mornings and evenings. */
interface HomeLoad {
  kind: "home";
  /** Multiplies the whole profile; 1 is a typical ~700 kWh/month suburban house. */
  scale: number;
  powerFactor: number;
  seed: number;
}

type LoadShape = RestaurantLoad | HomeLoad;

export interface DemoSite {
  id: string;
  name: string;
  addressLine1: string;
  city: string;
  province: string;
  /** Billing cycle: periods run from this day of one month to the same day of the next. */
  anchorDay: number;
  /** The City Power tariff (an id in tariffs/2026/2027-COJ.json) the site is billed on. */
  tariffId: string;
  meter: { id: string; serialNumber: string; model: string };
  load: LoadShape;
}

export const DEMO_SITES: DemoSite[] = [
  {
    id: "5d0c1e2a-3b4c-4d5e-8f60-7a8b9c0d1e01",
    name: "Harbour Street Bistro",
    addressLine1: "Shop 14, The Avenue, Cradock Avenue",
    city: "Rosebank, Johannesburg",
    province: "Gauteng",
    anchorDay: 23,
    tariffId: "business_conventional_prepaid",
    meter: { id: "demo-meter-01", serialNumber: "SPK-24-00117", model: "SDM630MCT" },
    load: {
      kind: "restaurant",
      baseKw: 6,
      openKw: 9,
      lunchKw: 12,
      dinnerKw: 16,
      opensAt: 7,
      closesAt: 22.5,
      powerFactor: 0.91,
      seed: 117,
    },
  },
  {
    id: "5d0c1e2a-3b4c-4d5e-8f60-7a8b9c0d1e02",
    name: "Parkhurst Residence",
    addressLine1: "Private residence",
    city: "Parkhurst, Johannesburg",
    province: "Gauteng",
    anchorDay: 23,
    tariffId: "residential_single_phase_60a",
    meter: { id: "demo-meter-02", serialNumber: "SPK-24-00142", model: "SDM120CT" },
    load: { kind: "home", scale: 1.15, powerFactor: 0.97, seed: 142 },
  },
];

/** Sites that are homes, so the sites list can show them with a house rather than a building. */
export const DEMO_HOME_SITE_IDS: ReadonlySet<string> = new Set(
  DEMO_SITES.filter((s) => s.load.kind === "home").map((s) => s.id),
);

export function demoSite(siteId: string): DemoSite {
  const site = DEMO_SITES.find((s) => s.id === siteId);
  if (!site) throw new Error("Site not found");
  return site;
}

/** The demo's history starts about 13 months back, at a local midnight. */
export const DATA_START_MS =
  Math.floor((Date.now() - 400 * DAY_MS + SAST_OFFSET_MS) / DAY_MS) * DAY_MS - SAST_OFFSET_MS;

// ── The load model ───────────────────────────────────────────────────────────

/** A stable pseudo-random number in [0, 1) for (seed, n). */
function noise(seed: number, n: number): number {
  let h = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(n | 0, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

const bell = (h: number, centre: number, width: number) =>
  Math.exp(-((h - centre) ** 2) / (2 * width * width));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** Instantaneous active power (kW) at instant `t`. */
function powerKw(load: LoadShape, t: number): number {
  const local = t + SAST_OFFSET_MS;
  const dayIndex = Math.floor(local / DAY_MS);
  const hour = (local - dayIndex * DAY_MS) / 3_600_000;
  const dow = (dayIndex + 4) % 7; // 1970-01-01 was a Thursday; 0 = Sunday
  const month = new Date(local).getUTCMonth() + 1;
  if (load.kind === "home") return homePowerKw(load, t, dayIndex, hour, dow, month);

  const open = sigmoid((hour - load.opensAt) * 3) * sigmoid((load.closesAt - hour) * 3);
  const weekendDinner = dow === 5 || dow === 6 ? 1.3 : dow === 0 ? 0.75 : 1;
  const winter = month >= 5 && month <= 8 ? 1.18 : 1; // heating, May–August

  const kitchen =
    load.openKw +
    load.lunchKw * bell(hour, 12.75, 1.1) +
    load.dinnerKw * weekendDinner * bell(hour, 19.25, 1.4);
  const refrigeration = load.baseKw * (1 + 0.1 * Math.sin(((hour - 15) / 24) * 2 * Math.PI));

  const dayFactor = 0.88 + 0.24 * noise(load.seed, dayIndex);
  const jitter = 0.9 + 0.2 * noise(load.seed + 1, Math.floor(t / 300_000));
  return (refrigeration + open * kitchen * winter) * dayFactor * jitter;
}

function homePowerKw(
  load: HomeLoad,
  t: number,
  dayIndex: number,
  hour: number,
  dow: number,
  month: number,
): number {
  const weekend = dow === 0 || dow === 6;
  const winter = month >= 5 && month <= 8;
  const window = (from: number, to: number) => sigmoid((hour - from) * 4) * sigmoid((to - hour) * 4);

  const standby = 0.32; // fridge, router, alarm, standby loads
  // A 150 L geyser on a timer: reheats before the morning showers and after work.
  const geyser = 1.6 * (window(4.5, 6.5) + window(17, 19)) * (winter ? 1.25 : 1);
  const morning = 0.9 * bell(hour, weekend ? 8.5 : 6.75, weekend ? 1.2 : 0.7);
  const evening = 1.5 * bell(hour, 19, 1.5);
  const daytime = weekend ? 0.6 * window(9, 17) : 0.12 * window(8, 16);
  const heating = winter ? 0.9 * (bell(hour, 6.5, 1) + bell(hour, 20, 1.8)) : 0;

  const dayFactor = 0.85 + 0.3 * noise(load.seed, dayIndex);
  const jitter = 0.85 + 0.3 * noise(load.seed + 1, Math.floor(t / 300_000));
  return (standby + (geyser + morning + evening + daytime + heating) * dayFactor * jitter) * load.scale;
}

const dayCache = new Map<string, Float64Array>();

/** The 48 half-hour energies (kWh) of one local day. */
function dayIntervals(load: LoadShape, dayIndex: number): Float64Array {
  const key = `${load.seed}:${dayIndex}`;
  let day = dayCache.get(key);
  if (!day) {
    day = new Float64Array(INTERVALS_PER_DAY);
    const dayStart = dayIndex * DAY_MS - SAST_OFFSET_MS;
    for (let i = 0; i < INTERVALS_PER_DAY; i++) {
      const start = dayStart + i * INTERVAL_MS;
      // Average of three samples across the interval × half an hour.
      const kw =
        (powerKw(load, start + 5 * 60_000) +
          powerKw(load, start + 15 * 60_000) +
          powerKw(load, start + 25 * 60_000)) /
        3;
      day[i] = kw * (INTERVAL_MINUTES / 60);
    }
    dayCache.set(key, day);
  }
  return day;
}

/** Active energy (kWh) of the half-hour interval starting at `start` (interval-aligned). */
export function intervalKwh(site: DemoSite, start: number): number {
  if (start < DATA_START_MS) return 0;
  const local = start + SAST_OFFSET_MS;
  const dayIndex = Math.floor(local / DAY_MS);
  const slot = Math.floor((local - dayIndex * DAY_MS) / INTERVAL_MS);
  return dayIntervals(site.load, dayIndex)[slot];
}

/** Reactive energy rides on active energy at the site's power factor. */
export function reactiveFor(site: DemoSite, kwh: number): number {
  const pf = site.load.powerFactor;
  return kwh * (Math.sqrt(1 - pf * pf) / pf);
}

/** Average apparent demand (kVA) over an interval with this much active energy. */
export function demandKvaFor(site: DemoSite, kwh: number): number {
  return kwh / (INTERVAL_MINUTES / 60) / site.load.powerFactor;
}

/**
 * Active and reactive energy between two instants, as the meter's registers would
 * read them: nothing before the history starts or after "now", and a part-elapsed
 * interval counted pro rata.
 */
export function energyBetween(
  site: DemoSite,
  from: number,
  to: number,
  now: number = Date.now(),
): { activeKwh: number; reactiveKvarh: number; hasData: boolean } {
  const lo = Math.max(from, DATA_START_MS);
  const hi = Math.min(to, now);
  if (hi <= lo) return { activeKwh: 0, reactiveKvarh: 0, hasData: false };
  let kwh = 0;
  for (let s = Math.floor(lo / INTERVAL_MS) * INTERVAL_MS; s < hi; s += INTERVAL_MS) {
    const overlap = Math.min(s + INTERVAL_MS, hi) - Math.max(s, lo);
    if (overlap > 0) kwh += intervalKwh(site, s) * (overlap / INTERVAL_MS);
  }
  return { activeKwh: kwh, reactiveKvarh: reactiveFor(site, kwh), hasData: true };
}

/** Starts of the COMPLETE intervals in [from, to), clipped to the history and to now. */
export function completeIntervals(from: number, to: number, now: number = Date.now()): number[] {
  const out: number[] = [];
  const first = Math.ceil(Math.max(from, DATA_START_MS) / INTERVAL_MS) * INTERVAL_MS;
  for (let s = first; s + INTERVAL_MS <= Math.min(to, now); s += INTERVAL_MS) out.push(s);
  return out;
}

// ── Local-calendar helpers (fixed UTC+2) ─────────────────────────────────────

/** UTC instant of local midnight on (y, m 1–12, d); out-of-range days roll over. */
export function localMidnight(y: number, m: number, d: number): number {
  return Date.UTC(y, m - 1, d) - SAST_OFFSET_MS;
}

export function localParts(t: number): { y: number; m: number; d: number; dow: number } {
  const local = new Date(t + SAST_OFFSET_MS);
  return {
    y: local.getUTCFullYear(),
    m: local.getUTCMonth() + 1,
    d: local.getUTCDate(),
    dow: local.getUTCDay(),
  };
}
