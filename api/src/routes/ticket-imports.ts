import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Sql, TransactionSql } from 'postgres';
import { requireAuth } from '../middleware/auth.js';
import { allowed, requirePermission } from '../lib/role-permissions.js';
import { getDb } from '../lib/db.js';
import { nextDisplayId } from '../lib/display-id.js';
import { resolveCustomerByContact, ensurePrimaryContacts } from '../lib/customer-contacts.js';
import { requireSendingInbox } from '../lib/outbound-from.js';
import { activeTicketStatus, validateStatusReason } from '../lib/ticket-status.js';
import { applyAssignmentRules } from '../lib/assign-rules-engine.js';
import { announceTicketCreated } from '../lib/ticket-events.js';
import { publishTicketChanged } from '../lib/pubby.js';
import { safeError } from '../lib/diagnostics.js';

const Row = z.object({
  email: z.string().trim().email().max(254).transform(v => v.toLowerCase()),
  subject: z.string().trim().min(1).max(500),
  category: z.string().trim().max(100).default(''),
  tags: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
  internal_note: z.string().trim().max(10000).default(''),
  cipiti_chat_id: z.string().trim().max(200).default(''),
}).strict();
const Import = z.object({ channel_id: z.string().uuid(), rows: z.array(Row).min(1).max(100) }).strict();
type Input = z.infer<typeof Import>;
type Db = Sql | TransactionSql;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const sourceHash = (row: Input['rows'][number]) => row.cipiti_chat_id ? hash('cipiti:' + row.cipiti_chat_id) : null;

async function inspect(sql: Db, workspaceId: string, input: Input) {
  const batchHash = hash(JSON.stringify(input.rows));
  const categories = await sql`select key, label from ticket_categories where workspace_id=${workspaceId} and is_active=true for share`;
  const tags = await sql`select tag from tag_library where workspace_id=${workspaceId} for share`;
  const inboxes = await sql`select lower(trim(address)) as address from channels where workspace_id=${workspaceId} and type='email'`;
  const seen = new Set<string>();
  const rows = [];
  for (const [index, row] of input.rows.entries()) {
    const source = sourceHash(row);
    const [existing] = await sql`select r.ticket_id from ticket_import_rows r where r.workspace_id=${workspaceId}
      and ((r.batch_hash=${batchHash} and r.row_index=${index}) or (${source}::text is not null and r.source_hash=${source})) limit 1`;
    const key = source || hash(JSON.stringify(row));
    const repeated = seen.has(key); seen.add(key);
    const errors: string[] = [];
    if (inboxes.some(inbox => inbox.address === row.email) || row.email.endsWith('@inbound.postmarkapp.com')) errors.push('Use a customer email, not a support inbox address.');
    const matches = row.category ? categories.filter(c => c.key.toLowerCase() === row.category.toLowerCase() || c.label.toLowerCase() === row.category.toLowerCase()) : [];
    if (row.category && matches.length !== 1) errors.push('Choose an existing, unambiguous category.');
    if (row.tags.some(tag => !tags.some(t => t.tag === tag))) errors.push('Choose existing tags from this workspace.');
    const contact = await resolveCustomerByContact(sql, workspaceId, 'email', row.email);
    const customerId = contact?.merged_into_customer_id || contact?.id;
    const [customer] = customerId ? await sql`select id from customers where id=${customerId} and workspace_id=${workspaceId}
      and deleted_at is null and erased_at is null for share` : [];
    if (customerId && !customer) errors.push('This customer is unavailable.');
    if (!customerId) {
      const [unavailable] = await sql`select id from customers where workspace_id=${workspaceId} and email=${row.email}
        and (deleted_at is not null or erased_at is not null) limit 1`;
      if (unavailable) errors.push('This customer email is unavailable.');
    }
    rows.push({ index, status: existing || repeated ? 'duplicate' : errors.length ? 'invalid' : 'ready',
      errors: existing || repeated ? [] : errors, customer: customer ? 'existing' : 'new',
      customerId: customer?.id as string | undefined, categoryKey: matches[0]?.key as string | undefined,
      ticketId: existing?.ticket_id as string | undefined });
  }
  return { batchHash, rows };
}

export const ticketImports = new Hono();
ticketImports.use('*', bodyLimit({ maxSize: 2 * 1024 * 1024 }));
ticketImports.use('*', requireAuth);
ticketImports.use('*', async (c, next) => {
  for (const permission of ['tickets.create', 'customers.view', 'customers.edit'] as const) {
    const denied = await requirePermission(c, permission); if (denied) return denied;
  }
  if (!allowed(c, 'tickets.view_all') && !allowed(c, 'tickets.view_assigned')) return c.json({ error: 'Your role cannot view tickets.' }, 403);
  await next();
});

ticketImports.post('/:action', async c => {
  const action = c.req.param('action');
  if (!['preview', 'create'].includes(action)) return c.notFound();
  const parsed = Import.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Correct the CSV rows before importing.',
    issues: parsed.error.issues.map(issue => ({ row: typeof issue.path[1] === 'number' ? issue.path[1] + 1 : null,
      field: issue.path.at(-1), message: issue.message })) }, 400);
  const input = parsed.data, workspaceId = c.get('workspaceId'), userId = c.get('userId');
  for (const row of input.rows) row.tags = [...new Set(row.tags.map(tag => tag.toLowerCase().replace(/\s+/g, '-')))].sort();
  if (input.rows.some(row => row.tags.length)) { const denied = await requirePermission(c, 'tickets.edit'); if (denied) return denied; }
  if (input.rows.some(row => row.internal_note)) { const denied = await requirePermission(c, 'tickets.note'); if (denied) return denied; }
  const inbox = await requireSendingInbox(workspaceId, input.channel_id);
  if (input.rows.some(row => row.email === inbox.address)) return c.json({ error: 'A customer email cannot be the selected sending inbox.' }, 400);
  const sql = getDb();
  if (action === 'preview') {
    const status = await inspect(sql, workspaceId, input);
    if (status.rows.some(row => row.status === 'ready')) validateStatusReason(await activeTicketStatus(sql, workspaceId, 'open'));
    return c.json({ rows: status.rows.map(({ index, status, errors, customer }) => ({ index, status, errors, customer })) });
  }
  const createdIds: string[] = [];
  const result = await sql.begin(async tx => {
    // Serialize imports per workspace so simultaneous uploads cannot pass the same duplicate check.
    await tx`select pg_advisory_xact_lock(hashtextextended(${'ticket-import:' + workspaceId},0))`;
    const status = await inspect(tx, workspaceId, input);
    if (status.rows.some(row => row.status === 'invalid')) return { invalid: true, rows: status.rows.map(({ index, status, errors, customer }) => ({ index, status, errors, customer })) };
    if (!status.rows.some(row => row.status === 'ready')) return { invalid: false, rows: status.rows };
    const choice = await activeTicketStatus(tx, workspaceId, 'open');
    validateStatusReason(choice);
    // Recheck the selected inbox inside the transaction; no client-provided ownership is trusted.
    const [channel] = await tx`select ch.id from channels ch join workspace_email_domains d
      on d.workspace_id=ch.workspace_id and lower(d.domain::text)=split_part(lower(trim(ch.address)),'@',2)
      where ch.id=${input.channel_id} and ch.workspace_id=${workspaceId} and ch.type='email' and ch.status='active'
      and ch.deleted_at is null and d.verified_at is not null and d.degraded_at is null and d.deleted_at is null for share of ch,d`;
    if (!channel) throw new HTTPException(409, { message: 'The sending inbox changed. Preview the import again.' });
    const [author] = await tx`select name from users where id=${userId}`;
    for (const checked of status.rows) {
      if (checked.status !== 'ready') continue;
      const row = input.rows[checked.index];
      let customerId = checked.customerId;
      if (!customerId) {
        const displayId = await nextDisplayId(tx, workspaceId, 'customer');
        const [customer] = await tx`insert into customers(workspace_id,display_id,first_name,last_name,email,consent)
          values (${workspaceId},${displayId},'','',${row.email},false) returning id`;
        customerId = customer.id;
        await ensurePrimaryContacts(tx, { workspaceId, customerId: customerId!, email: row.email, mobile: null }, { strict: true });
        // Later rows for the same new customer must reuse this profile.
        for (const later of status.rows) if (input.rows[later.index].email === row.email) later.customerId = customerId;
      }
      const displayId = await nextDisplayId(tx, workspaceId, 'ticket');
      const [ticket] = await tx`insert into tickets(workspace_id,display_id,subject,customer_id,status_key,status_option_key,
        priority_key,category_key,assigned_user_id,channel_id,last_inbound_email)
        values (${workspaceId},${displayId},${row.subject},${customerId!},${choice.base_key},${choice.key},'normal',
          ${checked.categoryKey || null},${userId},${input.channel_id},${row.email}) returning id`;
      // The thread address preserves a secondary contact address without changing their primary email.
      for (const tag of row.tags) await tx`insert into ticket_tags(workspace_id,ticket_id,tag) values (${workspaceId},${ticket.id},${tag})`;
      if (row.internal_note) await tx`insert into ticket_messages(workspace_id,ticket_id,role,author_user_id,author_label,body)
        values (${workspaceId},${ticket.id},'note',${userId},${author?.name || 'Agent'},${row.internal_note})`;
      await tx`insert into ticket_import_rows(workspace_id,batch_hash,row_index,source_hash,ticket_id)
        values (${workspaceId},${status.batchHash},${checked.index},${sourceHash(row)},${ticket.id})`;
      checked.ticketId = ticket.id; checked.status = 'created'; createdIds.push(ticket.id);
    }
    return { invalid: false, rows: status.rows };
  });
  if (result.invalid) return c.json({ error: 'Nothing was imported. Correct the invalid rows and preview again.', rows: result.rows }, 400);
  for (const ticketId of createdIds) {
    try { await applyAssignmentRules({ workspaceId, ticketId, actorId: userId }); }
    catch (error) { console.warn('[ticket-import] assignment failed:', safeError(error)); }
    await announceTicketCreated(workspaceId, ticketId, { slack: 'background' });
    void publishTicketChanged(workspaceId, ticketId);
  }
  const rows = [];
  for (const checked of result.rows) {
    const ticketId = 'ticketId' in checked && typeof checked.ticketId === 'string' ? checked.ticketId : undefined;
    const [ticket] = ticketId ? await sql`select id,display_id from tickets where workspace_id=${workspaceId}
      and id=${ticketId} and deleted_at is null and (${allowed(c, 'tickets.view_all')} or assigned_user_id=${userId})` : [];
    rows.push({ index: checked.index, status: checked.status, ticket: ticket ? { id: ticket.id, display_id: ticket.display_id } : null });
  }
  return c.json({ rows, created: createdIds.length }, 200);
});
