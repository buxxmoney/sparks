/**
 * Gateway enrollment ("waiting room") + signed reading uploads.
 *
 * The Pi's whole lifecycle is driven by ONE call it makes on every boot:
 *
 *   GET /device/status ─┬─ 404 unknown  → POST /device/register (once, first boot after assembly)
 *                        ├─ pending      → keep sampling into its local buffer, ask again later
 *                        ├─ active       → normal operation: POST /device/readings every upload cycle
 *                        └─ revoked      → stop uploading
 *
 * Identity: the Pi's hardware id (CPU serial) + an Ed25519 keypair it generates on first
 * boot. The private key never leaves the Pi; we store only the public key, sent once in
 * the register call. Every request is signed (see `canonicalString`), so knowing a Pi's
 * hardware id is not enough to impersonate it.
 *
 * An unknown Pi can only ever create a `pending` row — it gets no site, no meter and no
 * write access until an operator accepts it in /admin (adminAcceptGateway).
 *
 * The wire contract for the Pi side is documented in docs/06_Gateway_Enrollment.md.
 */
import { auditLog, db, gateways, meters, organization, sites } from "@sparks/db";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { METER_REPORT_INTERVAL_MINUTES } from "./meter-cadence";
import { PreconditionError, requirePlatformOperator, type AuthContext } from "./middleware";
import {
  adminAcceptGatewayInput,
  adminDeleteGatewayInput,
  adminRevokeGatewayInput,
} from "./validators";

/* ───────────────────────────── Tunables ───────────────────────────── */

/** How far the Pi's clock may drift from ours before a signed request is refused. */
export const MAX_CLOCK_SKEW_SECONDS = 300;
/** How often a pending (or freshly booted) Pi should ask again. */
export const PENDING_RETRY_SECONDS = 60;
/** Readings per upload. A normal 30-min cycle is ~30 rows; backlog flushes are chunked. */
export const MAX_READINGS_PER_BATCH = 2000;
/** Request bodies above this are refused before parsing. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Stop accepting new registrations if the waiting room is this full (spam guard). */
const MAX_PENDING_GATEWAYS = 500;
/** Per-IP registration attempts allowed per hour (spam guard). */
const REGISTRATIONS_PER_IP_PER_HOUR = 20;

const SIGNATURE_PREFIX = "SPARKS-GW-V1";

/* ───────────────────────────── Signing ───────────────────────────── */

/**
 * The exact string a Pi signs (UTF-8) with its Ed25519 private key:
 *
 *   SPARKS-GW-V1\n<METHOD>\n<PATH>\n<UNIX-SECONDS>\n<SHA256-HEX OF RAW BODY>
 *
 * PATH is the URL path only (e.g. "/device/status"), no host or query. A GET has an
 * empty body, whose SHA-256 is e3b0c442…b855. Exported so tests (and any reference
 * client) share one definition of the wire contract.
 */
export function canonicalString(method: string, path: string, timestamp: string, rawBody: string) {
  const bodyHash = createHash("sha256").update(rawBody, "utf8").digest("hex");
  return [SIGNATURE_PREFIX, method.toUpperCase(), path, timestamp, bodyHash].join("\n");
}

/** Parse a PEM (SPKI) public key and insist it is Ed25519. Null on anything else. */
export function parseGatewayPublicKey(pem: string): KeyObject | null {
  try {
    const key = createPublicKey(pem);
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

/** Normalised PEM, so the same key always compares equal regardless of whitespace. */
function normalisePem(key: KeyObject): string {
  return key.export({ type: "spki", format: "pem" }).toString().trim();
}

type SignatureCheck =
  | { ok: true }
  | { ok: false; status: 400 | 401; error: string; serverTime?: number };

function checkSignature(
  c: Context,
  key: KeyObject,
  rawBody: string,
  nowSeconds: number,
): SignatureCheck {
  const timestamp = c.req.header("x-gateway-timestamp");
  const signature = c.req.header("x-gateway-signature");
  if (!timestamp || !signature) {
    return { ok: false, status: 400, error: "Missing X-Gateway-Timestamp or X-Gateway-Signature" };
  }
  const ts = Number(timestamp);
  if (!/^\d{1,12}$/.test(timestamp) || !Number.isFinite(ts)) {
    return { ok: false, status: 400, error: "X-Gateway-Timestamp must be unix seconds" };
  }
  // A Pi has no real-time clock: until NTP syncs, its time can be wildly off. Tell it
  // our time so it can tell "my clock is wrong" apart from "my key is wrong".
  if (Math.abs(nowSeconds - ts) > MAX_CLOCK_SKEW_SECONDS) {
    return { ok: false, status: 401, error: "clock_skew", serverTime: nowSeconds };
  }
  let sig: Buffer;
  try {
    sig = Buffer.from(signature, "base64");
  } catch {
    return { ok: false, status: 401, error: "bad_signature" };
  }
  const message = Buffer.from(canonicalString(c.req.method, c.req.path, timestamp, rawBody), "utf8");
  let valid = false;
  try {
    valid = sig.length === 64 && cryptoVerify(null, message, key, sig);
  } catch {
    valid = false;
  }
  return valid ? { ok: true } : { ok: false, status: 401, error: "bad_signature" };
}

/* ───────────────────────────── Helpers ───────────────────────────── */

const HARDWARE_ID_RE = /^[A-Za-z0-9._:-]{4,64}$/;

function clientIp(c: Context): string | null {
  return (
    c.req.header("cf-connecting-ip") ??
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
    null
  );
}

async function readBody(c: Context): Promise<string | null> {
  const declared = Number(c.req.header("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return null;
  const text = await c.req.text();
  return Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES ? null : text;
}

/** Tiny in-memory sliding window. Per-process, which is fine for a single API instance. */
const registrationsByIp = new Map<string, number[]>();
function registrationAllowed(ip: string | null, nowMs: number): boolean {
  const k = ip ?? "unknown";
  const windowStart = nowMs - 60 * 60 * 1000;
  const recent = (registrationsByIp.get(k) ?? []).filter((t) => t > windowStart);
  if (recent.length >= REGISTRATIONS_PER_IP_PER_HOUR) {
    registrationsByIp.set(k, recent);
    return false;
  }
  recent.push(nowMs);
  registrationsByIp.set(k, recent);
  return true;
}
/** Test hook: the limiter is module state. */
export function resetGatewayRateLimits() {
  registrationsByIp.clear();
}

/* ─────────────────────────── Reading columns ─────────────────────────── */

/**
 * The raw register columns of prod `readings`, exactly as the Pi already names them.
 * The upload body uses these names verbatim, so the Pi sends the same dict it writes
 * today. This list is also the SQL allowlist — nothing from the request ever becomes
 * an identifier.
 */
export const READING_FIELDS = [
  "energy_import_kwh",
  "energy_export_kwh",
  "energy_total_kwh",
  "energy_import_kvarh",
  "energy_export_kvarh",
  "energy_total_kvarh",
  "energy_kvah",
  "power_l1",
  "power_l2",
  "power_l3",
  "power_total",
  "va_l1",
  "va_l2",
  "va_l3",
  "va_total",
  "var_l1",
  "var_l2",
  "var_l3",
  "var_total",
  "pf_l1",
  "pf_l2",
  "pf_l3",
  "pf_total",
  "frequency",
] as const;

const READING_FIELD_SET = new Set<string>(READING_FIELDS);
const EARLIEST_PLAUSIBLE_MS = Date.UTC(2024, 0, 1);
const MAX_FUTURE_MS = 10 * 60 * 1000;

type ParsedBatch =
  | { ok: true; rows: Record<string, unknown>[]; ignoredFields: string[] }
  | { ok: false; error: string };

/** Validate an upload body. PURE apart from the clock. Exported for tests. */
export function parseReadingsBatch(body: unknown, nowMs: number): ParsedBatch {
  if (!body || typeof body !== "object" || !Array.isArray((body as { readings?: unknown }).readings)) {
    return { ok: false, error: "Body must be { readings: [...] }" };
  }
  const items = (body as { readings: unknown[] }).readings;
  if (items.length === 0) return { ok: false, error: "readings is empty" };
  if (items.length > MAX_READINGS_PER_BATCH) {
    return { ok: false, error: `At most ${MAX_READINGS_PER_BATCH} readings per request — send the backlog in chunks` };
  }

  const ignored = new Set<string>();
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `readings[${i}] is not an object` };
    }
    const rec = item as Record<string, unknown>;
    const measuredAt = rec.measured_at;
    if (typeof measuredAt !== "string") {
      return { ok: false, error: `readings[${i}].measured_at must be an ISO-8601 string` };
    }
    const ms = Date.parse(measuredAt);
    // Require an explicit offset (Z or ±hh:mm): a naive local time would be stored
    // as UTC and shift every reading by two hours.
    if (!Number.isFinite(ms) || !/(Z|[+-]\d{2}:?\d{2})$/i.test(measuredAt)) {
      return { ok: false, error: `readings[${i}].measured_at must be ISO-8601 with a timezone (e.g. Z)` };
    }
    if (ms < EARLIEST_PLAUSIBLE_MS || ms > nowMs + MAX_FUTURE_MS) {
      return {
        ok: false,
        error: `readings[${i}].measured_at ${measuredAt} is outside the plausible range — is the Pi's clock synced?`,
      };
    }
    // Keep the original string: Postgres preserves the Pi's microseconds, JS Dates don't.
    const row: Record<string, unknown> = { measured_at: measuredAt };
    for (const [k, v] of Object.entries(rec)) {
      if (k === "measured_at") continue;
      if (!READING_FIELD_SET.has(k)) {
        ignored.add(k);
        continue;
      }
      if (v === null || v === undefined) continue;
      if (typeof v !== "number" || !Number.isFinite(v)) {
        return { ok: false, error: `readings[${i}].${k} must be a finite number or null` };
      }
      row[k] = v;
    }
    rows.push(row);
  }
  return { ok: true, rows, ignoredFields: [...ignored].sort() };
}

/**
 * The local/test `readings` table still carries the app's older shape, where `time` is a
 * NOT NULL partition key. Prod has no such column. Detect it once and mirror measured_at
 * into it, so the same insert works against both.
 */
let legacyTimeColumn: Promise<boolean> | null = null;
function readingsHasLegacyTimeColumn(): Promise<boolean> {
  legacyTimeColumn ??= db
    .execute(
      sql`SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'readings' AND column_name = 'time'`,
    )
    .then((r) => r.rows.length > 0)
    .catch(() => {
      legacyTimeColumn = null;
      return false;
    });
  return legacyTimeColumn;
}

/**
 * Insert a validated batch, skipping any (meter, measured_at) we already hold — prod
 * `readings` has no unique constraint, and a Pi re-sends its backlog after an outage,
 * so dedupe is on us. A per-meter advisory lock stops two overlapping uploads from
 * racing past each other's NOT EXISTS check. Returns how many rows were new.
 */
async function insertReadings(meterId: string, rows: Record<string, unknown>[]): Promise<number> {
  const legacyTime = await readingsHasLegacyTimeColumn();
  const cols = READING_FIELDS.map((f) => `"${f}"`).join(", ");
  const recordDef = READING_FIELDS.map((f) => `"${f}" numeric`).join(", ");
  const selectCols = READING_FIELDS.map((f) => `r."${f}"`).join(", ");

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`readings:${meterId}`}))`);
    const res = await tx.execute(sql`
      INSERT INTO readings (meter_id, measured_at, ${sql.raw(legacyTime ? `"time", ` : "")}${sql.raw(cols)})
      SELECT DISTINCT ON (r.measured_at)
             ${meterId}::uuid, r.measured_at, ${sql.raw(legacyTime ? "r.measured_at, " : "")}${sql.raw(selectCols)}
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
           AS r(measured_at timestamptz, ${sql.raw(recordDef)})
      WHERE NOT EXISTS (
        SELECT 1 FROM readings x WHERE x.meter_id = ${meterId}::uuid AND x.measured_at = r.measured_at
      )
      ORDER BY r.measured_at
    `);
    return res.rowCount ?? 0;
  });
}

/* ───────────────────────────── Pi-facing routes ───────────────────────────── */

const registerBody = z.object({
  hardwareId: z.string().regex(HARDWARE_ID_RE),
  publicKey: z.string().min(1).max(1000),
  meterSerial: z.string().trim().min(1).max(120).optional(),
  meterModel: z.string().trim().min(1).max(60).optional(),
  firmwareVersion: z.string().trim().min(1).max(60).optional(),
});

type GatewayRow = typeof gateways.$inferSelect;

/** What GET /device/status (and a repeat register) tells the Pi to do. */
async function statusPayload(gw: GatewayRow) {
  if (gw.status === "revoked") return { status: "revoked" as const };
  if (gw.status === "active" && gw.meterId && gw.siteId) {
    const site = await db.query.sites.findFirst({ where: eq(sites.id, gw.siteId) });
    return {
      status: "active" as const,
      meterId: gw.meterId,
      config: {
        sampleIntervalSeconds: 60,
        uploadIntervalMinutes: METER_REPORT_INTERVAL_MINUTES,
        demandIntervalMinutes: site?.demandIntervalMinutes ?? 30,
        maxReadingsPerBatch: MAX_READINGS_PER_BATCH,
      },
    };
  }
  return { status: "pending" as const, retryAfterSeconds: PENDING_RETRY_SECONDS };
}

async function findGateway(hardwareId: string): Promise<GatewayRow | undefined> {
  return db.query.gateways.findFirst({ where: eq(gateways.hardwareId, hardwareId) });
}

export function createGatewayRouter() {
  const router = new Hono();

  // Nothing here may be cached by Cloudflare or any other proxy.
  router.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });

  // Every boot. Read-only apart from last-seen bookkeeping.
  router.get("/status", async (c) => {
    const hardwareId = c.req.header("x-gateway-id");
    if (!hardwareId || !HARDWARE_ID_RE.test(hardwareId)) {
      return c.json({ error: "Missing or malformed X-Gateway-Id" }, 400);
    }
    let gw = await findGateway(hardwareId);
    if (!gw) {
      // We can't verify a signature without a key on file. Saying "unknown" leaks only
      // whether this id has registered, which the Pi needs to know.
      return c.json({ status: "unknown" }, 404);
    }
    const key = parseGatewayPublicKey(gw.publicKey);
    if (!key) return c.json({ error: "Stored key is invalid — ask Sparks to reset this gateway" }, 500);
    const sig = checkSignature(c, key, "", Math.floor(Date.now() / 1000));
    if (!sig.ok) return c.json({ error: sig.error, serverTime: sig.serverTime }, sig.status);

    const now = new Date();
    // An active gateway whose meter was deleted has nowhere to write — put it back in
    // the waiting room so an operator sees it and re-assigns it.
    const orphaned = gw.status === "active" && !gw.meterId;
    [gw] = await db
      .update(gateways)
      .set({
        lastSeenAt: now,
        lastIp: clientIp(c),
        updatedAt: now,
        ...(orphaned ? { status: "pending" as const, siteId: null, acceptedAt: null } : {}),
      })
      .where(eq(gateways.id, gw.id))
      .returning();

    return c.json(await statusPayload(gw));
  });

  // Once in a Pi's life: first boot after assembly, when status said "unknown".
  router.post("/register", async (c) => {
    const raw = await readBody(c);
    if (raw === null) return c.json({ error: "Body too large" }, 413);
    let body: z.infer<typeof registerBody>;
    try {
      body = registerBody.parse(JSON.parse(raw));
    } catch {
      return c.json({ error: "Invalid body: { hardwareId, publicKey, meterSerial?, meterModel?, firmwareVersion? }" }, 400);
    }
    if (c.req.header("x-gateway-id") !== body.hardwareId) {
      return c.json({ error: "X-Gateway-Id must equal body.hardwareId" }, 400);
    }
    const key = parseGatewayPublicKey(body.publicKey);
    if (!key) return c.json({ error: "publicKey must be an Ed25519 public key in PEM (SPKI) form" }, 400);
    // Proves the caller holds the private half of the key it is registering.
    const sig = checkSignature(c, key, raw, Math.floor(Date.now() / 1000));
    if (!sig.ok) return c.json({ error: sig.error, serverTime: sig.serverTime }, sig.status);

    const pem = normalisePem(key);
    const existing = await findGateway(body.hardwareId);
    if (existing) {
      // A retried register (e.g. the response was lost) is fine. A DIFFERENT key for a
      // known hardware id is either a reflashed Pi or an impersonation attempt — either
      // way an operator must delete the old record before it can re-register.
      if (existing.publicKey.trim() !== pem) {
        return c.json(
          { error: "This hardware id is already registered with a different key. Ask Sparks to reset it." },
          409,
        );
      }
      return c.json(await statusPayload(existing));
    }

    if (!registrationAllowed(clientIp(c), Date.now())) {
      return c.json({ error: "Too many registrations from this address — try again later" }, 429);
    }
    const [{ pending }] = (
      await db.execute(sql`SELECT count(*)::int AS pending FROM gateways WHERE status = 'pending'`)
    ).rows as { pending: number }[];
    if (pending >= MAX_PENDING_GATEWAYS) {
      return c.json({ error: "Waiting room is full — try again later", retryAfterSeconds: 3600 }, 503);
    }

    const now = new Date();
    const inserted = await db
      .insert(gateways)
      .values({
        hardwareId: body.hardwareId,
        publicKey: pem,
        status: "pending",
        reportedMeterSerial: body.meterSerial ?? null,
        reportedMeterModel: body.meterModel ?? null,
        firmwareVersion: body.firmwareVersion ?? null,
        lastSeenAt: now,
        lastIp: clientIp(c),
      })
      .onConflictDoNothing({ target: gateways.hardwareId })
      .returning();
    if (inserted.length === 0) {
      // Lost a race with a concurrent register for the same id — re-check its key.
      const winner = await findGateway(body.hardwareId);
      if (!winner || winner.publicKey.trim() !== pem) {
        return c.json({ error: "This hardware id is already registered with a different key." }, 409);
      }
      return c.json(await statusPayload(winner));
    }
    return c.json(await statusPayload(inserted[0]), 201);
  });

  // Normal operation: an active gateway uploads its buffered samples.
  router.post("/readings", async (c) => {
    const hardwareId = c.req.header("x-gateway-id");
    if (!hardwareId || !HARDWARE_ID_RE.test(hardwareId)) {
      return c.json({ error: "Missing or malformed X-Gateway-Id" }, 400);
    }
    const raw = await readBody(c);
    if (raw === null) return c.json({ error: "Body too large" }, 413);

    const gw = await findGateway(hardwareId);
    if (!gw) return c.json({ status: "unknown" }, 404);
    const key = parseGatewayPublicKey(gw.publicKey);
    if (!key) return c.json({ error: "Stored key is invalid — ask Sparks to reset this gateway" }, 500);
    const nowMs = Date.now();
    const sig = checkSignature(c, key, raw, Math.floor(nowMs / 1000));
    if (!sig.ok) return c.json({ error: sig.error, serverTime: sig.serverTime }, sig.status);

    if (gw.status !== "active" || !gw.meterId) {
      // Not an error the Pi should retry blindly: it should keep the batch buffered and
      // go back to checking its status.
      return c.json({ error: "Gateway is not active", status: gw.status }, 403);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return c.json({ error: "Body is not valid JSON" }, 400);
    }
    const batch = parseReadingsBatch(parsedJson, nowMs);
    if (!batch.ok) return c.json({ error: batch.error }, 400);

    const accepted = await insertReadings(gw.meterId, batch.rows);
    await db
      .update(gateways)
      .set({ lastSeenAt: new Date(), lastIp: clientIp(c), updatedAt: new Date() })
      .where(eq(gateways.id, gw.id));

    return c.json({
      accepted,
      duplicates: batch.rows.length - accepted,
      ignoredFields: batch.ignoredFields,
    });
  });

  return router;
}

/* ───────────────────────────── Operator (/admin) ───────────────────────────── */

async function audit(actorId: string, gatewayId: string, action: string, diff: Record<string, unknown>) {
  await db.insert(auditLog).values({
    entityType: "gateway",
    entityId: gatewayId,
    action,
    actorType: "user",
    actorId,
    diff,
  });
}

/** Operator-only: every gateway, waiting room first. */
export async function adminListGateways(ctx: AuthContext) {
  await requirePlatformOperator(ctx.userId);
  const rows = await db
    .select({
      id: gateways.id,
      hardwareId: gateways.hardwareId,
      status: gateways.status,
      reportedMeterSerial: gateways.reportedMeterSerial,
      reportedMeterModel: gateways.reportedMeterModel,
      firmwareVersion: gateways.firmwareVersion,
      siteId: gateways.siteId,
      siteName: sites.name,
      organizationName: organization.name,
      meterId: gateways.meterId,
      meterSerial: meters.serialNumber,
      acceptedAt: gateways.acceptedAt,
      revokedAt: gateways.revokedAt,
      lastSeenAt: gateways.lastSeenAt,
      lastIp: gateways.lastIp,
      createdAt: gateways.createdAt,
    })
    .from(gateways)
    .leftJoin(sites, eq(sites.id, gateways.siteId))
    .leftJoin(organization, eq(organization.id, sites.organizationId))
    .leftJoin(meters, eq(meters.id, gateways.meterId))
    .orderBy(
      sql`CASE ${gateways.status} WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END`,
      desc(gateways.createdAt),
    );
  return { gateways: rows };
}

/**
 * Operator-only: accept a waiting (or previously revoked) gateway onto a site. Either
 * links it to a meter already on that site, or creates the meter — using the serial the
 * Pi read off the meter unless the operator overrides it. On its next status check the
 * Pi gets `active` and starts uploading.
 */
export async function adminAcceptGateway(ctx: AuthContext, input: unknown) {
  const parsed = adminAcceptGatewayInput.parse(input);
  await requirePlatformOperator(ctx.userId);

  const result = await db.transaction(async (tx) => {
    const [gw] = await tx
      .select()
      .from(gateways)
      .where(eq(gateways.id, parsed.gatewayId))
      .for("update");
    if (!gw) throw new PreconditionError("Gateway not found");
    if (gw.status === "active") {
      throw new PreconditionError("This gateway is already active. Revoke it first to move it to another site.");
    }

    const site = await tx.query.sites.findFirst({ where: eq(sites.id, parsed.siteId) });
    if (!site) throw new PreconditionError("Site not found");

    let meterId: string;
    if (parsed.meterId) {
      const meter = await tx.query.meters.findFirst({ where: eq(meters.id, parsed.meterId) });
      if (!meter || meter.siteId !== site.id) {
        throw new PreconditionError("That meter doesn't belong to the chosen site");
      }
      // One uploader per meter — two Pis on one meter would double every reading.
      const other = await tx.query.gateways.findFirst({
        where: and(eq(gateways.meterId, meter.id), eq(gateways.status, "active"), ne(gateways.id, gw.id)),
      });
      if (other) {
        throw new PreconditionError(
          `Meter ${meter.serialNumber} already has an active gateway (${other.hardwareId}). Revoke that one first.`,
        );
      }
      meterId = meter.id;
    } else {
      const serial = parsed.meterSerial ?? gw.reportedMeterSerial;
      if (!serial) {
        throw new PreconditionError("The Pi didn't report a meter serial — enter one to create the meter.");
      }
      const [meter] = await tx
        .insert(meters)
        .values({
          siteId: site.id,
          serialNumber: serial,
          model: parsed.meterModel ?? gw.reportedMeterModel ?? "SDM630MCT",
          installedAt: new Date(),
        })
        .returning({ id: meters.id });
      meterId = meter.id;
    }

    const now = new Date();
    const [updated] = await tx
      .update(gateways)
      .set({
        status: "active",
        siteId: site.id,
        meterId,
        acceptedAt: now,
        acceptedByUserId: ctx.userId,
        revokedAt: null,
        updatedAt: now,
      })
      .where(eq(gateways.id, gw.id))
      .returning();
    return updated;
  });

  await audit(ctx.userId, result.id, "accept", { siteId: result.siteId, meterId: result.meterId });
  return { gatewayId: result.id, siteId: result.siteId, meterId: result.meterId };
}

/** Operator-only: stop a gateway uploading. Its site/meter link is kept for history. */
export async function adminRevokeGateway(ctx: AuthContext, input: unknown) {
  const parsed = adminRevokeGatewayInput.parse(input);
  await requirePlatformOperator(ctx.userId);
  const now = new Date();
  const [updated] = await db
    .update(gateways)
    .set({ status: "revoked", revokedAt: now, updatedAt: now })
    .where(eq(gateways.id, parsed.gatewayId))
    .returning({ id: gateways.id });
  if (!updated) throw new PreconditionError("Gateway not found");
  await audit(ctx.userId, updated.id, "revoke", {});
  return { revoked: updated.id };
}

/**
 * Operator-only: forget a gateway entirely. Its readings stay (they belong to the meter).
 * Use when a Pi was reflashed with a new key, or to clear a junk registration — the Pi
 * will show up in the waiting room again on its next boot.
 */
export async function adminDeleteGateway(ctx: AuthContext, input: unknown) {
  const parsed = adminDeleteGatewayInput.parse(input);
  await requirePlatformOperator(ctx.userId);
  const [deleted] = await db
    .delete(gateways)
    .where(eq(gateways.id, parsed.gatewayId))
    .returning({ id: gateways.id, hardwareId: gateways.hardwareId });
  if (!deleted) throw new PreconditionError("Gateway not found");
  await audit(ctx.userId, deleted.id, "delete", { hardwareId: deleted.hardwareId });
  return { deleted: deleted.id };
}
