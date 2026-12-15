-- Keyword triage rules: set a new ticket's category, raise its priority and
-- add tags from words in the subject and first message. Built in, no AI.
create table triage_rules (
  id                uuid primary key default gen_random_uuid(),
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  display_id        text not null,
  name              text not null check (char_length(name) between 1 and 200),
  -- Lower runs first; the first matching rule that sets a category wins.
  position          int not null,
  status            text not null default 'active' check (status in ('active','inactive')),
  keywords          text[] not null check (cardinality(keywords) between 1 and 50),
  set_category_key  text,
  set_priority_key  text,
  add_tags          text[] not null default '{}' check (cardinality(add_tags) <= 3),
  match_count       int not null default 0,
  last_match_at     timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (workspace_id, display_id),
  -- Removing a category or priority keeps the rule but clears that outcome.
  -- That can leave a rule that sets nothing, which simply does nothing; the
  -- API requires an outcome when a rule is saved. (A CHECK here would make
  -- deleting a category, or a whole brand, fail on such a rule.)
  foreign key (workspace_id, set_category_key) references ticket_categories (workspace_id, key)
    on update cascade on delete set null (set_category_key),
  foreign key (workspace_id, set_priority_key) references ticket_priorities (workspace_id, key)
    on update cascade on delete set null (set_priority_key)
);

create index on triage_rules (workspace_id, status, position);

create trigger set_updated_at before update on triage_rules
  for each row execute function trigger_set_updated_at();
