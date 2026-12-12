-- =====================================================================
-- 017: Remember when each person last read the comments on a reflection
--
-- reflection_comment_reads: when each person last opened the comments on
--   someone's thoughts on a finished challenge. It drives the "new" count on
--   the thoughts button and the "New in discussions" list on Home, the same
--   way prompt_message_reads does for prompt and book discussions. Only you
--   can see or change your own rows.
--
-- Everyone already in a group is marked as having read every existing
--   reflection's comments as of now, so old comments don't suddenly look
--   new (the same carry-over migration 009 did for book threads).
--
-- Additive only: apply it before the API that uses it is deployed.
-- Run once in the Neon SQL Editor (or with psql).
-- =====================================================================

create table reflection_comment_reads (
  reflection_id uuid not null references challenge_reflections(id) on delete cascade,
  user_id       text not null default current_user_id() references profiles(id) on delete cascade,
  last_read_at  timestamptz not null default now(),
  primary key (reflection_id, user_id)
);

alter table reflection_comment_reads enable row level security;

create policy reflection_comment_reads_select on reflection_comment_reads for select using (user_id = (select current_user_id()));
create policy reflection_comment_reads_insert on reflection_comment_reads for insert with check (user_id = (select current_user_id()));
create policy reflection_comment_reads_update on reflection_comment_reads for update
  using (user_id = (select current_user_id())) with check (user_id = (select current_user_id()));

grant select, insert, update, delete on reflection_comment_reads to app_user;

-- Carry over: everyone in the group has "read" what is there today
insert into reflection_comment_reads (reflection_id, user_id, last_read_at)
select r.id, gm.user_id, now()
from challenge_reflections r
join challenges c on c.id = r.challenge_id
join group_members gm on gm.group_id = c.group_id
on conflict do nothing;
