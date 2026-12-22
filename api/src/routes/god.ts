import { safeError } from '../lib/diagnostics.js';
import { translationLanguages } from './translation-languages.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { requirePlatformAdmin, writeAudit } from '../middleware/platform-admin.js';
import { getDb } from '../lib/db.js';
import { readEmailUsage } from '../lib/email-usage.js';
import { approveBrandWorkspace, workspaceRegistration, setWorkspaceRegistration } from '../lib/maestro-workspace.js';
import { env } from '../lib/env.js';
import { sendEmail, isPostmarkConfigured } from '../lib/postmark-outbound.js';
import { auth, sendInvitationSetup } from '../lib/auth.js';
import { deriveNameFromEmail, randomPassword } from '../lib/invite.js';
import {
  isPostmarkAccountConfigured,
  PostmarkAccountError,
  PostmarkAccountNotConfiguredError,
} from '../lib/postmark-domains.js';
import {
  DomainSchema,
  DomainConflictError,
  addEmailDomain,
  checkEmailDomain,
  removeEmailDomain,
} from '../lib/email-domains.js';

// Migration to Neon — Step 3.final. All brand/domain data access runs on
// getDb() raw SQL, and the owner-invite mints its user through Better Auth
// (signUpEmail + requestPasswordReset). DB-error mapping follows the house
// pattern: 23505 → 409, 23503 → 400, everything else flows to the global
// app.onError as a 500.
export const god = new Hono();

god.use('*', requirePlatformAdmin);
god.route('/translation-languages', translationLanguages);
god.use('/brands/:id/*', async (c, next) => {
  const [brand] = await getDb()`select id from workspaces where id = ${c.req.param('id')} and deleted_at is null`;
  if (!brand) return c.json({ error: 'Brand not found' }, 404);
  await next();
});

god.get('/email-usage', async c => c.json(await readEmailUsage()));

god.get('/workspace-registration', async c => c.json(await workspaceRegistration()));
god.patch('/workspace-registration', async c => {
  const parsed = z.object({ automatic: z.boolean() }).strict().safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Choose Approval required or Automatic.' }, 400);
  await setWorkspaceRegistration(parsed.data.automatic, c.get('userId'));
  return c.json({ automatic: parsed.data.automatic });
});
god.post('/workspace-requests/:brandId/approve', async c => {
  const brandId = z.string().uuid().safeParse(c.req.param('brandId'));
  if (!brandId.success) return c.json({ error: 'Invalid brand ID.' }, 400);
  return c.json(await approveBrandWorkspace(brandId.data, c.get('userId')));
});

// Columns returned for a brand (workspace) — kept consistent across handlers.
// Module-level constant, never caller-controlled, so sql.unsafe() interpolation
// below is injection-safe (same pattern as SETTINGS_COLS in workspace.ts).
const BRAND_COLS = `id, slug, name, plan, logo_url, primary_color, support_email_display_name,
  ai_credits_micro, auto_reply_min_confidence, auto_reply_categories,
  suspended_at, is_unrouted_bucket, maestro_brand_id, created_at, updated_at`;

// ─── Schemas ───────────────────────────────────────────────────────────────

// Slug is what shows up in URLs + the `__unrouted` system row uses a `__`
// prefix, so brand slugs must NOT start with that. Length cap keeps URL
// paths and Postmark Sender Signature names sane.
const Slug = z
  .string()
  .min(2)
  .max(40)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'lowercase letters, digits, hyphens — must start and end alphanumeric')
  .refine((s) => !s.startsWith('__'), 'slug cannot start with "__" (reserved for system rows)');

// Domain validation lives in lib/email-domains.ts (DomainSchema), shared
// with the workspace self-serve routes.

const CreateBrand = z.object({
  name: z.string().min(1).max(120),
  slug: Slug,
  domain: DomainSchema.optional(),
  logo_url: z.string().url().optional(),
  primary_color: z.string().max(32).optional(),  // e.g. '#0a84ff' or 'var(--brand)'; free-form
  support_email_display_name: z.string().max(120).optional(),
  ai_credits_micro: z.number().int().min(0).max(10_000_000_000).default(0),
  auto_reply_min_confidence: z.number().int().min(0).max(100).nullable().default(null),
  auto_reply_categories: z.array(z.string()).default([]),
}).strict();

const UpdateBrand = z.object({
  name: z.string().min(1).max(120).optional(),
  logo_url: z.string().url().nullable().optional(),
  primary_color: z.string().max(32).nullable().optional(),
  support_email_display_name: z.string().max(120).nullable().optional(),
  ai_credits_micro: z.number().int().min(0).max(10_000_000_000).optional(),
  auto_reply_min_confidence: z.number().int().min(0).max(100).nullable().optional(),
  auto_reply_categories: z.array(z.string()).optional(),
  // null = unsuspend; ISO string or 'now' to suspend. Use null/now sugar so
  // the UI doesn't have to construct timestamps.
  suspended_at: z.union([z.literal('now'), z.string().datetime(), z.null()]).optional(),
}).strict();

// ─── Routes ────────────────────────────────────────────────────────────────

// POST /api/v1/god/brands — provision a new white-label brand.
god.post('/brands', async (c) => {
  const sql = getDb();
  const actorUserId = c.get('userId');

  const body = await c.req.json().catch(() => null);
  const parsed = CreateBrand.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  const input = parsed.data;

  // provision_brand (20260522160000_provision_brand_fn.sql) does the whole
  // tenant bootstrap in one transaction and returns the new workspace id.
  // Duplicate slug/domain bubble up as 23505.
  let workspaceId: string;
  try {
    const [row] = await sql<{ provision_brand: string }[]>`
      select provision_brand(
        ${input.name}, ${input.slug}, ${input.domain ?? null}, ${input.logo_url ?? null},
        ${input.primary_color ?? null}, ${input.support_email_display_name ?? null},
        ${input.ai_credits_micro}, ${input.auto_reply_min_confidence}, ${input.auto_reply_categories}
      ) as provision_brand
    `;
    workspaceId = row.provision_brand;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '23505') return c.json({ error: 'Slug or domain already in use', code }, 409);
    if (code === '23503') return c.json({ error: 'Invalid reference', code }, 400);
    throw err;
  }

  await writeAudit({
    workspaceId,
    actorUserId,
    action: 'brand.created',
    targetType: 'workspace',
    targetId: workspaceId,
    metadata: { slug: input.slug, domain: input.domain ?? null },
  });

  const [brand] = await sql`select ${sql.unsafe(BRAND_COLS)} from workspaces where id = ${workspaceId}`;
  if (!brand) return c.json({ error: 'Brand provisioned but could not be read back', workspace_id: workspaceId }, 500);

  return c.json({ brand }, 201);
});

// GET /api/v1/god/brands — list all brands (excluding system rows).
god.get('/brands', async (c) => {
  const sql = getDb();
  const [brands, [unrouted]] = await Promise.all([sql`
    select id, slug, name, plan, logo_url, primary_color, ai_credits_micro,
           suspended_at, maestro_brand_id, created_at, updated_at
    from workspaces
    where is_unrouted_bucket = false and deleted_at is null
    order by created_at desc
  `, sql`
    select id, (select count(*)::int from tickets t
      where t.workspace_id = workspaces.id and t.deleted_at is null and t.merged_into_id is null
        and t.status_key not in ('resolved', 'closed')) as outstanding
    from workspaces
    where is_unrouted_bucket = true and deleted_at is null and suspended_at is null
  `]);
  return c.json({ brands, unrouted_workspace_id: unrouted?.id ?? null,
    unrouted_outstanding_count: unrouted?.outstanding ?? null });
});

// GET /api/v1/god/brands/:id — single brand detail with related counts.
god.get('/brands/:id', async (c) => {
  const sql = getDb();
  const id = c.req.param('id');

  const [brand] = await sql`select ${sql.unsafe(BRAND_COLS)} from workspaces where id = ${id}`;
  if (!brand) return c.json({ error: 'Not found' }, 404);

  const domains = await sql`
    select id, domain, verified_at, postmark_domain_id, created_at
    from workspace_email_domains
    where workspace_id = ${id} and deleted_at is null
    order by created_at asc
  `;

  // Cheap aggregations — count(*)::int returns a JS number.
  const [[ticketCount], [memberCount]] = await Promise.all([
    sql<{ count: number }[]>`select count(*)::int as count from tickets where workspace_id = ${id} and deleted_at is null`,
    sql<{ count: number }[]>`select count(*)::int as count from workspace_members where workspace_id = ${id} and active = true`,
  ]);

  return c.json({
    brand,
    domains,
    counts: {
      tickets: ticketCount?.count ?? 0,
      members: memberCount?.count ?? 0,
    },
  });
});

// PATCH /api/v1/god/brands/:id — edit brand fields.
god.patch('/brands/:id', async (c) => {
  const sql = getDb();
  const actorUserId = c.get('userId');
  const id = c.req.param('id');

  const body = await c.req.json().catch(() => null);
  const parsed = UpdateBrand.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  const input = parsed.data;

  // Convert the suspended_at sugar into a real timestamp value (or null).
  const update: Record<string, unknown> = {};
  if (input.name !== undefined)                       update.name = input.name;
  if (input.logo_url !== undefined)                   update.logo_url = input.logo_url;
  if (input.primary_color !== undefined)              update.primary_color = input.primary_color;
  if (input.support_email_display_name !== undefined) update.support_email_display_name = input.support_email_display_name;
  if (input.ai_credits_micro !== undefined)           update.ai_credits_micro = input.ai_credits_micro;
  if (input.auto_reply_min_confidence !== undefined)  update.auto_reply_min_confidence = input.auto_reply_min_confidence;
  if (input.auto_reply_categories !== undefined)      update.auto_reply_categories = input.auto_reply_categories;
  if (input.suspended_at !== undefined) {
    update.suspended_at = input.suspended_at === 'now' ? new Date().toISOString() : input.suspended_at;
  }

  if (Object.keys(update).length === 0) {
    return c.json({ error: 'No editable fields supplied' }, 400);
  }

  // Refuse to touch the unrouted bucket via the god API — it's a system row.
  const [existing] = await sql<{ is_unrouted_bucket: boolean }[]>`
    select is_unrouted_bucket from workspaces where id = ${id}
  `;
  if (!existing) return c.json({ error: 'Not found' }, 404);
  if (existing.is_unrouted_bucket) {
    return c.json({ error: 'Cannot modify system workspace' }, 403);
  }

  const brand = await sql.begin(async tx => {
    const [row] = await tx`update workspaces set ${tx(update)} where id=${id} returning ${tx.unsafe(BRAND_COLS)}`;
    if (update.suspended_at) {
      // Keep the delivery record, but never replay stale customer events on
      // reactivation. An operator can review the exhausted queue explicitly.
      await tx`update webhook_deliveries set state='exhausted',last_error='workspace suspended',last_attempt_at=now()
        where workspace_id=${id} and state='pending'`;
      await tx`update knowledge_sources set lease_until=null where workspace_id=${id} and lease_until is not null`;
    }
    return row;
  });

  await writeAudit({
    workspaceId: id,
    actorUserId,
    action: input.suspended_at !== undefined
      ? (update.suspended_at === null ? 'brand.unsuspended' : 'brand.suspended')
      : 'brand.updated',
    targetType: 'workspace',
    targetId: id,
    metadata: { changed_fields: Object.keys(update) },
  });

  return c.json({ brand });
});

// ─── Owner invite ──────────────────────────────────────────────────────────
//
// Invites a user as Admin of a brand. Creates a Better Auth user (with a
// throwaway password) if one doesn't exist for the email, then emails a
// set-password link via requestPasswordReset (→ Postmark, see auth.ts
// sendResetPassword). The invitee follows the link to set their own password.
//
// On success: ensures the Better Auth user + credential exist, upserts
// public.users (name/initials), inserts workspace_members with the brand's
// Admin role. Idempotent — re-inviting an existing member re-sends the link
// and leaves DB state stable.

const InviteOwner = z.object({ email: z.string().email() });

god.post('/brands/:id/invite', async (c) => {
  const sql = getDb();
  const actorUserId = c.get('userId');
  const brandId = c.req.param('id');

  const body = await c.req.json().catch(() => null);
  const parsed = InviteOwner.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  const email = parsed.data.email.toLowerCase();

  // 1. Verify brand + grab the Admin role id.
  const [brand] = await sql<{ id: string; name: string; is_unrouted_bucket: boolean }[]>`
    select id, name, is_unrouted_bucket from workspaces where id = ${brandId}
  `;
  if (!brand) return c.json({ error: 'Brand not found' }, 404);
  if (brand.is_unrouted_bucket) return c.json({ error: 'Cannot invite to system workspace' }, 403);

  const [adminRole] = await sql<{ id: string }[]>`
    select id from roles where workspace_id = ${brandId} and is_admin = true
  `;
  if (!adminRole) return c.json({ error: 'Admin role missing on brand — provisioning corrupted' }, 500);

  // 2. Ensure a Better Auth user exists for this email. signUpEmail creates
  // the users + credential-account rows (id from the table's uuid default);
  // for an existing email we reuse the current user.
  const { name, initials } = deriveNameFromEmail(email);
  const [existing] = await sql<{ id: string; email_verified: boolean }[]>`select id, email_verified from users where email = ${email}`;
  let authUserId: string;
  let createdUser = false;
  if (existing) {
    authUserId = existing.id;
  } else {
    // Better Auth's auth.api.* returns the parsed result and throws an
    // APIError on failure (e.g. a duplicate email from a concurrent invite).
    // Catch that race: re-read by email and continue if the row now exists;
    // otherwise surface a clean 502 instead of letting an undefined id reach
    // the INSERT below.
    try {
      const created = await auth.api.signUpEmail({
        body: { email, name, password: randomPassword() },
      });
      if (!created?.user?.id) {
        return c.json({ error: 'Failed to create the invited user' }, 502);
      }
      authUserId = created.user.id;
      createdUser = true;
    } catch (err) {
      const [raced] = await sql<{ id: string }[]>`select id from users where email = ${email}`;
      if (!raced) {
        console.error('[god/invite] signUpEmail failed:', safeError(err));
        return c.json({ error: 'Could not create the invited user' }, 502);
      }
      authUserId = raced.id;
    }
  }

  // 3. Upsert public.users — set name/initials (heuristic from the email
  // local-part; the user can change them in their profile after signing in).
  await sql`
    insert into users (id, email, name, initials)
    values (${authUserId}, ${email}, ${name}, ${initials})
    on conflict (id) do update
      set email = excluded.email, name = excluded.name, initials = excluded.initials
  `;

  // 4. Upsert workspace_members — composite PK (workspace_id, user_id) makes
  // the upsert idempotent. If the user was previously a member with a
  // different role, this PROMOTES them to Admin — intentional, since the
  // operator explicitly invited them as owner.
  await sql`
    insert into workspace_members (workspace_id, user_id, role_id, active, invitation_pending)
    values (${brandId}, ${authUserId}, ${adminRole.id}, false, true)
    on conflict (workspace_id, user_id) do update
      set role_id = excluded.role_id
  `;

  // 5. Email setup instructions or the sign-in invitation (best-effort — the membership is already
  // created, so a transient mail failure shouldn't 500 the invite; the
  // operator can re-invite to re-send).
  // This is a workspace destination, not a bearer credential or password reset.
  const inviteUrl = new URL(env.APP_BASE_URL);
  inviteUrl.search = '?invitation=1';
  inviteUrl.hash = '/w/' + brandId + '/dashboard';
  const inviteLink = inviteUrl.toString();
  let emailSent = false;
  const needsSetup = createdUser || !existing?.email_verified;
  try {
    if (isPostmarkConfigured()) {
      if (needsSetup) emailSent = await sendInvitationSetup(email);
      else await sendEmail({ to: email, subject: 'Your Respovia brand invitation',
        textBody: 'You have been invited as an administrator of ' + brand.name + '.\n\nOpen your invitation: ' + inviteLink +
          '\n\nSign in with this email address. If you have not set a password, choose Request a setup link on the sign-in page.',
        fromEmail: env.POSTMARK_OUTBOUND_FROM, fromName: 'Respovia' });
      if (!needsSetup) emailSent = true;
    }
  } catch (err) {
    emailSent = false;
    console.error('[god/invite] Invitation email failed:', safeError(err));
  }

  await writeAudit({
    workspaceId: brandId,
    actorUserId,
    action: 'brand.owner_invited',
    targetType: 'workspace',
    targetId: brandId,
    metadata: { email, invited_user_id: authUserId, email_sent: emailSent },
  });

  return c.json({ user_id: authUserId, email, email_sent: emailSent, invite_link: inviteLink,
    invitation_type: needsSetup ? 'setup' : 'sign_in' }, 201);
});

// ─── Domain provisioning ───────────────────────────────────────────────────
//
// Adding a domain to a brand is a two-system operation: we write a local
// workspace_email_domains row AND register the domain with Postmark to get
// DKIM + Return-Path DNS records back. The brand owner then pastes those
// records into their DNS, and the verify endpoint re-checks with Postmark.
//
// If POSTMARK_ACCOUNT_TOKEN is unset, the local row is still created (so
// inbound routing in PR D works as soon as the brand's MX is set), but
// postmark_domain_id stays null and outbound mail won't have proper DKIM.
// Hitting the verify endpoint later will trigger creation if missing.

const AddDomain = z.object({ domain: DomainSchema });

// POST /api/v1/god/brands/:id/domains — add + provision a sender domain.
// Orchestration lives in lib/email-domains.ts (shared with the workspace
// self-serve routes); this wrapper keeps the original response shape.
god.post('/brands/:id/domains', async (c) => {
  const sql = getDb();
  const actorUserId = c.get('userId');
  const brandId = c.req.param('id');

  const body = await c.req.json().catch(() => null);
  const parsed = AddDomain.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  const { domain } = parsed.data;

  // Reject the unrouted bucket — domains belong on real brands only.
  const [ws] = await sql<{ is_unrouted_bucket: boolean }[]>`
    select is_unrouted_bucket from workspaces where id = ${brandId}
  `;
  if (!ws) return c.json({ error: 'Brand not found' }, 404);
  if (ws.is_unrouted_bucket) return c.json({ error: 'Cannot add domain to system workspace' }, 403);

  let result: Awaited<ReturnType<typeof addEmailDomain>>;
  try {
    result = await addEmailDomain(brandId, domain);
  } catch (err) {
    if (err instanceof DomainConflictError) {
      return c.json({ error: 'Domain already in use', code: '23505' }, 409);
    }
    throw err;
  }

  await writeAudit({
    workspaceId: brandId,
    actorUserId,
    action: 'brand.domain_added',
    targetType: 'workspace',
    targetId: brandId,
    metadata: {
      domain,
      domain_id: result.row.id,
      postmark_domain_id: result.row.postmark_domain_id ? Number(result.row.postmark_domain_id) : null,
      postmark_error: result.postmarkError,
      superseded_claim: result.superseded,
    },
  });

  const { id, domain: d, verified_at, postmark_domain_id, created_at } = result.row;
  return c.json({
    domain: { id, domain: d, verified_at, postmark_domain_id, created_at },
    dns_setup: result.dnsSetup,
    postmark_configured: isPostmarkAccountConfigured(),
    postmark_error: result.postmarkError,
  }, 201);
});

// POST /api/v1/god/brands/:id/domains/:domainId/verify — re-check verification.
//
// Idempotent. If postmark_domain_id is missing (e.g. PM was down at create
// time), this also acts as a recovery hook — we create the Postmark domain
// now, then immediately verify.
god.post('/brands/:id/domains/:domainId/verify', async (c) => {
  const actorUserId = c.get('userId');
  const brandId = c.req.param('id');
  const domainId = c.req.param('domainId');

  if (!isPostmarkAccountConfigured()) {
    return c.json({ error: 'Postmark Domains API is not configured (POSTMARK_ACCOUNT_TOKEN unset)' }, 503);
  }

  let result: Awaited<ReturnType<typeof checkEmailDomain>>;
  try {
    // Explicit platform-admin action — also clears a send-rejection degrade.
    result = await checkEmailDomain(brandId, domainId, { clearSendRejected: true });
  } catch (err) {
    if (err instanceof PostmarkAccountError) {
      return c.json({ error: err.message, postmark_status: err.httpStatus }, 502);
    }
    if (err instanceof PostmarkAccountNotConfiguredError) {
      return c.json({ error: err.message }, 503);
    }
    throw err;
  }
  if (!result) return c.json({ error: 'Domain not found' }, 404);

  if (result.becameVerified) {
    await writeAudit({
      workspaceId: brandId,
      actorUserId,
      action: 'brand.domain_verified',
      targetType: 'workspace',
      targetId: brandId,
      metadata: { domain: result.row.domain, domain_id: result.row.id },
    });
  }

  return c.json({
    domain_id: result.row.id,
    domain: result.row.domain,
    fully_verified: result.fullyVerified,
    dkim_verified: result.pmDomain.DKIMVerified,
    return_path_verified: result.pmDomain.ReturnPathDomainVerified,
    dns_setup: result.dnsSetup,
  });
});

// DELETE /api/v1/god/brands/:id/domains/:domainId — offboard a sender domain.
//
// Soft-deletes locally so the (partial unique on (domain) where deleted_at
// is null) frees the domain string for re-use. Best-effort delete at
// Postmark — if they return 404 (already gone), we proceed; other failures
// are logged but don't block the local soft-delete (an orphaned Postmark
// row is recoverable manually).
god.delete('/brands/:id/domains/:domainId', async (c) => {
  const actorUserId = c.get('userId');
  const brandId = c.req.param('id');
  const domainId = c.req.param('domainId');

  const result = await removeEmailDomain(brandId, domainId);
  if (!result) return c.json({ error: 'Domain not found' }, 404);

  await writeAudit({
    workspaceId: brandId,
    actorUserId,
    action: 'brand.domain_removed',
    targetType: 'workspace',
    targetId: brandId,
    metadata: { domain: result.row.domain, domain_id: result.row.id, postmark_delete_error: result.postmarkDeleteError },
  });

  return c.json({ ok: true, postmark_delete_error: result.postmarkDeleteError });
});
