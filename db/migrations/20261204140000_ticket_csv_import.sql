-- Keep only deduplication keys, never uploaded CSV contents or customer details.
create table ticket_import_rows (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  batch_hash text not null,
  row_index integer not null check (row_index between 0 and 99),
  source_hash text,
  ticket_id uuid references tickets(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, batch_hash, row_index)
);
create unique index ticket_import_source_unique on ticket_import_rows(workspace_id, source_hash)
  where source_hash is not null;
