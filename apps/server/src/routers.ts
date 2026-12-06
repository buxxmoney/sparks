import { randomUUID } from "node:crypto";
import { createHash, randomBytes } from "node:crypto";
import {
  alertDeliveries,
  alerts,
  billingCyclePolicies,
  billingPeriods,
  dataGaps,
  demandIntervals,
  devices,
  getDb,
  invoiceLineItems,
  landlordInvoices,
  member,
  meters,
  organization,
  reconciliations,
  siteAccess,
  siteInvitations,
  siteTariffAssignments,
  sites,
  tariffProfiles,
  tariffRates,
  user,
} from "@sparks/db";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  type RawReadingRow,
  type SiteIntervalRow,
  bucketIntervals,
  deriveMeterIntervals,
  type WindowEnergyRow,
  boundaryEnergyQuery,
  calendarWindows,
  siteIntervalsQuery,
  sitePeakDemandQuery,
  windowEnergyQuery,
  usageFromIntervalRows,
} from "./live-readings";
import { auth } from "./auth";
import {
  type BillingPeriodPolicy,
  materializePeriods,
  recentPeriods,
  resolveCurrentPeriod,
} from "./billing";
import { billReviewRequestEmail, sendEmail, siteInviteEmail } from "./email";
import {
  analyzeInvoiceTariffs,
  deriveLineCategory,
  parseInvoiceWithClaude,
  persistParsedInvoice,
  type TariffAnalysis,
} from "./invoices";
import type { AuthContext } from "./middleware";
import {
  ForbiddenError,
  invalidateMembershipCache,
  invalidateSiteAccessCache,
  invalidateSiteCache,
  PreconditionError,
  requireOrg,
  requireOrgOwner,
  requirePlatformOperator,
  requireSiteAccess,
  requireSiteAdmin,
  requireSiteEditor,
} from "./middleware";
import {
  buildComponentComparison,
  emptyBreakdown,
  generateReconciliation,
  priceSegments,
} from "./reconciliation";
import { meterStatusFromAge } from "./meter-cadence";
import {
  dispatchInvoiceParsed,
  dispatchOperatorBillSubmitted,
  dispatchReviewSubmitted,
} from "./notifications";
import { assertMeteredDataInPeriod } from "./report-guards";
import { renderBillingReportPdf } from "./billing-report";
import { TtlCache } from "./cache";
import { catalogueProfileRows, listCatalogue, loadSchedules } from "./tariff-catalogue";

// Hot dashboard reads are recomputed from raw `readings` on every ~30s poll, per
// viewer. Cache the RESULT (not the authz — that's per-user, cached separately) by
// site for a few seconds: staleness ≤ READ_TTL is invisible (meters report ~1/min),
// and single-flight collapses a page's parallel burst to one computation. New data
// arrives via ingestion (a different path), so no explicit invalidation is needed.
const READ_TTL = 20_000;
// Closed billing periods cannot change, so their priced result is kept much longer.
const CLOSED_PERIOD_TTL = 10 * 60_000;
const readCache = new TtlCache<unknown>();
function cachedRead<T>(key: string, loader: () => Promise<T>): Promise<T> {
  return readCache.memo(key, READ_TTL, loader as () => Promise<unknown>) as Promise<T>;
}
import { sendSms } from "./sms";
import { getObject, objectExists, putObject, signObjectUrl } from "./storage";
import { type BillLine, billLines, rateDisplayFor, tariffNeedsDemand, tariffNeedsIntervals } from "./tariffs";
import type { PricingBreakdown, TariffProfile, TariffRate, UsageData } from "./tariffs";
import {
  adminAssignSiteTariffInput,
  adminSetSiteBillingCycleInput,
  adminSiteTariffGetInput,
  adminSwitchSiteTariffInput,
  alertsAcknowledgeInput,
  alertsAttachmentUrlInput,
  billingPeriodsCloseInput,
  billingPeriodsListInput,
  billingPeriodsMaterializeInput,
  billingPeriodsUpsertInput,
  billingPoliciesGetInput,
  billingPoliciesSetInput,
  type BillingPoliciesSetInput,
  demandListIntervalsInput,
  devicesGetHealthInput,
  devicesGetInput,
  devicesListInput,
  devicesProvisionInput,
  devicesRotateKeyInput,
  devicesUpdateSiteInput,
  invoicesConfirmInput,
  invoicesConfirmReconcileInput,
  invoicesCreateUploadInput,
  invoicesGetInput,
  invoicesListInput,
  invoicesListLineItemsInput,
  invoicesLockInput,
  invoicesReopenInput,
  invoicesRequestReviewInput,
  invoicesRetryParseInput,
  invoicesSetPeriodInput,
  invoicesUpdateLineItemInput,
  invoicesUploadAndParseInput,
  metersCommissionInput,
  metersCreateInput,
  metersGetInput,
  profileSetPhoneInput,
  orgCreateInput,
  orgGetInput,
  orgAccessOverviewInput,
  orgInviteInput,
  orgListMembersInput,
  orgRemoveMemberInput,
  orgSetMemberRoleInput,
  readingsBillPeriodsInput,
  readingsBillToDateInput,
  readingsTariffSheetInput,
  readingsEnergyByPeriodInput,
  readingsLatestInput,
  readingsMonthToDateInput,
  reconciliationFinalizeInput,
  reconciliationGenerateInput,
  reconciliationGeneratePdfInput,
  reconciliationGetInput,
  reconciliationListInput,
  reconciliationListVersionsInput,
  reportBillingReportInput,
  reportGetPdfInput,
  siteAccessGrantInput,
  siteAccessListInput,
  siteAccessRevokeInput,
  siteInvitesAcceptInput,
  siteInvitesCancelInput,
  siteInvitesCreateInput,
  siteInvitesListInput,
  sitesCreateInput,
  sitesDeleteInput,
  sitesGetInput,
  sitesListInput,
  sitesSetDefaultDemandIntervalInput,
  sitesUpdateInput,
  tariffsAssignListInput,
  tariffsAssignSetInput,
  tariffsLibraryGetInput,
  tariffsLibraryListInput,
  tariffsProfilesAddRateInput,
  tariffsProfilesCreateInput,
  tariffsProfilesListRatesInput,
  tariffsProfilesUpdateInput,
} from "./validators";
import { generateReportPdf } from "./workers";

const db = getDb();

/* ─────────────── Org Router ─────────────── */

// Any authenticated user may create an org; the plugin makes them its owner
// (organization row + owner member row created transactionally).
export async function orgCreate(ctx: AuthContext, input: unknown) {
  const parsed = orgCreateInput.parse(input);
  const slug =
    parsed.slug ||
    `${parsed.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "")
      .slice(0, 40)}-${randomUUID().slice(0, 8)}`;

  const org = await auth.api.createOrganization({
    body: { name: parsed.name, slug, userId: ctx.userId },
  });

  if (!org) {
    throw new Error("Organization creation failed");
  }

  return { organizationId: org.id, organizationName: org.name };
}

export async function orgGet(ctx: AuthContext, input: unknown) {
  const parsed = orgGetInput.parse(input);
  await requireOrg(ctx, parsed.organizationId);

  const org = await db.query.organization.findFirst({
    where: eq(organization.id, parsed.organizationId),
  });

  if (!org) {
    throw new Error("Organization not found");
  }

  return {
    organizationId: org.id,
    name: org.name,
    slug: org.slug,
    createdAt: org.createdAt,
  };
}

export async function orgListMembers(ctx: AuthContext, input: unknown) {
  const parsed = orgListMembersInput.parse(input);
  await requireOrg(ctx, parsed.organizationId);

  const rows = await db
    .select({
      userId: member.userId,
      role: member.role,
      email: user.email,
      name: user.name,
      createdAt: member.createdAt,
    })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .where(eq(member.organizationId, parsed.organizationId))
    .limit(parsed.limit || 50)
    .offset(parsed.offset || 0);

  return { members: rows, total: rows.length };
}

// Owner-guarded: invite a user to the org via the plugin's invitation flow.
export async function orgInvite(ctx: AuthContext, input: unknown) {
  const parsed = orgInviteInput.parse(input);
  await requireOrgOwner(ctx, parsed.organizationId);

  if (!ctx.headers) {
    throw new ForbiddenError("Inviting a member requires an authenticated session");
  }

  const invitation = await auth.api.createInvitation({
    headers: ctx.headers,
    body: {
      email: parsed.email,
      role: parsed.role,
      organizationId: parsed.organizationId,
    },
  });

  return {
    invitationId: invitation.id,
    email: invitation.email,
    role: invitation.role,
    status: invitation.status,
  };
}

// Owner-guarded: change an existing member's org role via the plugin.
export async function orgSetMemberRole(ctx: AuthContext, input: unknown) {
  const parsed = orgSetMemberRoleInput.parse(input);
  await requireOrgOwner(ctx, parsed.organizationId);

  if (!ctx.headers) {
    throw new ForbiddenError("Updating a member role requires an authenticated session");
  }

  const target = await db.query.member.findFirst({
    where: and(eq(member.organizationId, parsed.organizationId), eq(member.userId, parsed.userId)),
  });

  if (!target) {
    throw new Error("Member not found");
  }

  // An organization must always keep at least one owner — refuse to demote the
  // last one (the whole point of owners: someone can always manage privileges).
  if (target.role === "owner" && parsed.role !== "owner") {
    await assertNotLastOwner(parsed.organizationId, parsed.userId);
  }

  await auth.api.updateMemberRole({
    headers: ctx.headers,
    body: {
      memberId: target.id,
      role: parsed.role,
      organizationId: parsed.organizationId,
    },
  });

  invalidateMembershipCache(parsed.userId);
  return { userId: parsed.userId, role: parsed.role };
}

// Throws if `userId` is the only remaining owner of the org (used before any
// demotion or removal so an org can never be left ownerless).
async function assertNotLastOwner(organizationId: string, userId: string): Promise<void> {
  const owners = await db
    .select({ userId: member.userId })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.role, "owner")));
  const otherOwners = owners.filter((o) => o.userId !== userId);
  if (otherOwners.length === 0) {
    throw new ForbiddenError(
      "This is the organization's only owner. Add another owner before changing or removing this one.",
    );
  }
}

// Owner-guarded: remove a member from the org (and all their site grants in it).
// Cannot remove the last owner.
export async function orgRemoveMember(ctx: AuthContext, input: unknown) {
  const parsed = orgRemoveMemberInput.parse(input);
  await requireOrgOwner(ctx, parsed.organizationId);

  const target = await db.query.member.findFirst({
    where: and(eq(member.organizationId, parsed.organizationId), eq(member.userId, parsed.userId)),
  });
  if (!target) {
    throw new Error("Member not found");
  }
  if (target.role === "owner") {
    await assertNotLastOwner(parsed.organizationId, parsed.userId);
  }

  const orgSites = await db
    .select({ id: sites.id })
    .from(sites)
    .where(eq(sites.organizationId, parsed.organizationId));
  const siteIds = orgSites.map((s) => s.id);
  if (siteIds.length > 0) {
    await db
      .delete(siteAccess)
      .where(and(eq(siteAccess.userId, parsed.userId), inArray(siteAccess.siteId, siteIds)));
  }
  await db
    .delete(member)
    .where(and(eq(member.organizationId, parsed.organizationId), eq(member.userId, parsed.userId)));

  invalidateMembershipCache(parsed.userId);
  for (const id of siteIds) invalidateSiteAccessCache(id, parsed.userId);
  return { removed: true };
}

// Owner-only org access overview for the Organization tab: every member (with org
// role), every site in the org, and every per-site grant — so the UI can show who
// has which privilege on which site and let the owner change it.
export async function orgAccessOverview(ctx: AuthContext, input: unknown) {
  const parsed = orgAccessOverviewInput.parse(input);
  await requireOrgOwner(ctx, parsed.organizationId);

  const members = await db
    .select({
      userId: member.userId,
      orgRole: member.role,
      email: user.email,
      name: user.name,
    })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .where(eq(member.organizationId, parsed.organizationId));

  const orgSites = await db
    .select({ id: sites.id, name: sites.name })
    .from(sites)
    .where(eq(sites.organizationId, parsed.organizationId));

  const grants = await db
    .select({ userId: siteAccess.userId, siteId: siteAccess.siteId, role: siteAccess.role })
    .from(siteAccess)
    .innerJoin(sites, eq(sites.id, siteAccess.siteId))
    .where(eq(sites.organizationId, parsed.organizationId));

  return { members, sites: orgSites, grants };
}

/* ─────────────── Sites Router ─────────────── */

export async function sitesList(ctx: AuthContext, input: unknown) {
  const parsed = sitesListInput.parse(input);
  await requireOrg(ctx, parsed.organizationId);

  const rows = await db.query.sites.findMany({
    where: eq(sites.organizationId, parsed.organizationId),
    limit: parsed.limit || 50,
    offset: parsed.offset || 0,
  });

  return { sites: rows, total: rows.length };
}

export async function sitesGet(ctx: AuthContext, input: unknown) {
  const parsed = sitesGetInput.parse(input);
  // The caller's effective level travels back so the UI can gate act/manage
  // controls (viewers see read-only; editors act; site_admins/owners manage).
  const { level } = await requireSiteAccess(ctx, parsed.siteId);

  const site = await db.query.sites.findFirst({
    where: eq(sites.id, parsed.siteId),
  });

  if (!site) {
    throw new Error("Site not found");
  }

  return { ...site, myLevel: level };
}

export async function sitesCreate(ctx: AuthContext, input: unknown) {
  const parsed = sitesCreateInput.parse(input);
  // Sparks-operator only: a customer org-owner cannot add sites to their own org —
  // Sparks provisions sites (and controls how many an org has). The org owner still
  // reaches every site in their org via org ownership (requireSiteAccess), so no
  // explicit site_access grant is created for the (operator) creator here.
  await requirePlatformOperator(ctx.userId);

  const newSite = {
    id: randomUUID(),
    organizationId: parsed.organizationId,
    name: parsed.name,
    addressLine1: parsed.addressLine1,
    city: parsed.city,
    province: parsed.province,
    supplyZone: parsed.supplyZone,
    timezone: parsed.timezone,
    demandIntervalMinutes: parsed.demandIntervalMinutes,
    status: "active" as const,
  };

  await db.insert(sites).values(newSite);

  return newSite;
}

export async function sitesUpdate(ctx: AuthContext, input: unknown) {
  const parsed = sitesUpdateInput.parse(input);
  // Editing site settings is a mutation — editor+ only (a viewer must not change anything).
  await requireSiteEditor(ctx, parsed.siteId);

  const updateData: Partial<typeof sites.$inferInsert> = {};
  if (parsed.name !== undefined) updateData.name = parsed.name;
  if (parsed.addressLine1 !== undefined) updateData.addressLine1 = parsed.addressLine1;
  if (parsed.city !== undefined) updateData.city = parsed.city;
  if (parsed.province !== undefined) updateData.province = parsed.province;
  if (parsed.supplyZone !== undefined) updateData.supplyZone = parsed.supplyZone;
  if (parsed.timezone !== undefined) updateData.timezone = parsed.timezone;
  if (parsed.status !== undefined) updateData.status = parsed.status;
  updateData.updatedAt = new Date();

  await db.update(sites).set(updateData).where(eq(sites.id, parsed.siteId));

  return { siteId: parsed.siteId, updated: Object.keys(updateData) };
}

export async function sitesSetDefaultDemandInterval(ctx: AuthContext, input: unknown) {
  const parsed = sitesSetDefaultDemandIntervalInput.parse(input);
  await requireSiteEditor(ctx, parsed.siteId);

  await db
    .update(sites)
    .set({ demandIntervalMinutes: parsed.demandIntervalMinutes, updatedAt: new Date() })
    .where(eq(sites.id, parsed.siteId));

  return { siteId: parsed.siteId, demandIntervalMinutes: parsed.demandIntervalMinutes };
}

export async function sitesDelete(ctx: AuthContext, input: unknown) {
  const parsed = sitesDeleteInput.parse(input);
  // Sparks-operator only: Sparks controls how many sites an org has, so removing a
  // site is a platform-operator action, not something a customer can self-serve.
  await requirePlatformOperator(ctx.userId);

  await db.delete(sites).where(eq(sites.id, parsed.siteId));

  invalidateSiteCache(parsed.siteId);
  return { deleted: parsed.siteId };
}

/* ─────────────── Site Access Router ─────────────── */

export async function siteAccessList(ctx: AuthContext, input: unknown) {
  const parsed = siteAccessListInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const grants = await db
    .select({
      userId: siteAccess.userId,
      role: siteAccess.role,
      email: user.email,
      name: user.name,
    })
    .from(siteAccess)
    .leftJoin(user, eq(user.id, siteAccess.userId))
    .where(eq(siteAccess.siteId, parsed.siteId));

  return { grants };
}

export async function siteAccessGrant(ctx: AuthContext, input: unknown) {
  const parsed = siteAccessGrantInput.parse(input);
  // Only a site admin (or org owner) can grant/change access on a site.
  await requireSiteAdmin(ctx, parsed.siteId);

  // Upsert the access grant
  const existing = await db.query.siteAccess.findFirst({
    where: and(eq(siteAccess.siteId, parsed.siteId), eq(siteAccess.userId, parsed.userId)),
  });

  if (existing) {
    await db
      .update(siteAccess)
      .set({ role: parsed.role })
      .where(and(eq(siteAccess.siteId, parsed.siteId), eq(siteAccess.userId, parsed.userId)));
  } else {
    await db.insert(siteAccess).values({
      id: randomUUID(),
      siteId: parsed.siteId,
      userId: parsed.userId,
      role: parsed.role,
    });
  }

  invalidateSiteAccessCache(parsed.siteId, parsed.userId);
  return { siteId: parsed.siteId, userId: parsed.userId, role: parsed.role };
}

export async function siteAccessRevoke(ctx: AuthContext, input: unknown) {
  const parsed = siteAccessRevokeInput.parse(input);
  await requireSiteAdmin(ctx, parsed.siteId);

  await db
    .delete(siteAccess)
    .where(and(eq(siteAccess.siteId, parsed.siteId), eq(siteAccess.userId, parsed.userId)));

  invalidateSiteAccessCache(parsed.siteId, parsed.userId);
  return { revoked: true };
}

/* ─────────────── Site Invitations (Slice 4) ─────────────── */

// Only a site owner or the org owner may manage a site's invitations.
// Managing a site's access/invitations needs site_admin-or-above (org owners pass).
async function requireSiteManageAccess(ctx: AuthContext, siteId: string): Promise<void> {
  await requireSiteAdmin(ctx, siteId);
}

// Invite someone by email to a specific site. Creates a pending, tokenized invite
// and emails an accept link (the link is also logged in dev, like onboarding).
export async function siteInvitesCreate(ctx: AuthContext, input: unknown) {
  const parsed = siteInvitesCreateInput.parse(input);
  await requireSiteManageAccess(ctx, parsed.siteId);

  const site = await db.query.sites.findFirst({ where: eq(sites.id, parsed.siteId) });
  if (!site) {
    throw new PreconditionError("Site not found");
  }

  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

  const [invite] = await db
    .insert(siteInvitations)
    .values({
      siteId: parsed.siteId,
      organizationId: site.organizationId,
      email: parsed.email.toLowerCase(),
      role: parsed.role,
      token,
      invitedByUserId: ctx.userId,
      expiresAt,
    })
    .returning();

  const webUrl = process.env.WEB_URL || "http://localhost:3000";
  const link = `${webUrl}/invite/accept?token=${token}`;

  const org = await db.query.organization.findFirst({
    where: eq(organization.id, site.organizationId),
  });
  if (process.env.NODE_ENV !== "production") {
    console.log(`\n[invite] site-access link for ${parsed.email} (${site.name}):\n${link}\n`);
  }
  // Background send; failures are swallowed so inviting still succeeds (the console
  // link is the reliable dev path, and Resend is test-mode-restricted).
  const { subject, html } = siteInviteEmail(link, site.name, org?.name ?? "Sparks");
  void sendEmail({ to: parsed.email, subject, html }).catch((e) => {
    console.error(`[invite] email send failed for ${parsed.email}:`, e);
  });

  return { inviteId: invite.id, email: invite.email, siteId: parsed.siteId, expiresAt };
}

export async function siteInvitesList(ctx: AuthContext, input: unknown) {
  const parsed = siteInvitesListInput.parse(input);
  await requireSiteManageAccess(ctx, parsed.siteId);

  const invites = await db.query.siteInvitations.findMany({
    where: and(eq(siteInvitations.siteId, parsed.siteId), eq(siteInvitations.status, "pending")),
  });

  return { invites };
}

export async function siteInvitesCancel(ctx: AuthContext, input: unknown) {
  const parsed = siteInvitesCancelInput.parse(input);

  const invite = await db.query.siteInvitations.findFirst({
    where: eq(siteInvitations.id, parsed.inviteId),
  });
  if (!invite) {
    throw new PreconditionError("Invitation not found");
  }
  await requireSiteManageAccess(ctx, invite.siteId);

  await db
    .update(siteInvitations)
    .set({ status: "cancelled" })
    .where(eq(siteInvitations.id, parsed.inviteId));

  return { cancelled: true };
}

// Accept a site invitation. Requires a logged-in session whose email matches the
// invite. Makes the user an org member (non-owner) if needed and grants site access.
export async function siteInvitesAccept(ctx: AuthContext, input: unknown) {
  const parsed = siteInvitesAcceptInput.parse(input);

  const invite = await db.query.siteInvitations.findFirst({
    where: eq(siteInvitations.token, parsed.token),
  });
  if (!invite) {
    throw new PreconditionError("Invitation not found");
  }
  if (invite.status !== "pending") {
    throw new PreconditionError(`Invitation already ${invite.status}`);
  }
  if (invite.expiresAt.getTime() < Date.now()) {
    throw new PreconditionError("Invitation has expired");
  }

  const me = await db.query.user.findFirst({ where: eq(user.id, ctx.userId) });
  if (!me) {
    throw new PreconditionError("User not found");
  }
  if ((me.email ?? "").toLowerCase() !== invite.email.toLowerCase()) {
    throw new ForbiddenError("This invitation was sent to a different email address");
  }

  // Ensure org membership (non-owner) so the invitee can operate in the org context.
  const membership = await db.query.member.findFirst({
    where: and(eq(member.userId, ctx.userId), eq(member.organizationId, invite.organizationId)),
  });
  if (!membership) {
    await db.insert(member).values({
      id: randomUUID(),
      organizationId: invite.organizationId,
      userId: ctx.userId,
      role: "member",
      createdAt: new Date(),
    });
  }

  // Grant site access (upsert on the unique (siteId, userId)).
  const existing = await db.query.siteAccess.findFirst({
    where: and(eq(siteAccess.siteId, invite.siteId), eq(siteAccess.userId, ctx.userId)),
  });
  if (existing) {
    await db
      .update(siteAccess)
      .set({ role: invite.role })
      .where(and(eq(siteAccess.siteId, invite.siteId), eq(siteAccess.userId, ctx.userId)));
  } else {
    await db.insert(siteAccess).values({
      id: randomUUID(),
      siteId: invite.siteId,
      userId: ctx.userId,
      role: invite.role,
    });
  }

  await db
    .update(siteInvitations)
    .set({ status: "accepted", acceptedAt: new Date(), acceptedByUserId: ctx.userId })
    .where(eq(siteInvitations.id, invite.id));

  return { siteId: invite.siteId, organizationId: invite.organizationId, role: invite.role };
}

/* ─────────────── Devices Router ─────────────── */

// A meter's live connectivity, derived from its ingestion — the current hardware model is
// meter-centric (the Pi pushes readings straight to Postgres under a per-site role and never
// writes a `devices` row), so "Devices & Connectivity" reflects each meter and how recently
// it last reported.
export type DeviceConnectivity = {
  id: string;
  serialNumber: string;
  connectivityMode: string | null;
  status: "online" | "degraded" | "offline";
  lastSeenAt: Date | null;
};

// Map a set of meters to connectivity entries: last-seen = the meter's newest reading, status
// from its staleness. One grouped query for the whole set.
async function meterConnectivity(
  meterRows: { id: string; serialNumber: string }[],
): Promise<DeviceConnectivity[]> {
  if (meterRows.length === 0) return [];
  const idList = sql.join(
    meterRows.map((m) => sql`${m.id}`),
    sql`, `,
  );
  const res = await db.execute(sql`
    SELECT meter_id, max(measured_at) AS latest
    FROM readings
    WHERE meter_id IN (${idList})
    GROUP BY meter_id
  `);
  const latest = new Map<string, Date>();
  for (const r of res.rows as Record<string, unknown>[]) {
    latest.set(String(r.meter_id), new Date(r.latest as string | number | Date));
  }
  const now = Date.now();
  return meterRows.map((m) => {
    const seen = latest.get(m.id) ?? null;
    const age = seen ? now - seen.getTime() : Number.POSITIVE_INFINITY;
    // Staleness is judged against the gateway's UPLOAD cadence, not its 60s sampling
    // tick (see meter-cadence.ts): readings arrive in batches, so a healthy meter's
    // newest row ages up to a full upload period before the next batch lands.
    const status = meterStatusFromAge(age);
    return { id: m.id, serialNumber: m.serialNumber, connectivityMode: null, status, lastSeenAt: seen };
  });
}

export async function devicesList(ctx: AuthContext, input: unknown) {
  const parsed = devicesListInput.parse(input);
  const limit = parsed.limit || 50;
  const offset = parsed.offset || 0;

  if (parsed.siteId) {
    await requireSiteAccess(ctx, parsed.siteId);
    const siteId = parsed.siteId;
    return cachedRead(`devices:${siteId}:${limit}:${offset}`, async () => {
      const meterRows = await db
        .select({ id: meters.id, serialNumber: meters.serialNumber })
        .from(meters)
        .where(eq(meters.siteId, siteId));
      const rows = (await meterConnectivity(meterRows)).slice(offset, offset + limit);
      return { devices: rows, total: rows.length };
    });
  }

  // No site filter ⇒ scope to the CALLER'S OWN ORG only (never every org's meters). Join
  // through the meter's site so only meters on the caller's org are included.
  const meterRows = await db
    .select({ id: meters.id, serialNumber: meters.serialNumber })
    .from(meters)
    .innerJoin(sites, eq(sites.id, meters.siteId))
    .where(eq(sites.organizationId, ctx.organizationId));
  const rows = (await meterConnectivity(meterRows)).slice(offset, offset + limit);
  return { devices: rows, total: rows.length };
}

export async function devicesGet(ctx: AuthContext, input: unknown) {
  const parsed = devicesGetInput.parse(input);

  // Never expose api_key_hash (the HMAC signing key) or SIM identifiers (PII).
  const device = await db.query.devices.findFirst({
    where: eq(devices.id, parsed.deviceId),
    columns: { apiKeyHash: false, simIccid: false, simMsisdn: false, simProvider: false },
  });

  if (!device) {
    throw new Error("Device not found");
  }

  // Authorize on the device's site. A device with NO site (freshly provisioned) belongs to
  // no org yet, so it's off-limits here — operators manage unassigned hardware via admin.*.
  if (!device.siteId) {
    throw new ForbiddenError("No access to unassigned device");
  }
  await requireSiteAccess(ctx, device.siteId);

  return device;
}

export async function devicesProvision(ctx: AuthContext, input: unknown) {
  const parsed = devicesProvisionInput.parse(input);
  await requireOrg(ctx, parsed.organizationId);

  // Generate device secret and store only its hash
  const deviceSecret = randomBytes(32).toString("hex");
  const deviceSecretHash = createHash("sha256").update(deviceSecret).digest("hex");

  const deviceId = randomUUID();
  await db.insert(devices).values({
    id: deviceId,
    serialNumber: parsed.serialNumber,
    hardwareModel: parsed.hardwareModel,
    simIccid: parsed.simIccid,
    simMsisdn: parsed.simMsisdn,
    simProvider: parsed.simProvider,
    connectivityMode: parsed.connectivityMode,
    apiKeyHash: deviceSecretHash,
    status: "provisioning" as const,
  });

  return { deviceId, deviceSecret };
}

export async function devicesRotateKey(ctx: AuthContext, input: unknown) {
  const parsed = devicesRotateKeyInput.parse(input);

  const device = await db.query.devices.findFirst({
    where: eq(devices.id, parsed.deviceId),
  });

  if (!device) {
    throw new Error("Device not found");
  }

  // Rotating a device key hands back a new signing secret — site-admin only, and never on
  // an unassigned device (a cross-tenant caller could otherwise hijack its ingestion).
  if (!device.siteId) {
    throw new ForbiddenError("No access to unassigned device");
  }
  await requireSiteAdmin(ctx, device.siteId);

  const deviceSecret = randomBytes(32).toString("hex");
  const deviceSecretHash = createHash("sha256").update(deviceSecret).digest("hex");

  await db
    .update(devices)
    .set({ apiKeyHash: deviceSecretHash })
    .where(eq(devices.id, parsed.deviceId));

  return { deviceId: parsed.deviceId, deviceSecret };
}

export async function devicesGetHealth(ctx: AuthContext, input: unknown) {
  const parsed = devicesGetHealthInput.parse(input);

  const device = await db.query.devices.findFirst({
    where: eq(devices.id, parsed.deviceId),
  });

  if (!device) {
    throw new Error("Device not found");
  }

  if (!device.siteId) {
    throw new ForbiddenError("No access to unassigned device");
  }
  await requireSiteAccess(ctx, device.siteId);

  return {
    deviceId: device.id,
    status: device.status,
    lastSeenAt: device.lastSeenAt,
    upsStatus: device.upsStatus,
    upsBatteryPct: device.upsBatteryPct,
  };
}

export async function devicesUpdateSite(ctx: AuthContext, input: unknown) {
  const parsed = devicesUpdateSiteInput.parse(input);

  const device = await db.query.devices.findFirst({
    where: eq(devices.id, parsed.deviceId),
  });

  if (!device) {
    throw new Error("Device not found");
  }

  // Moving a device is a site-admin action on BOTH the current site and the destination.
  // An unassigned device is operator-managed (admin.*), not movable via this endpoint.
  if (!device.siteId) {
    throw new ForbiddenError("No access to unassigned device");
  }
  await requireSiteAdmin(ctx, device.siteId);
  if (parsed.siteId) {
    await requireSiteAdmin(ctx, parsed.siteId);
  }

  await db.update(devices).set({ siteId: parsed.siteId }).where(eq(devices.id, parsed.deviceId));

  return { deviceId: parsed.deviceId, siteId: parsed.siteId };
}

/* ─────────────── Meters Router ─────────────── */

export async function metersGet(ctx: AuthContext, input: unknown) {
  const parsed = metersGetInput.parse(input);

  const meter = await db.query.meters.findFirst({
    where: eq(meters.id, parsed.meterId),
  });

  if (!meter) {
    throw new Error("Meter not found");
  }

  await requireSiteAccess(ctx, meter.siteId);

  return meter;
}

export async function metersCreate(ctx: AuthContext, input: unknown) {
  const parsed = metersCreateInput.parse(input);

  await requireSiteEditor(ctx, parsed.siteId);

  // The database generates the id — it's the uuid that goes into the meter's
  // on-device config, so return exactly what Postgres produced.
  const [meter] = await db
    .insert(meters)
    .values({
      siteId: parsed.siteId,
      serialNumber: parsed.serialNumber,
      model: parsed.model,
    })
    .returning({ meterId: meters.id });

  return meter;
}

export async function metersCommission(ctx: AuthContext, input: unknown) {
  const parsed = metersCommissionInput.parse(input);

  const meter = await db.query.meters.findFirst({
    where: eq(meters.id, parsed.meterId),
  });

  if (!meter) {
    throw new Error("Meter not found");
  }

  await requireSiteEditor(ctx, meter.siteId);

  const now = new Date();
  await db.update(meters).set({ installedAt: now }).where(eq(meters.id, parsed.meterId));

  return { meterId: parsed.meterId, installedAt: now };
}

/* ─────────────── Billing Router ─────────────── */

export async function billingPoliciesGet(ctx: AuthContext, input: unknown) {
  const parsed = billingPoliciesGetInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const policy = await db.query.billingCyclePolicies.findFirst({
    where: and(
      eq(billingCyclePolicies.siteId, parsed.siteId),
      isNull(billingCyclePolicies.effectiveTo),
    ),
  });

  return policy || null;
}

/**
 * Write a site's billing cycle: close the active policy, insert the next version,
 * and lay down the billing periods it implies.
 *
 * Split out of `billingPoliciesSet` because two callers reach it through DIFFERENT
 * gates — the site's own editor (customer settings) and a Sparks platform operator
 * (`adminSetSiteBillingCycle`). Authorization is the caller's job; this function
 * assumes it has already happened.
 */
async function applyBillingCyclePolicy(parsed: BillingPoliciesSetInput) {
  const site = await db.query.sites.findFirst({
    where: eq(sites.id, parsed.siteId),
  });

  if (!site) {
    throw new Error("Site not found");
  }

  // Close the current active policy
  const currentPolicy = await db.query.billingCyclePolicies.findFirst({
    where: and(
      eq(billingCyclePolicies.siteId, parsed.siteId),
      isNull(billingCyclePolicies.effectiveTo),
    ),
  });

  if (currentPolicy) {
    await db
      .update(billingCyclePolicies)
      .set({ effectiveTo: new Date() })
      .where(eq(billingCyclePolicies.id, currentPolicy.id));
  }

  // Create new policy with version incremented
  const newVersion = (currentPolicy?.version || 0) + 1;
  const newPolicy = {
    id: randomUUID(),
    siteId: parsed.siteId,
    recurrence: parsed.recurrence,
    anchorDay: parsed.anchorDay,
    shortMonthPolicy: parsed.shortMonthPolicy,
    intervalCount: parsed.intervalCount,
    anchorDate: parsed.anchorDate,
    fiscalPattern: parsed.fiscalPattern,
    leapWeekPlacement: parsed.leapWeekPlacement,
    anchorTimeOfDay: parsed.anchorTimeOfDay,
    boundaryInclusivity: parsed.boundaryInclusivity,
    snapToDemandGrid: parsed.snapToDemandGrid,
    version: newVersion,
    effectiveFrom: new Date(),
  };

  await db.insert(billingCyclePolicies).values(newPolicy);

  // Saving the cycle should lay down the concrete billing periods it implies —
  // otherwise the chart and reconciliation/invoice flows wouldn't reflect it
  // until an invoice was uploaded. Best-effort: a failure here must not fail the
  // save (the policy is what was asked for; periods can be re-materialized).
  let periodsCreated = 0;
  try {
    ({ created: periodsCreated } = await materializePolicyPeriods(
      parsed.siteId,
      { recurrence: newPolicy.recurrence, anchorDay: newPolicy.anchorDay ?? undefined },
      site.demandIntervalMinutes,
    ));
  } catch (err) {
    console.error(`[billing] materialize periods failed for site ${parsed.siteId}:`, err);
  }

  // The dashboard's "billing period to date" and energy-by-period reads are cached
  // by site for READ_TTL. The whole point of changing the cycle is to watch those
  // numbers move, so drop them now rather than serving up to 20s of the old window.
  readCache.deletePrefix(`mtd:${parsed.siteId}:`);
  readCache.deletePrefix(`ebp:${parsed.siteId}:`);
  readCache.deletePrefix(`btd:${parsed.siteId}:`);
  readCache.deletePrefix(`bp:${parsed.siteId}:`);

  return { ...newPolicy, periodsCreated };
}

export async function billingPoliciesSet(ctx: AuthContext, input: unknown) {
  const parsed = billingPoliciesSetInput.parse(input);
  await requireSiteEditor(ctx, parsed.siteId);
  return applyBillingCyclePolicy(parsed);
}

/**
 * Operator-side twin of `billingPoliciesSet`. Sparks operators are read-only on
 * customer sites (the "operator" level ranks below editor), so they can't go
 * through the customer endpoint — they mutate only via operator-gated endpoints,
 * and this is the one for the billing cycle. Same effect as the customer saving
 * it in site settings: the customer's dashboard and future invoices/bill checks
 * follow the new cycle.
 */
export async function adminSetSiteBillingCycle(ctx: AuthContext, input: unknown) {
  const parsed = adminSetSiteBillingCycleInput.parse(input);
  await requirePlatformOperator(ctx.userId);
  return applyBillingCyclePolicy(parsed);
}

export async function billingPeriodsList(ctx: AuthContext, input: unknown) {
  const parsed = billingPeriodsListInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const rows = await db.query.billingPeriods.findMany({
    where: eq(billingPeriods.siteId, parsed.siteId),
    limit: parsed.limit || 50,
    offset: parsed.offset || 0,
    orderBy: desc(billingPeriods.periodStart),
  });

  return { periods: rows, total: rows.length };
}

export async function billingPeriodsMaterialize(ctx: AuthContext, input: unknown) {
  const parsed = billingPeriodsMaterializeInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const site = await db.query.sites.findFirst({
    where: eq(sites.id, parsed.siteId),
  });

  if (!site) {
    throw new Error("Site not found");
  }

  const policy = await db.query.billingCyclePolicies.findFirst({
    where: and(
      eq(billingCyclePolicies.siteId, parsed.siteId),
      isNull(billingCyclePolicies.effectiveTo),
    ),
  });

  if (!policy) {
    throw new Error("No active billing policy for site");
  }

  const candidates: Array<{ periodStart: Date; periodEnd: Date; label: string }> = [];

  const policyInput: BillingPeriodPolicy = {
    recurrence: policy.recurrence,
    anchorDay: policy.anchorDay || undefined,
    shortMonthPolicy: policy.shortMonthPolicy,
    intervalCount: policy.intervalCount || 1,
    anchorDate: policy.anchorDate || undefined,
    fiscalPattern: (policy.fiscalPattern as "4-4-5" | "4-5-4" | "5-4-4") || "4-4-5",
    leapWeekPlacement: policy.leapWeekPlacement || "last",
    anchorTimeOfDay: policy.anchorTimeOfDay || "00:00",
    boundaryInclusivity: policy.boundaryInclusivity,
    snapToDemandGrid: policy.snapToDemandGrid,
  };

  for (const candidate of materializePeriods(
    policyInput,
    parsed.startDate,
    parsed.endDate,
    site.timezone,
  )) {
    candidates.push(candidate);
  }

  return { candidates };
}

export async function billingPeriodsUpsert(ctx: AuthContext, input: unknown) {
  const parsed = billingPeriodsUpsertInput.parse(input);
  await requireSiteEditor(ctx, parsed.siteId);

  const existing = await db.query.billingPeriods.findFirst({
    where: and(
      eq(billingPeriods.siteId, parsed.siteId),
      eq(billingPeriods.periodStart, parsed.periodStart),
    ),
  });

  const site = await db.query.sites.findFirst({
    where: eq(sites.id, parsed.siteId),
  });

  if (!site) {
    throw new Error("Site not found");
  }

  const demandIntervalMinutes = site.demandIntervalMinutes;

  if (existing) {
    await db
      .update(billingPeriods)
      .set({
        periodEnd: parsed.periodEnd,
        source: parsed.source,
        label: parsed.label,
        notes: parsed.notes,
      })
      .where(eq(billingPeriods.id, existing.id));

    return { periodId: existing.id, upserted: "updated" };
  }

  const periodId = crypto.randomUUID();
  await db.insert(billingPeriods).values({
    id: periodId,
    siteId: parsed.siteId,
    periodStart: parsed.periodStart,
    periodEnd: parsed.periodEnd,
    boundaryInclusivity: "half_open",
    demandIntervalMinutes,
    source: parsed.source,
    label: parsed.label,
    notes: parsed.notes,
  });

  return { periodId, upserted: "inserted" };
}

export async function billingPeriodsClose(ctx: AuthContext, input: unknown) {
  const parsed = billingPeriodsCloseInput.parse(input);

  const period = await db.query.billingPeriods.findFirst({
    where: eq(billingPeriods.id, parsed.periodId),
  });

  if (!period) {
    throw new Error("Period not found");
  }

  await requireSiteEditor(ctx, period.siteId);

  await db
    .update(billingPeriods)
    .set({ status: "closed" })
    .where(eq(billingPeriods.id, parsed.periodId));

  return { periodId: parsed.periodId, status: "closed" };
}

/* ─────────────── Tariffs Router ─────────────── */

export async function tariffsLibraryList(_ctx: AuthContext, input: unknown) {
  const parsed = tariffsLibraryListInput.parse(input);

  let query = db.query.tariffProfiles.findMany({
    where: and(eq(tariffProfiles.source, "library"), isNull(tariffProfiles.organizationId)),
  });

  if (parsed.type) {
    query = db.query.tariffProfiles.findMany({
      where: and(
        eq(tariffProfiles.source, "library"),
        isNull(tariffProfiles.organizationId),
        eq(tariffProfiles.type, parsed.type),
      ),
    });
  }

  if (parsed.supplyZone) {
    query = db.query.tariffProfiles.findMany({
      where: and(
        eq(tariffProfiles.source, "library"),
        isNull(tariffProfiles.organizationId),
        eq(tariffProfiles.supplyZone, parsed.supplyZone),
      ),
    });
  }

  const rows = await query;
  return { profiles: rows, total: rows.length };
}

export async function tariffsLibraryGet(_ctx: AuthContext, input: unknown) {
  const parsed = tariffsLibraryGetInput.parse(input);

  const profile = await db.query.tariffProfiles.findFirst({
    where: and(
      eq(tariffProfiles.id, parsed.tariffProfileId),
      eq(tariffProfiles.source, "library"),
      isNull(tariffProfiles.organizationId),
    ),
  });

  if (!profile) {
    throw new Error("Tariff profile not found in library");
  }

  const rates = await db.query.tariffRates.findMany({
    where: eq(tariffRates.tariffProfileId, profile.id),
  });

  return { profile, rates };
}

export async function tariffsProfilesCreate(ctx: AuthContext, input: unknown) {
  const parsed = tariffsProfilesCreateInput.parse(input);

  if (parsed.source === "library") {
    await requirePlatformOperator(ctx.userId);
    if (parsed.organizationId) {
      throw new ForbiddenError("Library tariffs cannot be organization-scoped");
    }
  } else {
    const orgId = parsed.organizationId || ctx.organizationId;
    await requireOrg(ctx, orgId);
  }

  const profileId = randomUUID();

  await db.insert(tariffProfiles).values({
    id: profileId,
    organizationId: parsed.source === "custom" ? parsed.organizationId || ctx.organizationId : null,
    name: parsed.name,
    type: parsed.type,
    source: parsed.source,
    supplyZone: parsed.supplyZone,
    distributor: parsed.distributor,
    currency: parsed.currency,
    touSchedule: parsed.touSchedule,
    effectiveFrom: parsed.effectiveFrom,
    effectiveTo: parsed.effectiveTo,
    validatedByAttorney: parsed.validatedByAttorney,
  });

  return { profileId, created: true };
}

export async function tariffsProfilesUpdate(ctx: AuthContext, input: unknown) {
  const parsed = tariffsProfilesUpdateInput.parse(input);

  const profile = await db.query.tariffProfiles.findFirst({
    where: eq(tariffProfiles.id, parsed.tariffProfileId),
  });

  if (!profile) {
    throw new Error("Tariff profile not found");
  }

  if (profile.source === "library") {
    await requirePlatformOperator(ctx.userId);
  } else {
    await requireOrg(ctx, profile.organizationId || "");
  }

  const updateData: Record<string, unknown> = {};
  if (parsed.name !== undefined) updateData.name = parsed.name;
  if (parsed.distributor !== undefined) updateData.distributor = parsed.distributor;
  if (parsed.touSchedule !== undefined) updateData.touSchedule = parsed.touSchedule;
  if (parsed.effectiveTo !== undefined) updateData.effectiveTo = parsed.effectiveTo;
  if (parsed.validatedByAttorney !== undefined)
    updateData.validatedByAttorney = parsed.validatedByAttorney;

  const updatePayload: Partial<typeof tariffProfiles.$inferInsert> = updateData;
  await db
    .update(tariffProfiles)
    .set(updatePayload)
    .where(eq(tariffProfiles.id, parsed.tariffProfileId));

  return { profileId: parsed.tariffProfileId, updated: Object.keys(updateData) };
}

export async function tariffsProfilesAddRate(ctx: AuthContext, input: unknown) {
  const parsed = tariffsProfilesAddRateInput.parse(input);

  const profile = await db.query.tariffProfiles.findFirst({
    where: eq(tariffProfiles.id, parsed.tariffProfileId),
  });

  if (!profile) {
    throw new Error("Tariff profile not found");
  }

  if (profile.source === "library") {
    await requirePlatformOperator(ctx.userId);
  } else {
    await requireOrg(ctx, profile.organizationId || "");
  }

  const rateId = randomUUID();
  const rateValue = Number.parseFloat(parsed.rateValue);
  const blockThresholdKwh = parsed.blockThresholdKwh
    ? Number.parseFloat(parsed.blockThresholdKwh)
    : undefined;

  const ratePayload: typeof tariffRates.$inferInsert = {
    id: rateId,
    tariffProfileId: parsed.tariffProfileId,
    chargeType: parsed.chargeType,
    unit: parsed.unit,
    rateValue: rateValue.toString(),
    season: parsed.season,
    touPeriod: parsed.touPeriod,
    blockThresholdKwh: blockThresholdKwh?.toString(),
  };
  await db.insert(tariffRates).values(ratePayload);

  return { rateId, created: true };
}

export async function tariffsProfilesListRates(_ctx: AuthContext, input: unknown) {
  const parsed = tariffsProfilesListRatesInput.parse(input);

  const profile = await db.query.tariffProfiles.findFirst({
    where: eq(tariffProfiles.id, parsed.tariffProfileId),
  });

  if (!profile) {
    throw new Error("Tariff profile not found");
  }

  const rates = await db.query.tariffRates.findMany({
    where: eq(tariffRates.tariffProfileId, parsed.tariffProfileId),
  });

  return { profileId: parsed.tariffProfileId, rates };
}

export async function tariffsAssignSet(ctx: AuthContext, input: unknown) {
  const parsed = tariffsAssignSetInput.parse(input);
  await requireSiteEditor(ctx, parsed.siteId);

  const profile = await db.query.tariffProfiles.findFirst({
    where: eq(tariffProfiles.id, parsed.tariffProfileId),
  });

  if (!profile) {
    throw new Error("Tariff profile not found");
  }

  // The profile must be a shared library tariff OR belong to the caller's own org — never
  // another org's custom profile.
  if (profile.source !== "library" && profile.organizationId !== ctx.organizationId) {
    throw new ForbiddenError("Tariff profile not in your organization");
  }

  if (parsed.role === "legal_ceiling" && !profile.validatedByAttorney) {
    throw new ForbiddenError(
      "Cannot assign legal_ceiling tariff without attorney validation (validated_by_attorney must be true)",
    );
  }

  const existing = await db.query.siteTariffAssignments.findFirst({
    where: and(
      eq(siteTariffAssignments.siteId, parsed.siteId),
      eq(siteTariffAssignments.role, parsed.role),
      isNull(siteTariffAssignments.effectiveTo),
    ),
  });

  if (existing) {
    await db
      .update(siteTariffAssignments)
      .set({ effectiveTo: new Date() })
      .where(eq(siteTariffAssignments.id, existing.id));
  }

  const assignmentId = randomUUID();
  await db.insert(siteTariffAssignments).values({
    id: assignmentId,
    siteId: parsed.siteId,
    tariffProfileId: parsed.tariffProfileId,
    role: parsed.role,
    effectiveFrom: parsed.effectiveFrom,
    effectiveTo: parsed.effectiveTo,
  });

  return { assignmentId, assigned: true };
}

export async function tariffsAssignList(ctx: AuthContext, input: unknown) {
  const parsed = tariffsAssignListInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const assignments = await db.query.siteTariffAssignments.findMany({
    where: eq(siteTariffAssignments.siteId, parsed.siteId),
  });

  const results = [];
  for (const assignment of assignments) {
    const profile = await db.query.tariffProfiles.findFirst({
      where: eq(tariffProfiles.id, assignment.tariffProfileId),
    });
    results.push({ assignment, profile });
  }

  return { siteId: parsed.siteId, assignments: results };
}

/**
 * Operator-only: the landlord tariff currently on file for a site (the open
 * `landlord` assignment + its profile + rate rows), or null when none is assigned.
 * Powers the operator admin "assign tariff" screen — showing what's already there so
 * a pending reconciliation's missing "expected" side can be filled in-app rather than
 * via the seed script. Unlike `tariffsAssignList` (site-scoped, requireSiteAccess),
 * this is cross-tenant and gated on requirePlatformOperator, since operators aren't
 * members of the customer's org.
 */
export async function adminSiteTariffGet(ctx: AuthContext, input: unknown) {
  const parsed = adminSiteTariffGetInput.parse(input);
  await requirePlatformOperator(ctx.userId);

  const site = await db.query.sites.findFirst({ where: eq(sites.id, parsed.siteId) });
  if (!site) {
    throw new PreconditionError("Site not found");
  }

  // The current landlord tariff = the open (effectiveTo IS NULL) landlord assignment,
  // most-recently-effective first if several were ever left open.
  const open = await db.query.siteTariffAssignments.findMany({
    where: and(
      eq(siteTariffAssignments.siteId, parsed.siteId),
      eq(siteTariffAssignments.role, "landlord"),
      isNull(siteTariffAssignments.effectiveTo),
    ),
  });
  const assignment = open.sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())[0];

  if (!assignment) {
    return { siteId: parsed.siteId, siteName: site.name, assignment: null, profile: null, rates: [] };
  }

  const profile = await db.query.tariffProfiles.findFirst({
    where: eq(tariffProfiles.id, assignment.tariffProfileId),
  });
  const rates = await db.query.tariffRates.findMany({
    where: eq(tariffRates.tariffProfileId, assignment.tariffProfileId),
  });

  return { siteId: parsed.siteId, siteName: site.name, assignment, profile, rates };
}

/**
 * Operator-only: assign a landlord ("stated") tariff to a site from the admin UI —
 * the in-app equivalent of the seed script's profile + rates + assignment inserts.
 * Creates a `landlord_stated`/`custom` profile scoped to the site's org, its rate
 * rows, supersedes any open landlord assignment, and opens a new one effective from
 * `effectiveFrom`. When `regenerateBillingPeriodId` is given, the reconciliation for
 * that period is recomputed against the new tariff, turning a "pending" recon (no
 * expected side) into a full one. A recompute failure is reported (not thrown) so the
 * assignment still stands.
 */
export async function adminAssignSiteTariff(ctx: AuthContext, input: unknown) {
  const parsed = adminAssignSiteTariffInput.parse(input);
  await requirePlatformOperator(ctx.userId);

  const site = await db.query.sites.findFirst({ where: eq(sites.id, parsed.siteId) });
  if (!site) {
    throw new PreconditionError("Site not found");
  }

  const profileId = randomUUID();
  await db.insert(tariffProfiles).values({
    id: profileId,
    organizationId: site.organizationId,
    name: parsed.name,
    type: "landlord_stated",
    source: "custom",
    currency: "ZAR",
    effectiveFrom: parsed.effectiveFrom,
  });
  await db.insert(tariffRates).values(
    parsed.rates.map((r) => ({
      id: randomUUID(),
      tariffProfileId: profileId,
      chargeType: r.chargeType,
      unit: r.unit,
      rateValue: r.rateValue,
      season: r.season,
      touPeriod: r.touPeriod,
    })),
  );

  // Supersede any open landlord assignment. Close it at the new tariff's start so the
  // period the operator is pricing resolves to the NEW assignment (the effective-date
  // picker keeps the latest-starting assignment overlapping the period; ending the old
  // one at effectiveFrom removes it from that overlap). Assumes effectiveFrom is at or
  // before any prior start — true when defaulting to the bill's period start.
  const openAssignments = await db.query.siteTariffAssignments.findMany({
    where: and(
      eq(siteTariffAssignments.siteId, parsed.siteId),
      eq(siteTariffAssignments.role, "landlord"),
      isNull(siteTariffAssignments.effectiveTo),
    ),
  });
  for (const a of openAssignments) {
    await db
      .update(siteTariffAssignments)
      .set({ effectiveTo: parsed.effectiveFrom })
      .where(eq(siteTariffAssignments.id, a.id));
  }

  const assignmentId = randomUUID();
  await db.insert(siteTariffAssignments).values({
    id: assignmentId,
    siteId: parsed.siteId,
    tariffProfileId: profileId,
    role: "landlord",
    effectiveFrom: parsed.effectiveFrom,
  });

  // Recompute the pending reconciliation so its expected side is filled now. Best-effort:
  // the tariff assignment is the durable outcome, so a recompute error is surfaced but
  // never rolls the assignment back.
  let regenerated: { reconId: string; version: number } | null = null;
  let regenerateError: string | null = null;
  if (parsed.regenerateBillingPeriodId) {
    try {
      const recon = await runReconciliationForPeriod(parsed.regenerateBillingPeriodId);
      regenerated = { reconId: recon.reconId, version: recon.version };
    } catch (err) {
      regenerateError = err instanceof Error ? err.message : String(err);
      console.error(
        `[adminAssignSiteTariff] recompute failed for period ${parsed.regenerateBillingPeriodId}:`,
        err,
      );
    }
  }

  return { profileId, assignmentId, regenerated, regenerateError };
}

/** Operator-only: the published tariffs a site can be moved onto. */
export async function adminTariffCatalogue(ctx: AuthContext) {
  await requirePlatformOperator(ctx.userId);
  return { tariffs: listCatalogue(loadSchedules()) };
}

/**
 * Put a site on a tariff from the published schedule. Not gated — callers must
 * authorise first ({@link adminSwitchSiteTariff} does).
 *
 * A site has ONE landlord tariff, and every estimate shown for it — the current
 * period and every historical one — is priced under it. So a switch REPLACES the
 * site's landlord assignments rather than adding a dated one beside them: the
 * new assignment is effective from the beginning of time, and the old ones are
 * removed. Leaving them would price older periods under a tariff the site is no
 * longer on.
 *
 * The profile is a shared LIBRARY profile (no organisation), created the first
 * time a tariff is used and reused after that, so two sites on "Business
 * Conventional/Prepaid" are priced from one set of rate rows rather than two
 * copies that can drift.
 *
 * Remove-then-insert runs in ONE transaction, so a failure cannot leave the site
 * with no tariff.
 */
export async function switchSiteTariff(args: {
  siteId: string;
  tariffId: string;
  note?: string;
  userId: string | null;
}) {
  const site = await db.query.sites.findFirst({ where: eq(sites.id, args.siteId) });
  if (!site) throw new PreconditionError("Site not found");

  let rows: ReturnType<typeof catalogueProfileRows>;
  try {
    rows = catalogueProfileRows(loadSchedules(), args.tariffId);
  } catch {
    throw new PreconditionError("That tariff is not in the published schedule.");
  }

  const result = await db.transaction(async (tx) => {
    const existing = await tx.query.tariffProfiles.findFirst({
      where: and(
        eq(tariffProfiles.name, rows.profile.name),
        eq(tariffProfiles.source, "library"),
        isNull(tariffProfiles.organizationId),
        eq(tariffProfiles.effectiveFrom, rows.profile.effectiveFrom),
      ),
    });

    let profileId = existing?.id;
    if (!profileId) {
      profileId = randomUUID();
      await tx.insert(tariffProfiles).values({ id: profileId, ...rows.profile });
      await tx
        .insert(tariffRates)
        .values(rows.rates.map((r) => ({ id: randomUUID(), tariffProfileId: profileId as string, ...r })));
    }

    const current = await tx.query.siteTariffAssignments.findMany({
      where: and(
        eq(siteTariffAssignments.siteId, args.siteId),
        eq(siteTariffAssignments.role, "landlord"),
      ),
    });
    if (current.length === 1 && current[0].tariffProfileId === profileId) {
      throw new PreconditionError(`This site is already on ${rows.profile.name}.`);
    }
    await tx
      .delete(siteTariffAssignments)
      .where(
        and(
          eq(siteTariffAssignments.siteId, args.siteId),
          eq(siteTariffAssignments.role, "landlord"),
        ),
      );

    const assignmentId = randomUUID();
    await tx.insert(siteTariffAssignments).values({
      id: assignmentId,
      siteId: args.siteId,
      tariffProfileId: profileId,
      role: "landlord",
      // The site's single tariff: in force for every period, past and future.
      effectiveFrom: new Date(0),
      createdByUserId: args.userId,
      note: args.note?.trim() || null,
    });

    return { profileId, assignmentId, createdProfile: !existing, replaced: current.length };
  });

  // The cached bills for this site were priced under the old tariff.
  readCache.deletePrefix(`btd:${args.siteId}:`);

  return { ...result, tariffName: rows.profile.name, notApplied: rows.notApplied };
}

/** Operator-only wrapper around {@link switchSiteTariff}. */
export async function adminSwitchSiteTariff(ctx: AuthContext, input: unknown) {
  const parsed = adminSwitchSiteTariffInput.parse(input);
  await requirePlatformOperator(ctx.userId);
  return switchSiteTariff({ ...parsed, userId: ctx.userId });
}

/* ─────────────── Reconciliation Router ─────────────── */

/** True if an instant falls inside a billing period, honoring boundary inclusivity. */
function instantInPeriod(
  t: Date,
  period: { periodStart: Date; periodEnd: Date; boundaryInclusivity: string },
): boolean {
  const ts = t.getTime();
  const start = period.periodStart.getTime();
  const end = period.periodEnd.getTime();
  if (period.boundaryInclusivity === "inclusive") return ts >= start && ts <= end;
  // half_open (default): [start, end)
  return ts >= start && ts < end;
}

/**
 * Name a rate that carries no stored `label` — i.e. one loaded before tariff
 * provenance existed. Built from what the row does have (charge type, season, TOU
 * period, block bound) so the bill breakdown can still name every line rather than
 * printing an unattributable amount.
 */
function fallbackRateLabel(r: typeof tariffRates.$inferSelect): string {
  const rate = Number(r.rateValue);

  // A per-kWh ancillary on a municipal tariff is the network surcharge; naming it
  // "Other charge" tells the customer nothing about a line they are paying for.
  if (r.chargeType === "ancillary") {
    return r.unit === "c_per_kwh" ? "Network surcharge" : "Other charge";
  }

  // Two fixed rows on one profile are the service and capacity ("network")
  // charges. Nothing on the row says which is which, so the rate is appended to
  // keep them distinguishable rather than showing "Fixed charge" twice. Rates
  // loaded by the importer carry their real names and never reach this.
  if (r.chargeType === "fixed") {
    return `Fixed charge (R ${rate.toFixed(2)}/month)`;
  }

  const base: Record<string, string> = {
    active_energy: "Energy",
    demand: "Demand charge",
    reactive_energy: "Reactive energy",
  };
  const parts: string[] = [];
  if (r.season === "high") parts.push("Winter");
  else if (r.season === "low") parts.push("Summer");
  if (r.touPeriod === "peak") parts.push("Peak");
  else if (r.touPeriod === "standard") parts.push("Standard");
  else if (r.touPeriod === "offpeak") parts.push("Off-peak");
  parts.push(base[r.chargeType] ?? "Charge");
  if (r.blockThresholdKwh) parts.push(`up to ${Number(r.blockThresholdKwh)} kWh`);
  return parts.join(" · ");
}

function mapTariffRate(r: typeof tariffRates.$inferSelect): TariffRate {
  return {
    chargeType: r.chargeType as TariffRate["chargeType"],
    unit: r.unit as TariffRate["unit"],
    rateValue: Number(r.rateValue),
    season: r.season as TariffRate["season"],
    touPeriod: r.touPeriod as TariffRate["touPeriod"],
    blockThresholdKwh: r.blockThresholdKwh ? Number(r.blockThresholdKwh) : undefined,
    label: r.label ?? fallbackRateLabel(r),
    ...(r.source ? { source: r.source } : {}),
    // Per-kWh ancillaries are levies riding on top of the tariff (the 6 c/kWh
    // network surcharge), not tariff charges — so they are excluded from any
    // percentage-surcharge base. Flat ancillaries stay in it.
    ...(r.chargeType === "ancillary" && r.unit === "c_per_kwh"
      ? { inSurchargeBase: false }
      : {}),
  };
}

async function buildTariffProfile(profileId: string): Promise<TariffProfile | null> {
  const profile = await db.query.tariffProfiles.findFirst({
    where: eq(tariffProfiles.id, profileId),
  });
  if (!profile) return null;
  const rates = await db.query.tariffRates.findMany({
    where: eq(tariffRates.tariffProfileId, profileId),
  });
  // `pricing_rules.surchargeFractionOfSubtotal` is how a stored profile expresses
  // City Power's 2% business/LPU surcharge. It is levied on the tariff's own
  // charges — the per-kWh network surcharge is explicitly excluded from the base
  // by `mapTariffRate` — and the pricer computes it from the rounded line items.
  const pricingRules = (profile.pricingRules ?? {}) as {
    surchargeFractionOfSubtotal?: number;
    /** Stored key for the minimum-demand floor; already present on production profiles. */
    minDemandKva?: number;
    /** VAT rate as a fraction (0.15 = 15%), stored per profile. */
    vatFraction?: number;
  };
  const fraction = pricingRules.surchargeFractionOfSubtotal;
  const surcharges =
    typeof fraction === "number" && fraction > 0
      ? [
          {
            id: "percentage_surcharge",
            ratePercent: fraction * 100,
            enabled: true,
            basis: "all_tariff_charges" as const,
            label: `${(fraction * 100).toFixed(fraction * 100 % 1 === 0 ? 0 : 2)}% surcharge`,
          },
        ]
      : undefined;

  return {
    rates: rates.map(mapTariffRate),
    touSchedule: (profile.touSchedule || {}) as Record<string, unknown>,
    ...(surcharges ? { surcharges } : {}),
    // Industrial tariffs bill the greater of measured demand and a floor. Stored
    // per profile so it travels with the tariff rather than being assumed here.
    ...(typeof pricingRules.minDemandKva === "number"
      ? { minimumDemandKva: pricingRules.minDemandKva }
      : {}),
    ...(typeof pricingRules.vatFraction === "number"
      ? { vatFraction: pricingRules.vatFraction }
      : {}),
  };
}

/**
 * Price a role's (landlord | legal_ceiling) tariff over a billing period,
 * respecting effective-dated `siteTariffAssignments`. Each interval is attributed
 * to the assignment effective at its start, so a period crossing a tariff change
 * is split and each slice is priced under its own profile (reusing the R4 pricer
 * with per-interval energy + the site timezone). Returns the summed pricing plus
 * the profile effective at the period start (stored as the reconciliation's FK).
 */
async function priceRoleOverPeriod(
  siteId: string,
  role: "landlord" | "legal_ceiling",
  period: { periodStart: Date; periodEnd: Date; boundaryInclusivity: string },
  periodIntervals: Array<typeof demandIntervals.$inferSelect>,
  timezone: string,
): Promise<{ pricing: PricingBreakdown; primaryProfileId: string } | null> {
  const allAssignments = await db.query.siteTariffAssignments.findMany({
    where: and(eq(siteTariffAssignments.siteId, siteId), eq(siteTariffAssignments.role, role)),
  });

  const overlapping = allAssignments
    .filter(
      (a) =>
        a.effectiveFrom.getTime() < period.periodEnd.getTime() &&
        (!a.effectiveTo || a.effectiveTo.getTime() > period.periodStart.getTime()),
    )
    .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());

  if (overlapping.length === 0) return null;

  // The assignment effective at instant t = the latest one whose effectiveFrom
  // is <= t. Intervals before the earliest overlapping assignment fall to it.
  const pickAssignment = (t: Date) => {
    let chosen = overlapping[0];
    for (const a of overlapping) {
      if (a.effectiveFrom.getTime() <= t.getTime()) chosen = a;
      else break;
    }
    return chosen;
  };

  type Assignment = (typeof overlapping)[number];
  const groups = new Map<string, { assignment: Assignment; intervals: typeof periodIntervals }>();
  for (const interval of periodIntervals) {
    const assignment = pickAssignment(interval.intervalStart);
    const group = groups.get(assignment.id) ?? { assignment, intervals: [] };
    group.intervals.push(interval);
    groups.set(assignment.id, group);
  }
  // No intervals in the period: still price the period-start assignment once so
  // period-level charges (fixed/ancillary) are applied.
  if (groups.size === 0) {
    const assignment = pickAssignment(period.periodStart);
    groups.set(assignment.id, { assignment, intervals: [] });
  }

  const segments: Array<{ usage: UsageData; profile: TariffProfile }> = [];
  for (const { assignment, intervals } of groups.values()) {
    const profile = await buildTariffProfile(assignment.tariffProfileId);
    if (!profile) continue;
    let activeKwh = 0;
    let maxDemandKva = 0;
    let reactiveKvarh = 0;
    const intervalStarts: Date[] = [];
    const intervalActiveKwh: number[] = [];
    for (const iv of intervals) {
      const active = iv.activeEnergyKwh ? Number(iv.activeEnergyKwh) : 0;
      activeKwh += active;
      if (iv.avgDemandKva) maxDemandKva = Math.max(maxDemandKva, Number(iv.avgDemandKva));
      if (iv.reactiveEnergyKvarh) reactiveKvarh += Number(iv.reactiveEnergyKvarh);
      intervalStarts.push(iv.intervalStart);
      intervalActiveKwh.push(active);
    }
    segments.push({
      usage: {
        activeKwh,
        maxDemandKva,
        reactiveKvarh,
        intervalStarts,
        intervalActiveKwh,
        timezone,
      },
      profile,
    });
  }

  return {
    pricing: segments.length > 0 ? priceSegments(segments) : emptyBreakdown(),
    primaryProfileId: pickAssignment(period.periodStart).tariffProfileId,
  };
}

// Materialize a period's demand_intervals from the RAW `readings` table the Pi writes to,
// so reconciliation's measured side reflects real metering. Per meter, derive boundary-correct
// clock-aligned intervals (energy conserved across boundaries, same method as
// aggregateDemandIntervals) and upsert them — idempotent, and a no-op when the site has no raw
// samples in the window (e.g. tests that seed demand_intervals directly). This is the bridge
// that lets billing read raw readings without changing the proven pricing code below.
async function materializeDemandIntervalsFromRaw(
  billingPeriod: { siteId: string; periodStart: Date; periodEnd: Date; demandIntervalMinutes: number },
): Promise<void> {
  const meterRows = await db
    .select({ id: meters.id })
    .from(meters)
    .where(eq(meters.siteId, billingPeriod.siteId));

  for (const m of meterRows) {
    const rawRows = await fetchRawReadings([m.id], {
      from: billingPeriod.periodStart,
      to: billingPeriod.periodEnd,
    });
    if (rawRows.length === 0) continue;

    const derived = deriveMeterIntervals(rawRows, billingPeriod.demandIntervalMinutes);
    if (derived.length === 0) continue;

    await db
      .insert(demandIntervals)
      .values(
        derived.map((iv) => ({
          meterId: m.id,
          siteId: billingPeriod.siteId,
          intervalStart: iv.intervalStart,
          intervalMinutes: iv.intervalMinutes,
          activeEnergyKwh: iv.activeEnergyKwh,
          reactiveEnergyKvarh: iv.reactiveEnergyKvarh,
          avgDemandKw: iv.avgDemandKw,
          avgDemandKva: iv.avgDemandKva,
          avgPowerFactor: null,
          sampleCount: iv.sampleCount,
          expectedSamples: iv.expectedSamples,
          isComplete: iv.isComplete,
          source: "live" as const,
        })),
      )
      .onConflictDoUpdate({
        target: [demandIntervals.meterId, demandIntervals.intervalStart, demandIntervals.intervalMinutes],
        set: {
          activeEnergyKwh: sql`excluded.active_energy_kwh`,
          reactiveEnergyKvarh: sql`excluded.reactive_energy_kvarh`,
          avgDemandKw: sql`excluded.avg_demand_kw`,
          avgDemandKva: sql`excluded.avg_demand_kva`,
          sampleCount: sql`excluded.sample_count`,
          expectedSamples: sql`excluded.expected_samples`,
          isComplete: sql`excluded.is_complete`,
        },
      });
  }
}

// Core reconciliation generation. The caller must have already checked site
// access. Computes the NEXT version for the period so a regeneration (after
// Reopen) never overwrites a prior version. A freshly generated recon is
// 'provisional' (schema default) — visible to the customer immediately, but the
// sealed dispute PDF only unlocks after Sparks QA sign-off ('reviewed').
async function runReconciliationForPeriod(
  billingPeriodId: string,
): Promise<{ reconId: string; status: "draft"; version: number }> {
  const billingPeriod = await db.query.billingPeriods.findFirst({
    where: eq(billingPeriods.id, billingPeriodId),
  });

  if (!billingPeriod) {
    throw new Error("Billing period not found");
  }

  const site = await db.query.sites.findFirst({
    where: eq(sites.id, billingPeriod.siteId),
  });

  if (!site) {
    throw new PreconditionError("Site not found");
  }

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.billingPeriodId, billingPeriodId),
  });

  if (!invoice) {
    throw new PreconditionError(
      "No invoice found for this billing period. Upload and lock an invoice first.",
    );
  }

  // Guard (docs/02 §6): only a locked invoice's confirmed totals are authoritative.
  // Refuse to generate a dispute-grade reconciliation against unconfirmed numbers.
  if (invoice.status !== "locked") {
    throw new ForbiddenError("Cannot generate the bill check until the invoice is locked");
  }

  // Bridge: derive this period's demand_intervals from the raw `readings` the Pi writes,
  // so the measured side below is sourced from actual metering (no-op if none / already done).
  await materializeDemandIntervalsFromRaw(billingPeriod);

  // Gather measured data from demand intervals within the billing period
  const allIntervals = await db
    .select()
    .from(demandIntervals)
    .where(and(eq(demandIntervals.siteId, billingPeriod.siteId)));

  const intervals = allIntervals.filter((i) => instantInPeriod(i.intervalStart, billingPeriod));

  // Calculate totals
  let totalActiveKwh = 0;
  let maxDemandKva = 0;
  let totalReactiveKvarh = 0;

  for (const interval of intervals) {
    if (interval.activeEnergyKwh) {
      totalActiveKwh += Number(interval.activeEnergyKwh);
    }
    if (interval.avgDemandKva) {
      maxDemandKva = Math.max(maxDemandKva, Number(interval.avgDemandKva));
    }
    if (interval.reactiveEnergyKvarh) {
      totalReactiveKvarh += Number(interval.reactiveEnergyKvarh);
    }
  }

  // Gather data gaps — scoped to the billing-period window (docs/02 R5): a gap
  // only flags THIS period's integrity if it starts inside the period. Querying
  // by siteId alone would let every historical gap inflate this month's flag.
  const allGaps = await db.query.dataGaps.findMany({
    where: eq(dataGaps.siteId, billingPeriod.siteId),
  });
  const gaps = allGaps.filter((g) => instantInPeriod(g.gapStart, billingPeriod));

  const gapCount = gaps.length;
  let gapMinutesTotal = 0;
  for (const gap of gaps) {
    gapMinutesTotal += gap.durationMinutes;
  }

  // Price landlord + legal-ceiling tariffs using the assignment(s) EFFECTIVE
  // during the period (splitting on effective-date changes) with per-interval
  // energy + the site timezone, so R4's TOU/seasonal pricing applies end-to-end.
  // No landlord tariff on file is NOT fatal — we still produce a reconciliation from
  // the measured usage and the billed charges, with the "expected" side left pending
  // for Sparks to determine. This keeps every submitted bill reviewable and sendable.
  const landlordResult = await priceRoleOverPeriod(
    billingPeriod.siteId,
    "landlord",
    billingPeriod,
    intervals,
    site.timezone,
  );
  const ceilingResult = await priceRoleOverPeriod(
    billingPeriod.siteId,
    "legal_ceiling",
    billingPeriod,
    intervals,
    site.timezone,
  );

  // Generate reconciliation data
  const reconData = await generateReconciliation(
    billingPeriod,
    site,
    {
      activeKwh: totalActiveKwh,
      maxDemandKva,
      reactiveKvarh: totalReactiveKvarh,
    },
    landlordResult ? landlordResult.pricing : null,
    ceilingResult ? ceilingResult.pricing : null,
    {
      confirmedActiveCents: invoice.confirmedActiveCents,
      confirmedDemandCents: invoice.confirmedDemandCents,
      confirmedReactiveCents: invoice.confirmedReactiveCents,
      confirmedFixedCents: invoice.confirmedFixedCents,
      confirmedTotalCents: invoice.confirmedTotalCents,
    },
    { gapCount, gapMinutesTotal },
  );

  // Version: next after any prior recon for this period (never overwrite).
  const priorVersions = await db.query.reconciliations.findMany({
    where: eq(reconciliations.billingPeriodId, billingPeriodId),
    columns: { version: true },
  });
  const version = priorVersions.reduce((m, r) => Math.max(m, r.version), 0) + 1;

  // Write reconciliation to database
  const reconId = randomUUID();
  await db.insert(reconciliations).values({
    id: reconId,
    siteId: billingPeriod.siteId,
    invoiceId: invoice.id,
    billingPeriodId,
    billingPeriodStart: billingPeriod.periodStart,
    billingPeriodEnd: billingPeriod.periodEnd,
    boundaryInclusivity: billingPeriod.boundaryInclusivity,
    demandIntervalMinutes: billingPeriod.demandIntervalMinutes,
    landlordTariffProfileId: landlordResult?.primaryProfileId ?? null,
    legalCeilingTariffProfileId: ceilingResult?.primaryProfileId || null,
    measuredActiveKwh: reconData.measuredActiveKwh.toString(),
    measuredMaxDemandKva: reconData.measuredMaxDemandKva.toString(),
    measuredReactiveKvarh: reconData.measuredReactiveKvarh.toString(),
    expectedLandlordCents: reconData.expectedLandlordCents,
    expectedCeilingCents: reconData.expectedCeilingCents,
    chargedTotalCents: reconData.chargedTotalCents,
    discrepancyVsLandlordCents: reconData.discrepancyVsLandlordCents,
    discrepancyVsCeilingCents: reconData.discrepancyVsCeilingCents,
    dataIntegrityStatus: reconData.dataIntegrityStatus,
    gapCount: reconData.gapCount,
    gapMinutesTotal: reconData.gapMinutesTotal,
    breakdown: reconData.breakdown,
    status: "draft",
    version,
    generatedAt: new Date(),
  });

  return { reconId, status: "draft", version };
}

export async function reconciliationGenerate(ctx: AuthContext, input: unknown) {
  const parsed = reconciliationGenerateInput.parse(input);

  const billingPeriod = await db.query.billingPeriods.findFirst({
    where: eq(billingPeriods.id, parsed.billingPeriodId),
  });
  if (!billingPeriod) {
    throw new Error("Billing period not found");
  }
  await requireSiteEditor(ctx, billingPeriod.siteId);

  return runReconciliationForPeriod(parsed.billingPeriodId);
}

export async function reconciliationGet(ctx: AuthContext, input: unknown) {
  const parsed = reconciliationGetInput.parse(input);

  const recon = await db.query.reconciliations.findFirst({
    where: eq(reconciliations.id, parsed.reconId),
  });

  if (!recon) {
    throw new Error("Bill check not found");
  }

  await requireSiteAccess(ctx, recon.siteId);

  // Component-by-component comparison, recomputed from the stored breakdown so it
  // is available even for reconciliations generated before it was added.
  const bd = recon.breakdown as {
    landlord?: { pricing?: PricingBreakdown };
    ceiling?: { pricing?: PricingBreakdown };
    invoice?: {
      confirmedActiveCents: number | null;
      confirmedDemandCents: number | null;
      confirmedReactiveCents: number | null;
      confirmedFixedCents: number | null;
    };
  } | null;
  const components =
    bd?.landlord?.pricing && bd.invoice
      ? buildComponentComparison(bd.landlord.pricing, bd.ceiling?.pricing ?? null, bd.invoice)
      : [];

  return { ...recon, components };
}

export async function reconciliationList(ctx: AuthContext, input: unknown) {
  const parsed = reconciliationListInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const rows = await db.query.reconciliations.findMany({
    where: eq(reconciliations.siteId, parsed.siteId),
    limit: parsed.limit || 50,
    offset: parsed.offset || 0,
  });

  return { reconciliations: rows, total: rows.length };
}

export async function reconciliationListVersions(ctx: AuthContext, input: unknown) {
  const parsed = reconciliationListVersionsInput.parse(input);

  const billingPeriod = await db.query.billingPeriods.findFirst({
    where: eq(billingPeriods.id, parsed.billingPeriodId),
  });

  if (!billingPeriod) {
    throw new Error("Billing period not found");
  }

  await requireSiteAccess(ctx, billingPeriod.siteId);

  const versions = await db.query.reconciliations.findMany({
    where: eq(reconciliations.billingPeriodId, parsed.billingPeriodId),
  });

  return { versions };
}

export async function reconciliationFinalize(ctx: AuthContext, input: unknown) {
  const parsed = reconciliationFinalizeInput.parse(input);

  const recon = await db.query.reconciliations.findFirst({
    where: eq(reconciliations.id, parsed.reconId),
  });

  if (!recon) {
    throw new Error("Bill check not found");
  }

  await requireSiteEditor(ctx, recon.siteId);

  if (!recon.invoiceId) {
    throw new Error("Bill check has no associated invoice");
  }

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, recon.invoiceId),
  });

  if (!invoice) {
    throw new Error("Associated invoice not found");
  }

  if (invoice.status !== "locked") {
    throw new ForbiddenError("Cannot finalize the bill check until the invoice is locked");
  }

  await db
    .update(reconciliations)
    .set({ status: "final" })
    .where(eq(reconciliations.id, parsed.reconId));

  return { reconId: parsed.reconId, status: "final" };
}

// Generate (or regenerate) the sealed dispute-ready PDF for a reconciliation.
// Site-access guarded; runs the report worker off the request path (renders,
// hashes, persists to object storage, bumps version, writes an audit_log entry,
// and refuses to seal an attorney-unvalidated legal_ceiling tariff).
export async function reconciliationGeneratePdf(ctx: AuthContext, input: unknown) {
  const parsed = reconciliationGeneratePdfInput.parse(input);

  const recon = await db.query.reconciliations.findFirst({
    where: eq(reconciliations.id, parsed.reconId),
  });

  if (!recon) {
    throw new Error("Bill check not found");
  }

  await requireSiteEditor(ctx, recon.siteId);

  // The meter-verified report is the legal output — it only unlocks once Sparks QA
  // has signed the bill check off. While it is provisional (or flagged) the
  // customer still sees the numbers on-screen, but no verified evidence is produced.
  if (recon.reviewStatus !== "reviewed") {
    throw new ForbiddenError(
      "We're still checking this bill. The meter-verified report unlocks once it has been verified.",
    );
  }

  // A meter-verified report with no metered data in the period is indefensible —
  // refuse to seal it (see report-guards).
  await assertMeteredDataInPeriod(recon);

  const result = await generateReportPdf(parsed.reconId, ctx.userId);

  return {
    reconId: parsed.reconId,
    pdfStorageKey: result.pdfStorageKey,
    pdfHash: result.pdfHash,
    version: result.version,
  };
}

export async function reportGetPdf(ctx: AuthContext, input: unknown) {
  const parsed = reportGetPdfInput.parse(input);

  const recon = await db.query.reconciliations.findFirst({
    where: eq(reconciliations.id, parsed.reconId),
  });

  if (!recon) {
    throw new Error("Bill check not found");
  }

  await requireSiteEditor(ctx, recon.siteId);

  if (!recon.pdfStorageKey || !recon.pdfHash) {
    throw new Error(
      "The report has not been generated for this bill check. Call reconciliation.generatePdf first.",
    );
  }

  // The stored bytes must actually exist — surface a missing object loudly rather
  // than handing back a URL that 404s.
  if (!(await objectExists(recon.pdfStorageKey))) {
    throw new Error(
      `Stored PDF object is missing for reconciliation ${parsed.reconId} (key ${recon.pdfStorageKey}). Regenerate the PDF.`,
    );
  }

  // Short-lived signed URL (R2 presigned GET, or a capability URL served by
  // GET /reports/file on the filesystem backend).
  const presignedUrl = await signObjectUrl(recon.pdfStorageKey, 3600);

  return {
    reconId: parsed.reconId,
    pdfStorageKey: recon.pdfStorageKey,
    pdfHash: recon.pdfHash,
    presignedUrl,
    generatedAt: recon.generatedAt,
    version: recon.version,
  };
}

/* ─────────────── Invoices ─────────────── */

export async function invoicesCreateUpload(ctx: AuthContext, input: unknown) {
  const parsed = invoicesCreateUploadInput.parse(input);
  await requireSiteEditor(ctx, parsed.siteId);

  const billingPeriod = await db.query.billingPeriods.findFirst({
    where: eq(billingPeriods.id, parsed.billingPeriodId),
  });

  if (!billingPeriod) {
    throw new Error("Billing period not found");
  }

  if (billingPeriod.siteId !== parsed.siteId) {
    throw new ForbiddenError("Billing period does not belong to this site");
  }

  const fileHash = randomBytes(32).toString("hex");
  const fileStorageKey = `invoices/${parsed.siteId}/${parsed.billingPeriodId}/${randomUUID()}.pdf`;

  const result = await db
    .insert(landlordInvoices)
    .values({
      siteId: parsed.siteId,
      billingPeriodId: parsed.billingPeriodId,
      billingPeriodStart: billingPeriod.periodStart,
      billingPeriodEnd: billingPeriod.periodEnd,
      fileStorageKey,
      fileHash,
      status: "uploaded",
      uploadedByUserId: ctx.userId,
    })
    .returning();

  const invoice = result[0];

  const presignedUrl = `https://r2.example.com/presigned?key=${fileStorageKey}&hash=${fileHash}`;

  return {
    invoiceId: invoice.id,
    presignedUrl,
    fileHash,
  };
}

// Upload an invoice PDF and parse it with Claude in one step (site-access guarded).
// Stores the original PDF in object storage, then extracts line items via
// parseInvoiceWithClaude and persists them → status parsed_pending_confirm.
// Turn the invoice's printed (inclusive) period dates into half-open [start, end)
// instants. `endStr` is the last day billed, so the exclusive end is the next day.
// Falls back to the current calendar month when the parser found no dates.
function invoicePeriodBounds(
  startStr: string | null,
  endStr: string | null,
): { start: Date; end: Date } {
  if (startStr && endStr) {
    const start = new Date(`${startStr}T00:00:00Z`);
    const end = new Date(`${endStr}T00:00:00Z`);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
      end.setUTCDate(end.getUTCDate() + 1); // inclusive last day → exclusive next-day midnight
      if (end > start) return { start, end };
    }
  }
  const now = new Date();
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

// Find (by siteId + start) or create an invoice-derived billing period for a site.
async function findOrCreateInvoicePeriod(
  siteId: string,
  start: Date,
  end: Date,
  demandIntervalMinutes: number,
) {
  const existing = await db.query.billingPeriods.findFirst({
    where: and(eq(billingPeriods.siteId, siteId), eq(billingPeriods.periodStart, start)),
  });
  if (existing) {
    // Keep the end in sync — otherwise editing an invoice's period end (which keeps
    // the same start) would silently no-op, matching the old period and dropping the
    // change ("Save period does nothing").
    if (existing.periodEnd.getTime() !== end.getTime()) {
      const [updated] = await db
        .update(billingPeriods)
        .set({
          periodEnd: end,
          label: start.toLocaleString("en-ZA", { month: "long", year: "numeric" }),
        })
        .where(eq(billingPeriods.id, existing.id))
        .returning();
      return updated;
    }
    return existing;
  }
  const [created] = await db
    .insert(billingPeriods)
    .values({
      siteId,
      periodStart: start,
      periodEnd: end,
      boundaryInclusivity: "half_open",
      demandIntervalMinutes,
      label: start.toLocaleString("en-ZA", { month: "long", year: "numeric" }),
      source: "invoice_derived",
      status: "open",
    })
    .returning();
  return created;
}

// Lay down the concrete billing_periods rows a saved cycle implies, over the
// site's data history (earliest reading → now, capped). This is what makes
// saving the cycle in settings actually populate the "energy by billing period"
// chart and give the reconciliation/invoice flows real periods to pick — not
// just the live "to date" card.
//
// Safety: only ever touches its OWN `generated` rows. It first clears stale
// generated periods (from a previous policy) that nothing references, then fills
// gaps — any period authored by an invoice or a human (invoice_derived/manual),
// or a generated one an invoice/reconciliation points at, is left untouched, and
// no new period is created where it would overlap a surviving one.
async function materializePolicyPeriods(
  siteId: string,
  policy: { recurrence: BillingPeriodPolicy["recurrence"]; anchorDay?: number },
  demandIntervalMinutes: number,
): Promise<{ created: number }> {
  const meterIds = await siteMeterIds(siteId);
  if (meterIds.length === 0) return { created: 0 };

  // Earliest sample bounds how far back to generate; no readings → nothing to bucket.
  const idList = sql.join(
    meterIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const res = await db.execute(
    sql`SELECT MIN(measured_at) AS earliest FROM readings WHERE meter_id IN (${idList})`,
  );
  const earliestRaw = (res.rows[0] as { earliest: string | Date | null } | undefined)?.earliest;
  if (!earliestRaw) return { created: 0 };
  const earliest = new Date(earliestRaw);
  const now = new Date();

  // Drop our own stale generated rows so a changed cycle regenerates instead of
  // being blocked by last cycle's periods. Never delete referenced ones (FK) or
  // periods authored by invoices/humans.
  await db.execute(sql`
    DELETE FROM billing_periods bp
    WHERE bp.site_id = ${siteId}
      AND bp.source = 'generated'
      AND NOT EXISTS (SELECT 1 FROM landlord_invoices li WHERE li.billing_period_id = bp.id)
      AND NOT EXISTS (SELECT 1 FROM reconciliations r WHERE r.billing_period_id = bp.id)
  `);

  // Walk aligned periods backward from the current one until the earliest sample
  // is covered, capped so a long history can't generate unbounded rows.
  const MAX_PERIODS = 60;
  const windows: Array<{ periodStart: Date; periodEnd: Date }> = [];
  let cursor = now;
  for (let i = 0; i < MAX_PERIODS; i++) {
    const w = resolveCurrentPeriod(policy, cursor);
    windows.unshift(w);
    if (w.periodStart <= earliest) break;
    cursor = new Date(w.periodStart.getTime() - 1);
  }

  // Skip any window overlapping a surviving period (invoice/manual/referenced).
  const survivors = await db.query.billingPeriods.findMany({
    where: eq(billingPeriods.siteId, siteId),
    columns: { periodStart: true, periodEnd: true },
  });
  const overlaps = (w: { periodStart: Date; periodEnd: Date }) =>
    survivors.some((p) => w.periodStart < p.periodEnd && p.periodStart < w.periodEnd);

  const toInsert = windows.filter((w) => !overlaps(w));
  if (toInsert.length === 0) return { created: 0 };

  await db.insert(billingPeriods).values(
    toInsert.map((w) => ({
      siteId,
      periodStart: w.periodStart,
      periodEnd: w.periodEnd,
      boundaryInclusivity: "half_open" as const,
      demandIntervalMinutes,
      label: w.periodStart.toLocaleString("en-ZA", { month: "long", year: "numeric" }),
      source: "generated" as const,
      status: "open" as const,
    })),
  );
  return { created: toInsert.length };
}

// Upload an invoice and start parsing ASYNCHRONOUSLY. Parsing calls out to Claude
// (and poppler) and can take seconds-to-minutes on scanned bills, which is too long
// to hold an HTTP request open (the client would spin and the edge could time out).
// So we store the PDF, create the invoice row in a "parsing" state, kick the parse
// off in the background, and return immediately. The client polls invoices.get and
// a completion alert lands in the inbox when it finishes. See runInvoiceParse.
export async function invoicesUploadAndParse(ctx: AuthContext, input: unknown) {
  const parsed = invoicesUploadAndParseInput.parse(input);
  await requireSiteEditor(ctx, parsed.siteId);

  const site = await db.query.sites.findFirst({ where: eq(sites.id, parsed.siteId) });
  if (!site) {
    throw new PreconditionError("Site not found");
  }

  const pdfBuffer = Buffer.from(parsed.contentBase64, "base64");
  if (pdfBuffer.length === 0) {
    throw new Error("Uploaded file is empty");
  }

  // Store the PDF up front (fast) so the row references it and the background job
  // (and any retry) can re-read it. The real billing period isn't known until the
  // parse runs, so create the row with placeholder period dates it will overwrite.
  const fileHash = createHash("sha256").update(pdfBuffer).digest("hex");
  const fileStorageKey = `invoices/${parsed.siteId}/pending/${randomUUID()}.pdf`;
  await putObject(fileStorageKey, pdfBuffer, "application/pdf");

  const placeholder = new Date();
  const [invoice] = await db
    .insert(landlordInvoices)
    .values({
      siteId: parsed.siteId,
      billingPeriodStart: placeholder,
      billingPeriodEnd: placeholder,
      fileStorageKey,
      fileHash,
      status: "uploaded",
      uploadedByUserId: ctx.userId,
    })
    .returning();

  // Fire-and-forget: the Railway server is a persistent process, so the parse keeps
  // running after we respond. Errors are recorded on the row (parseError) by
  // runInvoiceParse itself; the .catch here is just a last-resort log.
  void runInvoiceParse(invoice.id).catch((err) =>
    console.error(`[upload] background parse crashed for invoice ${invoice.id}:`, err),
  );

  return { invoiceId: invoice.id, status: "parsing" as const };
}

// Background worker: read the stored PDF, parse it with Claude, detect the billing
// period, persist the line items, and notify the customer. Records a failure reason
// on the invoice (parseError) and reverts it to "uploaded" (retryable) on any error.
// Safe to call fire-and-forget; it owns its own error handling.
async function runInvoiceParse(invoiceId: string): Promise<void> {
  const traceId = randomUUID().slice(0, 8);
  const log = (msg: string) => console.log(`[parse ${traceId}] invoice=${invoiceId} ${msg}`);

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, invoiceId),
  });
  if (!invoice) {
    log("not found — skipping");
    return;
  }
  const site = await db.query.sites.findFirst({ where: eq(sites.id, invoice.siteId) });

  await db
    .update(landlordInvoices)
    .set({ status: "parsing", parseError: null })
    .where(eq(landlordInvoices.id, invoiceId));

  try {
    log("reading stored pdf");
    const pdfBuffer = await getObject(invoice.fileStorageKey);
    const parsedInvoice = await parseInvoiceWithClaude(pdfBuffer);
    log(`parsed ${parsedInvoice.lineItems.length} line items, model=${parsedInvoice.parseModel}`);

    const { start, end } = invoicePeriodBounds(parsedInvoice.periodStart, parsedInvoice.periodEnd);
    const period = await findOrCreateInvoicePeriod(
      invoice.siteId,
      start,
      end,
      site?.demandIntervalMinutes ?? 30,
    );
    await db
      .update(landlordInvoices)
      .set({
        billingPeriodId: period.id,
        billingPeriodStart: period.periodStart,
        billingPeriodEnd: period.periodEnd,
      })
      .where(eq(landlordInvoices.id, invoiceId));

    // persistParsedInvoice flips status to "parsed_pending_confirm" and inserts lines.
    await persistParsedInvoice(invoiceId, parsedInvoice);
    log("done — pending confirm");

    await dispatchInvoiceParsed({
      invoiceId,
      siteId: invoice.siteId,
      organizationId: site?.organizationId ?? "",
      siteName: site?.name ?? "your site",
      ok: true,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`FAILED: ${message}`);
    await db
      .update(landlordInvoices)
      .set({ status: "uploaded", parseError: message })
      .where(eq(landlordInvoices.id, invoiceId));

    await dispatchInvoiceParsed({
      invoiceId,
      siteId: invoice.siteId,
      organizationId: site?.organizationId ?? "",
      siteName: site?.name ?? "your site",
      ok: false,
      errorMessage: message,
    });
  }
}

// Re-run parsing after a failure (or if it got stuck). Clears the error and kicks
// the background job off again against the already-stored PDF.
export async function invoicesRetryParse(ctx: AuthContext, input: unknown) {
  const parsed = invoicesRetryParseInput.parse(input);

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, parsed.invoiceId),
  });
  if (!invoice) {
    throw new PreconditionError("Invoice not found");
  }
  await requireSiteEditor(ctx, invoice.siteId);
  if (invoice.status !== "uploaded" && invoice.status !== "parsing") {
    throw new ForbiddenError("This invoice has already been parsed.");
  }

  await db
    .update(landlordInvoices)
    .set({ status: "uploaded", parseError: null })
    .where(eq(landlordInvoices.id, parsed.invoiceId));

  void runInvoiceParse(parsed.invoiceId).catch((err) =>
    console.error(`[retry] background parse crashed for invoice ${parsed.invoiceId}:`, err),
  );

  return { invoiceId: parsed.invoiceId, status: "parsing" as const };
}

// Correct the billing period on an invoice (dates come from the invoice; the user
// can fix them in review before locking). Input dates are inclusive; stored as a
// half-open period.
export async function invoicesSetPeriod(ctx: AuthContext, input: unknown) {
  const parsed = invoicesSetPeriodInput.parse(input);

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, parsed.invoiceId),
  });
  if (!invoice) {
    throw new PreconditionError("Invoice not found");
  }
  await requireSiteEditor(ctx, invoice.siteId);
  if (invoice.status !== "parsed_pending_confirm" && invoice.status !== "uploaded") {
    throw new ForbiddenError(
      "The billing period can only be changed before the invoice is confirmed",
    );
  }

  const start = new Date(
    Date.UTC(
      parsed.periodStart.getUTCFullYear(),
      parsed.periodStart.getUTCMonth(),
      parsed.periodStart.getUTCDate(),
    ),
  );
  const endExclusive = new Date(
    Date.UTC(
      parsed.periodEnd.getUTCFullYear(),
      parsed.periodEnd.getUTCMonth(),
      parsed.periodEnd.getUTCDate() + 1,
    ),
  );
  if (endExclusive <= start) {
    throw new PreconditionError("The period end must be on or after the period start");
  }

  const site = await db.query.sites.findFirst({ where: eq(sites.id, invoice.siteId) });
  const period = await findOrCreateInvoicePeriod(
    invoice.siteId,
    start,
    endExclusive,
    site?.demandIntervalMinutes ?? 30,
  );

  await db
    .update(landlordInvoices)
    .set({
      billingPeriodId: period.id,
      billingPeriodStart: period.periodStart,
      billingPeriodEnd: period.periodEnd,
    })
    .where(eq(landlordInvoices.id, parsed.invoiceId));

  // Reflect the period the customer entered on the site's Billing cycle setting —
  // to them these are the same thing, so Settings → Billing cycle should match. We
  // infer a day-of-month cycle anchored on the period's start day. Only rewrite when
  // it actually differs, so re-saving the same dates doesn't churn policy versions.
  const anchorDay = start.getUTCDate();
  const currentPolicy = await db.query.billingCyclePolicies.findFirst({
    where: and(
      eq(billingCyclePolicies.siteId, invoice.siteId),
      isNull(billingCyclePolicies.effectiveTo),
    ),
  });
  if (
    !currentPolicy ||
    currentPolicy.recurrence !== "day_of_month" ||
    currentPolicy.anchorDay !== anchorDay
  ) {
    if (currentPolicy) {
      await db
        .update(billingCyclePolicies)
        .set({ effectiveTo: new Date() })
        .where(eq(billingCyclePolicies.id, currentPolicy.id));
    }
    await db.insert(billingCyclePolicies).values({
      id: randomUUID(),
      siteId: invoice.siteId,
      recurrence: "day_of_month",
      anchorDay,
      version: (currentPolicy?.version ?? 0) + 1,
    });
  }

  return {
    invoiceId: parsed.invoiceId,
    billingPeriodStart: period.periodStart,
    billingPeriodEnd: period.periodEnd,
  };
}

export async function invoicesGet(ctx: AuthContext, input: unknown) {
  const parsed = invoicesGetInput.parse(input);

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, parsed.invoiceId),
  });

  if (!invoice) {
    throw new Error("Invoice not found");
  }

  await requireSiteAccess(ctx, invoice.siteId);

  return invoice;
}

export async function invoicesList(ctx: AuthContext, input: unknown) {
  const parsed = invoicesListInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const invoices = await db.query.landlordInvoices.findMany({
    where: eq(landlordInvoices.siteId, parsed.siteId),
    limit: parsed.limit,
    offset: parsed.offset,
  });

  const total = (
    await db.query.landlordInvoices.findMany({
      where: eq(landlordInvoices.siteId, parsed.siteId),
    })
  ).length;

  return { invoices, total };
}

export async function invoicesListLineItems(ctx: AuthContext, input: unknown) {
  const parsed = invoicesListLineItemsInput.parse(input);

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, parsed.invoiceId),
  });

  if (!invoice) {
    throw new Error("Invoice not found");
  }

  await requireSiteAccess(ctx, invoice.siteId);

  const lineItems = await db.query.invoiceLineItems.findMany({
    where: eq(invoiceLineItems.invoiceId, parsed.invoiceId),
  });

  return { lineItems };
}

export async function invoicesUpdateLineItem(ctx: AuthContext, input: unknown) {
  const parsed = invoicesUpdateLineItemInput.parse(input);

  const lineItem = await db.query.invoiceLineItems.findFirst({
    where: eq(invoiceLineItems.id, parsed.lineItemId),
  });

  if (!lineItem) {
    throw new Error("Line item not found");
  }

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, lineItem.invoiceId),
  });

  if (!invoice) {
    throw new Error("Invoice not found");
  }

  await requireSiteEditor(ctx, invoice.siteId);

  if (invoice.status !== "parsed_pending_confirm") {
    throw new Error("Invoice must be in parsed_pending_confirm status to update line items");
  }

  const result = await db
    .update(invoiceLineItems)
    .set({
      confirmedCategory: parsed.confirmedCategory,
      confirmedValueCents: parsed.confirmedValueCents,
    })
    .where(eq(invoiceLineItems.id, parsed.lineItemId))
    .returning();

  return { lineItem: result[0] };
}

export async function invoicesConfirm(ctx: AuthContext, input: unknown) {
  const parsed = invoicesConfirmInput.parse(input);

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, parsed.invoiceId),
  });

  if (!invoice) {
    throw new Error("Invoice not found");
  }

  await requireSiteEditor(ctx, invoice.siteId);

  if (invoice.status !== "parsed_pending_confirm") {
    throw new Error("Invoice must be in parsed_pending_confirm status to confirm");
  }

  const result = await db
    .update(landlordInvoices)
    .set({
      status: "confirmed",
      confirmedActiveCents: parsed.confirmedActiveCents,
      confirmedDemandCents: parsed.confirmedDemandCents,
      confirmedReactiveCents: parsed.confirmedReactiveCents,
      confirmedFixedCents: parsed.confirmedFixedCents,
      confirmedTotalCents: parsed.confirmedTotalCents,
      confirmedByUserId: ctx.userId,
      confirmedAt: new Date(),
    })
    .where(eq(landlordInvoices.id, parsed.invoiceId))
    .returning();

  return { invoice: result[0] };
}

export async function invoicesLock(ctx: AuthContext, input: unknown) {
  const parsed = invoicesLockInput.parse(input);

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, parsed.invoiceId),
  });

  if (!invoice) {
    throw new Error("Invoice not found");
  }

  await requireSiteEditor(ctx, invoice.siteId);

  if (invoice.status !== "confirmed") {
    throw new Error("Invoice must be confirmed before locking");
  }

  const result = await db
    .update(landlordInvoices)
    .set({
      status: "locked",
      lockedAt: new Date(),
    })
    .where(eq(landlordInvoices.id, parsed.invoiceId))
    .returning();

  return { invoice: result[0] };
}

// Map a canonical component to the reconciliation bucket. The human-confirmed
// component (editable in review) is authoritative over the parser's guess.
function componentToBucket(
  component: string,
): "active" | "demand" | "reactive" | "fixed" | "other" {
  switch (component) {
    case "active_energy":
    case "generation":
      return "active";
    case "demand":
      return "demand";
    case "reactive_energy":
      return "reactive";
    case "network":
    case "service_fixed":
    case "levy_surcharge":
      return "fixed";
    default:
      return "other";
  }
}

/**
 * The overhaul's one action: persist the human-confirmed grouping for every line,
 * derive the reconcilable base from the tenant-electricity lines, lock the invoice
 * (the freeze point — automatic + invisible, so the numbers are pinned for the
 * legal record), and generate the reconciliation. The customer lands on the recon
 * immediately; it is 'provisional' until Sparks QA signs it off.
 */
export async function invoicesConfirmReconcile(ctx: AuthContext, input: unknown) {
  const parsed = invoicesConfirmReconcileInput.parse(input);

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, parsed.invoiceId),
  });
  if (!invoice) {
    throw new Error("Invoice not found");
  }
  await requireSiteEditor(ctx, invoice.siteId);

  // Editable up to lock; a locked invoice must be Reopened first.
  if (invoice.status === "locked") {
    throw new ForbiddenError("Invoice is locked. Reopen it before changing the grouping.");
  }

  const existing = await db.query.invoiceLineItems.findMany({
    where: eq(invoiceLineItems.invoiceId, parsed.invoiceId),
  });
  const byId = new Map(existing.map((l) => [l.id, l]));

  let active = 0;
  let demand = 0;
  let reactive = 0;
  let fixed = 0;
  let reconcilableTotal = 0;

  for (const line of parsed.lines) {
    if (!byId.has(line.lineItemId)) {
      throw new PreconditionError(`Line item ${line.lineItemId} does not belong to this invoice`);
    }
    const { category } = deriveLineCategory(line.component, byId.get(line.lineItemId)?.rawLabel ?? "");
    await db
      .update(invoiceLineItems)
      .set({
        confirmedUtility: line.utility,
        confirmedSupplyGroup: line.supplyGroup,
        confirmedComponent: line.component,
        confirmedCategory: category,
        confirmedValueCents: line.valueCents,
      })
      .where(eq(invoiceLineItems.id, line.lineItemId));

    // Reconcilable base = tenant electricity only.
    if (line.utility === "electricity" && line.supplyGroup === "tenant") {
      reconcilableTotal += line.valueCents;
      switch (componentToBucket(line.component)) {
        case "active":
          active += line.valueCents;
          break;
        case "demand":
          demand += line.valueCents;
          break;
        case "reactive":
          reactive += line.valueCents;
          break;
        case "fixed":
          fixed += line.valueCents;
          break;
      }
    }
  }

  // Confirm + lock (the freeze point) so the numbers the customer saw are pinned for
  // the review. Sending a bill to Sparks must NOT require the customer to have set up
  // a landlord tariff — Sparks assigns/verifies the tariff and produces the final
  // reconciliation during review. So reconciliation here is BEST-EFFORT: generate the
  // provisional recon now if everything's in place, otherwise defer it to Sparks. The
  // bill still gets sent for review either way.
  await db
    .update(landlordInvoices)
    .set({
      status: "locked",
      confirmedActiveCents: active,
      confirmedDemandCents: demand,
      confirmedReactiveCents: reactive,
      confirmedFixedCents: fixed,
      confirmedTotalCents: reconcilableTotal,
      confirmedByUserId: ctx.userId,
      confirmedAt: new Date(),
      lockedAt: new Date(),
    })
    .where(eq(landlordInvoices.id, parsed.invoiceId));

  let reconId: string | null = null;
  let version: number | null = null;
  let reconciliationDeferred = false;
  if (invoice.billingPeriodId) {
    try {
      const recon = await runReconciliationForPeriod(invoice.billingPeriodId);
      reconId = recon.reconId;
      version = recon.version;
    } catch (err) {
      // e.g. no landlord tariff assigned yet — fine, Sparks handles it during review.
      reconciliationDeferred = true;
      console.log(
        `[confirmReconcile] reconciliation deferred to Sparks for invoice ${parsed.invoiceId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  } else {
    reconciliationDeferred = true;
  }

  return {
    reconId,
    version,
    reviewStatus: "provisional" as const,
    reconcilableTotalCents: reconcilableTotal,
    reconciliationDeferred,
  };
}

// The customer's explicit "Send to Sparks for review" — records the request. Every
// reconciliation is already queued for QA on generation; this flags the customer's
// ask (and can carry a note) so the operator can prioritise it.
export async function invoicesRequestReview(ctx: AuthContext, input: unknown) {
  const parsed = invoicesRequestReviewInput.parse(input);

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, parsed.invoiceId),
  });
  if (!invoice) {
    throw new Error("Invoice not found");
  }
  await requireSiteEditor(ctx, invoice.siteId);

  await db
    .update(landlordInvoices)
    .set({ reviewRequestedAt: new Date() })
    .where(eq(landlordInvoices.id, parsed.invoiceId));

  // Attach the note to the latest recon for this invoice, if any, without changing
  // its review_status (Sparks still drives provisional → reviewed/flagged).
  if (parsed.note) {
    const latest = await db.query.reconciliations.findMany({
      where: eq(reconciliations.invoiceId, invoice.id),
    });
    const newest = latest.sort((a, b) => b.version - a.version)[0];
    if (newest) {
      await db
        .update(reconciliations)
        .set({ reviewNote: parsed.note })
        .where(eq(reconciliations.id, newest.id));
    }
  }

  // Notify the Sparks review inbox with the AI breakdown + the original PDF, so a
  // person can review it. Fire-and-forget: a failed email must not fail the send.
  void sendReviewRequestEmail(invoice, parsed.note ?? null).catch((err) =>
    console.error(`[review-email] failed for invoice ${parsed.invoiceId}:`, err),
  );

  // Confirm to the customer, in their Alerts inbox, that the bill is now with Sparks.
  const site = await db.query.sites.findFirst({ where: eq(sites.id, invoice.siteId) });
  void dispatchReviewSubmitted({
    invoiceId: invoice.id,
    siteId: invoice.siteId,
    organizationId: site?.organizationId ?? "",
    siteName: site?.name ?? "your site",
  });

  // And put it in the Sparks operators' Alerts inbox — so a submitted bill isn't
  // just a silent row in the review queue.
  void dispatchOperatorBillSubmitted({
    invoiceId: invoice.id,
    siteId: invoice.siteId,
    organizationId: site?.organizationId ?? "",
    siteName: site?.name ?? "a site",
    note: parsed.note ?? null,
  });

  return { invoiceId: parsed.invoiceId, reviewRequestedAt: new Date() };
}

// Run the AI tariff cross-reference for an ELECTRICITY bill. Eskom is treated as the
// national reference baseline: if a schedule matches the bill's own provider + period
// we use it directly; otherwise we fall back to the nearest Eskom schedule as context
// (rates shown as reference, not the bill's actual tariff), flagging the tariff year.
// Returns null only when it isn't applicable (no electricity charges).
async function computeTariffAnalysis(
  lineRows: (typeof invoiceLineItems.$inferSelect)[],
  periodStart: Date,
  periodEnd: Date,
): Promise<TariffAnalysis | null> {
  const charges = lineRows
    .filter((l) => (l.confirmedUtility ?? l.utility ?? "") === "electricity")
    .map((l) => ({
      rawLabel: l.rawLabel,
      unit: l.unit,
      quantity: l.quantity !== null ? Number(l.quantity) : null,
      rate: l.rate !== null ? Number(l.rate) : null,
      amountRand: (l.confirmedValueCents ?? l.parsedValueCents ?? 0) / 100,
    }));
  if (charges.length === 0) return null; // not an electricity bill — nothing to check

  const schedules = (await db.query.tariffSchedules.findMany()).filter((s) => s.extractedText);
  if (schedules.length === 0) {
    return {
      available: false,
      scheduleName: null,
      provider: null,
      note: "No reference tariff schedule with usable text is on file. Upload one (e.g. the Eskom Schedule of Standard Prices) in operator admin to enable rate checks.",
      lines: [],
    };
  }

  const labels = lineRows.map((l) => (l.rawLabel ?? "").toLowerCase()).join(" | ");
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const covers = (s: (typeof schedules)[number]) =>
    s.effectiveFrom.getTime() <= periodEnd.getTime() &&
    (!s.effectiveTo || s.effectiveTo.getTime() >= periodStart.getTime());
  const providerNamed = (s: (typeof schedules)[number]) => labels.includes(s.provider.toLowerCase());
  const nearest = (list: typeof schedules) =>
    [...list].sort(
      (a, b) =>
        Math.abs(a.effectiveFrom.getTime() - periodEnd.getTime()) -
        Math.abs(b.effectiveFrom.getTime() - periodEnd.getTime()),
    )[0];

  // Infer the bill's own provider (for the reference caveat). Match common
  // abbreviations too — municipal bills print tariff codes like "JHB E LVD" or
  // "COJ", not the full city name, so a name-only match would miss them.
  const billProvider = /eskom/i.test(labels)
    ? "Eskom"
    : /johannesburg|city power|joburg|\bjhb\b|\bcoj\b/i.test(labels)
      ? "City of Johannesburg / City Power"
      : /tshwane|\btsh\b/i.test(labels)
        ? "City of Tshwane"
        : /ekurhuleni|\bekur\b/i.test(labels)
          ? "Ekurhuleni"
          : /cape town|\bcct\b/i.test(labels)
            ? "City of Cape Town"
            : "the municipality/utility";

  let schedule: (typeof schedules)[number];
  let basis: "direct" | "reference";
  let contextNote: string | null = null;

  const namedCovering = schedules.filter((s) => providerNamed(s) && covers(s));
  const named = schedules.filter((s) => providerNamed(s));
  if (namedCovering.length > 0) {
    schedule = nearest(namedCovering);
    basis = "direct";
  } else if (named.length > 0) {
    schedule = nearest(named);
    basis = "direct";
    contextNote = `Using the ${schedule.provider} schedule effective ${fmt(schedule.effectiveFrom)}; this bill covers ${fmt(periodStart)}–${fmt(periodEnd)}, so rates may be from a different tariff year (SA tariffs run Apr–Mar).`;
  } else {
    // No schedule for the bill's own provider → Eskom (preferred) as national baseline.
    const eskom = schedules.filter((s) => /eskom/i.test(s.provider));
    schedule = nearest(eskom.length > 0 ? eskom : schedules);
    basis = "reference";
    contextNote =
      `This bill is from ${billProvider}, not ${schedule.provider}. ${schedule.provider}'s rates are shown as a national reference baseline — indicative context, not the bill's actual tariff.` +
      (covers(schedule)
        ? ""
        : ` The schedule on file is effective ${fmt(schedule.effectiveFrom)}; the bill covers ${fmt(periodStart)}–${fmt(periodEnd)}.`);
  }

  return analyzeInvoiceTariffs({
    scheduleName: schedule.name,
    provider: schedule.provider,
    scheduleText: schedule.extractedText ?? "",
    charges,
    basis,
    billProvider,
    contextNote,
  });
}

// Assembles + sends the internal "please review this bill" email to the Sparks
// review inbox (SPARKS_REVIEW_EMAIL). No-op with a log if that env is unset.
async function sendReviewRequestEmail(
  invoice: typeof landlordInvoices.$inferSelect,
  note: string | null,
): Promise<void> {
  // SPARKS_REVIEW_EMAIL may be a comma-separated list so the whole Sparks team
  // (e.g. both brothers) receives every review request.
  const reviewInbox = (process.env.SPARKS_REVIEW_EMAIL ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (reviewInbox.length === 0) {
    console.warn("[review-email] SPARKS_REVIEW_EMAIL not set — skipping review email.");
    return;
  }

  const site = await db.query.sites.findFirst({ where: eq(sites.id, invoice.siteId) });
  const org = site
    ? await db.query.organization.findFirst({ where: eq(organization.id, site.organizationId) })
    : null;
  const uploader = invoice.uploadedByUserId
    ? await db.query.user.findFirst({ where: eq(user.id, invoice.uploadedByUserId) })
    : null;
  const lineRows = await db.query.invoiceLineItems.findMany({
    where: eq(invoiceLineItems.invoiceId, invoice.id),
  });

  let statedTotalCents: number | null = null;
  try {
    const raw =
      typeof invoice.parsedRaw === "string" ? JSON.parse(invoice.parsedRaw) : invoice.parsedRaw;
    if (raw && typeof raw.totalCents === "number") statedTotalCents = raw.totalCents;
  } catch {
    // leave null
  }

  // Cross-reference the bill's charges against a provider's published tariff schedule
  // (if one is on file that matches this bill). Best-effort — never blocks the email.
  const tariffAnalysis = await computeTariffAnalysis(
    lineRows,
    invoice.billingPeriodStart,
    invoice.billingPeriodEnd,
  ).catch((err) => {
    console.error(`[review-email] tariff analysis failed for invoice ${invoice.id}:`, err);
    return null;
  });

  const { subject, html } = billReviewRequestEmail({
    orgName: org?.name ?? "Customer",
    siteName: site?.name ?? "Site",
    customerEmail: uploader?.email ?? "unknown",
    reconcilableTotalCents: invoice.confirmedTotalCents ?? 0,
    statedTotalCents,
    periodStart: invoice.billingPeriodStart,
    periodEnd: invoice.billingPeriodEnd,
    note,
    lines: lineRows.map((l) => ({
      rawLabel: l.rawLabel,
      utility: l.confirmedUtility ?? l.utility ?? "other",
      supplyGroup: l.confirmedSupplyGroup ?? l.supplyGroup ?? "unknown",
      component: l.confirmedComponent ?? l.component ?? "other",
      unit: l.unit,
      quantity: l.quantity !== null ? Number(l.quantity) : null,
      rate: l.rate !== null ? Number(l.rate) : null,
      valueCents: l.confirmedValueCents ?? l.parsedValueCents ?? 0,
    })),
    adminUrl: `${process.env.WEB_URL || "http://localhost:3000"}/admin`,
    tariffAnalysis,
  });

  // Attach the original invoice PDF if the stored object is present.
  let attachments: { filename: string; content: Buffer }[] | undefined;
  try {
    if (await objectExists(invoice.fileStorageKey)) {
      const pdf = await getObject(invoice.fileStorageKey);
      attachments = [{ filename: `invoice-${invoice.id.slice(0, 8)}.pdf`, content: pdf }];
    }
  } catch (err) {
    console.warn(`[review-email] could not attach PDF for invoice ${invoice.id}:`, err);
  }

  await sendEmail({ to: reviewInbox, subject, html, attachments });
}

// Reopen a locked invoice so the grouping can be corrected and the reconciliation
// regenerated (as a new version). Explicit un-freeze — the audit trail keeps the
// prior locked numbers + any prior recon versions.
export async function invoicesReopen(ctx: AuthContext, input: unknown) {
  const parsed = invoicesReopenInput.parse(input);

  const invoice = await db.query.landlordInvoices.findFirst({
    where: eq(landlordInvoices.id, parsed.invoiceId),
  });
  if (!invoice) {
    throw new Error("Invoice not found");
  }
  await requireSiteEditor(ctx, invoice.siteId);

  if (invoice.status !== "locked") {
    throw new ForbiddenError("Only a locked invoice can be reopened");
  }

  const result = await db
    .update(landlordInvoices)
    .set({ status: "parsed_pending_confirm", lockedAt: null })
    .where(eq(landlordInvoices.id, parsed.invoiceId))
    .returning();

  return { invoice: result[0] };
}

/* ─────────────── Alerts (in-app inbox) ─────────────── */

// The signed-in user's in-app inbox: their app-channel deliveries joined to the
// alert. Newest first. Scoped by recipientUserId, so a user only sees their own.
export async function alertsList(ctx: AuthContext) {
  const rows = await db
    .select({
      deliveryId: alertDeliveries.id,
      alertId: alerts.id,
      title: alerts.title,
      message: alerts.message,
      severity: alerts.severity,
      type: alerts.type,
      siteId: alerts.siteId,
      payload: alerts.payload,
      createdAt: alerts.createdAt,
      readAt: alertDeliveries.readAt,
    })
    .from(alertDeliveries)
    .innerJoin(alerts, eq(alerts.id, alertDeliveries.alertId))
    .where(and(eq(alertDeliveries.recipientUserId, ctx.userId), eq(alertDeliveries.channel, "app")))
    .orderBy(desc(alerts.createdAt))
    .limit(100);

  return { alerts: rows };
}

export async function alertsUnreadCount(ctx: AuthContext) {
  const rows = await db
    .select({ id: alertDeliveries.id })
    .from(alertDeliveries)
    .where(
      and(
        eq(alertDeliveries.recipientUserId, ctx.userId),
        eq(alertDeliveries.channel, "app"),
        isNull(alertDeliveries.readAt),
      ),
    );
  return { count: rows.length };
}

// Marking a message read DELETES it from the recipient's inbox (product decision:
// a read message is done with, so it's removed rather than kept as a read row).
export async function alertsAcknowledge(ctx: AuthContext, input: unknown) {
  const parsed = alertsAcknowledgeInput.parse(input);
  await db
    .delete(alertDeliveries)
    .where(
      and(
        eq(alertDeliveries.id, parsed.deliveryId),
        eq(alertDeliveries.recipientUserId, ctx.userId),
      ),
    );
  return { ok: true };
}

// "Mark all read" clears the recipient's whole in-app inbox (see alertsAcknowledge —
// read = deleted).
export async function alertsMarkAllRead(ctx: AuthContext) {
  await db
    .delete(alertDeliveries)
    .where(
      and(
        eq(alertDeliveries.recipientUserId, ctx.userId),
        eq(alertDeliveries.channel, "app"),
      ),
    );
  return { ok: true };
}

// A short-lived signed URL for an alert's attached document (the operator's
// "description document"), scoped to a recipient of that alert.
export async function alertsAttachmentUrl(ctx: AuthContext, input: unknown) {
  const parsed = alertsAttachmentUrlInput.parse(input);

  const [row] = await db
    .select({ payload: alerts.payload })
    .from(alertDeliveries)
    .innerJoin(alerts, eq(alerts.id, alertDeliveries.alertId))
    .where(
      and(
        eq(alertDeliveries.alertId, parsed.alertId),
        eq(alertDeliveries.recipientUserId, ctx.userId),
      ),
    )
    .limit(1);

  if (!row) {
    throw new ForbiddenError("Alert not found for this user");
  }
  // An alert can carry several attachments. Collect the valid keys (new `attachments`
  // array + the legacy single `attachmentKey`); the requested key must be one of them so
  // a caller can't sign an arbitrary object.
  const payload = row.payload as
    | { attachments?: { key: string; name: string }[]; attachmentKey?: string | null }
    | null;
  const validKeys = [
    ...(payload?.attachments ?? []).map((a) => a.key),
    ...(payload?.attachmentKey ? [payload.attachmentKey] : []),
  ];
  const key = parsed.attachmentKey
    ? validKeys.includes(parsed.attachmentKey)
      ? parsed.attachmentKey
      : undefined
    : validKeys[0];
  if (!key || !(await objectExists(key))) {
    throw new PreconditionError("This attachment is not available.");
  }
  return { url: await signObjectUrl(key, 3600) };
}

/* ─────────────── Profile ─────────────── */

// Set the signed-in user's optional mobile number (used for the SMS nudge). When a NEW
// or CHANGED number is saved, send a one-time "welcome" text confirming they're set up —
// whether they added it during onboarding or later in their account settings.
export async function profileSetPhone(ctx: AuthContext, input: unknown) {
  const parsed = profileSetPhoneInput.parse(input);
  const phone = parsed.phone.trim();
  const newPhone = phone.length > 0 ? phone : null;

  const before = await db.query.user.findFirst({
    where: eq(user.id, ctx.userId),
    columns: { phone: true },
  });
  await db.update(user).set({ phone: newPhone }).where(eq(user.id, ctx.userId));

  // Only on a genuinely new/changed number — not on re-saving the same one, and not when
  // clearing it. Best-effort: never fail the save because a text couldn't be sent.
  if (newPhone && newPhone !== (before?.phone ?? null)) {
    void sendSms(
      newPhone,
      "Welcome to Sparks! You're all set to get text updates about your bill reviews at this number. Manage this anytime in your account settings.",
    ).catch((err) => console.error("[profile] welcome sms failed:", err));
  }

  return { ok: true, phone: newPhone };
}

/* ─────────────── Readings / Dashboard (read-only) ─────────────── */

// Near-real-time load: the most recent instantaneous reading across all of the
// site's meters. Read-only aggregation over the existing `readings` table.
// ─────────────── Dashboard reads: sourced from the raw `readings` table ───────────────
// The Pi writes its formatted meter dump straight into `readings` (measured_at + cumulative
// energy registers + instantaneous power/VA). That table is NOT the app's older derived
// shape, so these endpoints query it via raw SQL and hand the rows to the pure aggregators
// in live-readings.ts. Response shapes are unchanged, so the dashboard UI is untouched.

function toNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isNaN(n) ? null : n;
}

async function siteMeterIds(siteId: string): Promise<string[]> {
  const rows = await db.select({ id: meters.id }).from(meters).where(eq(meters.siteId, siteId));
  return rows.map((m) => m.id);
}

// Fetch raw samples for a site's meters within an optional window, oldest→newest. `to` is
// inclusive by default; pass endExclusive for half-open period buckets [from, to).
async function fetchRawReadings(
  meterIds: string[],
  opts: { from?: Date; to?: Date; endExclusive?: boolean } = {},
): Promise<RawReadingRow[]> {
  if (meterIds.length === 0) return [];
  const idList = sql.join(
    meterIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const conds = [sql`meter_id IN (${idList})`];
  if (opts.from) conds.push(sql`measured_at >= ${opts.from}`);
  if (opts.to) conds.push(opts.endExclusive ? sql`measured_at < ${opts.to}` : sql`measured_at <= ${opts.to}`);
  const where = sql.join(conds, sql` AND `);
  const res = await db.execute(sql`
    SELECT meter_id, measured_at, energy_import_kwh, energy_import_kvarh, energy_kvah, power_total, va_total
    FROM readings
    WHERE ${where}
    ORDER BY measured_at ASC
  `);
  return (res.rows as Record<string, unknown>[]).map((r) => ({
    meterId: String(r.meter_id),
    measuredAt: new Date(r.measured_at as string | number | Date),
    energyImportKwh: toNum(r.energy_import_kwh),
    energyImportKvarh: toNum(r.energy_import_kvarh),
    apparentEnergyKvah: toNum(r.energy_kvah),
    powerTotalW: toNum(r.power_total),
    vaTotal: toNum(r.va_total),
  }));
}

/**
 * A site's per-interval usage over a window, derived inside Postgres (see
 * `siteIntervalsQuery`). Same result as `usageFromRawReadings(await
 * fetchRawReadings(...))`, at one row per interval instead of one per sample.
 */
async function fetchIntervalUsage(
  meterIds: string[],
  window: { from: Date; to: Date },
  intervalMinutes: number,
) {
  if (meterIds.length === 0) return usageFromIntervalRows([]);
  const res = await db.execute(siteIntervalsQuery(meterIds, window, intervalMinutes));
  return usageFromIntervalRows(res.rows as unknown as SiteIntervalRow[]);
}

/** Endpoint-only energy for each window (see `windowEnergyQuery`). */
async function fetchWindowEnergy(
  meterIds: string[],
  windows: Array<{ from: Date; to: Date }>,
  opts: { endExclusive?: boolean } = {},
): Promise<WindowEnergyRow[]> {
  if (meterIds.length === 0 || windows.length === 0) return [];
  const res = await db.execute(windowEnergyQuery(meterIds, windows, opts));
  return res.rows as unknown as WindowEnergyRow[];
}

/**
 * A period's usage from register ENDPOINTS, for tariffs that price totals rather
 * than time of day. Returns the same shape as `fetchIntervalUsage`, with one
 * "interval" per piece of the period between `cuts` (the instants where the rate
 * can change), so the pricer attributes each piece to its season exactly as it
 * would attribute the half-hours inside it. Peak demand is fetched only when the
 * tariff bills on it.
 */
async function fetchEndpointUsage(
  meterIds: string[],
  window: { from: Date; to: Date },
  cuts: Date[],
  demandIntervalMinutes: number | null,
) {
  const inside = [...new Set(cuts.map((c) => c.getTime()))]
    .filter((t) => t > window.from.getTime() && t < window.to.getTime())
    .sort((a, b) => a - b);
  const boundaries = [window.from, ...inside.map((t) => new Date(t)), window.to];

  const [pieces, peakRes] = await Promise.all([
    db.execute(boundaryEnergyQuery(meterIds, window, boundaries)),
    demandIntervalMinutes === null
      ? null
      : db.execute(sitePeakDemandQuery(meterIds, window, demandIntervalMinutes)),
  ]);
  const rows = pieces.rows as unknown as WindowEnergyRow[];
  const hasData = rows.some((r) => r.has_data);
  const intervalActiveKwh = rows.map((r) => Number(r.active_kwh));
  return {
    activeKwh: intervalActiveKwh.reduce((a, b) => a + b, 0),
    reactiveKvarh: rows.reduce((a, r) => a + Number(r.reactive_kvarh), 0),
    maxDemandKva: Number((peakRes?.rows[0] as Record<string, unknown> | undefined)?.peak_kva ?? 0),
    intervalStarts: rows.map((r) => boundaries[Number(r.i)]),
    intervalActiveKwh,
    intervalCount: hasData ? rows.length : 0,
  };
}

async function siteDemandInterval(siteId: string): Promise<number> {
  const site = await db.query.sites.findFirst({
    where: eq(sites.id, siteId),
    columns: { demandIntervalMinutes: true },
  });
  return site?.demandIntervalMinutes ?? 30;
}

// The site's IANA timezone — energy charts bucket calendar periods (day/week/month) in it so
// a "daily" bar is local midnight→midnight, not a UTC day.
async function siteTimezone(siteId: string): Promise<string> {
  const site = await db.query.sites.findFirst({
    where: eq(sites.id, siteId),
    columns: { timezone: true },
  });
  return site?.timezone ?? "Africa/Johannesburg";
}

export async function readingsLatest(ctx: AuthContext, input: unknown) {
  const parsed = readingsLatestInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  return cachedRead(`latest:${parsed.siteId}`, async () => {
    const meterIds = await siteMeterIds(parsed.siteId);
    if (meterIds.length === 0) return { reading: null };

    const idList = sql.join(
      meterIds.map((id) => sql`${id}`),
      sql`, `,
    );
    const res = await db.execute(sql`
      SELECT meter_id, measured_at, power_total, va_total, pf_total
      FROM readings
      WHERE meter_id IN (${idList})
      ORDER BY measured_at DESC
      LIMIT 1
    `);
    const row = (res.rows as Record<string, unknown>[])[0];
    if (!row) return { reading: null };

    const kw = toNum(row.power_total);
    const kva = toNum(row.va_total);
    const pf = toNum(row.pf_total);
    return {
      reading: {
        meterId: String(row.meter_id),
        time: new Date(row.measured_at as string | number | Date).toISOString(),
        totalPowerKw: kw !== null ? (kw / 1000).toFixed(3) : null,
        totalApparentKva: kva !== null ? (kva / 1000).toFixed(3) : null,
        powerFactor: pf !== null ? pf.toFixed(4) : null,
      },
    };
  });
}

// Month-to-date active / reactive energy + peak demand for a site, computed from the raw
// `readings` samples this calendar month. Energy = cumulative-register delta; peak demand =
// the highest interval-average apparent power. (Fetches the month's samples and aggregates
// in-process — fine at current volumes; push to SQL aggregation if a meter's row count grows.)
export async function readingsMonthToDate(ctx: AuthContext, input: unknown) {
  const parsed = readingsMonthToDateInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  // Cache the live case by site; an explicit asOf gets its own key.
  const includePeak = parsed.includePeak !== false;
  const key = `mtd:${parsed.siteId}:${parsed.asOf ? parsed.asOf.toISOString() : "live"}:${includePeak ? "peak" : "energy"}`;
  return cachedRead(key, async () => {
    const now = parsed.asOf ?? new Date();

    // The live "billing period to date" window follows the site's active billing
    // policy (custom anchor day, etc.), not a hardcoded calendar month — otherwise
    // saving a billing cycle in settings never moves the dashboard's energy and
    // peak-demand cards.
    const policy = await db.query.billingCyclePolicies.findFirst({
      where: and(
        eq(billingCyclePolicies.siteId, parsed.siteId),
        isNull(billingCyclePolicies.effectiveTo),
      ),
    });
    const { periodStart } = resolveCurrentPeriod(
      {
        recurrence: policy?.recurrence ?? "calendar_month",
        anchorDay: policy?.anchorDay ?? undefined,
      },
      now,
    );

    const meterIds = await siteMeterIds(parsed.siteId);
    if (meterIds.length === 0) {
      return {
        periodStart: periodStart.toISOString(),
        activeEnergyKwh: "0.000",
        reactiveEnergyKvarh: "0.000",
        peakDemandKva: "0.000",
        intervalCount: 0,
      };
    }

    const intervalMinutes = await siteDemandInterval(parsed.siteId);
    // Energy is two register readings per meter; peak demand is reduced to one
    // row inside Postgres. This used to pull the whole period's raw samples into
    // the app on every dashboard poll.
    const window = { from: periodStart, to: now };
    const [energyRows, peakRes] = await Promise.all([
      fetchWindowEnergy(meterIds, [window]),
      includePeak ? db.execute(sitePeakDemandQuery(meterIds, window, intervalMinutes)) : null,
    ]);
    const peak = (peakRes?.rows[0] ?? {}) as Record<string, unknown>;
    const energy = {
      activeEnergyKwh: Number(energyRows[0]?.active_kwh ?? 0).toFixed(3),
      reactiveEnergyKvarh: Number(energyRows[0]?.reactive_kvarh ?? 0).toFixed(3),
    };
    return {
      periodStart: periodStart.toISOString(),
      activeEnergyKwh: energy.activeEnergyKwh,
      reactiveEnergyKvarh: energy.reactiveEnergyKvarh,
      peakDemandKva: Number(peak.peak_kva ?? 0).toFixed(3),
      intervalCount: Number(peak.interval_count ?? 0),
    };
  });
}


/**
 * Cost accrued so far in the site's CURRENT billing period, priced against the
 * landlord tariff assigned to the site.
 *
 * This is the live dashboard's bill estimate. It reports what has actually been
 * incurred — it deliberately does NOT project a period-end total, because two
 * charge kinds can't be honestly extrapolated mid-period: demand bills the single
 * highest interval in the period (today's peak is a floor, not the final figure),
 * and fixed/ancillary charges apply in full regardless of elapsed time. See
 * `.claude/decisions.md`.
 *
 * The pricing path is the SAME one the bill check uses — raw readings →
 * `deriveMeterIntervals` → `priceUsage` — so the live figure and the eventual bill
 * check agree instead of diverging on exactly the tariffs where it matters (TOU,
 * seasonal, inclining block). Tariff assignments are effective-dated, so a period
 * that crosses a tariff change is split and each slice priced under its own profile.
 *
 * `status` tells the UI why a total may be absent, so it can render the right empty
 * state rather than a misleading R0.00:
 *   - "priced"     — a real estimate.
 *   - "no_tariff"  — no landlord tariff assigned to this site (a provisioning gap;
 *                    shown to operators only).
 *   - "no_data"    — tariff assigned, but no metered intervals in the period yet.
 */
export async function readingsBillToDate(ctx: AuthContext, input: unknown) {
  const parsed = readingsBillToDateInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const key = `btd:${parsed.siteId}:${parsed.asOf ? parsed.asOf.toISOString() : "live"}`;
  const result = await cachedRead(key, async () => {
    const now = parsed.asOf ?? new Date();

    // Independent lookups, issued together: each is a database round trip, and
    // run one after another they cost more than the pricing itself.
    const [policy, allAssignments, meterIds, intervalMinutes, timezone] = await Promise.all([
      // Same window the energy + peak-demand cards use, so every "to date" figure
      // on the dashboard covers an identical period.
      db.query.billingCyclePolicies.findFirst({
        where: and(
          eq(billingCyclePolicies.siteId, parsed.siteId),
          isNull(billingCyclePolicies.effectiveTo),
        ),
      }),
      db.query.siteTariffAssignments.findMany({
        where: and(
          eq(siteTariffAssignments.siteId, parsed.siteId),
          eq(siteTariffAssignments.role, "landlord"),
        ),
      }),
      siteMeterIds(parsed.siteId),
      siteDemandInterval(parsed.siteId),
      siteTimezone(parsed.siteId),
    ]);
    const { periodStart, periodEnd } = resolveCurrentPeriod(
      {
        recurrence: policy?.recurrence ?? "calendar_month",
        anchorDay: policy?.anchorDay ?? undefined,
      },
      now,
    );



    // How far into the period to price. For the CURRENT period that is "now" —
    // the estimate is cost-to-date, never a projection. For a period that has
    // already CLOSED it is the period end: asking for July should give July's
    // whole bill, not the slice up to whatever instant was passed in.
    const pricedTo = periodEnd.getTime() <= Date.now() ? periodEnd : now;

    const empty = (status: "no_tariff" | "no_data") => ({
      status,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      asOf: pricedTo.toISOString(),
      // A closed period is a final total; the current one is cost-to-date.
      isClosed: periodEnd.getTime() <= Date.now(),
      currency: "ZAR",
      tariffName: null as string | null,
      totalCents: null as number | null,
      vatCents: null as number | null,
      totalInclVatCents: null as number | null,
      breakdown: null as null | {
        activeEnergyCents: number;
        demandCents: number;
        reactiveEnergyCents: number;
        fixedCents: number;
        ancillaryCents: number;
      },
      usage: null as null | {
        activeEnergyKwh: string;
        reactiveEnergyKvarh: string;
        peakDemandKva: string;
      },
      lines: [] as BillLine[],
      notApplied: [] as Array<{ rule: string; effect: string }>,
      intervalCount: 0,
    });

    // Landlord tariff assignments overlapping the period, oldest→newest. A tariff
    // change mid-period yields more than one.
    const assignments = allAssignments
      .filter(
        (a) =>
          a.effectiveFrom.getTime() < periodEnd.getTime() &&
          (!a.effectiveTo || a.effectiveTo.getTime() > periodStart.getTime()),
      )
      .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());

    if (assignments.length === 0) return empty("no_tariff");

    if (meterIds.length === 0) return empty("no_data");

    // Price [periodStart, pricedTo) — the elapsed part of the period only.
    //
    // The tariff decides how much has to be read. A meter's energy registers are
    // accumulators, so for a tariff that prices totals (flat, seasonal, block)
    // the period's energy is the register at its end minus the register at its
    // start: two readings, cut only where the rate can change. Per-interval data
    // is fetched only for a time-of-use tariff, and peak demand only for a tariff
    // that bills on it. Both paths read boundary registers the way
    // `deriveMeterIntervals` does, so the figure matches the bill check.
    const profiles = new Map<string, TariffProfile>();
    await Promise.all(
      [...new Set(assignments.map((a) => a.tariffProfileId))].map(async (id) => {
        const built = await buildTariffProfile(id);
        if (built) profiles.set(id, built);
      }),
    );
    if (profiles.size === 0) return empty("no_tariff");

    const window = { from: periodStart, to: pricedTo };
    const priced = [...profiles.values()];
    let usage: Awaited<ReturnType<typeof fetchIntervalUsage>>;
    if (priced.some(tariffNeedsIntervals)) {
      // Only COMPLETE intervals count toward the peak: an interval straddling a
      // meter outage carries the whole outage's register growth, and billing that
      // as one interval's demand turned an 8-day gap into a ~7 000 kVA "peak" on
      // a ~30 kVA site.
      usage = await fetchIntervalUsage(meterIds, window, intervalMinutes);
    } else {
      // Rates can change at a season boundary (always a month start) or where a
      // different tariff takes over, so those are the only cuts needed.
      const cuts = [
        ...calendarWindows(periodStart, pricedTo, "month", timezone).map((w) => w.periodEnd),
        ...assignments.map((a) => a.effectiveFrom),
      ];
      usage = await fetchEndpointUsage(
        meterIds,
        window,
        cuts,
        priced.some(tariffNeedsDemand) ? intervalMinutes : null,
      );
    }
    if (usage.intervalCount === 0) return empty("no_data");

    // The assignment effective at instant t = the latest one starting at or before
    // it; intervals before the earliest overlapping assignment fall to that one.
    const pickAssignment = (t: Date) => {
      let chosen = assignments[0];
      for (const a of assignments) {
        if (a.effectiveFrom.getTime() <= t.getTime()) chosen = a;
        else break;
      }
      return chosen;
    };

    // Group intervals by the assignment in force, then price each group under its
    // own profile and sum. Single-assignment periods (the common case) collapse to
    // one plain priceUsage call.
    const groups = new Map<string, { assignmentId: string; starts: Date[]; kwh: number[] }>();
    usage.intervalStarts.forEach((start, i) => {
      const a = pickAssignment(start);
      const g = groups.get(a.id) ?? { assignmentId: a.id, starts: [], kwh: [] };
      g.starts.push(start);
      g.kwh.push(usage.intervalActiveKwh[i]);
      groups.set(a.id, g);
    });

    const segments: Array<{ usage: UsageData; profile: TariffProfile }> = [];
    for (const g of groups.values()) {
      const assignment = assignments.find((a) => a.id === g.assignmentId);
      if (!assignment) continue;
      const profile = profiles.get(assignment.tariffProfileId);
      if (!profile) continue;

      const segActive = g.kwh.reduce((sum, k) => sum + k, 0);
      // Reactive energy and peak demand aren't tracked per interval here, so split
      // them across segments by each segment's share of active energy. With a single
      // assignment — overwhelmingly the common case — this is exact.
      const share = usage.activeKwh > 0 ? segActive / usage.activeKwh : 1 / groups.size;
      segments.push({
        usage: {
          activeKwh: segActive,
          reactiveKvarh: usage.reactiveKvarh * share,
          // Demand is a peak, not a total: each segment is charged on the peak
          // observed across the period. A period spanning a tariff change is rare
          // and this errs toward the accurate side for the dominant segment.
          maxDemandKva: usage.maxDemandKva,
          intervalStarts: g.starts,
          intervalActiveKwh: g.kwh,
          timezone,
        },
        profile,
      });
    }

    if (segments.length === 0) return empty("no_tariff");

    const pricing = priceSegments(segments);
    const primary = await db.query.tariffProfiles.findFirst({
      where: eq(tariffProfiles.id, pickAssignment(periodStart).tariffProfileId),
      columns: { name: true, currency: true },
    });

    return {
      status: "priced" as const,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      asOf: pricedTo.toISOString(),
      isClosed: periodEnd.getTime() <= Date.now(),
      currency: primary?.currency ?? "ZAR",
      tariffName: primary?.name ?? null,
      totalCents: pricing.totalCents,
      // VAT carried separately so the line items still reconcile against the
      // VAT-exclusive total, while the card can quote what is actually payable.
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
        activeEnergyKwh: usage.activeKwh.toFixed(3),
        reactiveEnergyKvarh: usage.reactiveKvarh.toFixed(3),
        peakDemandKva: usage.maxDemandKva.toFixed(3),
      },
      // Every charged line, named and sourced, so the total is auditable rather
      // than asserted. Sums to `totalCents` by construction.
      lines: billLines(pricing),
      notApplied: [],
      intervalCount: usage.intervalCount,
    };
  });

  // A closed period is final: its readings are in and its total cannot move, so
  // keep it far longer than the live figure rather than re-pricing it every 20 s.
  // A tariff switch or billing-cycle change drops these explicitly (`btd:` prefix).
  if (result.isClosed) readCache.set(key, result, CLOSED_PERIOD_TTL);
  return result;
}

/**
 * Do a tariff profile's distributor and a schedule's provider name the same utility?
 *
 * Substring matching alone is too strict: real data pairs "City Power Johannesburg"
 * (profile.distributor) with "City of Johannesburg" (schedule.provider) — neither
 * contains the other, yet they are the same supplier, and the customer is left with
 * no downloadable schedule. So names are compared on their significant words, with
 * corporate filler ("city", "of", "power", "municipality"…) removed: both reduce to
 * "johannesburg" and match.
 */
export function providersMatch(a: string, b: string): boolean {
  const FILLER = new Set([
    "city", "of", "the", "power", "municipality", "municipal", "metro",
    "metropolitan", "local", "electricity", "energy", "utility", "ltd", "pty",
  ]);
  const significant = (v: string) =>
    new Set(
      v
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 1 && !FILLER.has(w)),
    );
  const wa = significant(a);
  const wb = significant(b);
  if (wa.size === 0 || wb.size === 0) return false;
  // Any shared significant word identifies the supplier ("eskom", "johannesburg").
  for (const w of wa) if (wb.has(w)) return true;
  return false;
}

/**
 * The billing periods a customer can choose between on the cost card.
 *
 * Derived from the site's own cycle policy (`recentPeriods`), not calendar
 * months — a site anchored to the 23rd gets 23rd-to-23rd periods, which is what
 * its meter readings and its municipal bill are aligned to.
 *
 * Periods before the site has any readings are omitted: offering a customer a
 * period that can only ever say "no data" is noise, not choice.
 */
export async function readingsBillPeriods(ctx: AuthContext, input: unknown) {
  const parsed = readingsBillPeriodsInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  return cachedRead(`bp:${parsed.siteId}:${parsed.limit ?? 6}`, async () => {
    const now = new Date();
    const policy = await db.query.billingCyclePolicies.findFirst({
      where: and(
        eq(billingCyclePolicies.siteId, parsed.siteId),
        isNull(billingCyclePolicies.effectiveTo),
      ),
    });

    const periods = recentPeriods(
      {
        recurrence: policy?.recurrence ?? "calendar_month",
        anchorDay: policy?.anchorDay ?? undefined,
      },
      now,
      parsed.limit ?? 6,
    );

    // The site's first reading bounds how far back a period can be meaningful.
    const meterIds = await siteMeterIds(parsed.siteId);
    let earliest: Date | null = null;
    if (meterIds.length > 0) {
      const res = await db.execute(sql`
        SELECT MIN(measured_at) AS first_at
        FROM readings
        WHERE meter_id IN (${sql.join(meterIds.map((id) => sql`${id}`), sql`, `)})
      `);
      const raw = (res.rows[0] as Record<string, unknown> | undefined)?.first_at;
      if (raw) earliest = new Date(raw as string | number | Date);
    }

    return {
      periods: periods
        .filter((p) => !earliest || p.periodEnd.getTime() > earliest.getTime())
        // Newest first: the current period is the default selection.
        .reverse()
        .map((p) => ({
          periodStart: p.periodStart.toISOString(),
          periodEnd: p.periodEnd.toISOString(),
          // An instant safely INSIDE the period, for billToDate's `asOf`. The end
          // is exclusive, so a millisecond before it lands in this period.
          asOf: new Date(
            Math.min(p.periodEnd.getTime() - 1, now.getTime()),
          ).toISOString(),
          isCurrent: p.periodStart.getTime() <= now.getTime() && p.periodEnd.getTime() > now.getTime(),
          isClosed: p.periodEnd.getTime() <= now.getTime(),
        })),
    };
  });
}

/**
 * The complete published rate card for a site's tariff, plus a download link for
 * the approved schedule document behind it.
 *
 * Distinct from `billToDate`, which reports only the charges that actually cost
 * something this period. A customer asking "what CAN this tariff charge me?"
 * needs the whole card — including the lines that happen to be zero right now —
 * or they cannot tell the difference between a charge that does not apply to them
 * and one that simply has not been incurred yet.
 *
 * The schedule is matched by provider + effective date (there is no FK from a
 * profile to the document it was transcribed from), so the link is best-effort:
 * `document` is null when no matching schedule is on file, and the rate card is
 * still returned.
 */
export async function readingsTariffSheet(ctx: AuthContext, input: unknown) {
  const parsed = readingsTariffSheetInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const now = new Date();
  const assignment = (
    await db.query.siteTariffAssignments.findMany({
      where: and(
        eq(siteTariffAssignments.siteId, parsed.siteId),
        eq(siteTariffAssignments.role, "landlord"),
      ),
    })
  )
    .filter((a) => a.effectiveFrom.getTime() <= now.getTime() && (!a.effectiveTo || a.effectiveTo.getTime() > now.getTime()))
    .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())[0];

  if (!assignment) {
    return { status: "no_tariff" as const, tariffName: null, rates: [], document: null };
  }

  const profile = await db.query.tariffProfiles.findFirst({
    where: eq(tariffProfiles.id, assignment.tariffProfileId),
  });
  if (!profile) {
    return { status: "no_tariff" as const, tariffName: null, rates: [], document: null };
  }

  const rateRows = await db.query.tariffRates.findMany({
    where: eq(tariffRates.tariffProfileId, profile.id),
  });

  // Every rate the tariff defines, named and sourced — the full menu of what this
  // customer can be billed for.
  const rates = rateRows.map((r) => {
    const mapped = mapTariffRate(r);
    return {
      chargeType: mapped.chargeType,
      label: mapped.label ?? mapped.chargeType,
      source: mapped.source ?? null,
      unit: mapped.unit,
      rateValue: mapped.rateValue,
      rateDisplay: rateDisplayFor(mapped.rateValue, mapped.unit),
      season: mapped.season,
      touPeriod: mapped.touPeriod,
      blockThresholdKwh: mapped.blockThresholdKwh ?? null,
    };
  });

  // Best-effort match to the approved schedule PDF: same publishing utility, and
  // in force when the tariff took effect.
  const provider = profile.distributor ?? profile.supplyZone;
  let document: { name: string; provider: string; effectiveFrom: string; url: string } | null =
    null;
  if (provider) {
    const candidates = (await db.query.tariffSchedules.findMany()).filter((sch) =>
      providersMatch(sch.provider, provider),
    );
    const covering = candidates.filter(
      (sch) =>
        sch.effectiveFrom.getTime() <= profile.effectiveFrom.getTime() &&
        (!sch.effectiveTo || sch.effectiveTo.getTime() >= profile.effectiveFrom.getTime()),
    );
    const chosen = (covering.length > 0 ? covering : candidates).sort(
      (a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime(),
    )[0];
    if (chosen && (await objectExists(chosen.fileStorageKey))) {
      document = {
        name: chosen.name,
        provider: chosen.provider,
        effectiveFrom: chosen.effectiveFrom.toISOString(),
        url: await signObjectUrl(chosen.fileStorageKey, 3600),
      };
    }
  }

  return {
    status: "ok" as const,
    tariffName: profile.name,
    rates,
    document,
  };
}

/**
 * Generate the billing report PDF for one billing period and hand back a
 * short-lived download link.
 *
 * The charges come straight from `readingsBillToDate` — the same pricing the
 * dashboard's cost card shows for that period — so the report can never disagree
 * with the figure the customer has already seen. This handler only adds what the
 * page needs around those figures (site, meters, tariff provenance) and renders it.
 *
 * Generated on demand and not sealed: unlike a bill-check report it is a view of
 * the current data, so each request re-renders. Stored under a fresh key so a
 * link already handed out keeps pointing at the document it was issued for.
 */
export async function reportBillingReport(ctx: AuthContext, input: unknown) {
  const parsed = reportBillingReportInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const bill = await readingsBillToDate(ctx, {
    siteId: parsed.siteId,
    ...(parsed.asOf ? { asOf: parsed.asOf } : {}),
  });
  if (bill.status === "no_tariff") {
    throw new PreconditionError(
      "No tariff is assigned to this site, so there are no charges to report. Assign a tariff first.",
    );
  }
  if (
    bill.status !== "priced" ||
    bill.totalCents === null ||
    bill.vatCents === null ||
    bill.totalInclVatCents === null ||
    !bill.usage
  ) {
    throw new PreconditionError(
      "No metered data was recorded for this billing period, so a billing report cannot be produced for it.",
    );
  }

  const periodStart = new Date(bill.periodStart);
  const periodEnd = new Date(bill.periodEnd);

  const [site, siteMeters, assignments] = await Promise.all([
    db.query.sites.findFirst({ where: eq(sites.id, parsed.siteId) }),
    db.query.meters.findMany({ where: eq(meters.siteId, parsed.siteId) }),
    db.query.siteTariffAssignments.findMany({
      where: and(
        eq(siteTariffAssignments.siteId, parsed.siteId),
        eq(siteTariffAssignments.role, "landlord"),
      ),
    }),
  ]);
  if (!site) throw new PreconditionError("Site not found");

  // The tariff(s) in force during the period — the same overlap rule billToDate
  // prices with. The one in force at the period start supplies the headline name
  // and the VAT / minimum-demand rules; a mid-period change is rare, and each
  // line's own `source` still cites the schedule it was priced from.
  const overlapping = assignments
    .filter(
      (a) =>
        a.effectiveFrom.getTime() < periodEnd.getTime() &&
        (!a.effectiveTo || a.effectiveTo.getTime() > periodStart.getTime()),
    )
    .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());
  const primaryAssignment =
    [...overlapping].reverse().find((a) => a.effectiveFrom.getTime() <= periodStart.getTime()) ??
    overlapping[0];
  const profileRows = await Promise.all(
    [...new Set(overlapping.map((a) => a.tariffProfileId))].map((id) =>
      db.query.tariffProfiles.findFirst({ where: eq(tariffProfiles.id, id) }),
    ),
  );
  const profilesById = new Map(
    profileRows.filter((p): p is NonNullable<typeof p> => !!p).map((p) => [p.id, p]),
  );
  const primary = primaryAssignment ? profilesById.get(primaryAssignment.tariffProfileId) : undefined;
  const rules = (primary?.pricingRules ?? {}) as { vatFraction?: number; minDemandKva?: number };

  const tariffDocuments = [
    ...new Set(
      [...profilesById.values()].flatMap((p) =>
        Array.isArray(p.sources)
          ? (p.sources as Array<{ title?: unknown }>)
              .map((s) => (typeof s?.title === "string" ? s.title : null))
              .filter((t): t is string => !!t)
          : [],
      ),
    ),
  ];

  const issuedAt = new Date();
  const pdf = await renderBillingReportPdf({
    site: {
      name: site.name,
      addressLine1: site.addressLine1,
      city: site.city,
      province: site.province,
    },
    periodStart,
    periodEnd,
    pricedTo: new Date(bill.asOf),
    isClosed: bill.isClosed,
    tariffName: bill.tariffName ?? primary?.name ?? "Assigned tariff",
    distributor: primary?.distributor ?? null,
    tariffDocuments,
    meters: siteMeters.map((m) => ({ serialNumber: m.serialNumber, model: m.model })),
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
    vatFraction: typeof rules.vatFraction === "number" ? rules.vatFraction : null,
    minimumDemandKva: typeof rules.minDemandKva === "number" ? rules.minDemandKva : null,
    notApplied: bill.notApplied,
    issuedAt,
    timezone: site.timezone,
  });

  const slug =
    site.name
      .normalize("NFKD")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "site";
  const filename = `Sparks-Billing-Report_${slug}_${bill.periodStart.slice(0, 10)}.pdf`;
  const key = `billing-reports/${parsed.siteId}/${issuedAt.getTime()}/${filename}`;
  await putObject(key, pdf, "application/pdf");

  return {
    url: await signObjectUrl(key, 3600),
    filename,
    periodStart: bill.periodStart,
    periodEnd: bill.periodEnd,
    isClosed: bill.isClosed,
  };
}

// Total active energy (kWh) per billing period, for the "energy across billing
// periods" bar chart. Buckets by the site's real billing periods when it has any;
// otherwise falls back to calendar months. `basis` tells the UI which was used so
// it can caption the chart ("shown per calendar month until a billing period is
// set"). Returns the trailing `limit` buckets (default 12), oldest→newest.
export async function readingsEnergyByPeriod(ctx: AuthContext, input: unknown) {
  const parsed = readingsEnergyByPeriodInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);
  const limit = parsed.limit ?? 12;
  const granularity = parsed.granularity ?? "billing_period";

  return cachedRead(`ebp:${parsed.siteId}:${granularity}:${limit}`, () =>
    computeEnergyByPeriod(parsed.siteId, granularity, limit),
  );
}

async function computeEnergyByPeriod(
  siteId: string,
  granularity: "day" | "week" | "month" | "billing_period",
  limit: number,
) {
  const meterIds = await siteMeterIds(siteId);
  const tz = await siteTimezone(siteId);

  // Explicit calendar granularity: bucket the raw samples by day/week/month over a bounded
  // trailing window (so we don't scan the whole history), then keep the last `limit`.
  if (granularity === "day" || granularity === "week" || granularity === "month") {
    const now = new Date();
    const from =
      granularity === "month"
        ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - limit, 1))
        : new Date(now.getTime() - limit * (granularity === "week" ? 7 : 1) * 24 * 60 * 60 * 1000);
    const buckets = await calendarEnergyBuckets(meterIds, from, now, granularity, tz);
    return { basis: granularity, periods: buckets.slice(-limit) };
  }

  // A bar's energy is the register at the end of its period minus the register
  // at its start, so each period costs two readings per meter — not its samples.
  const periodBuckets = async (
    windows: Array<{ periodStart: Date; periodEnd: Date; label: string }>,
  ) => {
    const energy = await fetchWindowEnergy(
      meterIds,
      windows.map((w) => ({ from: w.periodStart, to: w.periodEnd })),
      { endExclusive: true },
    );
    return windows.map((w, i) => ({
      label: w.label,
      periodStart: w.periodStart.toISOString(),
      periodEnd: w.periodEnd.toISOString(),
      activeEnergyKwh: Number(energy[i]?.active_kwh ?? 0).toFixed(3),
      reactiveEnergyKvarh: Number(energy[i]?.reactive_kvarh ?? 0).toFixed(3),
    }));
  };
  const shortDate = (d: Date) =>
    d.toLocaleDateString("en-ZA", { day: "numeric", month: "short" });

  const periods = await db.query.billingPeriods.findMany({
    where: eq(billingPeriods.siteId, siteId),
    orderBy: [asc(billingPeriods.periodStart)],
  });

  if (periods.length > 0) {
    // Bucket by real billing periods (half-open [start, end)).
    const buckets = await periodBuckets(
      periods.slice(-limit).map((p) => ({
        periodStart: new Date(p.periodStart),
        periodEnd: new Date(p.periodEnd),
        label: p.label ?? shortDate(new Date(p.periodStart)),
      })),
    );
    return { basis: "billing_period" as const, periods: buckets };
  }

  // No billing periods materialized yet. If the site has an active billing policy,
  // derive the trailing periods straight from it so the chart reflects the saved
  // cycle (custom anchor day etc.) immediately — before any invoice/materialization.
  const now = new Date();
  const policy = await db.query.billingCyclePolicies.findFirst({
    where: and(
      eq(billingCyclePolicies.siteId, siteId),
      isNull(billingCyclePolicies.effectiveTo),
    ),
  });

  if (policy) {
    const windows = recentPeriods(
      {
        recurrence: policy.recurrence,
        anchorDay: policy.anchorDay ?? undefined,
      },
      now,
      limit,
    );
    const buckets = await periodBuckets(
      windows.map((w) => ({ ...w, label: shortDate(w.periodStart) })),
    );
    return { basis: "billing_period" as const, periods: buckets };
  }

  // Last resort: no policy at all → bucket by calendar month.
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - limit, 1));
  const months = await calendarEnergyBuckets(meterIds, from, now, "month", tz);
  return { basis: "calendar_month" as const, periods: months.slice(-limit) };
}

/**
 * Energy per calendar day / week / month from `from` to `to`, by endpoints. Same
 * buckets and figures as `bucketEnergyByCalendar` over the raw samples; buckets
 * with no reading are omitted, as they were when buckets came from the samples.
 */
async function calendarEnergyBuckets(
  meterIds: string[],
  from: Date,
  to: Date,
  unit: "day" | "week" | "month",
  tz: string,
) {
  const windows = calendarWindows(from, to, unit, tz);
  const energy = await fetchWindowEnergy(meterIds, windows, { endExclusive: true });
  return windows
    .map((w, i) => ({
      label: w.label,
      periodStart: w.periodStart.toISOString(),
      periodEnd: w.periodEnd.toISOString(),
      activeEnergyKwh: Number(energy[i]?.active_kwh ?? 0).toFixed(3),
      reactiveEnergyKvarh: Number(energy[i]?.reactive_kvarh ?? 0).toFixed(3),
      hasData: energy[i]?.has_data === true,
    }))
    .filter((b) => b.hasData)
    .map(({ hasData: _hasData, ...bucket }) => bucket);
}

// Clock-aligned demand intervals for a site within a window (docs/02 §4.1
// `demand.listIntervals`), ordered oldest→newest for direct charting. Read-only;
// defaults to the trailing 24h. Aggregated across the site's meters per interval.
export async function demandListIntervals(ctx: AuthContext, input: unknown) {
  const parsed = demandListIntervalsInput.parse(input);
  await requireSiteAccess(ctx, parsed.siteId);

  const to = parsed.to ?? new Date();
  const from = parsed.from ?? new Date(to.getTime() - 24 * 60 * 60 * 1000);

  const meterIds = await siteMeterIds(parsed.siteId);
  if (meterIds.length === 0) {
    return { from: from.toISOString(), to: to.toISOString(), intervals: [] };
  }

  const intervalMinutes = await siteDemandInterval(parsed.siteId);
  const rows = await fetchRawReadings(meterIds, { from, to });

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    intervals: bucketIntervals(rows, intervalMinutes),
  };
}
