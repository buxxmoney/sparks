# Gateway enrollment — the Pi ↔ server contract

**Goal:** an installer wires the meter, plugs the Pi in, and walks away. Nobody types
anything on the Pi. The Pi registers itself, waits in the operator's **waiting room**
(`/admin` → *Gateway waiting room*), and starts uploading as soon as an operator accepts it
onto a site.

Server code: `apps/server/src/gateway.ts` · tests: `apps/server/src/__tests__/gateway.test.ts`
(the test file contains a working reference client in TypeScript).

---

## 1. Lifecycle

```
                       every boot
                           │
                 GET /device/status
                           │
     ┌──────────────┬──────┴───────┬───────────────┐
  404 unknown     pending        active          revoked
     │              │              │               │
 POST /device/   keep sampling   normal          stop uploading,
 register        into SQLite,    operation:      keep sampling,
 (once in the    ask status      upload every    ask status again
 Pi's life)      again in        upload cycle    occasionally
     │           retryAfter s    (POST /device/
     └─► pending                  readings)
```

- **unknown** only happens on the first boot after assembly (or after an operator clicks
  *Forget* on the Pi, e.g. after reflashing it).
- **pending → active** happens when an operator clicks *Accept* and picks the customer,
  site and meter. Nothing changes on the Pi; it just sees `active` on its next check.
- The Pi should **also** re-check status every ~15 minutes while running, not only at
  boot, so a revoke or re-assignment takes effect without a reboot.

## 2. Identity (do this once, on first boot)

| What | Where it comes from |
|---|---|
| `hardwareId` | The Pi's CPU serial: the `Serial` line of `/proc/cpuinfo` (e.g. `10000000abcdef01`). 4–64 chars of `A-Z a-z 0-9 . _ : -`. |
| Ed25519 keypair | Generate on first boot if `/var/lib/sparks/gateway_key.pem` doesn't exist. Save the private key there with mode `600`. **It never leaves the Pi.** If it's lost, an operator must *Forget* the Pi so it can register a new key. |

## 3. Signing every request

Every request carries three headers:

```
X-Gateway-Id:        <hardwareId>
X-Gateway-Timestamp: <unix seconds, integer>
X-Gateway-Signature: <base64 Ed25519 signature>
```

The signature is over this exact UTF-8 string (lines joined by `\n`, no trailing newline):

```
SPARKS-GW-V1
<METHOD>              e.g. GET or POST
<PATH>                e.g. /device/status   (path only — no host, no query)
<TIMESTAMP>           same value as the header
<SHA256 hex of the raw request body>      (empty body → e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855)
```

**Send exactly the bytes you hashed.** Serialize the JSON once, sign those bytes, and send
those bytes as the body. Don't let the HTTP library re-serialize it.

**Clock:** the server refuses timestamps more than 5 minutes off its own clock. A Pi has no
battery clock, so **wait for NTP sync before the first call** (`timedatectl show -p
NTPSynchronized --value` returns `yes`). If you still get `401 {"error":"clock_skew",
"serverTime": …}`, the clock is wrong: log it and retry after NTP settles. Don't trust
readings timestamped before sync either.

## 4. Endpoints

Base URL: `https://api.sparksmetering.com`. All responses are JSON and `Cache-Control: no-store`.

### `GET /device/status`, every boot plus every ~15 min

No body. Responses:

| HTTP | Body | Pi does |
|---|---|---|
| 404 | `{"status":"unknown"}` | `POST /device/register` |
| 200 | `{"status":"pending","retryAfterSeconds":60}` | keep sampling; ask again after `retryAfterSeconds` |
| 200 | `{"status":"active","meterId":"<uuid>","config":{"sampleIntervalSeconds":60,"uploadIntervalMinutes":30,"demandIntervalMinutes":30,"maxReadingsPerBatch":2000}}` | normal operation; apply `config` |
| 200 | `{"status":"revoked"}` | stop uploading (keep the buffer), ask again later |
| 401 | `{"error":"bad_signature"}` / `{"error":"clock_skew","serverTime":…}` | see §3 |

### `POST /device/register`, once

```json
{
  "hardwareId": "10000000abcdef01",
  "publicKey": "-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----\n",
  "meterSerial": "123456789",
  "meterModel": "SDM630MCT",
  "firmwareVersion": "1.4.0"
}
```

- Signed with the **new private key**. That proves the Pi holds the key it's registering.
- `X-Gateway-Id` must equal `hardwareId`.
- `meterSerial`: read it from the SDM630 over Modbus if you can. It's shown to the
  operator so they can match the Pi to the install, and it's used as the new meter's
  serial on accept. Optional, but it saves the operator a step.
- `201` → `{"status":"pending",…}`. A retry with the same key → `200` with the current
  status (safe to repeat). A **different** key for a known `hardwareId` → `409`: an
  operator must *Forget* the old record first.
- `429` / `503`: too many registrations; wait and retry.

### `POST /device/readings`, normal operation

```json
{
  "readings": [
    {
      "measured_at": "2026-12-19T10:00:00.123456+00:00",
      "energy_import_kwh": 1234.56, "energy_export_kwh": 0, "energy_total_kwh": 1234.56,
      "energy_import_kvarh": 210.1, "energy_export_kvarh": 0, "energy_total_kvarh": 210.1,
      "energy_kvah": 1300.2,
      "power_l1": 4000, "power_l2": 4100, "power_l3": 3900, "power_total": 12000,
      "va_l1": 4300, "va_l2": 4400, "va_l3": 4200, "va_total": 12900,
      "var_l1": 900, "var_l2": 950, "var_l3": 880, "var_total": 2730,
      "pf_l1": 0.93, "pf_l2": 0.93, "pf_l3": 0.93, "pf_total": 0.93,
      "frequency": 50.01
    }
  ]
}
```

- **Same keys as the columns the Pi writes to `readings` today.** Power in **W**, VA in
  **VA**, energies are the meter's **cumulative** registers. Any field may be omitted or
  `null`. Unknown keys are ignored and listed back in `ignoredFields`, so check that list
  while testing to catch typos.
- `measured_at` **must include a timezone** (`Z` or `+00:00`).
- At most `maxReadingsPerBatch` (2000) per request. Flush a large backlog in chunks,
  oldest first.
- `200` → `{"accepted":N,"duplicates":M,"ignoredFields":[]}`. **Re-sending is safe**: rows
  the server already holds for that `measured_at` are skipped. So after an outage, just
  resend everything not yet confirmed.
- **Delete local rows only after a 200.** On network errors or 5xx, keep them and retry
  with backoff.
- `403 {"error":"Gateway is not active","status":…}` → stop uploading, keep the buffer,
  go back to checking status.
- `400` → a malformed batch. Log the `error` and don't retry the same batch forever.

## 5. Reference client (Python)

Uses `cryptography` and `requests`. This is a sketch of the boot flow, not production code:
wire it into the existing sampler/SQLite buffer.

```python
import base64, hashlib, json, os, time
import requests
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

API = "https://api.sparksmetering.com"
KEY_PATH = "/var/lib/sparks/gateway_key.pem"

def hardware_id() -> str:
    with open("/proc/cpuinfo") as f:
        for line in f:
            if line.startswith("Serial"):
                return line.split(":")[1].strip()
    raise RuntimeError("no CPU serial")

def load_or_create_key() -> Ed25519PrivateKey:
    if os.path.exists(KEY_PATH):
        with open(KEY_PATH, "rb") as f:
            return serialization.load_pem_private_key(f.read(), password=None)
    key = Ed25519PrivateKey.generate()
    os.makedirs(os.path.dirname(KEY_PATH), exist_ok=True)
    fd = os.open(KEY_PATH, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(key.private_bytes(serialization.Encoding.PEM,
                                  serialization.PrivateFormat.PKCS8,
                                  serialization.NoEncryption()))
    return key

def public_pem(key: Ed25519PrivateKey) -> str:
    return key.public_key().public_bytes(serialization.Encoding.PEM,
                                         serialization.PublicFormat.SubjectPublicKeyInfo).decode()

def signed(key, hw, method: str, path: str, body: dict | None = None):
    raw = b"" if body is None else json.dumps(body, separators=(",", ":")).encode()
    ts = str(int(time.time()))
    msg = "\n".join(["SPARKS-GW-V1", method, path, ts, hashlib.sha256(raw).hexdigest()])
    sig = base64.b64encode(key.sign(msg.encode())).decode()
    headers = {"X-Gateway-Id": hw, "X-Gateway-Timestamp": ts,
               "X-Gateway-Signature": sig, "Content-Type": "application/json"}
    # data=raw: send exactly the bytes that were hashed
    return requests.request(method, API + path, data=raw or None, headers=headers, timeout=30)

def check_in(key, hw, meter_serial=None):
    r = signed(key, hw, "GET", "/device/status")
    if r.status_code == 404:  # first boot after assembly
        r = signed(key, hw, "POST", "/device/register", {
            "hardwareId": hw, "publicKey": public_pem(key),
            "meterSerial": meter_serial, "firmwareVersion": "1.4.0"})
    r.raise_for_status()
    return r.json()  # {"status": "pending"|"active"|"revoked", ...}

def upload(key, hw, rows: list[dict]) -> dict:
    r = signed(key, hw, "POST", "/device/readings", {"readings": rows})
    r.raise_for_status()  # only delete local rows after this succeeds
    return r.json()
```

## 6. Operator side

`/admin` → **Gateway waiting room**:
- **Waiting** Pis show their hardware id, the meter serial they read, their firmware,
  IP and when they last checked in.
- **Accept** → choose the customer → site → *Add as a new meter* (serial pre-filled from
  what the Pi read) or an existing meter (when replacing a Pi). One active Pi per meter.
- **Revoke** stops an active Pi uploading. **Forget** deletes the record (readings are
  kept); the Pi re-registers on its next boot. Use it after a reflash or for junk entries.

Every accept, revoke and forget is written to `audit_log` (`entity_type = 'gateway'`).

## 7. Rollout notes

- **Migration `0019_gateway_enrollment.sql` must be applied to prod out-of-band before
  deploying** (deploys don't run migrations). It only creates the `gateways` table and adds
  `readings` columns that already exist in prod (no-ops).
- Pis on the old direct-to-Postgres path keep working unchanged. Move each site over by
  flashing the new gateway build, accepting it in the waiting room, and then rotating or
  dropping the site's `meter_site_…` role once nothing writes with it.
- The API is now in the data path. If it's down, Pis keep buffering and catch up
  afterwards, but only if the gateway follows "delete local rows only after a 200".
