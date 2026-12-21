import { HTTPException } from 'hono/http-exception';
import { requirePermission } from '../lib/role-permissions.js';
import { triageNewTicket, recordTriageOutcome } from '../lib/triage-rules-engine.js';
import { ticketAssigneeScope } from '../lib/role-permissions.js';
import { safeError } from '../lib/diagnostics.js';
import { EmailRecipients, ticketReplyRecipients } from '../lib/email-recipients.js';
import { messageDrafts, consumeDraft, DraftConflict } from './message-drafts.js';
import { closeReminders } from './close-reminders.js';
import { ticketEmailForwards } from './ticket-email-forwards.js';
import { ticketEmailDownloads } from './ticket-email-downloads.js';
import { isExportableEmail } from '../lib/email-export.js';
import { recordNoteRevision } from '../lib/note-revisions.js';
import { recordTicketActivity, snoozeState } from '../lib/ticket-activity.js';
import { clearTicketSnooze } from '../lib/ticket-snooze.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { nextDisplayId } from '../lib/display-id.js';
import { applyAssignmentRules } from '../lib/assign-rules-engine.js';
import { notifySlack } from '../lib/slack-notify.js';
import { dispatchTicketEvent } from '../lib/outgoing-webhooks.js';
import { announceTicketCreated } from '../lib/ticket-events.js';
import { scoreMessageSentiment } from '../lib/sentiment.js';
import { ticketListCols } from '../lib/ticket-cols.js';
import { activeTicketStatus, statusCategories, validateStatusReason } from '../lib/ticket-status.js';
import { sendCsatSurvey, surveyErrorContext, type CsatSurveyResult } from '../lib/csat-survey.js';
import { setCustomerSpam } from '../lib/customer-spam.js';
import { notifyMentionedAgents } from '../lib/mention-notify.js';
import { notifyAssignedAgent } from '../lib/assignment-notify.js';
import { sendAgentReplyEmail, type AgentReplyDelivery } from '../lib/agent-reply.js';
import { ReplyStatus, prepareReplyStatus, completeReplyStatus } from '../lib/reply-status.js';
import { sentReplyActivity } from '../lib/sent-reply-activity.js';
import { composeEmail, type ComposedEmail } from '../lib/email-branding.js';
import { emailTranslator } from '../lib/email-translation.js';
import { SUPPORTED_LANGUAGES } from '../lib/language-detection.js';
import { ReplyReview } from '../lib/reply-review.js';
import { recordReplyUse } from '../lib/reply-feedback.js';
import { publishTicketChanged } from '../lib/pubby.js';
import { hasDeletePermission, requireWorkspaceAdmin } from '../lib/authz.js';
import { writeAudit } from '../middleware/platform-admin.js';
import { getDb } from '../lib/db.js';
import {
  AttachmentClaimError, claimAttachments, decorateMessages,
  loadAttachmentsForTicket, storeUpload,
} from '../lib/message-attachments.js';
import {
  MAX_INLINE_IMAGES, MAX_REPLY_ATTACHMENT_BYTES, MAX_UPLOAD_FILE_BYTES,
} from '../lib/attachment-policy.js';
import { extractDataImages, sanitizeEmailHtml } from '../lib/email-html.js';
import { htmlToText } from '../lib/html-text.js';
import { attachmentsStore, contentDispositionFor, isAttachmentsStorageConfigured } from '../lib/r2.js';
import { sniffImageMime } from '../lib/image-sniff.js';
import { attachmentThumbnail } from '../lib/attachment-thumbnail.js';
import { drainObjectDeletions, enqueueObjectDeletions } from '../lib/object-outbox.js';
import { enforceRateLimit } from '../lib/rate-limit.js';
import { meaningfulReplies } from '../lib/meaningful-replies.js';

// Migration to Neon — Step 3 (tickets megabatch). All direct queries use
// getDb() raw SQL, scoped by workspace_id (the auth middleware verifies
// membership). requireAuth/JWT verification is unchanged until the final
// auth-flip PR.
export const tickets = new Hono();

tickets.use('*', requireAuth);

// Realtime (Step 5): after any successful mutation on a /:id ticket route,
// push a "ticket.changed" signal so other viewers re-sync via their existing
// cursor fetch. This one post-response hook covers every /:id/* write (id from
// the path param); the create handler (POST /, no :id) publishes its new id
// explicitly. Best-effort and post-response — never affects the handler result
// (publishTicketChanged is a no-op when Pubby is unconfigured).
//
// Invariant: in THIS router `:id` is always a ticket id, and every non-GET
// here genuinely mutates that ticket (status/message/tags/snooze/merge/time/
// assign), so a `ticket.changed` for that id is always correct — including
// POST /:id/messages, a primary case. The signal only triggers a re-sync,
// which is idempotent and cheap, so an occasional list-invisible change (e.g.
// a time entry) costs at most one extra delta fetch. (The /:id/triage app is
// mounted separately and is unaffected by this hook.)
tickets.use('*', async (c, next) => {
  await next();
  const method = c.req.method;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
  if (c.res.status >= 300) return;
  // Draft autosaves are working-state churn, not ticket activity.
  if (c.req.path.endsWith('/ai-draft') || c.req.path.endsWith('/close-reminder') || /\/drafts\/(reply|note)$/.test(c.req.path)) return;
  const id = c.req.param('id');
  const workspaceId = c.get('workspaceId');
  if (id && workspaceId) void publishTicketChanged(workspaceId, id);
});

tickets.route('/', messageDrafts);
tickets.route('/', closeReminders);
tickets.route('/', ticketEmailDownloads);
tickets.route('/', ticketEmailForwards);

// Pagination is offset-based for the skeleton; switch to keyset before
// ticket volumes get serious.
//
// Every direct query in this file uses getDb() (Neon via postgres.js) and
// explicitly scopes by workspace_id — the authorization that RLS used to
// enforce now lives here in the route + the auth middleware (which verifies
// the caller is a member of the active workspace).
tickets.get('/', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const limit = Math.min(parseInt(c.req.query('limit') ?? '50', 10), 200);
  const offset = parseInt(c.req.query('offset') ?? '0', 10);

  // The exact total (`count(*) over()`) scans every non-deleted ticket in the
  // workspace, so compute it only on the first page. The SPA seeds its "N of M"
  // + hasMore from page 0 and retains it across "load more" (`res.total ??
  // _ticketsTotal` in core/bootstrap.js), so later pages omit the count — this
  // turns a per-page full count into once per list-open.
  const withCount = offset === 0;
  const rows = await sql`
    select ${ticketListCols(sql)}
           ${withCount ? sql`, count(*) over() ::int as total_count` : sql``}
    from tickets
    where workspace_id = ${workspaceId} and deleted_at is null
      and (${ticketAssigneeScope(c) === null} or assigned_user_id::text = ${ticketAssigneeScope(c)})
    order by updated_at desc
    limit ${limit} offset ${offset}
  `;
  const tickets = rows.map(({ total_count, ...r }) => r);
  // Only send `total` when we computed it (page 0); the SPA keeps its prior
  // value otherwise. Empty first page → 0.
  if (withCount) {
    const total = rows.length > 0 ? Number(rows[0].total_count) : 0;
    return c.json({ tickets, total, limit, offset });
  }
  return c.json({ tickets, limit, offset });
});

// Complete queue/history indexes are fetched in bounded, stable-ID pages.
// Never publish counts from a partly fetched index in the client.
tickets.get('/work-index', async (c) => {
  const scope = c.req.query('scope') ?? 'outstanding';
  const after = c.req.query('after');
  if (!['outstanding', 'history'].includes(scope) || (after && !z.string().uuid().safeParse(after).success)) {
    return c.json({ error: 'Invalid ticket scope or cursor.' }, 400);
  }
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const rows = await sql`
    select ${ticketListCols(sql)},
      (select concat_ws(' ', c.first_name, c.last_name) from customers c
        where c.id = tickets.customer_id and c.workspace_id = ${workspaceId}) as customer_name,
      (select u.name from users u where u.id = tickets.assigned_user_id) as assignee_name,
      (select coalesce(jsonb_agg(tt.tag), '[]'::jsonb) from ticket_tags tt
        where tt.ticket_id = tickets.id and tt.workspace_id = ${workspaceId}) as tags,
      (select min(m.created_at) from ticket_messages m where m.ticket_id = tickets.id
        and m.workspace_id = ${workspaceId} and m.role = 'customer'
        and m.deleted_at is null and m.merged_from_id is null) as first_customer_at,
      (select min(m.created_at) from ticket_messages m where m.ticket_id = tickets.id
        and m.workspace_id = ${workspaceId} and m.role in ('agent', 'ai') and cardinality(m.forwarded_from_ticket_ids)=0
        and m.deleted_at is null and m.merged_from_id is null
        and m.created_at >= (select min(fc.created_at) from ticket_messages fc
          where fc.ticket_id = tickets.id and fc.workspace_id = ${workspaceId}
          and fc.role = 'customer' and fc.deleted_at is null and fc.merged_from_id is null)) as first_agent_reply_at
    from tickets where workspace_id = ${workspaceId} and deleted_at is null and merged_into_id is null
      and (${ticketAssigneeScope(c) === null} or assigned_user_id::text = ${ticketAssigneeScope(c)})
      ${scope === 'history' ? sql`and status_key in ('resolved', 'closed')` : sql`and status_key not in ('resolved', 'closed')`}
      ${after ? sql`and id > ${after}::uuid` : sql``}
    order by id limit 201`;
  const page = rows.slice(0, 200);
  return c.json({ tickets: page, next: rows.length > 200 ? page[page.length - 1].id : null });
});

// ─── GET /sync — incremental list deltas since a client cursor ──────────
//
// Drives the always-on list-sync polling. The SPA hits this every ~10s
// with the last cursor we returned; we return everything whose
// updated_at moved since (capped by `limit`) plus the new cursor to use
// next time.
//
// `deleted_at` rides on tombstone rows (slimmed to {id, updated_at,
// deleted_at}) so the client can drop them from its local TICKETS
// array via the same delta path — no separate deleted-IDs list, and
// no over-sharing of the soft-deleted row's content. The trigger
// added in PR #237 means child mutations (new messages, tag changes,
// AI accepts, time logged) all bubble through here via the parent's
// updated_at.
//
// First call with no cursor just stamps the current time and returns
// an empty list — the SPA already has the full set from bootstrap, so
// we don't want to redundantly dump it.
//
// Cursor is composite `<iso>|<uuid>` so two rows that share the same
// `updated_at` microsecond can't silently skip past a `limit`-truncated
// batch. The query is the standard tie-breaker shape:
// (updated_at > t) OR (updated_at = t AND id > i)
// ordered by (updated_at, id). Plain-ISO cursors still parse for
// backwards compat with anyone holding an older one.
tickets.get('/sync', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const userId = c.get('userId');
  const rawCursor = c.req.query('cursor');
  const limit = Math.min(parseInt(c.req.query('limit') ?? '200', 10), 500);

  // Coarse activity heartbeat: the SPA polls /sync every ~60s on every page,
  // so this is our "agent is in the app" signal for offline-notification
  // routing (lib/activity.ts). Awaited (not fire-and-forget) so the write
  // isn't dropped when the serverless function freezes after responding;
  // a stamp failure is swallowed so it never breaks the sync.
  try { await sql`update users set last_active_at = now() where id = ${userId}`; }
  catch (err) { console.warn('[activity] last_active_at stamp failed:', safeError(err)); }

  if (!rawCursor) {
    return c.json({ tickets: [], cursor: `${new Date().toISOString()}|` });
  }

  const pipeIdx = rawCursor.indexOf('|');
  const cursorTs = pipeIdx === -1 ? rawCursor : rawCursor.slice(0, pipeIdx);
  const cursorId = pipeIdx === -1 ? ''        : rawCursor.slice(pipeIdx + 1);

  const cols = sql`id, display_id, subject, status_key, status_option_key, status_survey_enabled, priority_key, category_key, assigned_user_id, channel_id,
    closure_reason, closure_note, closed_at, closed_by_user_id, status_reason, status_reason_label,
    customer_id, sla_state, created_at, updated_at, snoozed_until, snoozed_at, snooze_reason,
    snooze_woken_at, merged_into_id, merged_at, status_before_merge, latest_customer_sentiment, deleted_at`;
  // Composite-cursor tie-break: rows strictly later in (updated_at, id) order.
  const cursorClause = cursorId
    ? sql`and (updated_at > ${cursorTs} or (updated_at = ${cursorTs} and id > ${cursorId}))`
    : sql`and updated_at > ${cursorTs}`;
  const rows = [...await sql`
    select ${cols},
           case when greatest(queue_assignment_at, queue_reopened_at) > ${cursorTs}::timestamptz and (
             exists(select 1 from channels ch where ch.id=tickets.channel_id and ch.workspace_id=tickets.workspace_id and ch.type='email')
             or exists(select 1 from ticket_messages tm where tm.ticket_id=tickets.id and tm.workspace_id=tickets.workspace_id
               and tm.deleted_at is null and tm.role='customer' and tm.email_metadata->>'status'='received'))
             then greatest(queue_assignment_at, queue_reopened_at) end as queue_alert_at,
           (select tm.role from ticket_messages tm
              where tm.ticket_id = tickets.id and tm.deleted_at is null and cardinality(tm.forwarded_from_ticket_ids)=0
              order by tm.created_at desc limit 1) as last_message_role
    from tickets
    where workspace_id = ${workspaceId} ${cursorClause}
      and (${ticketAssigneeScope(c) === null} or assigned_user_id::text = ${ticketAssigneeScope(c)})
    order by updated_at asc, id asc
    limit ${limit}
  `];
  const last = rows[rows.length - 1];
  const newCursor = last
    ? `${last.updated_at}|${last.id}`
    : `${new Date().toISOString()}|`;

  // Slim tombstone rows so the response doesn't carry subject / status /
  // customer_id / etc. of soft-deleted tickets. The client only needs
  // `id` to splice the row out of its local TICKETS array — anything
  // more is over-sharing for a row the agent shouldn't actively see.
  const responseRows = rows.map((r: any) =>
    r.deleted_at
      ? { id: r.id, updated_at: r.updated_at, deleted_at: r.deleted_at }
      : r
  );

  return c.json({ tickets: responseRows, cursor: newCursor });
});

// Resolve readable links within the authenticated workspace. Return the same
// row shape as the list so loading an older ticket preserves its metadata.
tickets.get('/by-number/:displayId', async (c) => {
  const displayId = c.req.param('displayId');
  if (!/^[a-z0-9_-]{1,80}$/i.test(displayId)) return c.json({ error: 'Ticket not found' }, 404);
  const sql = getDb();
  const [ticket] = await sql`select ${ticketListCols(sql)} from tickets
    where workspace_id = ${c.get('workspaceId')} and display_id = ${displayId} and deleted_at is null
      and (${ticketAssigneeScope(c) === null} or assigned_user_id::text = ${ticketAssigneeScope(c)})`;
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404);
  return c.json({ ticket });
});

// Full ticket detail — the row itself plus all of its child collections.
// Used by the SPA's ticket-detail view to populate the conversation thread,
// tags, AI tags, and time entries that aren't returned by the list endpoint.
//
// 4 parallel queries instead of one big embedded select — clearer to read
// and to debug, with no measurable latency cost at v1 scale.
tickets.get('/:id', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const ticketId = c.req.param('id');

  const [ticket] = await sql`
    select * from tickets
    where id = ${ticketId} and workspace_id = ${workspaceId} and deleted_at is null
  `;
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404);

  const [msgs, tags, aiTags, time, mergedFrom, mergedInto, attachmentsByMsg, activity, aiDraftRows] = await Promise.all([
    sql<{ id: string; role: string; body_html: string | null; merged_from_id: string | null; external_message_id: string | null; email_metadata: { status?: string } | null }[]>`
        select m.id, m.role, m.author_user_id, m.author_label, m.body, m.body_html, m.mentions, m.merged_from_id, m.sentiment, m.created_at, m.email_metadata, m.external_message_id, m.forwarded_from_ticket_ids,
          r.review as internal_review
        from ticket_messages m left join reply_internal_reviews r
          on r.message_id=m.id and r.workspace_id=m.workspace_id
        where m.ticket_id = ${ticketId} and m.workspace_id=${workspaceId} and m.deleted_at is null order by m.created_at asc`,
    sql`select tag from ticket_tags where ticket_id = ${ticketId}`,
    sql`select tag, confidence, accepted from ticket_ai_tags where ticket_id = ${ticketId} order by confidence desc`,
    sql`select te.id, te.user_id, te.minutes, te.note, te.billable, te.created_at, u.name as user_name
        from time_entries te left join users u on u.id = te.user_id
        where te.ticket_id = ${ticketId} order by te.created_at desc`,
    sql`select display_id from tickets where merged_into_id = ${ticketId} and workspace_id = ${workspaceId} and deleted_at is null`,
    ticket.merged_into_id
      ? sql`select display_id from tickets where id = ${ticket.merged_into_id}`
      : Promise.resolve([] as any[]),
    // Attachments per message with presigned URLs; body_html's cid: tokens are
    // swapped for the inline images' URLs in decorateMessages.
    loadAttachmentsForTicket(workspaceId, ticketId),
    sql`select * from (select id, kind, author_user_id, author_label, details, created_at from events
      where workspace_id = ${workspaceId} and entity_type = 'ticket' and entity_id = ${ticketId}
      union all select id,kind,author_user_id,author_label,details,created_at from (${sentReplyActivity(sql, workspaceId, ticketId)}) sent) history
      order by created_at desc, id desc limit 100`,
    sql`with latest as (
        select s.* from ai_reply_suggestions s
        where s.ticket_id=${ticketId} and s.workspace_id=${workspaceId} and s.reply_context='reply'
        order by s.created_at desc,s.id desc limit 1
      )
      select s.id as suggestion_id,coalesce(s.draft_body,s.reply) as draft_body,s.draft_is_html,s.draft_review,s.draft_updated_at,s.draft_version,
        s.rejected_at,u.name as draft_updated_by,
        exists(select 1 from ticket_messages m where m.ticket_id=${ticketId} and m.workspace_id=${workspaceId}
          and m.role='customer' and m.deleted_at is null and m.created_at>s.created_at) as stale,
        f.helpful as feedback_helpful,f.reason as feedback_reason
      from latest s left join users u on u.id=s.draft_updated_by_user_id
      left join ai_reply_feedback f on f.suggestion_id=s.id
      where s.sent_message_id is null`,
  ]);

  return c.json({
    ticket: {
      ...ticket,
      csat_send_claim: undefined,
      csat_send_started_at: undefined,
      reply_recipients: await ticketReplyRecipients(workspaceId, ticketId),
      messages:     decorateMessages(msgs.map(m => ({ ...m, downloadable_email: isExportableEmail(m)
        || Boolean(m.merged_from_id && ['customer', 'agent', 'ai'].includes(m.role) && !m.email_metadata?.status) })), attachmentsByMsg),
      tags:         tags.map((r: any) => r.tag),
      ai_tags:      aiTags,
      activity,
      time_entries: time.map((te: any) => ({
        id: te.id, user_id: te.user_id, user_name: te.user_name || null,
        minutes: te.minutes, note: te.note, billable: te.billable, created_at: te.created_at,
      })),
      merged_from_display_ids: mergedFrom.map((r: any) => r.display_id),
      merged_into_display_id:  (mergedInto[0] as any)?.display_id || null,
      ai_reply_draft: aiDraftRows[0] || null,
    },
  });
});

const SharedAiDraft = z.object({
  suggestion_id: z.string().uuid(),
  version: z.number().int().min(0),
  body: z.string().max(100_000),
  body_html: z.string().max(2_000_000).nullable(),
}).strict().refine(v => v.body.trim() || v.body_html?.trim(), { message: 'Draft cannot be empty' });

tickets.patch('/:id/ai-draft', async c => {
  const parsed = SharedAiDraft.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({error:'Invalid shared AI draft.'},400);
  const sql=getDb(),workspaceId=c.get('workspaceId'),userId=c.get('userId'),ticketId=c.req.param('id'),input=parsed.data;
  const html=input.body_html ? sanitizeEmailHtml(input.body_html,{allowDataImages:false}).html : null;
  const draftBody=html || input.body.trim();
  const rows=await sql`update ai_reply_suggestions set draft_body=${draftBody},draft_is_html=${!!html},
      draft_updated_by_user_id=${userId},draft_updated_at=now(),draft_version=draft_version+1
    where id=${input.suggestion_id} and ticket_id=${ticketId} and workspace_id=${workspaceId}
      and reply_context='reply' and sent_message_id is null and rejected_at is null and draft_version=${input.version}
    returning draft_version,draft_updated_at`;
  if(!rows.length)return c.json({error:'This shared draft changed or is no longer available.'},409);
  const [user]=await sql`select name from users where id=${userId}`;
  return c.json({...rows[0],draft_updated_by:user?.name||'Agent'});
});

const CloseTicket = z.object({
  status_option_key: z.string().max(64).optional(),
  reason: z.string().max(64).nullable().optional(),
  note: z.string().trim().max(4000).optional(),
}).strict();

type ClosedTicketRow = {
  status_option_key: string; status_survey_enabled: boolean;
  id: string; status_key: string; status_reason_label?: string | null; closure_reason: string | null; closure_note: string | null;
  closed_at: string | null; closed_by_user_id: string | null; survey_sending?: boolean;
  snoozed_until?: string | null; snooze_reason?: string | null;
};

tickets.post('/:id/close', async (c) => {
  const workspaceId = c.get('workspaceId'), ticketId = c.req.param('id');
  if (!UUID_RE.test(ticketId)) return c.json({ error: 'Ticket not found' }, 404);
  const parsed = CloseTicket.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Choose a closure reason and keep the note under 4,000 characters.' }, 400);
  if (parsed.data.reason === 'spam') {
    const denied = await requirePermission(c, 'customers.spam');
    if (denied) return denied;
  }
  const result = await getDb().begin(async (sql) => {
    const choice = await activeTicketStatus(sql, workspaceId, parsed.data.status_option_key || 'closed');
    if (choice.base_key !== 'closed') return { ok: false as const, error: 'Choose a closed status.', status: 400 as const };
    const reason = validateStatusReason(choice, parsed.data.reason);
    // Match the contacts/merge lock order: customer before ticket.
    const [contact] = parsed.data.reason === 'spam' ? await sql`select c.id from customers c
      join tickets t on t.customer_id = c.id and t.workspace_id = c.workspace_id
      where t.id = ${ticketId} and t.workspace_id = ${workspaceId} and t.deleted_at is null
        and t.merged_into_id is null and c.deleted_at is null and c.erased_at is null
        and c.merged_into_customer_id is null for update of c` : [];
    const [ticket] = await sql<ClosedTicketRow[]>`select id, status_key, status_option_key, status_survey_enabled, closure_reason, closure_note, closed_at, closed_by_user_id, status_reason, status_reason_label, snoozed_until, snooze_reason,
      (csat_send_claim is not null and csat_send_started_at >= now() - interval '10 minutes') as survey_sending
      from tickets where id = ${ticketId}
      and workspace_id = ${workspaceId} and deleted_at is null and merged_into_id is null for update`;
    if (!ticket) return { ok: false as const, error: 'Ticket not found', status: 404 as const };
    // The mailer claims the same row before sending. Do not report a silent
    // closure while an already-started survey is still being delivered.
    if (ticket.survey_sending) return { ok: false as const, error: 'A survey is being sent. Try closing this ticket once it finishes.', status: 409 as const };
    if (contact) await setCustomerSpam(sql, workspaceId, contact.id, true, c.get('userId'));
    if (ticket.status_key === 'closed' && (!parsed.data.status_option_key || ticket.status_option_key === choice.key) && (parsed.data.reason !== 'spam' || ticket.closure_reason === 'spam')) {
      return { ok: true as const, ticket, changed: false, activity: [] };
    }
    const [updated] = await sql<ClosedTicketRow[]>`update tickets set status_key = 'closed', status_option_key = ${choice.key},
      closure_reason = ${reason?.key || null}, closure_note = ${parsed.data.note || null},
      status_reason = ${reason?.key || null}, status_reason_label = ${reason?.label || null},
      closed_at = now(), closed_by_user_id = ${c.get('userId')}, resolved_at = null,
      sla_state = 'ok', snoozed_until = null, snoozed_at = null, snoozed_by_user_id = null,
      snooze_reason = null, csat_send_claim = null, csat_send_started_at = null
      where id = ${ticketId} and workspace_id = ${workspaceId}
      returning id, status_key, status_option_key, status_survey_enabled, closure_reason, closure_note, closed_at, closed_by_user_id, status_reason, status_reason_label`;
    const [actor] = await sql`select name from users where id = ${c.get('userId')}`;
    await sql`insert into ticket_messages (workspace_id, ticket_id, role, author_user_id, author_label, body)
      values (${workspaceId}, ${ticketId}, 'system', ${c.get('userId')}, ${actor?.name || 'Agent'},
        ${`Closed without resolution: ${reason?.label || 'No reason given'}.${parsed.data.note ? '\n' + parsed.data.note : ''}`})`;
    const activity = await recordTicketActivity(sql, { workspaceId, ticketId, actorId: c.get('userId'),
      kind: 'status', before: ticket.status_option_key, after: choice.key, source: 'close',
      context: { reason: updated.closure_reason, reason_label: reason?.label || null, note: updated.closure_note } });
    activity.push(...await recordTicketActivity(sql, { workspaceId, ticketId, actorId: c.get('userId'),
      kind: 'snooze', before: snoozeState(ticket), after: null, source: 'close' }));
    return { ok: true as const, ticket: updated, changed: true, activity };
  });
  if (!result.ok) return c.json({ error: result.error }, result.status);
  // The router middleware publishes ticket.changed for this successful POST.
  // Outgoing subscriptions are explicit, and only a new closure emits one.
  if (result.changed) {
    try { await dispatchTicketEvent({ workspaceId, event: 'ticket.closed', ticketId }); }
    catch (err) { console.warn('[outgoing-webhooks] closed failed:', safeError(err)); }
  }
  const t = result.ticket;
  return c.json({ ticket: { id: t.id, status_key: t.status_key, status_option_key: t.status_option_key, status_survey_enabled: t.status_survey_enabled, closure_reason: t.closure_reason,
    closure_note: t.closure_note, closed_at: t.closed_at, closed_by_user_id: t.closed_by_user_id, status_reason_label: t.status_reason_label }, activity: result.activity });
});

// Move the current inbox without changing message-level receiving history.
const MoveInbox = z.object({
  channel_id: z.string().uuid().nullable(),
  expected_channel_id: z.string().uuid().nullable(),
  expected_updated_at: z.string().datetime(),
}).strict();

tickets.patch('/:id/inbox', async c => {
  const workspaceId = c.get('workspaceId'), ticketId = c.req.param('id');
  const parsed = MoveInbox.safeParse(await c.req.json().catch(() => null));
  if (!z.string().uuid().safeParse(ticketId).success || !parsed.success) return c.json({ error: 'Invalid inbox move' }, 400);
  const input = parsed.data, sql = getDb();
  const result = await sql.begin(async tx => {
    const [ticket] = await tx`select channel_id, updated_at from tickets
      where id=${ticketId} and workspace_id=${workspaceId} and deleted_at is null and merged_into_id is null for update`;
    if (!ticket) return c.json({ error: 'Ticket not found' }, 404);
    if (ticket.channel_id !== input.expected_channel_id || ticket.updated_at.toISOString() !== input.expected_updated_at) {
      return c.json({ error: 'The ticket changed. Refresh it before moving it.' }, 409);
    }
    if (input.channel_id) {
      const [channel] = await tx`select id from channels where id=${input.channel_id} and workspace_id=${workspaceId}
        and type='email' and status='active' and deleted_at is null for share`;
      if (!channel) return c.json({ error: 'Choose an active email inbox in this workspace.' }, 400);
    }
    if (ticket.channel_id === input.channel_id) return { ticket, activity: [] };
    const [saved] = await tx`update tickets set channel_id=${input.channel_id}
      where id=${ticketId} and workspace_id=${workspaceId} returning channel_id, updated_at`;
    const activity = await recordTicketActivity(tx, { workspaceId, ticketId, actorId: c.get('userId'),
      kind: 'inbox', before: ticket.channel_id, after: input.channel_id });
    return { ticket: saved, activity };
  });
  if (result instanceof Response) return result;
  return c.json({ ...result, reply_recipients: await ticketReplyRecipients(workspaceId, ticketId) });
});

// ─── PATCH /:id — update status / priority / assignment / category ───────
// All fields optional; only provided ones are written. Empty body is a
// 400 (probably a client bug, fail loudly). assigned_user_id may be null
// to unassign.
const PatchTicket = z.object({
  status_reason: z.string().max(64).nullable().optional(),
  subject:          z.string().trim().min(1).max(500).optional(),
  status_key:        z.enum(statusCategories).optional(),
  status_option_key: z.string().max(64).optional(),
  priority_key:      z.string().optional(),
  category_key:      z.string().nullable().optional(),
  assigned_user_id:  z.string().uuid().nullable().optional(),
  // Rating fields retain the existing agent-recorded-response flow.
  // csat_requested_at is accepted but ignored for stale-client compatibility.
  csat_score:        z.number().int().min(1).max(5).nullable().optional(),
  csat_stars:        z.number().int().min(1).max(5).nullable().optional(),
  csat_comment:      z.string().nullable().optional(),
  csat_requested_at: z.string().nullable().optional(),
  csat_submitted_at: z.string().nullable().optional(),
}).strict();

tickets.patch('/:id', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const ticketId = c.req.param('id');

  const body = await c.req.json().catch(() => null);
  const parsed = PatchTicket.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  // Accept stale clients' field for compatibility, but only the mailer may
  // stamp delivery. In particular, resolving must not pre-empt the send.
  const { csat_requested_at: _legacySurveyStamp, status_reason: reasonKey, ...updates } = parsed.data;
  if (Object.keys(updates).length === 0) {
    return c.json({ error: 'No fields to update' }, 400);
  }

  const result = await sql.begin(async (sql) => {
    // Workspace-scope check before the update; also captures the pre-update
    // column values used below for change-detection (Slack / webhook events).
    const [existing] = await sql<{ status_key: string; status_option_key: string; priority_key: string | null; category_key: string | null; assigned_user_id: string | null; csat_submitted_at: Date | null; csat_score: number | null }[]>`
      select status_key, status_option_key, priority_key, category_key, assigned_user_id, csat_submitted_at, csat_score from tickets
      where id = ${ticketId} and workspace_id = ${workspaceId} and deleted_at is null for update
    `;
    if (!existing) return c.json({ error: 'Ticket not found' }, 404);

    let reason: ReturnType<typeof validateStatusReason> = null;
    if (reasonKey !== undefined && updates.status_option_key === undefined && updates.status_key === undefined) return c.json({ error: 'Choose a status with the reason.' }, 400);
    if (updates.status_option_key !== undefined || updates.status_key !== undefined) {
      const choice = await activeTicketStatus(sql, workspaceId, updates.status_option_key ?? updates.status_key!);
      if (choice.key !== existing.status_option_key) reason = validateStatusReason(choice, reasonKey);
      if (updates.status_key && updates.status_key !== choice.base_key) return c.json({ error: 'Status category does not match this option.' }, 400);
      updates.status_key = choice.base_key as typeof updates.status_key;
      updates.status_option_key = choice.key;
    }

    if (updates.status_key === 'closed') return c.json({ error: 'Use Close without resolution and choose a reason.' }, 400);
    if (existing.status_key === 'closed' && updates.status_key && !['closed', 'open'].includes(updates.status_key)) {
      return c.json({ error: 'Reopen the ticket before changing its status.' }, 409);
    }

    // Reject assigning an unknown/disabled category (null clears; non-null must
    // match an active row). Skipped when unchanged.
    if (updates.category_key != null && updates.category_key !== existing.category_key) {
      const [cat] = await sql`
        select key from ticket_categories
        where workspace_id = ${workspaceId} and key = ${updates.category_key} and is_active = true
      `;
      if (!cat) return c.json({ error: `Unknown or inactive category: ${updates.category_key}` }, 400);
    }

    // Reject assigning the ticket to a user who isn't an active member of this
    // workspace (advisory #9). null clears the assignment and needs no check;
    // mirrors the customer_id membership check on create.
    if (updates.assigned_user_id != null) {
      const [member] = await sql`
        select 1 from workspace_members
        where user_id = ${updates.assigned_user_id} and workspace_id = ${workspaceId} and active = true
      `;
      if (!member) return c.json({ error: 'Assignee is not an active member of this workspace' }, 400);
    }

    // resolved_at follows the status transitions: stamped on entry into
    // 'resolved', cleared on the way out. The column powers the SLA breach
    // report and the data-retention purge — before this it was never written
    // (only the demo seed set it), so both features silently no-oped on live
    // data. Kept idempotent: re-PATCHing 'resolved' on an already-resolved
    // ticket is not a transition and leaves the original timestamp. Uses the
    // DB clock (now()) like the merge path, not app-server time.
    const statusTransition = updates.status_key !== undefined && updates.status_key !== existing.status_key;
    const resolvedAtSet = !statusTransition ? sql`` :
      updates.status_key === 'resolved' ? sql`, resolved_at = now()` :
      existing.status_key === 'resolved' ? sql`, resolved_at = null` : sql``;
    const reopenSet = statusTransition && existing.status_key === 'closed'
      ? sql`, closure_reason = null, closure_note = null, closed_at = null, closed_by_user_id = null` : sql``;
    const reasonSet = updates.status_option_key !== undefined && updates.status_option_key !== existing.status_option_key
      ? sql`, status_reason=${reason?.key || null}, status_reason_label=${reason?.label || null}` : sql``;
    const [saved] = await sql`update tickets set ${sql(updates)}${resolvedAtSet}${reopenSet}${reasonSet}
      where id = ${ticketId} and workspace_id = ${workspaceId} and status_key = ${existing.status_key} returning id, display_id, subject, status_key, status_option_key, status_survey_enabled, priority_key, category_key, assigned_user_id, sla_state, updated_at,
        csat_score, csat_stars, csat_comment, csat_requested_at, csat_submitted_at`;
    if (!saved) return c.json({ error: 'The ticket changed. Refresh it and try again.' }, 409);

    const activity = [];
    if (updates.status_key !== undefined) activity.push(...await recordTicketActivity(sql, {
      workspaceId, ticketId, actorId: c.get('userId'), kind: 'status', before: existing.status_option_key, after: saved.status_option_key,
      context: { reason_label: reason?.label || null },
    }));
    if (updates.priority_key !== undefined) activity.push(...await recordTicketActivity(sql, {
      workspaceId, ticketId, actorId: c.get('userId'), kind: 'priority', before: existing.priority_key, after: updates.priority_key,
    }));
    if (updates.assigned_user_id !== undefined) activity.push(...await recordTicketActivity(sql, {
      workspaceId, ticketId, actorId: c.get('userId'), kind: 'agent', before: existing.assigned_user_id, after: updates.assigned_user_id,
    }));
    return { existing, updated: saved, activity };
  });
  if (result instanceof Response) return result;
  const { existing, updated, activity } = result;
  await notifyAssignedAgent({ workspaceId, ticketId, previousAssigneeId: existing.assigned_user_id,
    assigneeId: updated.assigned_user_id, actorId: c.get('userId') });
  // Outgoing webhooks hear about every real change of assignee on an
  // existing ticket, including unassigning and self-assignment (which send
  // no email above). A new ticket's first assignee travels in ticket.created.
  if (updates.assigned_user_id !== undefined && updated.assigned_user_id !== existing.assigned_user_id) {
    try { await dispatchTicketEvent({ workspaceId, event: 'ticket.assigned', ticketId,
      extra: { previous_assigned_user_id: existing.assigned_user_id } }); }
    catch (err) { console.warn('[outgoing-webhooks] assigned failed:', safeError(err)); }
  }
  // A rating an agent records on the customer's behalf, sent the first time
  // the ticket holds both a score and a submitted date (they may arrive in
  // separate requests). Score only: the comment is customer free text and
  // stays inside Respovia.
  const ratedBefore = existing.csat_submitted_at != null && existing.csat_score != null;
  if (!ratedBefore && updated.csat_submitted_at && updated.csat_score != null) {
    try { await dispatchTicketEvent({ workspaceId, event: 'csat.submitted', ticketId, extra: { score: updated.csat_score } }); }
    catch (err) { console.warn('[outgoing-webhooks] csat failed:', safeError(err)); }
  }

  // Slack notifications for the state transitions the workspace cares about.
  const statusChanged   = updates.status_key   !== undefined && updates.status_key   !== existing.status_key;
  const priorityChanged = updates.priority_key !== undefined && updates.priority_key !== existing.priority_key;
  let survey: ReturnType<typeof publicSurveyResult> | undefined;
  if (statusChanged && updates.status_key === 'resolved') {
    try { await notifySlack({ workspaceId, event: 'ticket.resolved',  ticketId }); }
    catch (err) { console.warn('[slack] notify resolved failed:', safeError(err)); }
    try { await dispatchTicketEvent({ workspaceId, event: 'ticket.resolved',  ticketId }); }
    catch (err) { console.warn('[outgoing-webhooks] resolved failed:', safeError(err)); }
  }
  if ((statusChanged || updated.status_option_key !== existing.status_option_key) && updated.status_key === 'resolved') {
    survey = await requestSurvey(workspaceId, ticketId);
  }
  if (statusChanged && updates.status_key === 'escalated') {
    try { await notifySlack({ workspaceId, event: 'ticket.escalated', ticketId }); }
    catch (err) { console.warn('[slack] notify escalated failed:', safeError(err)); }
    try { await dispatchTicketEvent({ workspaceId, event: 'ticket.escalated', ticketId }); }
    catch (err) { console.warn('[outgoing-webhooks] escalated failed:', safeError(err)); }
  }
  if (priorityChanged && updates.priority_key === 'urgent') {
    try { await notifySlack({ workspaceId, event: 'priority.urgent',  ticketId }); }
    catch (err) { console.warn('[slack] notify urgent failed:', safeError(err)); }
    try { await dispatchTicketEvent({ workspaceId, event: 'priority.urgent',  ticketId }); }
    catch (err) { console.warn('[outgoing-webhooks] urgent failed:', safeError(err)); }
  }

  // Survey delivery runs after commit and stamps these fields separately.
  // Return its final timestamps without replacing the confirmed edit values
  // with a subsequent concurrent agent's assignment or priority.
  if (survey) {
    const [delivery] = await sql`select csat_score, csat_stars, csat_comment, csat_requested_at, csat_submitted_at
      from tickets where id = ${ticketId} and workspace_id = ${workspaceId}`;
    if (delivery) Object.assign(updated, delivery);
  }
  return c.json({ ticket: updated, survey, activity });
});

function publicSurveyResult(result: CsatSurveyResult) {
  return result.sent ? { sent: true as const } : { sent: false as const, reason: result.reason };
}

async function requestSurvey(workspaceId: string, ticketId: string) {
  try { return publicSurveyResult(await sendCsatSurvey({ workspaceId, ticketId })); }
  catch (err) {
    console.warn('[csat] survey request failed', surveyErrorContext(err));
    return { sent: false as const, reason: 'send_failed' as const };
  }
}

tickets.post('/:id/csat', async (c) => {
  const workspaceId = c.get('workspaceId'), ticketId = c.req.param('id');
  if (!UUID_RE.test(ticketId)) return c.json({ error: 'Ticket not found' }, 404);
  const sql = getDb();
  const [ticket] = await sql`select status_key from tickets
    where id = ${ticketId} and workspace_id = ${workspaceId}
      and deleted_at is null and merged_into_id is null`;
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404);
  if (ticket.status_key !== 'resolved') return c.json({ error: 'Resolve the ticket before sending a survey.' }, 409);
  const limited = await enforceRateLimit(c, { name: 'csat-send', by: c.get('userId'), max: 10, windowSeconds: 600 });
  if (limited) return limited;
  const survey = await requestSurvey(workspaceId, ticketId);
  const [updated] = await sql`select id, csat_requested_at, csat_submitted_at from tickets
    where id = ${ticketId} and workspace_id = ${workspaceId}`;
  return c.json({ survey, ticket: updated });
});

// ─── POST /:id/attachments — upload a file for the next reply ────────────
//
// Uploads are UNCLAIMED (message_id null) until the reply is posted; the
// retention cron sweeps anything still unclaimed after a day. Stored in the
// private bucket and only ever served through a short-lived presigned URL.
tickets.post('/:id/attachments', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const userId = c.get('userId');
  const ticketId = c.req.param('id');

  if (!isAttachmentsStorageConfigured()) {
    return c.json({ error: 'Attachment storage is not configured on this server' }, 503);
  }
  // A busy agent uploads a handful of files; anything beyond this is abuse.
  const limited = await enforceRateLimit(c, { name: 'attachment-upload', by: userId, max: 60, windowSeconds: 60 });
  if (limited) return limited;

  const [ticket] = await sql`
    select id from tickets where id = ${ticketId} and workspace_id = ${workspaceId} and deleted_at is null
  `;
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404);

  // Coarse pre-filter on the multipart envelope before parseBody buffers it
  // (same guard as the logo upload); file.size below is authoritative.
  const declaredLen = Number(c.req.header('content-length') || 0);
  if (declaredLen > MAX_UPLOAD_FILE_BYTES + 8192) {
    return c.json({ error: `File too large; max ${MAX_UPLOAD_FILE_BYTES} bytes` }, 400);
  }
  const form = await c.req.parseBody({ all: false }).catch(() => null);
  const file = form?.file as File | undefined;
  if (!file || typeof file === 'string') return c.json({ error: 'Missing file part' }, 400);
  if (file.size > MAX_UPLOAD_FILE_BYTES) {
    return c.json({ error: `File too large; max ${MAX_UPLOAD_FILE_BYTES} bytes` }, 400);
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  let stored;
  try {
    stored = await storeUpload(sql, {
      workspaceId, ticketId, uploadedByUserId: userId,
      filename: file.name, declaredMime: file.type || null, bytes, maxBytes: MAX_UPLOAD_FILE_BYTES,
    });
  } catch (err) {
    console.error('[attachments] upload failed:', safeError(err));
    return c.json({ error: 'Upload failed' }, 500);
  }
  if (!stored.ok) return c.json({ error: `Cannot attach this file: ${stored.reason}` }, 400);
  return c.json({ attachment: stored.row }, 201);
});

// Authenticated content for in-ticket previews and downloads, including the owner's unsent files.
let activeThumbnails = 0;
tickets.get('/:id/attachments/:attId/content', async c => {
  const thumbnail = c.req.query('thumbnail');
  if (thumbnail !== undefined && thumbnail !== '1') return c.json({error:'Invalid thumbnail option'},400);
  if (![c.req.param('id'),c.req.param('attId')].every(id=>z.string().uuid().safeParse(id).success)) return c.json({error:'Attachment not found'},404);
  const [row] = await getDb()`select a.storage_key,a.filename,a.size_bytes from ticket_attachments a
    join tickets t on t.id=a.ticket_id and t.workspace_id=a.workspace_id
    where a.id=${c.req.param('attId')} and a.ticket_id=${c.req.param('id')} and a.workspace_id=${c.get('workspaceId')}
      and t.deleted_at is null and (a.message_id is not null or a.uploaded_by_user_id=${c.get('userId')})`;
  if (!row) return c.json({error:'Attachment not found'},404);
  if (!isAttachmentsStorageConfigured()) return c.json({error:'Attachment storage is unavailable'},503);
  if (Number(row.size_bytes)>20*1024*1024) return c.json({error:'This file is too large to preview'},413);
  if (thumbnail) {
    const limited = await enforceRateLimit(c, { name: 'attachment-thumbnail', by: c.get('userId'), max: 120, windowSeconds: 60, failClosed: true });
    if (limited) return limited;
    // ponytail: cap per-process work; a busy server leaves the file badge visible instead of queuing image buffers.
    if (activeThumbnails >= 4) return c.json({error:'Thumbnail unavailable. Try again shortly.'},503);
    activeThumbnails++;
  }
  try {
    const {bytes} = await attachmentsStore().getObject(row.storage_key);
    if (thumbnail) {
      let resized;
      try { resized = await attachmentThumbnail(bytes); }
      catch { return c.json({error:'A thumbnail is unavailable for this file.'},422); }
      return new Response(new Uint8Array(resized), {headers:{'Content-Type':'image/webp','Content-Disposition':'inline',
        'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
    }
    const mime = sniffImageMime(bytes) || (new TextDecoder().decode(bytes.subarray(0,5))==='%PDF-' ? 'application/pdf' : 'application/octet-stream');
    return new Response(bytes, {headers:{'Content-Type':mime,'Content-Disposition':contentDispositionFor('attachment',row.filename),
      'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
  } catch { return c.json({error:'Could not load the file. Try again.'},502); }
  finally { if (thumbnail) activeThumbnails--; }
});

// ─── DELETE /:id/attachments/:attId — drop an unsent upload ──────────────
tickets.delete('/:id/attachments/:attId', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const userId = c.get('userId');
  const ticketId = c.req.param('id');
  const attId = c.req.param('attId');

  // Only an UNSENT upload, only on this ticket, only the agent who uploaded it
  // — a file already attached to a message is part of the conversation record.
  const row = await sql.begin(async tx => {
    await tx`select id from tickets where id=${ticketId} and workspace_id=${workspaceId} for update`;
    const [removed] = await tx<{ storage_key: string }[]>`delete from ticket_attachments
    where id = ${attId} and workspace_id = ${workspaceId} and ticket_id = ${ticketId}
      and message_id is null and uploaded_by_user_id = ${userId}
      and not exists (select 1 from message_drafts d where d.attachment_ids @> array[ticket_attachments.id])
    returning storage_key
    `;
    if(removed)await enqueueObjectDeletions(tx,[removed.storage_key],'orphan');
    return removed;
  });
  if (!row) return c.json({ error: 'Attachment not found' }, 404);
  try {
    await drainObjectDeletions([row.storage_key]);
  } catch (err) {
    // The row is gone and the key is parked; the cron finishes the job.
    console.warn('[attachments] delete cleanup deferred:', safeError(err));
  }
  return c.json({ ok: true });
});

// Past replies to similar questions, from resolved and closed tickets of the
// same brand and market. A keyword search: no AI call and no credit, so it
// keeps working when AI credit runs out. Customer details are placeholders.
tickets.get('/:id/previous-replies', async (c) => {
  const ticketId = c.req.param('id'), workspaceId = c.get('workspaceId');
  if (!z.string().uuid().safeParse(ticketId).success) return c.json({ error: 'Ticket not found' }, 404);
  const limited = await enforceRateLimit(c, { name: 'previous-replies', by: `${workspaceId}:${c.get('userId')}`, max: 30, windowSeconds: 60, failClosed: true });
  if (limited) return limited;
  const found = await meaningfulReplies(workspaceId, ticketId);
  if (!found) return c.json({ error: 'Ticket not found' }, 404);
  c.header('Cache-Control', 'no-store');
  // Not the same as "no matches": the search ran against details that have since changed.
  if (found.changed) return c.json({ error: 'This ticket changed while searching. Try again.' }, 409);
  return c.json({ examples: found.examples.map(({ id, title, question, reply, truncated }) => ({ id, title, question, reply, truncated })) });
});

tickets.get('/:id/messages/:noteId/history', async (c) => {
  const denied = await requirePermission(c, 'data.edit_history');
  if (denied) return denied;
  const parentId = c.req.param('id'), noteId = c.req.param('noteId'), workspaceId = c.get('workspaceId');
  if (!z.string().uuid().safeParse(parentId).success || !z.string().uuid().safeParse(noteId).success) {
    return c.json({ error: 'Note not found' }, 404);
  }
  const sql = getDb();
  const [note] = await sql`select n.id from ticket_messages n join tickets p on p.id = n.ticket_id
    where n.id = ${noteId} and n.ticket_id = ${parentId} and n.workspace_id = ${workspaceId}
      and p.workspace_id = ${workspaceId} and p.deleted_at is null and n.deleted_at is null
      and n.role = 'note'`;
  if (!note) return c.json({ error: 'Note not found' }, 404);
  const revisions = await sql`select id, editor_user_id, editor_label, before_text, after_text, before_html, created_at
    from note_revisions where workspace_id = ${workspaceId} and ticket_message_id = ${noteId}
    order by created_at desc, id desc`;
  return c.json({ revisions });
});

// Admin edits preserve authorship and files; the edit and audit commit together.
tickets.patch('/:id/messages/:noteId', async (c) => {
  const denied = await requireWorkspaceAdmin(c);
  if (denied) return denied;
  const parentId = c.req.param('id'), noteId = c.req.param('noteId');
  if (!z.string().uuid().safeParse(parentId).success || !z.string().uuid().safeParse(noteId).success) {
    return c.json({ error: 'Note not found' }, 404);
  }
  const parsed = z.object({ text: z.string().trim().min(1).max(100000), original_text: z.string() })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  const workspaceId = c.get('workspaceId');
  const result = await getDb().begin(async (sql) => {
    // Match erasure's customer -> ticket lock order so an edit cannot restore erased content.
    const [owner] = await sql`select cu.erased_at from customers cu join tickets t on t.customer_id = cu.id
      where t.id = ${parentId} and t.workspace_id = ${workspaceId} and cu.workspace_id = ${workspaceId}
      for update of cu`;
    if (owner?.erased_at) return { status: 404 as const, body: { error: 'Note not found' } };
    const [parent] = await sql`select id from tickets
      where id = ${parentId} and workspace_id = ${workspaceId} and deleted_at is null
      and merged_into_id is null for update`;
    if (!parent) return { status: 404 as const, body: { error: 'Note not found' } };
    const [note] = await sql`select * from ticket_messages
      where id = ${noteId} and ticket_id = ${parentId} and workspace_id = ${workspaceId}
        and deleted_at is null and role = 'note' for update`;
    if (!note) return { status: 404 as const, body: { error: 'Note not found' } };
    if (note.body !== parsed.data.original_text) {
      return { status: 409 as const, body: { error: 'This note changed. Copy your edits, then reload the page to see the latest note.' } };
    }
    const [updated] = await sql`update ticket_messages set body = ${parsed.data.text}, body_html = null
      where id = ${noteId} and ticket_id = ${parentId} and workspace_id = ${workspaceId}
      returning id, body, author_user_id, created_at`;
    await sql`update tickets set updated_at = now() where id = ${parentId} and workspace_id = ${workspaceId}`;
    await recordNoteRevision(sql, { authorId: note.author_user_id, workspaceId, actorId: c.get('userId'), parentId, noteId,
      kind: 'ticket', before: note.body, after: parsed.data.text, beforeHtml: note.body_html });
    return { status: 200 as const, body: { note: updated } };
  });
  return c.json(result.body, result.status);
});

// ─── POST /:id/messages — agent reply or internal note ───────────────────
const PostMessage = z.object({
  after_send: ReplyStatus.optional(),
  reply_language: z.enum(SUPPORTED_LANGUAGES).optional(),
  subject_translation: z.object({
    original: z.string().min(1).max(500),
    text: z.string().trim().min(1).max(500).regex(/^[^\r\n]+$/),
  }).strict().optional(),
  draft_version: z.number().int().min(0).max(2147483646).optional(),
  role:     z.enum(['agent', 'note']),
  email_recipients: EmailRecipients.optional(),
  // Plain-text body. Optional only when body_html is supplied (the text part
  // is then derived from it for plain-text mail clients and search).
  body:     z.string().min(1).max(100_000).optional(),
  // Rich-text body from the composer. Sanitised server-side before storage —
  // never trusted as-is.
  body_html: z.string().max(2_000_000).optional(),
  // Ids from POST /:id/attachments, still unclaimed.
  attachment_ids: z.array(z.string().uuid()).max(20).optional(),
  mentions: z.array(z.string().uuid()).optional(),
  internal_review: ReplyReview.optional(),
  reply_suggestion_id: z.string().uuid().optional(),
}).refine((v) => (v.body && v.body.trim()) || (v.body_html && v.body_html.trim()), {
  message: 'Either body or body_html is required',
});

tickets.post('/:id/messages', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const userId = c.get('userId');
  const ticketId = c.req.param('id');

  const reqBody = await c.req.json().catch(() => null);
  const parsed = PostMessage.safeParse(reqBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  const input = parsed.data;
  if (input.subject_translation && (input.role !== 'agent' || !input.reply_language)) {
    return c.json({ error: 'A translated subject requires an email reply and reply language.' }, 400);
  }
  if (input.after_send && input.role !== 'agent') return c.json({ error: 'Only email replies can have an after-send action.' }, 400);
  if (input.role === 'agent' && /\{[a-z][a-z0-9_]*\}/i.test(`${input.body || ''}\n${input.body_html || ''}\n${input.body_html ? htmlToText(input.body_html) : ''}`)) {
    return c.json({ error: 'Fill in the template placeholders before sending.' }, 400);
  }

  const [ticket] = await sql`
    select id from tickets
    where id = ${ticketId} and workspace_id = ${workspaceId} and deleted_at is null
  `;
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404);

  if (input.email_recipients && input.role !== 'agent') {
    return c.json({ error: 'Internal notes cannot have email recipients.' }, 400);
  }
  if (input.role === 'agent') {
    const recipients = await ticketReplyRecipients(workspaceId, ticketId, input.email_recipients);
    if (!recipients.can_send) return c.json({ error: 'No email was sent because this ticket has no usable To address. Your draft has been kept. Check the customer email and workspace email settings.' }, 422);
  }

  // Resolve author display name from public.users so the row carries the
  // canonical name without trusting the client.
  const [user] = await sql`select name, email from users where id = ${userId}`;
  const authorLabel = user?.name || user?.email || 'Agent';

  // ── Rich body: sanitise, pull pasted images out into real attachments ──
  // An agent's HTML is untrusted too (they can be phished, and their markup is
  // shown to colleagues), so it goes through the same sanitiser as inbound mail.
  // Pasted data: images become cid:<uuid> references backed by stored files —
  // a screenshot must never be inlined into a database column or an email body.
  let bodyHtml: string | null = null;
  let inlineIds: string[] = [];
  if (input.body_html) {
    const sanitised = sanitizeEmailHtml(input.body_html, { allowDataImages: true });
    const extracted = extractDataImages(sanitised.html);
    bodyHtml = extracted.html || null;
    if (extracted.images.length) {
      if (!isAttachmentsStorageConfigured()) {
        return c.json({ error: 'Attachment storage is not configured on this server' }, 503);
      }
      // Bounded: a paste-happy editor (or a crafted request) must not turn one
      // reply into an unbounded upload loop held open by the agent's request.
      if (extracted.images.length > MAX_INLINE_IMAGES) {
        return c.json({ error: `Too many embedded images (max ${MAX_INLINE_IMAGES}); attach the rest as files instead` }, 400);
      }
      let html = bodyHtml ?? '';
      for (const img of extracted.images) {
        try {
          const stored = await storeUpload(sql, {
            workspaceId, ticketId, uploadedByUserId: userId,
            filename: `image-${img.id.slice(0, 8)}.${img.mime.split('/')[1]}`,
            declaredMime: img.mime, bytes: img.bytes, maxBytes: MAX_UPLOAD_FILE_BYTES, isInline: true,
          }, {});
          if (!stored.ok) return c.json({ error: `Cannot embed a pasted image: ${stored.reason}` }, 400);
          // storeUpload mints its own id; point the HTML at that one.
          html = html.replace(`cid:${img.id}`, `cid:${stored.row.id}`);
          inlineIds.push(stored.row.id);
        } catch (err) {
          console.error('[attachments] inline image upload failed:', safeError(err));
          return c.json({ error: 'Could not store a pasted image' }, 500);
        }
      }
      bodyHtml = html || null;
    }
  }
  // The text part: what the agent typed, or a readable rendering of their HTML
  // for plain-text mail clients, search and the AI context.
  const bodyText = (input.body?.trim() || (bodyHtml ? htmlToText(bodyHtml) : '')) || '(empty message)';

  // Prepare all customer-facing wording before consuming the draft or saving a message.
  let composed: ComposedEmail | undefined;
  let originalSubject: string | undefined;
  if (input.role === 'agent' && input.reply_language) {
    const [outbound] = await sql`select subject from tickets t where t.id=${ticketId} and t.workspace_id=${workspaceId}
      and not exists (select 1 from ticket_messages m where m.ticket_id=t.id and m.workspace_id=${workspaceId}
        and m.role in ('customer','agent','ai'))`;
    originalSubject = outbound?.subject;
    if (input.subject_translation && input.subject_translation.original !== originalSubject) {
      return c.json({ error: 'The subject or conversation changed. Review it before sending.' }, 409);
    }
    try {
      composed = await composeEmail({ workspaceId, authorUserId: userId, bodyText, bodyHtml,
        subject: input.subject_translation ? undefined : originalSubject,
        translate: emailTranslator(workspaceId, userId, input.reply_language) });
      if (input.subject_translation) composed.subject = input.subject_translation.text;
    } catch (error) {
      console.warn('[agent-reply] email translation failed:', safeError(error));
      return c.json({ error: 'Respovia could not safely translate the email subject, header, signature or footer. Your draft has been kept. Check the translation service and saved email wording, then try again.' }, 502);
    }
  }

  // Deduped: a client that sends the same id twice means one file, and the
  // claim asserts rows-updated === ids-requested — without this it would fail
  // with a misleading "1 attachment is unknown or already sent".
  const claimIds = [...new Set([...(input.attachment_ids ?? []), ...inlineIds])];
  // Postmark rejects a message over 10 MB including base64 overhead; refuse
  // before the row exists so the agent can drop a file and retry.
  if (claimIds.length) {
    const [{ total }] = await sql<{ total: number }[]>`
      select coalesce(sum(size_bytes), 0)::bigint as total from ticket_attachments
      where workspace_id = ${workspaceId} and ticket_id = ${ticketId} and id in ${sql(claimIds)} and message_id is null
    `;
    if (Number(total) > MAX_REPLY_ATTACHMENT_BYTES) {
      return c.json({ error: `Attachments are too large to email (max ${Math.floor(MAX_REPLY_ATTACHMENT_BYTES / (1024 * 1024))} MB in total)` }, 400);
    }
  }

  // The message and the binding of its files are one unit: a bad attachment id
  // must not leave a reply quoting files it does not have.
  let message, draftVersion: number | undefined;
  try {
    message = await sql.begin(async (tx) => {
      const afterSend = input.after_send ? await prepareReplyStatus(tx, workspaceId, ticketId, userId, input.after_send) : undefined;
      if (composed?.subject && originalSubject !== undefined) {
        const [updated] = await tx`update tickets set subject=${composed.subject}, updated_at=now()
          where id=${ticketId} and workspace_id=${workspaceId} and deleted_at is null and subject=${originalSubject}
            and not exists (select 1 from ticket_messages where ticket_id=${ticketId} and workspace_id=${workspaceId}
              and role in ('customer','agent','ai')) returning id`;
        if (!updated) throw new DraftConflict('The ticket changed. Review it before sending.');
      }
      if (input.draft_version !== undefined) {
        const [active] = await tx`select id from tickets where id=${ticketId} and workspace_id=${workspaceId}
          and deleted_at is null for update`;
        if (!active) throw new DraftConflict('This ticket is no longer available.');
        draftVersion = await consumeDraft(tx, workspaceId, userId, ticketId, input.role === 'note' ? 'note' : 'reply', input.draft_version, input.attachment_ids || []);
      }
      const [row] = await tx<{ id: string; body_html: string | null; [key: string]: unknown }[]>`
        insert into ticket_messages (workspace_id, ticket_id, role, author_user_id, author_label, body, body_html, mentions, email_metadata)
        values (${workspaceId}, ${ticketId}, ${input.role}, ${userId}, ${authorLabel}, ${bodyText}, ${bodyHtml}, ${input.mentions || []}, ${input.role === 'agent' ? tx.json({ status: 'saved', from: '', to: [], cc: [], ...(afterSend ? { after_send: afterSend } : {}) }) : null})
        returning id, role, author_user_id, author_label, body, body_html, mentions, created_at
      `;
      await claimAttachments(tx, { workspaceId, ticketId, messageId: row.id, ids: claimIds, userId });
      if (input.internal_review) {
        await tx`insert into reply_internal_reviews(message_id, workspace_id, review)
          values (${row.id}, ${workspaceId}, ${tx.json(input.internal_review)})`;
      }
      return { ...row, internal_review: input.internal_review || null };
    });
  } catch (err) {
    if (err instanceof DraftConflict) return c.json({ error: err.message }, 409);
    if (err instanceof AttachmentClaimError) return c.json({ error: err.message }, 400);
    throw err;
  }

  if (input.role === 'agent' && input.reply_suggestion_id) {
    // Optional analytics must never fail or resend an already-saved message.
    await recordReplyUse(workspaceId, userId, ticketId, input.reply_suggestion_id, message.id)
      .catch(() => console.warn('[reply-feedback] Use tracking unavailable'));
  }

  // Fire-and-forget email notifications when a note @mentions other
  // agents. Service-role for the user lookup (cross-workspace
  // peer-read works under RLS too, but admin is cleaner for the
  // background path). Failures stay out of the response.
  if (input.role === 'note' && input.mentions && input.mentions.length > 0) {
    notifyMentionedAgents({
      workspaceId,
      ticketId,
      authorUserId: userId,
      authorLabel,
      mentions:     input.mentions,
      body:         bodyText,
    }).catch((err) => console.warn('[mention-notify] failed:', safeError(err)));
  }

  // Public agent replies are emailed to the customer (internal notes are not).
  // Sent inline so the response carries the delivery outcome for the composer
  // to surface; the message row above persists regardless of the email result.
  // Any unexpected error degrades to a generic 'send_failed' — never a 500 —
  // so a saved reply is never lost to a mail hiccup.
  let delivery: AgentReplyDelivery | undefined;
  if (input.role === 'agent') {
    // The agent is handling this ticket again — clear the offline-push throttle
    // so the next customer reply re-notifies. Awaited (serverless-safe) and
    // swallowed so it never blocks the reply.
    try { await sql`update tickets set last_reply_notified_at = null where id = ${ticketId} and workspace_id = ${workspaceId}`; }
    catch (err) { console.warn('[push] clear notify throttle failed:', safeError(err)); }
    try {
      delivery = await sendAgentReplyEmail({
        workspaceId, ticketId, messageId: message.id, authorUserId: userId,
        body: bodyText, bodyHtml, composed, recipients: input.email_recipients,
      });
    } catch (err) {
      console.error('[agent-reply] send threw:', safeError(err));
      delivery = { emailed: false, reason: 'send_failed' };
    }
  }

  // A status failure must never turn an already-sent reply into a failed-send response.
  try { await completeReplyStatus(workspaceId, message.id); }
  catch (err) { console.warn('[reply-status] completion pending:', safeError(err)); }
  const [emailRow] = await sql`select email_metadata from ticket_messages where id=${message.id} and workspace_id=${workspaceId}`;
  Object.assign(message, { email_metadata: emailRow?.email_metadata || (input.role === 'agent' ? { status: 'saved', from: '', to: [], cc: [] } : null) });

  // Return the message in the same shape GET /:id uses (cid: tokens swapped for
  // presigned URLs, attachments listed) so the composer can push it straight
  // into the thread.
  const decorated = claimIds.length
    ? decorateMessages([message as { id: string; body_html?: string | null }], await loadAttachmentsForTicket(workspaceId, ticketId))[0]
    : { ...message, attachments: [] };
  return c.json({ message: decorated, delivery, activity: await sentReplyActivity(sql, workspaceId, ticketId), draft_version: draftVersion, subject: composed?.subject }, 201);
});

// Retry delivery of a saved reply without inserting another thread message.
tickets.post('/:id/messages/:messageId/retry', async (c) => {
  const parsed = z.object({ id: z.string().uuid(), messageId: z.string().uuid() }).safeParse(c.req.param());
  if (!parsed.success) return c.json({ error: 'Choose a valid message.' }, 400);
  const { id, messageId } = parsed.data, workspaceId = c.get('workspaceId'), sql = getDb();
  const limited = await enforceRateLimit(c, { name: 'reply-retry', by: `${workspaceId}:${c.get('userId')}`, max: 10, windowSeconds: 60, failClosed: true });
  if (limited) return limited;
  const [message] = await sql`select m.* from ticket_messages m join tickets t on t.id=m.ticket_id and t.workspace_id=m.workspace_id
    where m.workspace_id=${workspaceId} and m.ticket_id=${id} and m.id=${messageId}
      and m.deleted_at is null and t.deleted_at is null and t.merged_into_id is null
      and m.role='agent' and m.body<>'[erased]' and cardinality(m.forwarded_from_ticket_ids)=0 and m.merged_from_id is null`;
  if (!message) return c.json({ error: 'Message not found.' }, 404);
  if (message.external_message_id || message.email_metadata?.status === 'sent') return c.json({ error: 'This email has already been sent.' }, 409);
  if (message.email_metadata?.delivery_state !== 'failed') return c.json({ error: 'Delivery is unconfirmed or still in progress. Check delivery before trying again.' }, 409);
  const delivery = await sendAgentReplyEmail({ workspaceId, ticketId: id, messageId,
    authorUserId: message.author_user_id, body: message.body, bodyHtml: message.body_html });
  try { await completeReplyStatus(workspaceId, messageId); }
  catch (err) { console.warn('[reply-status] completion pending:', safeError(err)); }
  const [updated] = await sql`select email_metadata from ticket_messages where workspace_id=${workspaceId} and id=${messageId} and deleted_at is null`;
  return c.json({ delivery, email_metadata: updated?.email_metadata || null, activity: await sentReplyActivity(sql, workspaceId, id) });
});

// ─── POST /:id/sentiment/backfill — score unscored customer messages ─────
//
// For tickets created before sentiment scoring shipped (or whose
// scoring was skipped due to a previous budget exhaustion / API
// outage). Scores every customer message on this ticket whose
// sentiment is currently null, sequentially. Sequential rather than
// parallel because:
//   - rate-limit headroom is small for non-Sonnet/Haiku free tiers
//   - budget exhaustion mid-batch should stop the rest cleanly, not
//     burn through every message before the gate trips
//
// Sentiment-scoring stays on service-role because the lib already
// expects the privileged client (it inserts into ai_usage_log and
// updates tickets.priority_key on anger).
tickets.post('/:id/sentiment/backfill', async (c) => {
  const sql      = getDb();
  const workspaceId = c.get('workspaceId');
  const ticketId    = c.req.param('id');

  // Confirm the ticket exists in this workspace before doing any AI
  // work — also surfaces a clean 404 instead of "0 scored" if the
  // caller fat-fingers the id.
  const [ticket] = await sql`
    select id from tickets
    where id = ${ticketId} and workspace_id = ${workspaceId} and deleted_at is null
  `;
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404);

  const unscored = await sql<{ id: string; body: string | null }[]>`
    select id, body from ticket_messages
    where ticket_id = ${ticketId} and workspace_id = ${workspaceId}
      and role = 'customer' and sentiment is null and deleted_at is null
    order by created_at asc
  `;
  if (unscored.length === 0) {
    return c.json({ scored: 0, sentiments: {} });
  }

  // Sequential scoring with early exit on null result (likely budget
  // exhaustion). We don't bubble the BudgetExceededError because the
  // lib catches it internally and returns null — but the null does
  // mean further calls would also fail, so stop.
  const sentiments: Record<string, string> = {};
  let scored = 0;
  for (const m of unscored) {
    const result = await scoreMessageSentiment({
      workspaceId, ticketId, messageId: m.id, body: m.body || '',
    });
    if (!result) break;
    sentiments[m.id] = result;
    scored++;
  }

  return c.json({ scored, total: unscored.length, sentiments });
});

// ─── POST /:id/tags — add a manual tag ───────────────────────────────────
//
// Tag is normalised the same way the SPA used to (lowercase, hyphenated,
// alphanumeric-only) so a value that round-trips through the API matches
// what `data.js` set. Tags must already exist in the admin-managed library.
const PostTag = z.object({
  tag: z.string().min(1).max(64),
});

function normaliseTag(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '');
}

tickets.post('/:id/tags', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const ticketId = c.req.param('id');

  const reqBody = await c.req.json().catch(() => null);
  const parsed = PostTag.safeParse(reqBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  const tag = normaliseTag(parsed.data.tag);
  if (!tag) return c.json({ error: 'Tag is empty after normalisation' }, 400);

  const result = await sql.begin(async sql => {
    const [ticket] = await sql`select id from tickets where id = ${ticketId}
      and workspace_id = ${workspaceId} and deleted_at is null for update`;
    if (!ticket) return null;
    const [available] = await sql`select tag from tag_library where workspace_id=${workspaceId} and tag=${tag} for share`;
    if (!available) throw new HTTPException(400, { message: 'Choose an existing tag. Admins can create tags in Settings.' });
    const [added] = await sql`insert into ticket_tags (workspace_id, ticket_id, tag)
      values (${workspaceId}, ${ticketId}, ${tag}) on conflict (ticket_id, tag) do nothing returning tag`;
    await sql`update ticket_ai_tags set accepted=true where workspace_id=${workspaceId} and ticket_id=${ticketId} and tag=${tag}`;
    return added ? await recordTicketActivity(sql, { workspaceId, ticketId, actorId: c.get('userId'),
      kind: 'tag', before: null, after: tag }) : [];
  });
  if (result === null) return c.json({ error: 'Ticket not found' }, 404);

  return c.json({ tag, activity: result }, 201);
});

// ─── DELETE /:id/tags/:tag — remove a manual tag ─────────────────────────
//
// Tags are unique by (ticket_id, tag), so we route by URL. Returns 204
// on success whether or not the tag was actually present (idempotent).
tickets.delete('/:id/tags/:tag', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const ticketId = c.req.param('id');
  const tag = normaliseTag(c.req.param('tag'));

  const found = await sql.begin(async sql => {
    const [ticket] = await sql`select id from tickets where id = ${ticketId}
      and workspace_id = ${workspaceId} and deleted_at is null for update`;
    if (!ticket) return false;
    const [removed] = await sql`delete from ticket_tags where ticket_id = ${ticketId}
      and workspace_id = ${workspaceId} and tag = ${tag} returning tag`;
    if (removed) await recordTicketActivity(sql, { workspaceId, ticketId, actorId: c.get('userId'),
      kind: 'tag', before: tag, after: null });
    return true;
  });
  if (!found) return c.json({ error: 'Ticket not found' }, 404);

  return new Response(null, { status: 204 });
});

// ─── PATCH /:id/ai_tags/:tag — accept an AI-suggested tag ────────────────
//
// The UI only ever flips accepted=true (there's no "un-accept" button).
// On accept, also writes a ticket_tags row so the accepted suggestion
// becomes a real manual tag — single source of truth for "what tags does
// this ticket have" stays the manual tags array. Only library tags can be accepted.
const PatchAITag = z.object({
  accepted: z.literal(true),
});

tickets.patch('/:id/ai_tags/:tag', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const ticketId = c.req.param('id');
  const tag = c.req.param('tag');

  const reqBody = await c.req.json().catch(() => null);
  const parsed = PatchAITag.safeParse(reqBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }

  const activity = await sql.begin(async sql => {
    const [ticket] = await sql`select id from tickets where id = ${ticketId}
      and workspace_id = ${workspaceId} and deleted_at is null for update`;
    if (!ticket) return null;
    const [available] = await sql`select tag from tag_library where workspace_id=${workspaceId} and tag=${tag} for share`;
    if (!available) throw new HTTPException(400, { message: 'Choose an existing tag. Admins can create tags in Settings.' });
    const [accepted] = await sql`update ticket_ai_tags set accepted = true
      where ticket_id = ${ticketId} and workspace_id = ${workspaceId} and tag = ${tag} returning tag`;
    if (!accepted) return null;
    const [added] = await sql`insert into ticket_tags (workspace_id, ticket_id, tag)
      values (${workspaceId}, ${ticketId}, ${tag}) on conflict (ticket_id, tag) do nothing returning tag`;
    return added ? await recordTicketActivity(sql, { workspaceId, ticketId, actorId: c.get('userId'),
      kind: 'tag', before: null, after: tag }) : [];
  });
  if (activity === null) return c.json({ error: 'AI tag not found' }, 404);

  return c.json({ tag, accepted: true, activity });
});

// ─── POST /:id/snooze — set snoozed_until + reason ───────────────────────
//
// Server stamps snoozed_at, snoozed_by_user_id, and clears any prior
// snooze_woken_at so re-snoozing a previously-woken ticket reads as fresh.
// `until` must be a future ISO timestamp.
const PostSnooze = z.object({
  until:  z.string().datetime({ offset: true }),
  reason: z.string().nullable().optional(),
});

tickets.post('/:id/snooze', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const userId = c.get('userId');
  const ticketId = c.req.param('id');

  const reqBody = await c.req.json().catch(() => null);
  const parsed = PostSnooze.safeParse(reqBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  const { until, reason } = parsed.data;
  if (new Date(until).getTime() <= Date.now()) {
    return c.json({ error: 'Snooze time must be in the future' }, 400);
  }

  const result = await sql.begin(async sql => {
    const [existing] = await sql`
      select id, snoozed_until, snooze_reason from tickets
      where id = ${ticketId} and workspace_id = ${workspaceId} and deleted_at is null for update
    `;
    if (!existing)  return c.json({ error: 'Ticket not found' }, 404);

    const before = snoozeState(existing), after = snoozeState({ snoozed_until: until, snooze_reason: reason });
    if (before === after) {
      const [ticket] = await sql`select id, snoozed_until, snoozed_at, snoozed_by_user_id, snooze_reason, snooze_woken_at, updated_at
        from tickets where id = ${ticketId} and workspace_id = ${workspaceId}`;
      return { ticket, activity: [] };
    }

    const [updated] = await sql`
      update tickets set
        snoozed_until      = ${until},
        snoozed_at         = now(),
        snoozed_by_user_id = ${userId},
        snooze_reason      = ${reason || null},
        snooze_woken_at    = null
      where id = ${ticketId} and workspace_id = ${workspaceId}
      returning id, snoozed_until, snoozed_at, snoozed_by_user_id, snooze_reason, snooze_woken_at, updated_at
    `;

    const activity = await recordTicketActivity(sql, { workspaceId, ticketId, actorId: userId, kind: 'snooze', before, after });
    return { ticket: updated, activity };
  });
  return result instanceof Response ? result : c.json(result);
});

// ─── DELETE /:id/snooze — clear snooze (manual or auto wakeup) ───────────
//
// The server verifies expiry under the row lock; a stale browser wakeup
// must not clear a snooze that another agent has extended.
tickets.delete('/:id/snooze', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const ticketId = c.req.param('id');
  const viaWakeup = c.req.query('via_wakeup') === 'true';

  const result = await sql.begin(tx => clearTicketSnooze(tx, {
    workspaceId, ticketId, automatic: viaWakeup, actorId: c.get('userId'),
  }));
  return result ? c.json(result) : c.json({ error: 'Ticket not found' }, 404);
});

// ─── POST /:id/merge — merge this ticket into another as a duplicate ─────
//
// :id is the SOURCE (the duplicate); body's into_id is the PRIMARY (the
// one that keeps the customer-facing thread). Server:
//   1. Validates both tickets exist in workspace; primary isn't itself merged.
//   2. Stamps merged_into_id, merged_at, status_before_merge on source.
//   3. Copies source's messages to primary with merged_from_id=source so
//      the primary's thread shows the merged history. Existing primary
//      messages aren't touched.
//   4. Inserts a "── Merged from TK-XXX ──" system marker on primary.
//   5. Resolves the source ticket (status_key='resolved') if it wasn't
//      already, so it leaves the open queue.
const PostMerge = z.object({
  into_id: z.string().uuid(),
});

tickets.post('/:id/merge', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const sourceId = c.req.param('id');

  const reqBody = await c.req.json().catch(() => null);
  const parsed = PostMerge.safeParse(reqBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  const primaryId = parsed.data.into_id;
  if (primaryId === sourceId) {
    return c.json({ error: 'Cannot merge a ticket into itself' }, 400);
  }

  const result = await sql.begin(async sql => {
    // Lock both rows in a stable order, including reverse simultaneous merges.
    const rows = await sql<{ id: string; display_id: string; subject: string; status_key: string; status_option_key: string; merged_into_id: string | null }[]>`
      select id, display_id, subject, status_key, status_option_key, merged_into_id
      from tickets
      where id = any(${[sourceId, primaryId]}) and workspace_id = ${workspaceId} and deleted_at is null
      order by id for update
    `;
    const source = rows.find((r) => r.id === sourceId);
    const primary = rows.find((r) => r.id === primaryId);
    if (!source)  return c.json({ error: 'Source ticket not found' }, 404);
    if (!primary) return c.json({ error: 'Primary ticket not found' }, 404);
    if (source.merged_into_id) {
      return c.json({ error: 'Source is already merged' }, 409);
    }
    if (primary.merged_into_id) {
      return c.json({ error: 'Primary is itself a duplicate — pick the chain primary instead' }, 409);
    }

    // 1. Update source row.
    const wasResolved = source.status_key === 'resolved';
    const [mergedStatus] = await sql`
      update tickets set
        merged_into_id      = ${primaryId},
        merged_at           = now(),
        status_before_merge = ${wasResolved ? null : source.status_key},
        status_key          = 'resolved',
        resolved_at         = coalesce(resolved_at, now())
      where id = ${sourceId} and workspace_id = ${workspaceId} returning status_key, status_option_key, status_survey_enabled
    `;

    // 2. Copy source messages onto primary, tagged with merged_from_id.
    const srcMsgs = await sql<{ id: string; role: string; author_user_id: string | null; author_label: string | null; body: string | null; mentions: string[] | null; email_metadata: any; forwarded_from_ticket_ids: string[] }[]>`
      select id, role, author_user_id, author_label, body, mentions, email_metadata, forwarded_from_ticket_ids
      from ticket_messages
      where ticket_id = ${sourceId} and workspace_id = ${workspaceId} and deleted_at is null
      order by created_at asc
    `;

    // Merge marker first so it shows up at the top of the merged block.
    await sql`
      insert into ticket_messages (workspace_id, ticket_id, role, author_label, body, mentions, merged_from_id)
      values (${workspaceId}, ${primaryId}, 'system', 'System',
              ${`── Merged from ${source.display_id}: "${source.subject}" ──`}, ${[]}, ${sourceId})
    `;
    for (const m of srcMsgs) {
      const [copy] = await sql`
        insert into ticket_messages (workspace_id, ticket_id, role, author_user_id, author_label, body, mentions, merged_from_id, email_metadata, forwarded_from_ticket_ids)
        values (${workspaceId}, ${primaryId}, ${m.role}, ${m.author_user_id}, ${m.author_label},
                ${m.body}, ${m.mentions || []}, ${sourceId}, ${m.email_metadata ? sql.json(m.email_metadata) : null}, ${m.forwarded_from_ticket_ids})
        returning id
      `;
      await sql`insert into reply_internal_reviews(message_id, workspace_id, review, saved_at)
        select ${copy.id}, workspace_id, review, saved_at from reply_internal_reviews
        where message_id=${m.id} and workspace_id=${workspaceId}`;
    }

    const activity = await recordTicketActivity(sql, { workspaceId, ticketId: sourceId, actorId: c.get('userId'),
      kind: 'status', before: source.status_option_key, after: mergedStatus.status_option_key, source: 'merge', context: { primary_id: primaryId } });
    return {
      activity,
      source: { id: sourceId, ...mergedStatus, merged_into_display_id: primary.display_id },
      primary: { id: primaryId, display_id: primary.display_id },
    };
  });
  if (result instanceof Response) return result;
  // After commit, and only for a merge that happened (a repeat request is
  // refused above). The payload describes the source ticket; the primary is
  // referenced by id only, never with its customer's details.
  try { await dispatchTicketEvent({ workspaceId, event: 'ticket.merged', ticketId: sourceId, extra: { merged_into: result.primary } }); }
  catch (err) { console.warn('[outgoing-webhooks] merged failed:', safeError(err)); }
  return c.json(result);
});

// ─── POST /:id/unmerge — undo a merge ────────────────────────────────────
//
// :id is the SOURCE (currently merged). Server:
//   1. Strips messages from the primary where merged_from_id = source.
//   2. Restores status_key from status_before_merge (default 'open' if
//      somehow missing — shouldn't happen for clean merges).
//   3. Clears merged_into_id, merged_at, status_before_merge.
tickets.post('/:id/unmerge', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const sourceId = c.req.param('id');

  return sql.begin(async sql => {
    // Discover the pair first, then lock in the same order as merge and re-read.
    const [candidate] = await sql`select merged_into_id from tickets
      where id = ${sourceId} and workspace_id = ${workspaceId} and deleted_at is null`;
    if (!candidate) return c.json({ error: 'Source ticket not found' }, 404);
    await sql`select id from tickets where workspace_id = ${workspaceId}
      and id = any(${[sourceId, candidate.merged_into_id].filter(Boolean)}) order by id for update`;
    const [source] = await sql<{ id: string; status_key: string; status_option_key: string; merged_into_id: string | null; status_before_merge: string | null }[]>`
      select id, status_key, status_option_key, merged_into_id, status_before_merge
      from tickets
      where id = ${sourceId} and workspace_id = ${workspaceId} and deleted_at is null
    `;
    if (!source) return c.json({ error: 'Source ticket not found' }, 404);
    if (!source.merged_into_id) {
      return c.json({ error: 'Ticket is not merged' }, 409);
    }
    if (source.merged_into_id !== candidate.merged_into_id) return c.json({ error: 'The merge changed. Refresh and try again.' }, 409);

    // 1. Strip merged messages from the primary.
    await sql`
      delete from ticket_messages
      where workspace_id = ${workspaceId} and ticket_id = ${source.merged_into_id} and merged_from_id = ${sourceId}
    `;

    // The status trigger restores the original choice and survey snapshot;
    // legacy merges without a saved choice fall back to their canonical status.
    const restoredStatus = source.status_before_merge || 'open';
    const [restored] = await sql`
      update tickets set
        merged_into_id      = null,
        merged_at           = null,
        status_before_merge = null,
        status_key          = ${restoredStatus},
        resolved_at         = null
      where id = ${sourceId} and workspace_id = ${workspaceId} returning status_key, status_option_key, status_survey_enabled
    `;

    const activity = await recordTicketActivity(sql, { workspaceId, ticketId: sourceId, actorId: c.get('userId'),
      kind: 'status', before: source.status_option_key, after: restored.status_option_key, source: 'unmerge', context: { primary_id: source.merged_into_id } });
    return c.json({
      activity,
      source: { id: sourceId, ...restored },
      primary: { id: source.merged_into_id },
    });
  });
});

// ─── DELETE /:id — soft-delete a ticket ──────────────────────────────────
//
// Permission: the caller's role carries can_delete (or is admin / platform
// admin) — OR the ticket is BLANK, which any member may bin. Blank = no
// non-deleted message with a real role ('customer','agent','ai','note');
// 'system' rows are merge/audit bookkeeping and don't count. A ticket
// started in error therefore stays deletable by whoever opened it (unsent
// compose drafts live in localStorage and never reach the server, so they
// can't make a ticket non-blank).
//
// SOFT delete, same reasoning as channels.ts: a hard delete would cascade
// ticket_messages and destroy the correspondence trail. Every list/sync/
// detail query already filters deleted_at, /tickets/sync ships {id,
// updated_at, deleted_at} tombstones (this UPDATE fires set_updated_at, so
// the tombstone crosses the sync cursor), and the router-level non-GET hook
// publishes ticket.changed — other tabs drop the row within one poll.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

tickets.delete('/:id', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const ticketId = c.req.param('id');
  // A non-uuid here (e.g. the display id "T-1024" pasted into a curl) must
  // 404 like any other miss — unguarded it would raise Postgres 22P02 and
  // surface as a 500 + ops alert.
  if (!UUID_RE.test(ticketId)) return c.json({ error: 'Ticket not found' }, 404);

  const [t] = await sql<{ id: string; display_id: string; subject: string; customer_id: string }[]>`
    select id, display_id, subject, customer_id
    from tickets
    where id = ${ticketId} and workspace_id = ${workspaceId} and deleted_at is null
  `;
  if (!t) return c.json({ error: 'Ticket not found' }, 404);

  // Blank is computed even for permitted callers — it rides into the audit
  // metadata so the trail records which rule allowed the delete.
  const [{ blank }] = await sql<{ blank: boolean }[]>`
    select not exists (
      select 1 from ticket_messages
      where workspace_id = ${workspaceId} and ticket_id = ${ticketId}
        and deleted_at is null
        and role in ('customer','agent','ai','note')
    ) as blank
  `;
  if (!blank && !(await hasDeletePermission(c))) {
    return c.json({ error: 'You do not have permission to delete tickets' }, 403);
  }

  // A merge primary with live duplicates can't be deleted: the duplicates'
  // unmerge would strip messages from (and point at) a hidden ticket.
  // Deleting a merged SOURCE is allowed — its messages already live on the
  // primary; it just forfeits its unmerge (the unmerge route filters
  // deleted_at is null).
  const [child] = await sql`
    select 1 from tickets
    where workspace_id = ${workspaceId} and merged_into_id = ${ticketId} and deleted_at is null
    limit 1
  `;
  if (child) {
    return c.json({ error: 'This ticket has merged duplicates — unmerge them first', code: 'has_merged_children' }, 409);
  }

  await sql`
    update tickets set deleted_at = now()
    where id = ${ticketId} and workspace_id = ${workspaceId} and deleted_at is null
  `;

  await writeAudit({
    workspaceId,
    actorUserId: c.get('userId'),
    action: 'ticket.deleted',
    targetType: 'ticket',
    targetId: t.id,
    metadata: { display_id: t.display_id, subject: t.subject, customer_id: t.customer_id, blank },
  });
  return new Response(null, { status: 204 });
});

// ─── POST /:id/time — log a time entry ───────────────────────────────────
//
// minutes must be a positive integer. user_id is stamped from the JWT
// (the agent who clicked "Log time"), not trusted from the client.
const PostTime = z.object({
  minutes:  z.number().int().positive().max(60 * 24),  // max 24h per entry
  note:     z.string().nullable().optional(),
  billable: z.boolean().optional(),
});

tickets.post('/:id/time', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const userId = c.get('userId');
  const ticketId = c.req.param('id');

  const reqBody = await c.req.json().catch(() => null);
  const parsed = PostTime.safeParse(reqBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  const { minutes, note, billable } = parsed.data;

  // Workspace-scope check.
  const [ticket] = await sql`
    select id from tickets
    where id = ${ticketId} and workspace_id = ${workspaceId} and deleted_at is null
  `;
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404);

  const [entry] = await sql<{ id: string; user_id: string; minutes: number; note: string | null; billable: boolean; created_at: string; user_name: string | null }[]>`
    with ins as (
      insert into time_entries (workspace_id, ticket_id, user_id, minutes, note, billable)
      values (${workspaceId}, ${ticketId}, ${userId}, ${minutes}, ${note ?? null}, ${billable ?? true})
      returning id, user_id, minutes, note, billable, created_at
    )
    select ins.*, u.name as user_name
    from ins left join users u on u.id = ins.user_id
  `;

  // Flatten the user join so the client gets a consistent shape with the
  // detail-endpoint time_entries payload.
  return c.json({
    entry: {
      id:         entry.id,
      user_id:    entry.user_id,
      user_name:  entry.user_name || null,
      minutes:    entry.minutes,
      note:       entry.note,
      billable:   entry.billable,
      created_at: entry.created_at,
    },
  }, 201);
});

// ─── DELETE /:id/time/:entryId — remove a time entry ─────────────────────
//
// Only the original logger can delete, with two escape hatches: platform
// admins (already past the auth middleware) and workspace-role admins.
// Mirrors the client-side guard.
tickets.delete('/:id/time/:entryId', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const userId = c.get('userId');
  const ticketId = c.req.param('id');
  const entryId = c.req.param('entryId');

  const [entry] = await sql<{ id: string; user_id: string; workspace_id: string; ticket_id: string }[]>`
    select id, user_id, workspace_id, ticket_id from time_entries where id = ${entryId}
  `;
  if (!entry || entry.workspace_id !== workspaceId || entry.ticket_id !== ticketId) {
    return c.json({ error: 'Time entry not found' }, 404);
  }

  if (entry.user_id !== userId) {
    // Caller didn't log it — allow if they're a platform admin or a
    // workspace-role admin. Both checks in parallel.
    const [paRows, waRows] = await Promise.all([
      sql<{ is_platform_admin: boolean | null }[]>`select is_platform_admin from users where id = ${userId}`,
      sql<{ is_admin: boolean | null }[]>`
        select r.is_admin
        from workspace_members wm join roles r on r.id = wm.role_id
        where wm.user_id = ${userId} and wm.workspace_id = ${workspaceId} and wm.active = true
      `,
    ]);
    const isPlatformAdmin  = Boolean(paRows[0]?.is_platform_admin);
    const isWorkspaceAdmin = Boolean(waRows[0]?.is_admin);
    if (!isPlatformAdmin && !isWorkspaceAdmin) {
      return c.json({ error: 'Only the original logger or an admin can remove this entry' }, 403);
    }
  }

  await sql`delete from time_entries where id = ${entryId}`;

  return new Response(null, { status: 204 });
});

// ─── POST /:id/apply-rules — run assignment rules against this ticket ──
//
// Returns { matched: false } when no rule fires (rule.matchCount stays
// flat, no ticket update). Otherwise { matched: true, rule, ticket }
// reflecting the post-engine state.
tickets.post('/:id/apply-rules', async (c) => {
  const workspaceId = c.get('workspaceId');
  const ticketId = c.req.param('id');

  const result = await applyAssignmentRules({ workspaceId, ticketId, actorId: c.get('userId') });
  if (!result) return c.json({ matched: false });
  if (result.assigned_user_id !== result.previous_assigned_user_id) {
    try { await dispatchTicketEvent({ workspaceId, event: 'ticket.assigned', ticketId,
      extra: { previous_assigned_user_id: result.previous_assigned_user_id } }); }
    catch (err) { console.warn('[outgoing-webhooks] assigned failed:', safeError(err)); }
  }

  return c.json({
    matched:  true,
    rule:     { id: result.rule_id, name: result.rule_name },
    ticket: result.ticket,
    activity: result.activity,
  });
});

const CreateTicket = z.object({
  status_reason: z.string().max(64).nullable().optional(),
  subject: z.string().min(1).max(500),
  customer_id: z.string().uuid(),
  status_key: z.enum(statusCategories).default('open'),
  status_option_key: z.string().max(64).optional(),
  priority_key: z.string().default('normal'),
  // Bounded like every other free-text field — the value is validated
  // against the workspace's categories below, but an unbounded string
  // shouldn't reach the query in the first place.
  category_key: z.string().min(1).max(100).optional(),
  // Explicit assignee (the new-ticket flow's step-1 pick). When present the
  // assignment-rules engine is SKIPPED — an agent's deliberate choice wins.
  assigned_user_id: z.string().uuid().optional(),
  // API-only convenience (external callers): inserts a role='customer'
  // message labelled 'API caller' — NOT emailed. The SPA never uses it; its
  // agent-authored first message goes through POST /:id/messages so it gets
  // real authorship + email delivery.
  initial_message: z.string().min(1).optional(),
});

tickets.post('/', async (c) => {
  const sql = getDb();
  const workspaceId = c.get('workspaceId');
  const userId = c.get('userId');

  const body = await c.req.json().catch(() => null);
  const parsed = CreateTicket.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  }
  const input = parsed.data;

  const statusChoice = await activeTicketStatus(sql, workspaceId, input.status_option_key || input.status_key);
  if (body.status_key && body.status_key !== statusChoice.base_key) return c.json({ error: 'Status category does not match this option.' }, 400);
  if (statusChoice.base_key === 'closed') return c.json({ error: 'Create the ticket before closing it with a reason.' }, 400);

  // Confirm the customer belongs to this workspace — never insert a ticket that
  // references another workspace's customer (advisory #16).
  const [customer] = await sql`
    select 1 from customers
    where id = ${input.customer_id} and workspace_id = ${workspaceId} and deleted_at is null
  `;
  if (!customer) return c.json({ error: 'Customer not found' }, 404);

  // Reject an unknown/disabled category — same rule the PATCH handler
  // enforces. Omitted stays nullable (player-lookup and API callers send
  // none). Matched case-insensitively, like the rules engine's catEq
  // (lib/assign-rules-engine.ts), so a caller can't be refused here for a
  // key that downstream matching would happily accept; the row stores the
  // canonical key.
  let categoryKey = input.category_key ?? null;
  if (categoryKey != null) {
    const [cat] = await sql<{ key: string }[]>`
      select key from ticket_categories
      where workspace_id = ${workspaceId} and lower(key) = lower(${categoryKey}) and is_active = true
    `;
    if (!cat) return c.json({ error: `Unknown or inactive category: ${categoryKey}` }, 400);
    categoryKey = cat.key;
  }

  // Reject an explicit assignee who isn't an active member — mirrors the
  // PATCH handler's assignee check and the customer_id check above.
  if (input.assigned_user_id != null) {
    const [member] = await sql`
      select 1 from workspace_members
      where user_id = ${input.assigned_user_id} and workspace_id = ${workspaceId} and active = true
    `;
    if (!member) return c.json({ error: 'Assignee is not an active member of this workspace' }, 400);
  }

  const displayId = await nextDisplayId(sql, workspaceId, 'ticket');
  // Keyword triage rules: fill an empty category, raise (never lower) the
  // priority the agent chose. Run before the insert so SLA sees the result.
  const chosen = { categoryKey: categoryKey ?? null, priorityKey: input.priority_key };
  const triaged = await triageNewTicket(sql, workspaceId, { subject: input.subject, body: input.initial_message ?? '', ...chosen });

  const [created] = await sql.begin(async sql => {
    const current = await activeTicketStatus(sql, workspaceId, statusChoice.key);
    const statusReason = validateStatusReason(current, input.status_reason);
    return sql<{ id: string }[]>`
    insert into tickets (workspace_id, display_id, subject, customer_id, status_key, status_option_key, priority_key, category_key, assigned_user_id, status_reason, status_reason_label)
    values (${workspaceId}, ${displayId}, ${input.subject}, ${input.customer_id},
            ${statusChoice.base_key}, ${statusChoice.key}, ${triaged.priorityKey}, ${triaged.categoryKey},
            ${input.assigned_user_id ?? userId}, ${statusReason?.key || null}, ${statusReason?.label || null})
    returning id
  `;
  });

  if (input.initial_message) {
    await sql`
      insert into ticket_messages (workspace_id, ticket_id, role, author_label, body)
      values (${workspaceId}, ${created.id}, 'customer', 'API caller', ${input.initial_message})
    `;
  }

  await recordTriageOutcome(sql, workspaceId, created.id, triaged);

  // Auto-apply assignment rules on the freshly-created ticket — but ONLY
  // when no explicit assignee was given (a deliberate step-1 pick must not
  // be overridden by a rule). Errors swallowed (logged) so a misconfigured
  // rule can't break ticket creation. Without an explicit assignee the
  // insert stamps assigned_user_id=userId (the creating agent) and the
  // engine may override that with a rule's pick.
  if (input.assigned_user_id == null) {
    try { await applyAssignmentRules({ workspaceId, ticketId: created.id, actorId: userId }); }
    catch (err) { console.error('[assign-rules-engine] post-create failure:', safeError(err)); }
  } else {
    await notifyAssignedAgent({ workspaceId, ticketId: created.id, previousAssigneeId: null,
      assigneeId: input.assigned_user_id, actorId: userId });
  }

  // Slack and outgoing webhooks, shared with every other creation path.
  // AWAITED deliberately: an unawaited dispatch can be dropped when the
  // runtime freezes the moment the response is written (the same reason
  // /sync awaits its last_active_at stamp).
  await announceTicketCreated(workspaceId, created.id);

  void publishTicketChanged(workspaceId, created.id);

  // Re-select AFTER the rules step with the list endpoint's exact column
  // set, so the SPA can upsert the row locally without a follow-up fetch —
  // the insert's `returning` would show the pre-rules assignee.
  const [ticket] = await sql`
    select ${ticketListCols(sql)}
    from tickets
    where id = ${created.id} and workspace_id = ${workspaceId}
  `;
  // The row was just inserted in this request and nothing deletes between —
  // but never hand the SPA an undefined row if that ever changes.
  if (!ticket) return c.json({ ticket: { id: created.id, display_id: displayId } }, 201);
  return c.json({ ticket }, 201);
});

// Presence routes (POST/DELETE /:id/presence) moved to
// api/src/routes/presence.ts in PR #239 and generalised to
// /api/v1/presence/:entity_type/:entity_id so non-ticket
// surfaces can opt in too. See that file for the live-sync
// piggyback that used to live here.
