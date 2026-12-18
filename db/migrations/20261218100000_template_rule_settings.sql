-- "Save as template" swaps personal details for placeholders by rule, with no
-- AI. One row per brand holds its choices; no row means the defaults (every
-- built-in detail on, nothing kept, no extra phrases).
create table template_rule_settings (
  workspace_id      uuid primary key references workspaces(id) on delete cascade,
  -- Built-in details the brand has switched off (name, link, amount ...).
  disabled_details  text[] not null default '{}' check (cardinality(disabled_details) <= 20),
  -- Words, phrases or web addresses that are never replaced.
  keep_phrases      text[] not null default '{}' check (cardinality(keep_phrases) <= 200),
  -- The brand's own replacements: [{ "phrase": "...", "placeholder": "game" }].
  replace_rules     jsonb not null default '[]' check (jsonb_typeof(replace_rules) = 'array'),
  -- Raised on every save, so two admins cannot overwrite each other unseen.
  version           int not null default 1,
  updated_by        uuid references users(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create trigger set_updated_at before update on template_rule_settings
  for each row execute function trigger_set_updated_at();
