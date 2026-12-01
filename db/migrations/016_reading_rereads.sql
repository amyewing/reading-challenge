-- =====================================================================
-- 016: Mark a book you're reading as a re-read
--
-- considerations.reread: true when the book you're reading is a re-read.
--   Only meaningful while status is 'reading'. It carries over into the
--   entry's "re-read" box (entries.reread, from 015) when you log the
--   book as finished. Existing rows default to false.
--
-- Additive only: apply it before the API that uses it is deployed.
-- Run once in the Neon SQL Editor (or with psql).
-- =====================================================================

alter table considerations add column reread boolean not null default false;
