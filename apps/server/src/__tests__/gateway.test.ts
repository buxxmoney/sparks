import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { auditLog, gateways, getDb, meters, organization, sites, user } from "@sparks/db";
import { eq, sql } from "drizzle-orm";
import {
  adminAcceptGateway,
  adminDeleteGateway,
  adminListGateways,
  adminRevokeGateway,
  canonicalString,
  parseReadingsBatch,
  resetGatewayRateLimits,
} from "../gateway";
import { app } from "../index";
import { ForbiddenError, type AuthContext } from "../middleware";

const db = getDb();

function must<T>(v: T | null | undefined): T {
  if (v == null) throw new Error("expected a value");
  return v;
}

/* ── A tiny reference client: exactly what the Pi has to do. ── */
type Pi = { hardwareId: string; privateKey: KeyObject; publicKeyPem: string };

function makePi(hardwareId: string): Pi {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    hardwareId,
    privateKey,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function signedRequest(
  pi: Pi,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  opts: { timestamp?: number; signBody?: string; key?: KeyObject } = {},
) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const msg = canonicalString(method, path, ts, opts.signBody ?? raw);
  const signature = sign(null, Buffer.from(msg, "utf8"), opts.key ?? pi.privateKey).toString("base64");
  return app.request(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Gateway-Id": pi.hardwareId,
      "X-Gateway-Timestamp": ts,
      "X-Gateway-Signature": signature,
    },
    body: method === "GET" ? undefined : raw,
  });
}

const register = (pi: Pi, extra: Record<string, unknown> = {}) =>
  signedRequest(pi, "POST", "/device/register", {
    hardwareId: pi.hardwareId,
    publicKey: pi.publicKeyPem,
    meterSerial: "SDM-1234",
    meterModel: "SDM630MCT",
    firmwareVersion: "1.0.0",
    ...extra,
  });

const status = (pi: Pi, opts?: Parameters<typeof signedRequest>[4]) =>
  signedRequest(pi, "GET", "/device/status", undefined, opts);

function sample(iso: string, kwh: number) {
  return { measured_at: iso, energy_import_kwh: kwh, power_total: 12000, va_total: 13000, frequency: 50.01 };
}

describe("Gateway waiting room", () => {
  const orgId = "gw-org";
  const operatorCtx: AuthContext = { userId: "gw-operator", sessionId: "s", organizationId: orgId };
  const customerCtx: AuthContext = { userId: "gw-customer", sessionId: "s2", organizationId: orgId };
  let siteId: string;

  beforeEach(async () => {
    resetGatewayRateLimits();
    await db.insert(user).values([
      { id: "gw-operator", email: "gw-op@example.com", isPlatformOperator: true },
      { id: "gw-customer", email: "gw-cust@example.com", isPlatformOperator: false },
    ]);
    await db.insert(organization).values({ id: orgId, name: "GW Org", slug: `gw-${Date.now()}`, createdAt: new Date() });
    const [site] = await db
      .insert(sites)
      .values({ organizationId: orgId, name: "GW Site", timezone: "Africa/Johannesburg", demandIntervalMinutes: 30, status: "active" })
      .returning();
    siteId = site.id;
  });

  afterEach(async () => {
    await db.delete(gateways).where(sql`true`);
    await db.delete(auditLog).where(eq(auditLog.entityType, "gateway"));
    await db.execute(sql`DELETE FROM readings WHERE meter_id IN (SELECT id FROM meters WHERE site_id = ${siteId})`);
    await db.delete(meters).where(eq(meters.siteId, siteId));
    await db.delete(sites).where(eq(sites.id, siteId));
    await db.delete(organization).where(eq(organization.id, orgId));
    await db.delete(user).where(sql`${user.id} in ('gw-operator', 'gw-customer')`);
  });

  it("walks a Pi from first boot to uploading readings", async () => {
    const pi = makePi("10000000abcdef01");

    // First boot after assembly: the server has never seen it.
    let res = await status(pi);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ status: "unknown" });
    expect(res.headers.get("cache-control")).toBe("no-store");

    // → register once → waiting room.
    res = await register(pi);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ status: "pending", retryAfterSeconds: 60 });

    // Later boots while waiting.
    res = await status(pi);
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("pending");

    // Can't upload before an operator accepts it.
    res = await signedRequest(pi, "POST", "/device/readings", { readings: [sample(new Date().toISOString(), 1)] });
    expect(res.status).toBe(403);

    // Operator sees it in the waiting room with what it reported, and accepts it.
    const { gateways: list } = await adminListGateways(operatorCtx);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ hardwareId: pi.hardwareId, status: "pending", reportedMeterSerial: "SDM-1234" });
    const accepted = await adminAcceptGateway(operatorCtx, { gatewayId: list[0].id, siteId });
    const meter = await db.query.meters.findFirst({ where: eq(meters.id, must(accepted.meterId)) });
    expect(meter).toMatchObject({ siteId, serialNumber: "SDM-1234", model: "SDM630MCT" });

    // Next boot: active, with its meter + config → normal operation.
    res = await status(pi);
    const active = await res.json();
    expect(active).toMatchObject({
      status: "active",
      meterId: accepted.meterId,
      config: { sampleIntervalSeconds: 60, demandIntervalMinutes: 30 },
    });

    // Upload a batch, then re-send an overlapping backlog (what happens after an outage).
    const t0 = Date.now() - 10 * 60_000;
    const iso = (m: number) => new Date(t0 + m * 60_000).toISOString();
    res = await signedRequest(pi, "POST", "/device/readings", {
      readings: [sample(iso(0), 100), sample(iso(1), 100.2), { ...sample(iso(2), 100.4), cpu_temp: 51 }],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 3, duplicates: 0, ignoredFields: ["cpu_temp"] });

    res = await signedRequest(pi, "POST", "/device/readings", {
      readings: [sample(iso(1), 100.2), sample(iso(2), 100.4), sample(iso(3), 100.6), sample(iso(3), 100.6)],
    });
    expect(await res.json()).toEqual({ accepted: 1, duplicates: 3, ignoredFields: [] });

    const rows = (
      await db.execute(
        sql`SELECT energy_import_kwh::float8 AS kwh, frequency::float8 AS hz FROM readings WHERE meter_id = ${accepted.meterId} ORDER BY measured_at`,
      )
    ).rows as { kwh: number; hz: number }[];
    expect(rows.map((r) => r.kwh)).toEqual([100, 100.2, 100.4, 100.6]);
    expect(rows[0].hz).toBeCloseTo(50.01);

    // Revoked → stops.
    await adminRevokeGateway(operatorCtx, { gatewayId: list[0].id });
    expect((await (await status(pi)).json()).status).toBe("revoked");
    res = await signedRequest(pi, "POST", "/device/readings", { readings: [sample(iso(4), 101)] });
    expect(res.status).toBe(403);

    // Deleted → the Pi is a stranger again and will re-register on its next boot.
    await adminDeleteGateway(operatorCtx, { gatewayId: list[0].id });
    expect((await status(pi)).status).toBe(404);
  });

  it("refuses impersonation, tampering and clock skew", async () => {
    const pi = makePi("10000000abcdef02");
    await register(pi);

    // Same hardware id, different key: can't take over a registered Pi.
    const impostor = { ...makePi(pi.hardwareId) };
    let res = await register(impostor);
    expect(res.status).toBe(409);
    res = await status(impostor);
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("bad_signature");

    // A retried register with the SAME key is harmless.
    expect((await register(pi)).status).toBe(200);

    // Clock off by an hour: refused, and told the server time.
    res = await status(pi, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe("clock_skew");
    expect(typeof body.serverTime).toBe("number");

    // Accept, then try to upload a body that differs from what was signed.
    const [{ id }] = (await adminListGateways(operatorCtx)).gateways;
    await adminAcceptGateway(operatorCtx, { gatewayId: id, siteId });
    res = await signedRequest(
      pi,
      "POST",
      "/device/readings",
      { readings: [sample(new Date().toISOString(), 999)] },
      { signBody: JSON.stringify({ readings: [sample(new Date().toISOString(), 1)] }) },
    );
    expect(res.status).toBe(401);
  });

  it("rejects malformed registrations", async () => {
    const pi = makePi("10000000abcdef03");
    // Header and body disagree.
    let res = await signedRequest(pi, "POST", "/device/register", {
      hardwareId: "someone-else",
      publicKey: pi.publicKeyPem,
    });
    expect(res.status).toBe(400);
    // Not an Ed25519 key.
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    res = await register(pi, { publicKey: rsa.publicKey.export({ type: "spki", format: "pem" }).toString() });
    expect(res.status).toBe(400);
    // Signed by a key other than the one being registered.
    res = await signedRequest(
      pi,
      "POST",
      "/device/register",
      { hardwareId: pi.hardwareId, publicKey: pi.publicKeyPem },
      { key: makePi("x-other").privateKey },
    );
    expect(res.status).toBe(401);
    expect((await adminListGateways(operatorCtx)).gateways).toHaveLength(0);
  });

  it("only lets operators run the waiting room", async () => {
    await expect(adminListGateways(customerCtx)).rejects.toBeInstanceOf(ForbiddenError);
    const pi = makePi("10000000abcdef04");
    await register(pi);
    const [{ id }] = (await adminListGateways(operatorCtx)).gateways;
    await expect(adminAcceptGateway(customerCtx, { gatewayId: id, siteId })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("keeps one active gateway per meter and re-queues a Pi whose meter was deleted", async () => {
    const a = makePi("10000000abcdef05");
    const b = makePi("10000000abcdef06");
    await register(a);
    await register(b, { meterSerial: undefined });
    const list = (await adminListGateways(operatorCtx)).gateways;
    const gwA = must(list.find((g) => g.hardwareId === a.hardwareId));
    const gwB = must(list.find((g) => g.hardwareId === b.hardwareId));

    const { meterId } = await adminAcceptGateway(operatorCtx, { gatewayId: gwA.id, siteId });
    await expect(adminAcceptGateway(operatorCtx, { gatewayId: gwB.id, siteId, meterId: must(meterId) })).rejects.toThrow(
      /already has an active gateway/,
    );
    // B reported no meter serial, so creating a meter needs one from the operator.
    await expect(adminAcceptGateway(operatorCtx, { gatewayId: gwB.id, siteId })).rejects.toThrow(/meter serial/);
    await adminAcceptGateway(operatorCtx, { gatewayId: gwB.id, siteId, meterSerial: "SDM-9999" });

    // Deleting A's meter sends A back to the waiting room on its next check-in.
    await db.delete(meters).where(eq(meters.id, must(meterId)));
    expect((await (await status(a)).json()).status).toBe("pending");
    const after = must((await adminListGateways(operatorCtx)).gateways.find((g) => g.hardwareId === a.hardwareId));
    expect(after).toMatchObject({ status: "pending", siteId: null });
  });
});

describe("parseReadingsBatch", () => {
  const now = Date.parse("2026-12-19T10:00:00Z");

  it("accepts the Pi's raw register dict and reports unknown keys", () => {
    const r = parseReadingsBatch(
      { readings: [{ measured_at: "2026-12-19T09:59:00.123456+00:00", energy_import_kwh: 5, pf_total: null, extra: 1 }] },
      now,
    );
    expect(r).toEqual({
      ok: true,
      rows: [{ measured_at: "2026-12-19T09:59:00.123456+00:00", energy_import_kwh: 5 }],
      ignoredFields: ["extra"],
    });
  });

  it("rejects timestamps without a timezone, from an unsynced clock, or in the future", () => {
    for (const measured_at of ["2026-12-19T09:59:00", "1970-01-01T00:00:10Z", "2026-12-19T11:00:00Z"]) {
      expect(parseReadingsBatch({ readings: [{ measured_at }] }, now).ok).toBe(false);
    }
  });

  it("rejects non-numeric values and oversized batches", () => {
    expect(parseReadingsBatch({ readings: [{ measured_at: "2026-12-19T09:59:00Z", power_total: "12" }] }, now).ok).toBe(false);
    const big = Array.from({ length: 2001 }, () => ({ measured_at: "2026-12-19T09:59:00Z" }));
    expect(parseReadingsBatch({ readings: big }, now).ok).toBe(false);
    expect(parseReadingsBatch({ readings: [] }, now).ok).toBe(false);
  });
});
