-- The language a response template is written in. NULL means "any language"
-- (existing templates), so nothing changes until an admin sets one.
alter table canned_responses add column language text check (language is null or char_length(language) between 1 and 40);
