-- Gateway enrollment ("waiting room").
--
-- A Pi identifies itself by its hardware id (CPU serial) and proves it is that Pi with
-- an Ed25519 keypair it generates on its first boot — the private key never leaves the
-- Pi; we store only the public key. On every boot the Pi calls GET /device/status:
--   unknown  → it POSTs /device/register once and lands here as `pending`
--   pending  → waits for an operator to accept it in /admin
--   active   → assigned to a site + meter; uploads signed batches to POST /device/readings
--   revoked  → stops uploading
--
-- Additive + idempotent — safe to apply out-of-band to prod (deploys don't migrate).

DO $$ BEGIN
  CREATE TYPE "gateway_status" AS ENUM ('pending', 'active', 'revoked');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "gateways" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "hardware_id" text NOT NULL UNIQUE,
  "public_key" text NOT NULL,
  "status" "gateway_status" NOT NULL DEFAULT 'pending',
  -- What the Pi reported about itself at registration (informational; helps the
  -- operator match a waiting Pi to the install it came from).
  "reported_meter_serial" text,
  "reported_meter_model" text,
  "firmware_version" text,
  -- Set on accept. A gateway uploads readings for exactly one meter.
  "site_id" uuid REFERENCES "sites"("id") ON DELETE SET NULL,
  "meter_id" uuid REFERENCES "meters"("id") ON DELETE SET NULL,
  "accepted_at" timestamptz,
  "accepted_by_user_id" text,
  "revoked_at" timestamptz,
  "last_seen_at" timestamptz,
  "last_ip" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "gateways_status_idx" ON "gateways" ("status");
CREATE INDEX IF NOT EXISTS "gateways_meter_idx" ON "gateways" ("meter_id");

-- The Pi uploads the full raw register set. Prod `readings` already has every one of
-- these columns (no-ops there); this keeps local/test DBs a superset of prod.
ALTER TABLE "readings"
  ADD COLUMN IF NOT EXISTS "received_at" timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "energy_export_kwh" numeric,
  ADD COLUMN IF NOT EXISTS "energy_total_kwh" numeric,
  ADD COLUMN IF NOT EXISTS "energy_export_kvarh" numeric,
  ADD COLUMN IF NOT EXISTS "energy_total_kvarh" numeric,
  ADD COLUMN IF NOT EXISTS "power_l1" numeric,
  ADD COLUMN IF NOT EXISTS "power_l2" numeric,
  ADD COLUMN IF NOT EXISTS "power_l3" numeric,
  ADD COLUMN IF NOT EXISTS "va_l1" numeric,
  ADD COLUMN IF NOT EXISTS "va_l2" numeric,
  ADD COLUMN IF NOT EXISTS "va_l3" numeric,
  ADD COLUMN IF NOT EXISTS "var_l1" numeric,
  ADD COLUMN IF NOT EXISTS "var_l2" numeric,
  ADD COLUMN IF NOT EXISTS "var_l3" numeric,
  ADD COLUMN IF NOT EXISTS "var_total" numeric,
  ADD COLUMN IF NOT EXISTS "pf_l1" numeric,
  ADD COLUMN IF NOT EXISTS "pf_l2" numeric,
  ADD COLUMN IF NOT EXISTS "pf_l3" numeric,
  ADD COLUMN IF NOT EXISTS "frequency" numeric;
