-- =====================================================================
-- 018: "While you were away" on Home
--
-- profiles.last_active_at: when the person last used the app (the API
--   refreshes it at most every couple of minutes).
-- profiles.away_since: the start of the "while you were away" window. When
--   someone comes back after an hour or more, it moves to when they were
--   last active; "Mark all as seen" moves it to now.
-- considerations.reading_started_at: when someone started reading a book
--   (only a date, started_on, was kept before), so "started reading" can
--   be listed in the order it happened.
--
-- Everyone already here starts with a clean slate as of now, and books
-- already being read keep a null start time so they don't all look new.
--
-- Additive only: apply it before the API that uses it is deployed.
-- Run once in the Neon SQL Editor (or with psql).
-- =====================================================================

alter table profiles
  add column last_active_at timestamptz,
  add column away_since     timestamptz;

alter table considerations
  add column reading_started_at timestamptz;

update profiles set last_active_at = now(), away_since = now();
