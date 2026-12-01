-- =====================================================================
-- 015: Mark a logged book as a re-read
--
-- entries.reread: true when this read of the book is a re-read. It belongs
--   to the one entry (not the book), so a first read and a later re-read of
--   the same book are marked separately. Existing entries default to false.
--
-- Additive only: apply it before the API that uses it is deployed.
-- Run once in the Neon SQL Editor (or with psql).
-- =====================================================================

alter table entries add column reread boolean not null default false;
