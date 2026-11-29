-- =====================================================================
-- 014: Thoughts on a finished challenge, and comments on them
--
-- challenge_reflections: when someone has finished every prompt of a
--   challenge they can share what they thought: a favourite book (one they
--   logged), a favourite prompt, and some thoughts. One per person per
--   challenge. Everyone who can see the challenge can read it, unless the
--   author ticked "private", in which case only the author and the
--   challenge's organiser and group admins can.
-- reflection_comments: comments on a reflection, visible to whoever can see
--   the reflection. You edit your own; you delete your own, anyone's on your
--   own reflection, and (as organiser or group admin) any.
--
-- has_finished_challenge(challenge, person): the challenge has prompts and
--   the person has logged a book for every one of them. Only people who have
--   finished can write a reflection.
--
-- Additive only: apply it before the API that uses it is deployed.
-- Run once in the Neon SQL Editor (or with psql).
-- =====================================================================

create or replace function has_finished_challenge(cid uuid, uid text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from prompts p where p.challenge_id = cid)
     and not exists (
       select 1 from prompts p
       where p.challenge_id = cid
         and not exists (select 1 from entries e where e.prompt_id = p.id and e.user_id = uid)
     );
$$;

create table challenge_reflections (
  id                 uuid primary key default gen_random_uuid(),
  challenge_id       uuid not null references challenges(id) on delete cascade,
  user_id            text not null default current_user_id() references profiles(id) on delete cascade,
  thoughts           text check (thoughts is null or length(thoughts) <= 4000),
  favorite_book_id   uuid references books(id) on delete set null,
  favorite_prompt_id uuid references prompts(id) on delete set null,
  private            boolean not null default false,   -- only the author and organisers/admins can see it
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (challenge_id, user_id),
  check (nullif(trim(thoughts), '') is not null or favorite_book_id is not null or favorite_prompt_id is not null)
);

create table reflection_comments (
  id            uuid primary key default gen_random_uuid(),
  reflection_id uuid not null references challenge_reflections(id) on delete cascade,
  user_id       text not null default current_user_id() references profiles(id) on delete cascade,
  body          text not null check (length(trim(body)) between 1 and 4000),
  spoiler       boolean not null default false,
  created_at    timestamptz not null default now(),
  edited_at     timestamptz
);
create index reflection_comments_idx on reflection_comments (reflection_id, created_at);

alter table challenge_reflections enable row level security;
alter table reflection_comments   enable row level security;

-- Reflections: yours, or (when you can see the challenge) anyone's that isn't private; organisers
-- and group admins also see the private ones
create policy challenge_reflections_select on challenge_reflections for select using (
  user_id = (select current_user_id())
  or (challenge_visible(challenge_id) and (not private or can_manage_challenge(challenge_id)))
);
-- You write only as yourself, only once you have finished, and a favourite must really be one of
-- the books you logged (or a prompt) in this challenge
create policy challenge_reflections_insert on challenge_reflections for insert with check (
  user_id = (select current_user_id())
  and challenge_visible(challenge_id)
  and has_finished_challenge(challenge_id, user_id)
  and (favorite_book_id is null or exists (
        select 1 from entries e
        where e.challenge_id = challenge_reflections.challenge_id and e.user_id = challenge_reflections.user_id
          and e.book_id = challenge_reflections.favorite_book_id))
  and (favorite_prompt_id is null or exists (
        select 1 from prompts p
        where p.id = challenge_reflections.favorite_prompt_id and p.challenge_id = challenge_reflections.challenge_id))
);
create policy challenge_reflections_update on challenge_reflections for update
  using (user_id = (select current_user_id()))
  with check (
    user_id = (select current_user_id())
    and challenge_visible(challenge_id)
    and (favorite_book_id is null or exists (
          select 1 from entries e
          where e.challenge_id = challenge_reflections.challenge_id and e.user_id = challenge_reflections.user_id
            and e.book_id = challenge_reflections.favorite_book_id))
    and (favorite_prompt_id is null or exists (
          select 1 from prompts p
          where p.id = challenge_reflections.favorite_prompt_id and p.challenge_id = challenge_reflections.challenge_id))
  );
create policy challenge_reflections_delete on challenge_reflections for delete using (user_id = (select current_user_id()));

-- Comments: seen and written by whoever can see the reflection (the subquery goes through the
-- reflections' own rules above)
create policy reflection_comments_select on reflection_comments for select using (
  exists (select 1 from challenge_reflections r where r.id = reflection_id)
);
create policy reflection_comments_insert on reflection_comments for insert with check (
  user_id = (select current_user_id())
  and exists (select 1 from challenge_reflections r where r.id = reflection_id)
);
create policy reflection_comments_update on reflection_comments for update
  using (user_id = (select current_user_id()))
  with check (
    user_id = (select current_user_id())
    and exists (select 1 from challenge_reflections r where r.id = reflection_id)
  );
create policy reflection_comments_delete on reflection_comments for delete using (
  user_id = (select current_user_id())
  or exists (
    select 1 from challenge_reflections r
    where r.id = reflection_id and (r.user_id = (select current_user_id()) or can_manage_challenge(r.challenge_id))
  )
);

grant select, insert, update, delete on challenge_reflections, reflection_comments to app_user;
grant execute on function has_finished_challenge(uuid, text) to app_user;
