"use client";

import { useEffect, useState } from "react";
import { Router } from "lucide-react";
import { Stack } from "@astryxdesign/core/Stack";
import { Card } from "@astryxdesign/core/Card";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { Badge } from "@astryxdesign/core/Badge";
import { Table } from "@astryxdesign/core/Table";
import { Selector } from "@astryxdesign/core/Selector";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { useRPC } from "@/lib/useRPC";
import { client } from "@/lib/client";

const PRIMARY = "hsl(221 83% 53%)";
/** A pending Pi re-checks every ~60s; refresh the list on a similar beat. */
const REFRESH_MS = 30_000;

type Msg = { kind: "success" | "error"; text: string } | null;
type Gateway = Awaited<ReturnType<typeof client.admin.listGateways>>["gateways"][number];

const mono = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "0.85em" };

function ago(d: Date | string | null): string {
  if (!d) return "never";
  const s = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return new Date(d).toLocaleDateString();
}

function StatusBadge({ status }: { status: Gateway["status"] }) {
  if (status === "pending") return <Badge variant="warning" label="Waiting" />;
  if (status === "active") return <Badge variant="success" label="Active" />;
  return <Badge variant="neutral" label="Revoked" />;
}

const NEW_METER = "__new__";

/** Accept form for one waiting Pi: org → site → new or existing meter. */
function AcceptForm({
  gateway,
  onDone,
  onCancel,
}: {
  gateway: Gateway;
  onDone: (msg: string) => void;
  onCancel: () => void;
}) {
  const { data: orgData } = useRPC(() => client.admin.listOrganizations(), []);
  const [orgId, setOrgId] = useState("");
  const [siteId, setSiteId] = useState("");
  const [meterChoice, setMeterChoice] = useState(NEW_METER);
  const [serial, setSerial] = useState(gateway.reportedMeterSerial ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const { data: siteData } = useRPC(
    orgId ? () => client.admin.listOrgSites({ organizationId: orgId }) : null,
    [orgId],
  );
  const { data: hwData } = useRPC(
    siteId ? () => client.admin.listSiteHardware({ siteId }) : null,
    [siteId],
  );

  // A new customer invalidates the site; a new site invalidates the meter.
  const chooseOrg = (id: string) => {
    setOrgId(id);
    setSiteId("");
    setMeterChoice(NEW_METER);
  };
  const chooseSite = (id: string) => {
    setSiteId(id);
    setMeterChoice(NEW_METER);
  };

  const accept = async () => {
    if (!siteId) {
      setErr("Choose the site this Pi was installed at.");
      return;
    }
    if (meterChoice === NEW_METER && !serial.trim()) {
      setErr("Enter the meter serial (the Pi didn't report one).");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await client.admin.acceptGateway({
        gatewayId: gateway.id,
        siteId,
        ...(meterChoice === NEW_METER ? { meterSerial: serial.trim() } : { meterId: meterChoice }),
      });
      onDone(`${gateway.hardwareId} accepted — it goes live on its next check-in (within about a minute).`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to accept gateway.");
    } finally {
      setBusy(false);
    }
  };

  const existingMeters = hwData?.meters ?? [];

  return (
    <Stack gap={3} style={{ border: `1px solid ${PRIMARY}`, borderRadius: 10, padding: 12 }}>
      <Text weight="medium">
        Accept <span style={mono}>{gateway.hardwareId}</span>
      </Text>
      {err ? <Banner status="error" title={err} /> : null}
      <Stack direction="horizontal" gap={3} wrap="wrap" align="end">
        <Selector
          label="Customer"
          placeholder="Select a customer…"
          options={(orgData?.organizations ?? []).map((o) => ({ value: o.id, label: o.name }))}
          value={orgId}
          onChange={chooseOrg}
        />
        <Selector
          label="Site"
          placeholder={orgId ? "Select a site…" : "Choose a customer first"}
          options={(siteData?.sites ?? []).map((s) => ({ value: s.id, label: s.name }))}
          value={siteId}
          onChange={chooseSite}
        />
        {siteId ? (
          <Selector
            label="Meter"
            options={[
              { value: NEW_METER, label: "Add as a new meter" },
              ...existingMeters.map((m) => ({ value: m.id, label: `Existing: ${m.serialNumber}` })),
            ]}
            value={meterChoice}
            onChange={setMeterChoice}
          />
        ) : null}
        {siteId && meterChoice === NEW_METER ? (
          <TextInput label="Meter serial" value={serial} onChange={setSerial} isDisabled={busy} width={180} />
        ) : null}
      </Stack>
      <Text type="supporting">
        {gateway.reportedMeterSerial
          ? `The Pi read serial ${gateway.reportedMeterSerial} off the meter it's wired to — check it matches the install sheet.`
          : "The Pi didn't report a meter serial — take it from the install sheet."}{" "}
        Pick an existing meter only when replacing a Pi on a meter that's already set up.
      </Text>
      <Stack direction="horizontal" gap={2}>
        <Button label={busy ? "Accepting…" : "Accept"} variant="primary" size="sm" isLoading={busy} onClick={accept} />
        <Button label="Cancel" variant="ghost" size="sm" isDisabled={busy} onClick={onCancel} />
      </Stack>
    </Stack>
  );
}

/**
 * The gateway waiting room. A freshly installed Pi registers itself on first boot and
 * lands here as "Waiting"; accepting it onto a site is the only step needed to go live.
 */
export function GatewayWaitingRoom() {
  const { data, loading, error, refetch } = useRPC(() => client.admin.listGateways(), []);
  const [accepting, setAccepting] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  // Keep "last seen" fresh and pick up newly plugged-in Pis without a reload — but not
  // while an accept form is open, so the row being edited doesn't shift.
  useEffect(() => {
    if (accepting) return;
    const t = setInterval(refetch, REFRESH_MS);
    return () => clearInterval(t);
  }, [accepting, refetch]);

  const all = data?.gateways ?? [];
  const waiting = all.filter((g) => g.status === "pending");
  const others = all.filter((g) => g.status !== "pending");

  const act = async (g: Gateway, kind: "revoke" | "delete") => {
    const prompt =
      kind === "revoke"
        ? `Revoke ${g.hardwareId}? It stops uploading immediately. Its readings are kept.`
        : `Forget ${g.hardwareId}? It will reappear in the waiting room on its next boot. Its readings are kept.`;
    if (!window.confirm(prompt)) return;
    setBusyId(g.id);
    setMsg(null);
    try {
      if (kind === "revoke") await client.admin.revokeGateway({ gatewayId: g.id });
      else await client.admin.deleteGateway({ gatewayId: g.id });
      setMsg({ kind: "success", text: `${g.hardwareId} ${kind === "revoke" ? "revoked" : "removed"}.` });
      refetch();
    } catch (e) {
      setMsg({ kind: "error", text: e instanceof Error ? e.message : `Failed to ${kind} gateway.` });
    } finally {
      setBusyId(null);
    }
  };

  const rows = showAll ? [...waiting, ...others] : waiting;

  return (
    <Card padding={5}>
      <Stack gap={3}>
        <Stack direction="horizontal" gap={2} align="center">
          <span style={{ display: "inline-flex", color: PRIMARY }}>
            <Router size={16} />
          </span>
          <Text weight="semibold">Gateway waiting room</Text>
          {waiting.length > 0 ? <Badge variant="warning" label={`${waiting.length}`} /> : null}
        </Stack>
        <Text type="supporting">
          Newly installed Pis register themselves on their first boot and wait here. Accept one onto the site it
          was installed at and it starts uploading on its next check-in — nothing needs to be typed on the Pi.
        </Text>
        {msg ? <Banner status={msg.kind} title={msg.text} /> : null}
        {error ? <Banner status="error" title={error} /> : null}

        {accepting ? (
          (() => {
            const g = all.find((x) => x.id === accepting);
            return g ? (
              <AcceptForm
                gateway={g}
                onCancel={() => setAccepting(null)}
                onDone={(text) => {
                  setAccepting(null);
                  setMsg({ kind: "success", text });
                  refetch();
                }}
              />
            ) : null;
          })()
        ) : null}

        {loading && !data ? (
          <Stack gap={2}>
            <Skeleton height={40} />
            <Skeleton height={40} />
          </Stack>
        ) : rows.length === 0 ? (
          <Text type="supporting">No Pis waiting. A new one appears here within a minute of being powered on.</Text>
        ) : (
          <Table
            data={rows}
            columns={[
              {
                key: "pi",
                header: "Pi",
                renderCell: (g) => (
                  <Stack gap={0}>
                    <span style={mono}>{g.hardwareId}</span>
                    <Text type="supporting">
                      {g.firmwareVersion ? `fw ${g.firmwareVersion}` : "fw unknown"}
                      {g.lastIp ? ` · ${g.lastIp}` : ""}
                    </Text>
                  </Stack>
                ),
              },
              {
                key: "meter",
                header: "Meter",
                renderCell: (g) =>
                  g.meterSerial ? (
                    <Text>{g.meterSerial}</Text>
                  ) : (
                    <Text type="supporting">
                      {g.reportedMeterSerial ? `Reports ${g.reportedMeterSerial}` : "No serial reported"}
                    </Text>
                  ),
              },
              {
                key: "site",
                header: "Site",
                renderCell: (g) =>
                  g.siteName ? (
                    <Stack gap={0}>
                      <Text>{g.siteName}</Text>
                      <Text type="supporting">{g.organizationName ?? "—"}</Text>
                    </Stack>
                  ) : (
                    <Text type="supporting">Unassigned</Text>
                  ),
              },
              {
                key: "status",
                header: "Status",
                renderCell: (g) => (
                  <Stack gap={0}>
                    <StatusBadge status={g.status} />
                    <Text type="supporting">Seen {ago(g.lastSeenAt)}</Text>
                  </Stack>
                ),
              },
              {
                key: "actions",
                header: "",
                renderCell: (g) => (
                  <Stack direction="horizontal" gap={1} justify="end">
                    {g.status !== "active" ? (
                      <Button
                        label="Accept"
                        variant={g.status === "pending" ? "primary" : "secondary"}
                        size="sm"
                        isDisabled={busyId === g.id}
                        onClick={() => setAccepting(g.id)}
                      />
                    ) : (
                      <Button
                        label="Revoke"
                        variant="ghost"
                        size="sm"
                        isDisabled={busyId === g.id}
                        onClick={() => act(g, "revoke")}
                      />
                    )}
                    <Button
                      label="Forget"
                      variant="ghost"
                      size="sm"
                      isDisabled={busyId === g.id}
                      onClick={() => act(g, "delete")}
                    />
                  </Stack>
                ),
              },
            ]}
            density="compact"
            dividers="rows"
          />
        )}
        {others.length > 0 ? (
          <div>
            <Button
              label={showAll ? "Show waiting only" : `Show all gateways (${others.length} accepted or revoked)`}
              variant="ghost"
              size="sm"
              onClick={() => setShowAll((v) => !v)}
            />
          </div>
        ) : null}
      </Stack>
    </Card>
  );
}
