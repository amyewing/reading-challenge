import { verifyRequest } from './auth';
import { asPublic, asUser, type Query } from './db';
import { HttpError, badRequest, notFound } from './http';

export interface ApiRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: string;
}
export interface ApiResponse {
  status: number;
  body?: unknown;
  /** A picture instead of JSON (base64), with how long browsers may keep it */
  binary?: { contentType: string; base64: string; cacheSeconds: number };
}

type Params = Record<string, string>;
type Handler = (ctx: { q: Query; params: Params; body: any }) => Promise<unknown>;

// ---------------------------------------------------------------------------
// Input checks (the database checks again; these give friendlier messages)
// ---------------------------------------------------------------------------

const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';

function text(value: unknown, field: string, { max = 1000, required = false } = {}): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`${field} is required.`);
    return null;
  }
  if (typeof value !== 'string') throw badRequest(`${field} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw badRequest(`${field} is required.`);
  if (trimmed.length > max) throw badRequest(`${field} is too long (max ${max} characters).`);
  return trimmed || null;
}

function date(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw badRequest(`${field} must be a date.`);
  return value;
}

function rating(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 5) throw badRequest('Rating must be 1 to 5 stars.');
  return value as number;
}

/** Approximate reading progress: a whole number from 0 to 100. */
function percent(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 100) {
    throw badRequest('Progress must be a whole number from 0 to 100.');
  }
  return value as number;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const routes: [method: string, pattern: RegExp, keys: string[], handler: Handler][] = [];
function route(method: string, path: string, handler: Handler) {
  const keys: string[] = [];
  const pattern = new RegExp(
    '^' +
      path.replace(/:(\w+)/g, (_, key) => {
        keys.push(key);
        if (key === 'code') return '([A-Za-z0-9_-]{1,64})';
        if (key === 'userId') return '([A-Za-z0-9_|:.-]{1,128})'; // Kinde user ids, e.g. kp_1a2b...
        return UUID;
      }) +
      '$',
  );
  routes.push([method, pattern, keys, handler]);
}

// The signed-in person's profile, refreshed from Kinde's details on each sign-in
route('PUT', '/api/me', async ({ q, body }) => {
  await q('select upsert_profile($1, $2)', [
    text(body.displayName, 'Name', { max: 80 }) ?? 'Reader',
    text(body.email, 'Email', { max: 320 }),
  ]);
  // The name on file (a name you chose yourself is kept when Kinde's details change), and whether
  // you are a site admin (someone who can change any book's cover), and whether you have closed the
  // first-time tutorial
  const [me] = await q(
    'select display_name, is_site_admin() as is_site_admin, tutorial_seen_at is not null as tutorial_seen from profiles where id = current_user_id()',
  );
  return {
    ok: true,
    displayName: me?.display_name ?? null,
    isSiteAdmin: me?.is_site_admin === true,
    tutorialSeen: me?.tutorial_seen === true,
  };
});

// Closing the first-time tutorial: remembered on the account, so it isn't shown again on any device
route('POST', '/api/me/tutorial-seen', async ({ q }) => {
  await q('update profiles set tutorial_seen_at = coalesce(tutorial_seen_at, now()) where id = current_user_id()');
  return { ok: true };
});

/**
 * Remember when someone was last active, for the "While you were away" list on Home. Coming back after
 * an hour or more starts a new visit: the list then covers everything since they were last active, and
 * stays the same while they click around. Written at most every two minutes, so it costs next to nothing.
 * (A person's first request creates their profile, so there is nothing to update until after that.)
 */
async function noteVisit(q: Query) {
  await q(
    `update profiles
     set away_since = case when last_active_at < now() - interval '1 hour' then last_active_at else away_since end,
         last_active_at = now()
     where id = current_user_id()
       and (last_active_at is null or last_active_at < now() - interval '2 minutes')`,
  );
}

// What other people have done in your groups since your last visit (the "While you were away" list on
// Home), newest first: books finished, whole challenges finished, thoughts shared on finishing, books
// started or being considered, people who joined, challenges launched. Your own actions are left out,
// and so is anything from before you joined that group. The database's rules already limit each table to
// what you can see (draft challenges, private thoughts).
route('GET', '/api/me/activity', async ({ q }) => {
  // A first-time visitor's list starts when they signed up; nothing reaches back more than 30 days
  const [span] = await q(
    `select greatest(coalesce(away_since, created_at), now() - interval '30 days') as since
     from profiles where id = current_user_id()`,
  );
  if (!span) return { since: null, items: [] };

  const items = await q(
    `with mine as (
       -- per group: when to start counting (the later of your window and when you joined)
       select group_id, greatest($1::timestamptz, joined_at) as since
       from group_members where user_id = current_user_id()
     )
     select * from (
       -- a book finished (logged against a prompt)
       select 'finished' as kind, e.created_at as at, e.user_id as actor_id, p.display_name as actor_name,
              g.id as group_id, g.name as group_name, c.id as challenge_id, c.title as challenge_title,
              pr.id as prompt_id, pr.title as prompt_title, b.id as book_id, b.title as book_title, b.author as book_author,
              e.rating::int as rating, e.reread as reread, null::int as progress, null::uuid as reflection_id
       from entries e
       join challenges c on c.id = e.challenge_id
       join mine on mine.group_id = c.group_id
       join groups g on g.id = c.group_id
       join prompts pr on pr.id = e.prompt_id
       join books b on b.id = e.book_id
       left join profiles p on p.id = e.user_id
       where e.user_id <> current_user_id() and e.created_at > mine.since

       union all
       -- a whole challenge finished: the moment their last prompt was first covered
       select 'completed', f.at, f.user_id, p.display_name, g.id, g.name, c.id, c.title,
              null::uuid, null::text, null::uuid, null::text, null::text, null::int, null::boolean, null::int, null::uuid
       from (
         select challenge_id, user_id, max(first_at) as at
         from (select challenge_id, prompt_id, user_id, min(created_at) as first_at
               from entries group by challenge_id, prompt_id, user_id) firsts
         group by challenge_id, user_id
       ) f
       join challenges c on c.id = f.challenge_id
       join mine on mine.group_id = c.group_id
       join groups g on g.id = c.group_id
       left join profiles p on p.id = f.user_id
       where f.user_id <> current_user_id() and f.at > mine.since and has_finished_challenge(f.challenge_id, f.user_id)

       union all
       -- thoughts shared on finishing a challenge
       select 'thoughts', rf.created_at, rf.user_id, p.display_name, g.id, g.name, c.id, c.title,
              null::uuid, null::text, null::uuid, null::text, null::text, null::int, null::boolean, null::int, rf.id
       from challenge_reflections rf
       join challenges c on c.id = rf.challenge_id
       join mine on mine.group_id = c.group_id
       join groups g on g.id = c.group_id
       left join profiles p on p.id = rf.user_id
       where rf.user_id <> current_user_id() and rf.created_at > mine.since

       union all
       -- a book someone has started reading
       select 'reading', k.reading_started_at, k.user_id, p.display_name, g.id, g.name, c.id, c.title,
              pr.id, pr.title, b.id, b.title, b.author, null::int, k.reread, k.progress::int, null::uuid
       from considerations k
       join challenges c on c.id = k.challenge_id
       join mine on mine.group_id = c.group_id
       join groups g on g.id = c.group_id
       join prompts pr on pr.id = k.prompt_id
       join books b on b.id = k.book_id
       left join profiles p on p.id = k.user_id
       where k.user_id <> current_user_id() and k.status = 'reading' and k.reading_started_at > mine.since

       union all
       -- a book someone has added to their list for a prompt
       select 'considering', k.created_at, k.user_id, p.display_name, g.id, g.name, c.id, c.title,
              pr.id, pr.title, b.id, b.title, b.author, null::int, null::boolean, null::int, null::uuid
       from considerations k
       join challenges c on c.id = k.challenge_id
       join mine on mine.group_id = c.group_id
       join groups g on g.id = c.group_id
       join prompts pr on pr.id = k.prompt_id
       join books b on b.id = k.book_id
       left join profiles p on p.id = k.user_id
       where k.user_id <> current_user_id() and k.status = 'considering' and k.created_at > mine.since

       union all
       -- someone joined a group
       select 'joined', gm.joined_at, gm.user_id, p.display_name, g.id, g.name, null::uuid, null::text,
              null::uuid, null::text, null::uuid, null::text, null::text, null::int, null::boolean, null::int, null::uuid
       from group_members gm
       join mine on mine.group_id = gm.group_id
       join groups g on g.id = gm.group_id
       left join profiles p on p.id = gm.user_id
       where gm.user_id <> current_user_id() and gm.joined_at > mine.since

       union all
       -- a challenge was launched (the actor is its organiser)
       select 'launched', c.launched_at, c.created_by, p.display_name, g.id, g.name, c.id, c.title,
              null::uuid, null::text, null::uuid, null::text, null::text, null::int, null::boolean, null::int, null::uuid
       from challenges c
       join mine on mine.group_id = c.group_id
       join groups g on g.id = c.group_id
       left join profiles p on p.id = c.created_by
       where c.created_by <> current_user_id() and c.status = 'active' and c.launched_at > mine.since
     ) activity
     order by at desc
     limit 100`,
    [span.since],
  );
  return { since: span.since, items };
});

// "Mark all as seen": the list starts again from now, and every discussion with posts you haven't
// read counts as read (the same threads "New in discussions" lists)
route('POST', '/api/me/caught-up', async ({ q }) => {
  await q('update profiles set away_since = now() where id = current_user_id()');
  await q(
    `insert into prompt_message_reads (prompt_id, user_id, book_id, last_read_at)
     select m.prompt_id, current_user_id(), m.book_id, now()
     from prompt_messages m
     left join prompt_message_reads r on r.prompt_id = m.prompt_id and r.user_id = current_user_id()
                                     and r.book_id is not distinct from m.book_id
     where m.user_id <> current_user_id() and m.created_at > coalesce(r.last_read_at, '-infinity')
     group by m.prompt_id, m.book_id
     on conflict (prompt_id, user_id, book_id) do update set last_read_at = now()`,
  );
  await q(
    `insert into reflection_comment_reads (reflection_id, user_id, last_read_at)
     select k.reflection_id, current_user_id(), now()
     from reflection_comments k
     left join reflection_comment_reads rr on rr.reflection_id = k.reflection_id and rr.user_id = current_user_id()
     where k.user_id <> current_user_id() and k.created_at > coalesce(rr.last_read_at, '-infinity')
     group by k.reflection_id
     on conflict (reflection_id, user_id) do update set last_read_at = now()`,
  );
  return { ok: true };
});

// Every discussion with posts you haven't read, across all your groups (the "New in discussions" list
// on Home). A thread is a prompt's general thread, a book's thread on a prompt, or the comments on
// someone's thoughts on a finished challenge. "Unread" is other people's posts since you last opened
// the thread; new_thread is true when the whole thread is new to you (its first post came after you
// last opened it). The database's own rules already limit this to what you can see.
route('GET', '/api/me/unread-discussions', async ({ q }) => {
  return q(
    `select * from (
       select case when m.book_id is null then 'prompt' else 'book' end as kind,
              g.id as group_id, g.name as group_name, c.id as challenge_id, c.title as challenge_title,
              pr.id as prompt_id, pr.title as prompt_title, b.id as book_id, b.title as book_title,
              null::uuid as reflection_id, null::text as reflection_user_id, null::text as reflection_owner,
              (count(*) filter (where m.user_id <> current_user_id()
                                  and m.created_at > coalesce(r.last_read_at, '-infinity')))::int as unread,
              (min(m.created_at) > coalesce(r.last_read_at, '-infinity')) as new_thread,
              max(m.created_at) filter (where m.user_id <> current_user_id()
                                          and m.created_at > coalesce(r.last_read_at, '-infinity')) as last_at,
              (array_agg(p.display_name order by m.created_at desc)
                 filter (where m.user_id <> current_user_id()
                           and m.created_at > coalesce(r.last_read_at, '-infinity')))[1] as last_author
       from prompt_messages m
       join prompts pr on pr.id = m.prompt_id
       join challenges c on c.id = m.challenge_id
       join groups g on g.id = c.group_id
       join profiles p on p.id = m.user_id
       left join books b on b.id = m.book_id
       left join prompt_message_reads r on r.prompt_id = m.prompt_id and r.user_id = current_user_id()
                                       and r.book_id is not distinct from m.book_id
       group by m.prompt_id, m.book_id, g.id, c.id, pr.id, b.id, r.last_read_at
       having count(*) filter (where m.user_id <> current_user_id()
                                 and m.created_at > coalesce(r.last_read_at, '-infinity')) > 0
       union all
       select 'reflection' as kind,
              g.id, g.name, c.id, c.title,
              null::uuid, null::text, null::uuid, null::text,
              rf.id, rf.user_id, op.display_name,
              (count(*) filter (where k.user_id <> current_user_id()
                                  and k.created_at > coalesce(rr.last_read_at, '-infinity')))::int,
              (min(k.created_at) > coalesce(rr.last_read_at, '-infinity')),
              max(k.created_at) filter (where k.user_id <> current_user_id()
                                          and k.created_at > coalesce(rr.last_read_at, '-infinity')),
              (array_agg(kp.display_name order by k.created_at desc)
                 filter (where k.user_id <> current_user_id()
                           and k.created_at > coalesce(rr.last_read_at, '-infinity')))[1]
       from reflection_comments k
       join challenge_reflections rf on rf.id = k.reflection_id
       join challenges c on c.id = rf.challenge_id
       join groups g on g.id = c.group_id
       join profiles op on op.id = rf.user_id
       join profiles kp on kp.id = k.user_id
       left join reflection_comment_reads rr on rr.reflection_id = rf.id and rr.user_id = current_user_id()
       group by rf.id, g.id, c.id, op.id, rr.last_read_at
       having count(*) filter (where k.user_id <> current_user_id()
                                 and k.created_at > coalesce(rr.last_read_at, '-infinity')) > 0
     ) threads
     order by last_at desc
     limit 30`,
  );
});

/** A profile picture: a small JPEG as a data URL (the app shrinks it before sending), or null to remove it. */
function avatarData(value: unknown, maxLength = 80_000): string | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(value)) {
    throw badRequest('The picture must be a JPEG image.');
  }
  if (value.length > maxLength) throw badRequest('That picture is too large.');
  return value;
}

/** The key of one of the built-in literary icons (the app knows what each looks like), or null */
function avatarPresetKey(value: unknown): string | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[a-z-]{1,30}$/.test(value)) throw badRequest('That icon is not valid.');
  return value;
}

/**
 * Edit your own profile: display name, picture, and a featured book with a note on why.
 * Anything left out of the request stays as it is; null clears the picture / featured book.
 */
route('PUT', '/api/me/profile', async ({ q, body }) => {
  const [current] = await q(
    'select display_name, avatar, avatar_thumb, avatar_preset, featured_book_id, featured_note from profiles where id = current_user_id()',
  );
  if (!current) throw notFound('Your profile was not found.');

  const displayName =
    body.displayName === undefined ? current.display_name : text(body.displayName, 'Name', { max: 80, required: true })!;
  // A photo (with its small copy for lists) or a built-in icon, never both: a photo wins
  const avatar = body.avatar === undefined ? current.avatar : avatarData(body.avatar);
  const avatarThumb = !avatar ? null : body.avatarThumb === undefined ? current.avatar_thumb : avatarData(body.avatarThumb, 12_000);
  const avatarPreset = avatar ? null : body.avatarPreset === undefined ? current.avatar_preset : avatarPresetKey(body.avatarPreset);
  const featuredBook =
    body.featuredBook === undefined
      ? current.featured_book_id
      : body.featuredBook === null
        ? null
        : await resolveBook(q, body.featuredBook);
  const note = body.featuredNote === undefined ? current.featured_note : text(body.featuredNote, 'Note', { max: 1000 });

  await q(
    `update profiles
     set display_name_custom = display_name_custom or $1::text <> display_name,
         display_name = $1, avatar = $2, featured_book_id = $3, featured_note = $4,
         avatar_thumb = $5, avatar_preset = $6, updated_at = now()
     where id = current_user_id()`,
    [displayName, avatar, featuredBook, featuredBook ? note : null, avatarThumb, avatarPreset],
  );
  return { ok: true, displayName };
});

// Groups you belong to
route('GET', '/api/groups', async ({ q }) =>
  q(`
    select g.id, g.name, g.description,
           (select count(*)::int from group_members m where m.group_id = g.id) as member_count,
           (select count(*)::int from challenges c where c.group_id = g.id) as challenge_count
    from groups g
    order by g.created_at`),
);

route('POST', '/api/groups', async ({ q, body }) => {
  const [row] = await q('select create_group($1, $2) as id', [
    text(body.name, 'Group name', { max: 100, required: true }),
    text(body.description, 'Description', { max: 500 }),
  ]);
  return { id: row.id };
});

route('GET', '/api/groups/:groupId', async ({ q, params }) => {
  const [group] = await q('select id, name, description from groups where id = $1', [params.groupId]);
  if (!group) throw notFound("This group doesn't exist or you're not a member.");
  const members = await q(
    `select m.user_id, m.role, m.joined_at,
            json_build_object('display_name', p.display_name, 'email', p.email, 'avatar', coalesce(p.avatar_thumb, p.avatar), 'avatar_preset', p.avatar_preset) as profiles
     from group_members m join profiles p on p.id = m.user_id
     where m.group_id = $1
     order by m.joined_at`,
    [params.groupId],
  );
  const challenges = await q(
    `select c.id, c.group_id, c.title, c.description, c.starts_on::text, c.ends_on::text, c.created_by,
            c.status, c.launched_at,
            (select count(*)::int from prompts p where p.challenge_id = c.id) as prompt_count,
            (select count(*)::int from group_members gm
             where gm.group_id = c.group_id
               and (exists (select 1 from entries e where e.challenge_id = c.id and e.user_id = gm.user_id)
                    or exists (select 1 from considerations k
                               where k.challenge_id = c.id and k.user_id = gm.user_id and k.status = 'reading'))) as started_count
     from challenges c where c.group_id = $1
     order by (c.status = 'draft') desc, c.created_at desc`,
    [params.groupId],
  );
  return { group, members, challenges };
});

// Managing a group. Owners and admins edit its name and description; the owner makes
// members admins (or not) and removes anyone; admins remove regular members; only the
// owner can delete the group. The database rules enforce the same.

route('PUT', '/api/groups/:groupId', async ({ q, params, body }) => {
  const rows = await q('update groups set name = $2, description = $3 where id = $1 returning id', [
    params.groupId,
    text(body.name, 'Group name', { max: 100, required: true }),
    text(body.description, 'Description', { max: 500 }),
  ]);
  if (!rows.length) throw new HttpError(403, "Only the group's owner and admins can change its details.");
  return { ok: true };
});

route('DELETE', '/api/groups/:groupId', async ({ q, params }) => {
  // Deletes its members list, invites and challenges too (with everyone's logged books and
  // considering lists for them). Books stay in the shared catalog.
  const rows = await q('delete from groups where id = $1 returning id', [params.groupId]);
  if (!rows.length) throw new HttpError(403, "Only the group's owner can delete it.");
  return { ok: true };
});

route('PUT', '/api/groups/:groupId/members/:userId', async ({ q, params, body }) => {
  if (body.role !== 'admin' && body.role !== 'member') throw badRequest('Role must be admin or member.');
  const rows = await q(
    `update group_members set role = $3
     where group_id = $1 and user_id = $2 and role <> 'owner' and user_id <> current_user_id()
     returning user_id`,
    [params.groupId, params.userId, body.role],
  );
  if (!rows.length) throw new HttpError(403, "Only the group's owner can change who's an admin.");
  return { ok: true };
});

route('DELETE', '/api/groups/:groupId/members/:userId', async ({ q, params }) => {
  const rows = await q(
    `delete from group_members
     where group_id = $1 and user_id = $2 and role <> 'owner' and user_id <> current_user_id()
     returning user_id`,
    [params.groupId, params.userId],
  );
  if (!rows.length) {
    throw new HttpError(403, "You can't remove this person. The owner can remove anyone; admins can remove members.");
  }
  return { ok: true };
});

/** Hand the group to another member. They become the owner; you become an admin. */
route('POST', '/api/groups/:groupId/transfer', async ({ q, params, body }) => {
  const newOwner = text(body.userId, 'New owner', { max: 128, required: true });
  await q('select transfer_group($1, $2)', [params.groupId, newOwner]);
  return { ok: true };
});

route('DELETE', '/api/groups/:groupId/membership', async ({ q, params }) => {
  const rows = await q(
    `delete from group_members where group_id = $1 and user_id = current_user_id() and role <> 'owner'
     returning group_id`,
    [params.groupId],
  );
  if (!rows.length) throw badRequest("You can't leave this group (owners can't leave their own group).");
  return { ok: true };
});

// Invites (owners and admins)
route('GET', '/api/groups/:groupId/invites', async ({ q, params }) =>
  q(
    `select id, code, expires_at from group_invites
     where group_id = $1 and revoked_at is null and expires_at > now()
     order by created_at desc`,
    [params.groupId],
  ),
);

route('POST', '/api/groups/:groupId/invites', async ({ q, params }) => {
  const [row] = await q('select create_invite($1, 14) as code', [params.groupId]);
  return { code: row.code };
});

route('POST', '/api/invites/:inviteId/revoke', async ({ q, params }) => {
  const rows = await q('update group_invites set revoked_at = now() where id = $1 and revoked_at is null returning id', [
    params.inviteId,
  ]);
  if (!rows.length) throw notFound('That invite link was not found.');
  return { ok: true };
});

route('GET', '/api/invites/by-code/:code', async ({ q, params }) => {
  const [invite] = await q('select * from get_invite($1)', [params.code]);
  return invite ?? null;
});

route('POST', '/api/invites/by-code/:code/accept', async ({ q, params }) => {
  const [row] = await q('select accept_invite($1) as group_id', [params.code]);
  return { groupId: row.group_id };
});

// Challenges
//
// A challenge starts as a draft that only its creator and group admins can see. It can be
// edited (details and prompts) at any time; launching it shows it to the whole group and
// opens it for logging books.

interface PromptInput {
  id: string | null;
  title: string;
  description: string | null;
}

/** Validate challenge details and prompts from a create/edit form. Blank prompts are dropped. */
function challengeInput(body: any) {
  const raw = Array.isArray(body.prompts) ? body.prompts : [];
  if (raw.length > 200) throw badRequest('A challenge can have up to 200 prompts.');
  const prompts: PromptInput[] = [];
  raw.forEach((p: any, i: number) => {
    const item = typeof p === 'string' ? { title: p } : p ?? {};
    const title = text(item.title, `Prompt ${i + 1}`, { max: 300 });
    if (!title) return;
    const id = typeof item.id === 'string' && new RegExp(`^${UUID}$`).test(item.id) ? item.id : null;
    prompts.push({ id, title, description: text(item.description, `About prompt ${i + 1}`, { max: 5000 }) });
  });
  const startsOn = date(body.startsOn, 'Start date');
  const endsOn = date(body.endsOn, 'End date');
  if (startsOn && endsOn && endsOn < startsOn) throw badRequest('The end date is before the start date.');
  return {
    title: text(body.title, 'Title', { max: 150, required: true })!,
    description: text(body.description, 'Description', { max: 2000 }),
    startsOn,
    endsOn,
    prompts,
  };
}

/** Load a challenge the current user may edit, or explain why not. */
async function manageableChallenge(q: Query, challengeId: string) {
  const [row] = await q('select id, group_id, status, can_manage_challenge(id) as can_manage from challenges where id = $1', [
    challengeId,
  ]);
  if (!row) throw notFound("This challenge doesn't exist or you can't see it.");
  if (!row.can_manage) throw new HttpError(403, 'Only the person who created this challenge or a group admin can change it.');
  return row as { id: string; group_id: string; status: 'draft' | 'active' };
}

route('POST', '/api/groups/:groupId/challenges', async ({ q, params, body }) => {
  const input = challengeInput(body);
  const [challenge] = await q(
    `insert into challenges (group_id, title, description, starts_on, ends_on, created_by, status)
     values ($1, $2, $3, $4, $5, current_user_id(), 'draft')
     returning id`,
    [params.groupId, input.title, input.description, input.startsOn, input.endsOn],
  );
  for (const [i, p] of input.prompts.entries()) {
    await q('insert into prompts (challenge_id, position, title, description) values ($1, $2, $3, $4)', [
      challenge.id,
      i + 1,
      p.title,
      p.description,
    ]);
  }
  return { id: challenge.id };
});

route('PUT', '/api/challenges/:challengeId', async ({ q, params, body }) => {
  const challenge = await manageableChallenge(q, params.challengeId);
  const input = challengeInput(body);
  if (challenge.status === 'active' && input.prompts.length === 0) {
    throw badRequest('A launched challenge needs at least one prompt.');
  }

  await q('update challenges set title = $2, description = $3, starts_on = $4, ends_on = $5 where id = $1', [
    challenge.id,
    input.title,
    input.description,
    input.startsOn,
    input.endsOn,
  ]);

  const existing = await q<{ id: string; title: string; entry_count: number }>(
    `select p.id, p.title, (select count(distinct e.user_id)::int from entries e where e.prompt_id = p.id) as entry_count
     from prompts p where p.challenge_id = $1`,
    [challenge.id],
  );
  const existingIds = new Set(existing.map((p) => p.id));
  for (const p of input.prompts) {
    if (p.id && !existingIds.has(p.id)) throw badRequest('One of the prompts no longer exists. Reload and try again.');
  }

  // Remove prompts that were taken out, unless someone has already logged a book for them
  const keptIds = new Set(input.prompts.map((p) => p.id).filter(Boolean));
  const removed = existing.filter((p) => !keptIds.has(p.id));
  const blocked = removed.find((p) => p.entry_count > 0);
  if (blocked) {
    throw badRequest(
      `"${blocked.title}" can't be removed because ${blocked.entry_count === 1 ? 'someone has' : `${blocked.entry_count} people have`} logged a book for it.`,
    );
  }
  for (const p of removed) await q('delete from prompts where id = $1', [p.id]);

  // Update the rest in their new order, and add new ones
  for (const [i, p] of input.prompts.entries()) {
    if (p.id) {
      await q('update prompts set position = $2, title = $3, description = $4 where id = $1', [p.id, i + 1, p.title, p.description]);
    } else {
      await q('insert into prompts (challenge_id, position, title, description) values ($1, $2, $3, $4)', [
        challenge.id,
        i + 1,
        p.title,
        p.description,
      ]);
    }
  }
  return { id: challenge.id };
});

route('POST', '/api/challenges/:challengeId/launch', async ({ q, params }) => {
  const challenge = await manageableChallenge(q, params.challengeId);
  if (challenge.status === 'active') return { ok: true };
  const [{ n }] = await q('select count(*)::int as n from prompts where challenge_id = $1', [challenge.id]);
  if (n === 0) throw badRequest('Add at least one prompt before launching.');
  await q("update challenges set status = 'active', launched_at = now() where id = $1 and status = 'draft'", [challenge.id]);
  return { ok: true };
});

route('GET', '/api/challenges/:challengeId', async ({ q, params }) => {
  const [challenge] = await q(
    `select c.id, c.group_id, c.title, c.description, c.starts_on::text, c.ends_on::text, c.created_by,
            c.status, c.launched_at, can_manage_challenge(c.id) as can_manage,
            g.name as group_name
     from challenges c join groups g on g.id = c.group_id
     where c.id = $1`,
    [params.challengeId],
  );
  if (!challenge) throw notFound("This challenge doesn't exist or you're not in its group.");
  const prompts = await q(
    'select id, position, title, description from prompts where challenge_id = $1 order by position, created_at',
    [params.challengeId],
  );
  const entries = await q(
    `select e.id, e.prompt_id, e.user_id, e.finished_on::text, e.rating, e.notes, e.reread,
            json_build_object('id', b.id, 'title', b.title, 'author', b.author, 'cover_url', b.cover_url, 'open_library_key', b.open_library_key, 'cover_added_by', b.cover_added_by) as books,
            json_build_object('display_name', p.display_name) as profiles
     from entries e
     join books b on b.id = e.book_id
     join profiles p on p.id = e.user_id
     where e.challenge_id = $1
     order by e.created_at`,
    [params.challengeId],
  );
  const considerations = await q(
    `select c.id, c.prompt_id, c.user_id, c.reason, c.created_at, c.status, c.progress, c.started_on::text, c.reread,
            json_build_object('id', b.id, 'title', b.title, 'author', b.author, 'cover_url', b.cover_url, 'open_library_key', b.open_library_key, 'cover_added_by', b.cover_added_by) as books,
            json_build_object('display_name', p.display_name) as profiles
     from considerations c
     join books b on b.id = c.book_id
     join profiles p on p.id = c.user_id
     where c.challenge_id = $1
     order by c.created_at`,
    [params.challengeId],
  );
  const members = await q(
    `select m.user_id, m.role, m.joined_at,
            json_build_object('display_name', p.display_name, 'email', p.email, 'avatar', coalesce(p.avatar_thumb, p.avatar), 'avatar_preset', p.avatar_preset) as profiles
     from group_members m join profiles p on p.id = m.user_id
     where m.group_id = $1
     order by m.joined_at`,
    [challenge.group_id],
  );
  // Tags on the books read or considered in this challenge
  const bookTags = await q(
    `select bt.book_id, t.id, t.name, t.category, count(*)::int as count,
            bool_or(bt.user_id = current_user_id()) as mine
     from book_tags bt join tags t on t.id = bt.tag_id
     where bt.book_id in (select book_id from entries where challenge_id = $1
                          union select book_id from considerations where challenge_id = $1)
     group by bt.book_id, t.id
     order by count(*) desc, t.name`,
    [params.challengeId],
  );
  // Discussion: how many messages each prompt has (and per book), and how many are new to you
  const messageCounts = await q(
    `select m.prompt_id, m.book_id, count(*)::int as count,
            count(*) filter (where m.user_id <> current_user_id()
                               and m.created_at > coalesce(r.last_read_at, '-infinity'))::int as unread,
            -- a thread someone has just started: its first post came after you last opened it
            (count(*) filter (where m.user_id <> current_user_id()
                                and m.created_at > coalesce(r.last_read_at, '-infinity')) > 0
             and min(m.created_at) > coalesce(r.last_read_at, '-infinity')) as new_thread,
            case when b.id is null then null
                 else json_build_object('id', b.id, 'title', b.title, 'author', b.author, 'cover_url', b.cover_url, 'open_library_key', b.open_library_key, 'cover_added_by', b.cover_added_by) end as books
     from prompt_messages m
     left join books b on b.id = m.book_id
     left join prompt_message_reads r on r.prompt_id = m.prompt_id and r.user_id = current_user_id()
                                     and r.book_id is not distinct from m.book_id
     where m.challenge_id = $1
     group by m.prompt_id, m.book_id, b.id, r.last_read_at`,
    [params.challengeId],
  );
  // Thoughts people shared on finishing (the database already hides the private ones you may not see)
  const reflections = await q(
    `select r.id, r.user_id, r.thoughts, r.private, r.favorite_prompt_id, r.updated_at,
            case when b.id is null then null
                 else json_build_object('id', b.id, 'title', b.title, 'author', b.author, 'cover_url', b.cover_url, 'open_library_key', b.open_library_key, 'cover_added_by', b.cover_added_by) end as favorite_book,
            (select count(*)::int from reflection_comments k where k.reflection_id = r.id) as comment_count,
            (select count(*)::int from reflection_comments k
              where k.reflection_id = r.id and k.user_id <> current_user_id()
                and k.created_at > coalesce(rr.last_read_at, '-infinity')) as unread_count
     from challenge_reflections r
     left join books b on b.id = r.favorite_book_id
     left join reflection_comment_reads rr on rr.reflection_id = r.id and rr.user_id = current_user_id()
     where r.challenge_id = $1
     order by r.created_at`,
    [params.challengeId],
  );
  return { challenge, prompts, entries, considerations, members, bookTags, messageCounts, reflections };
});

/** Hand the challenge to another group member, who becomes its organiser. */
route('POST', '/api/challenges/:challengeId/transfer', async ({ q, params, body }) => {
  const newOwner = text(body.userId, 'New organiser', { max: 128, required: true });
  await q('select transfer_challenge($1, $2)', [params.challengeId, newOwner]);
  return { ok: true };
});

route('DELETE', '/api/challenges/:challengeId', async ({ q, params }) => {
  const rows = await q('delete from challenges where id = $1 returning group_id', [params.challengeId]);
  if (!rows.length) throw new HttpError(403, 'Only the person who created this challenge or a group admin can delete it.');
  return { groupId: rows[0].group_id };
});

/** Load a prompt you can see, with its challenge's status. */
async function visiblePrompt(q: Query, promptId: string) {
  const [prompt] = await q<{ challenge_id: string; status: 'draft' | 'active' }>(
    'select p.challenge_id, c.status from prompts p join challenges c on c.id = p.challenge_id where p.id = $1',
    [promptId],
  );
  if (!prompt) throw notFound('That prompt was not found.');
  return prompt;
}

/**
 * Find the book a request refers to: an existing book by id, or one picked from Open Library
 * or typed in by hand (added to the shared catalog, or reused if it's already there).
 */
async function resolveBook(q: Query, book: any): Promise<string> {
  if (typeof book !== 'object' || book === null) throw badRequest('Choose a book first.');
  if (typeof book.id === 'string') {
    if (!new RegExp(`^${UUID}$`).test(book.id)) throw badRequest('That book was not found.');
    const [existing] = await q('select id from books where id = $1', [book.id]);
    if (!existing) throw badRequest('That book was not found.');
    return existing.id;
  }
  const year = Number.isInteger(book.year) ? book.year : null;
  const coverUrl = text(book.coverUrl, 'Cover', { max: 500 });
  if (coverUrl && !coverUrl.startsWith('https://covers.openlibrary.org/')) throw badRequest('Unsupported cover image.');
  const [row] = await q('select upsert_book($1, $2, $3, $4, $5) as id', [
    text(book.title, 'Book title', { max: 300, required: true }),
    text(book.author, 'Author', { max: 300 }),
    coverUrl,
    text(book.openLibraryKey, 'Open Library key', { max: 100 }),
    year,
  ]);
  return row.id;
}

// Logging books. Several different books can count toward the same prompt.

const MAX_BOOKS_PER_PROMPT = 20;
const NOT_LAUNCHED = "This challenge hasn't been launched yet, so books can't be logged.";

function entryDetails(body: any) {
  return {
    finishedOn: date(body.finishedOn, 'Finished date'),
    rating: rating(body.rating),
    notes: text(body.notes, 'Notes', { max: 5000 }),
    reread: body.reread === true,
  };
}

/** Refuse a book you've already logged for this prompt (other than the entry being edited). */
async function checkNotLoggedTwice(q: Query, promptId: string, bookId: string, exceptEntryId: string | null) {
  const [dup] = await q(
    `select 1 from entries where prompt_id = $1 and user_id = current_user_id() and book_id = $2
       and ($3::uuid is null or id <> $3::uuid)`,
    [promptId, bookId, exceptEntryId],
  );
  if (dup) throw new HttpError(409, "You've already logged that book for this prompt.");
}

/** A book on your "considering" list for this prompt is read now, so take it off the list. */
async function graduateConsideration(q: Query, promptId: string, bookId: string) {
  await q('delete from considerations where prompt_id = $1 and user_id = current_user_id() and book_id = $2', [
    promptId,
    bookId,
  ]);
}

route('POST', '/api/prompts/:promptId/entries', async ({ q, params, body }) => {
  const prompt = await visiblePrompt(q, params.promptId);
  if (prompt.status !== 'active') throw badRequest(NOT_LAUNCHED);
  const bookId = await resolveBook(q, body.book);
  const details = entryDetails(body);
  await checkNotLoggedTwice(q, params.promptId, bookId, null);

  const [{ n }] = await q('select count(*)::int as n from entries where prompt_id = $1 and user_id = current_user_id()', [
    params.promptId,
  ]);
  if (n >= MAX_BOOKS_PER_PROMPT) throw badRequest(`You can log up to ${MAX_BOOKS_PER_PROMPT} books for one prompt.`);

  const [entry] = await q(
    `insert into entries (challenge_id, prompt_id, user_id, book_id, finished_on, rating, notes, reread)
     values ($1, $2, current_user_id(), $3, $4, $5, $6, $7)
     returning id`,
    [prompt.challenge_id, params.promptId, bookId, details.finishedOn, details.rating, details.notes, details.reread],
  );
  await graduateConsideration(q, params.promptId, bookId);
  return { id: entry.id, bookId };
});

route('PUT', '/api/entries/:entryId', async ({ q, params, body }) => {
  const [entry] = await q(
    `select e.id, e.prompt_id, c.status from entries e join challenges c on c.id = e.challenge_id
     where e.id = $1 and e.user_id = current_user_id()`,
    [params.entryId],
  );
  if (!entry) throw notFound('That logged book was not found. Reload and try again.');
  if (entry.status !== 'active') throw badRequest(NOT_LAUNCHED);
  const bookId = await resolveBook(q, body.book);
  const details = entryDetails(body);
  await checkNotLoggedTwice(q, entry.prompt_id, bookId, entry.id);

  await q(
    `update entries set book_id = $2, finished_on = $3, rating = $4, notes = $5, reread = $6, updated_at = now()
     where id = $1`,
    [entry.id, bookId, details.finishedOn, details.rating, details.notes, details.reread],
  );
  await graduateConsideration(q, entry.prompt_id, bookId);
  return { id: entry.id, bookId };
});

route('DELETE', '/api/entries/:entryId', async ({ q, params }) => {
  await q('delete from entries where id = $1 and user_id = current_user_id()', [params.entryId]);
  return { ok: true };
});

// Considering: books you might read for a prompt, with why. Everyone who can see the
// challenge sees everyone's lists; you change only your own.

const MAX_CONSIDERING_PER_PROMPT = 20;

route('POST', '/api/prompts/:promptId/considerations', async ({ q, params, body }) => {
  const prompt = await visiblePrompt(q, params.promptId);
  const bookId = await resolveBook(q, body.book);
  const reason = text(body.reason, 'Why it might fit', { max: 2000 });
  // Optionally start reading it now, with a rough progress
  const reading = body.reading === true;
  const progress = reading ? percent(body.progress ?? 0) : null;
  const reread = reading && body.reread === true;

  const [{ n }] = await q(
    'select count(*)::int as n from considerations where prompt_id = $1 and user_id = current_user_id() and book_id <> $2',
    [params.promptId, bookId],
  );
  if (n >= MAX_CONSIDERING_PER_PROMPT) {
    throw badRequest(`You can consider up to ${MAX_CONSIDERING_PER_PROMPT} books per prompt. Remove one to add another.`);
  }

  // Adding a book that's already on your list for this prompt just updates the reason
  // (and starts it, if asked to)
  const [row] = await q(
    `insert into considerations (challenge_id, prompt_id, user_id, book_id, reason, status, progress, started_on, reread)
     values ($1, $2, current_user_id(), $3, $4, $5::text, $6::smallint, case when $5::text = 'reading' then current_date end, $7::boolean)
     on conflict (prompt_id, user_id, book_id) do update
       set reason = coalesce(excluded.reason, considerations.reason),
           status = case when excluded.status = 'reading' then 'reading' else considerations.status end,
           progress = case when excluded.status = 'reading' then excluded.progress else considerations.progress end,
           started_on = case when excluded.status = 'reading'
                             then coalesce(considerations.started_on, current_date) else considerations.started_on end,
           reread = case when excluded.status = 'reading' then excluded.reread else considerations.reread end,
           updated_at = now()
     returning id`,
    [prompt.challenge_id, params.promptId, bookId, reason, reading ? 'reading' : 'considering', progress, reread],
  );
  return { id: row.id, bookId };
});

route('PUT', '/api/considerations/:considerationId', async ({ q, params, body }) => {
  const [existing] = await q('select id, prompt_id from considerations where id = $1 and user_id = current_user_id()', [
    params.considerationId,
  ]);
  if (!existing) throw notFound("That book isn't on your list any more.");
  const bookId = await resolveBook(q, body.book);
  const reason = text(body.reason, 'Why it might fit', { max: 2000 });

  const [duplicate] = await q(
    'select id from considerations where prompt_id = $1 and user_id = current_user_id() and book_id = $2 and id <> $3',
    [existing.prompt_id, bookId, existing.id],
  );
  if (duplicate) throw new HttpError(409, "That book is already on your list for this prompt.");

  await q('update considerations set book_id = $2, reason = $3, updated_at = now() where id = $1', [
    existing.id,
    bookId,
    reason,
  ]);
  return { id: existing.id, bookId };
});

route('DELETE', '/api/considerations/:considerationId', async ({ q, params }) => {
  await q('delete from considerations where id = $1 and user_id = current_user_id()', [params.considerationId]);
  return { ok: true };
});

// Reading in progress: a book on your list that you've started, with a rough percentage.
// Logging it as read takes it off the list (see graduateConsideration), which ends the reading.

/** Start reading a book on your list, or update how far through it you are */
route('PUT', '/api/considerations/:considerationId/reading', async ({ q, params, body }) => {
  const progress = percent(body.progress);
  // Optional: leave the re-read mark alone when the request doesn't say
  const reread = typeof body.reread === 'boolean' ? body.reread : null;
  const [existing] = await q(
    'select id, challenge_id, book_id from considerations where id = $1 and user_id = current_user_id()',
    [params.considerationId],
  );
  if (!existing) throw notFound("That book isn't on your list any more.");
  // The same book counting for two prompts of this challenge moves along together
  await q(
    `update considerations
     set status = 'reading', progress = $2, started_on = coalesce(started_on, current_date),
         reading_started_at = coalesce(reading_started_at, now()),
         reread = coalesce($5::boolean, reread), updated_at = now()
     where user_id = current_user_id() and challenge_id = $3 and book_id = $4
       and (id = $1 or status = 'reading')`,
    [existing.id, progress, existing.challenge_id, existing.book_id, reread],
  );
  return { id: existing.id };
});

/** Stop reading: the book goes back to being one you're considering */
route('DELETE', '/api/considerations/:considerationId/reading', async ({ q, params }) => {
  await q(
    `update considerations set status = 'considering', progress = null, started_on = null, reading_started_at = null, reread = false, updated_at = now()
     where id = $1 and user_id = current_user_id()`,
    [params.considerationId],
  );
  return { ok: true };
});

// Discussion: each prompt has a general thread (how to read the prompt) and one thread per book,
// which lives under that book. A message can be marked as containing spoilers. Everyone who can
// see the challenge can read and write; you edit your own, and you delete your own (organisers
// and group admins can delete any).

const MAX_MESSAGES_SHOWN = 500;

function messageInput(body: any) {
  return {
    text: text(body.body, 'Message', { max: 4000, required: true })!,
    spoiler: body.spoiler === true,
  };
}

async function checkMessageBook(q: Query, bookId: string) {
  const [book] = await q('select id from books where id = $1', [bookId]);
  if (!book) throw notFound('That book was not found.');
}

/** Note that you have opened a thread (bookId null: the prompt's general thread) */
async function markMessagesRead(q: Query, promptId: string, bookId: string | null) {
  await q(
    `insert into prompt_message_reads (prompt_id, user_id, book_id, last_read_at)
     values ($1, current_user_id(), $2::uuid, now())
     on conflict (prompt_id, user_id, book_id) do update set last_read_at = now()`,
    [promptId, bookId],
  );
}

async function listMessages(q: Query, promptId: string, bookId: string | null) {
  await visiblePrompt(q, promptId);
  const messages = await q(
    `select * from (
       select m.id, m.prompt_id, m.user_id, m.body, m.spoiler, m.created_at, m.edited_at,
              json_build_object('display_name', p.display_name) as profiles
       from prompt_messages m
       join profiles p on p.id = m.user_id
       where m.prompt_id = $1 and m.book_id is not distinct from $2::uuid
       order by m.created_at desc
       limit ${MAX_MESSAGES_SHOWN}) latest
     order by created_at`,
    [promptId, bookId],
  );
  await markMessagesRead(q, promptId, bookId);
  return messages;
}

async function postMessage(q: Query, promptId: string, bookId: string | null, body: any) {
  const prompt = await visiblePrompt(q, promptId);
  const input = messageInput(body);
  const [row] = await q(
    `insert into prompt_messages (challenge_id, prompt_id, user_id, book_id, body, spoiler)
     values ($1, $2, current_user_id(), $3, $4, $5)
     returning id`,
    [prompt.challenge_id, promptId, bookId, input.text, input.spoiler],
  );
  await markMessagesRead(q, promptId, bookId);
  return { id: row.id };
}

// The prompt's general thread
route('GET', '/api/prompts/:promptId/messages', async ({ q, params }) => listMessages(q, params.promptId, null));
route('POST', '/api/prompts/:promptId/messages', async ({ q, params, body }) => postMessage(q, params.promptId, null, body));

// One book's thread on a prompt
route('GET', '/api/prompts/:promptId/books/:bookId/messages', async ({ q, params }) => {
  await checkMessageBook(q, params.bookId);
  return listMessages(q, params.promptId, params.bookId);
});
route('POST', '/api/prompts/:promptId/books/:bookId/messages', async ({ q, params, body }) => {
  await checkMessageBook(q, params.bookId);
  return postMessage(q, params.promptId, params.bookId, body);
});

route('PUT', '/api/messages/:messageId', async ({ q, params, body }) => {
  const input = messageInput(body);
  const rows = await q(
    `update prompt_messages set body = $2, spoiler = $3, edited_at = now()
     where id = $1 and user_id = current_user_id() returning id`,
    [params.messageId, input.text, input.spoiler],
  );
  if (!rows.length) throw new HttpError(403, 'You can only edit your own messages.');
  return { id: rows[0].id };
});

route('DELETE', '/api/messages/:messageId', async ({ q, params }) => {
  const rows = await q('delete from prompt_messages where id = $1 returning id', [params.messageId]);
  if (!rows.length) throw new HttpError(403, 'You can only delete your own messages (organisers and group admins can delete any).');
  return { ok: true };
});

// Thoughts on a finished challenge. When you have logged a book for every prompt you can share what
// you thought: a favourite book (one you logged), a favourite prompt and some thoughts. The whole
// group can read and comment on them, unless you keep them private (then only you and the
// challenge's organiser and group admins can). The database enforces who may see and write.

route('PUT', '/api/challenges/:challengeId/reflection', async ({ q, params, body }) => {
  const [challenge] = await q<{ status: 'draft' | 'active' }>('select status from challenges where id = $1', [params.challengeId]);
  if (!challenge) throw notFound("This challenge doesn't exist or you're not in its group.");
  if (challenge.status !== 'active') throw badRequest('This challenge has not been launched yet.');
  const [finished] = await q<{ done: boolean }>('select has_finished_challenge($1, current_user_id()) as done', [params.challengeId]);
  if (!finished?.done) throw badRequest('Finish every prompt first, then you can share your thoughts.');

  const thoughts = text(body.thoughts, 'Your thoughts', { max: 4000 });
  const favoriteBook = typeof body.favoriteBookId === 'string' && body.favoriteBookId ? body.favoriteBookId : null;
  const favoritePrompt = typeof body.favoritePromptId === 'string' && body.favoritePromptId ? body.favoritePromptId : null;
  if (!thoughts && !favoriteBook && !favoritePrompt) {
    throw badRequest('Say something about the challenge, or pick a favourite book or prompt.');
  }
  if (favoriteBook) {
    const rows = await q('select 1 from entries where challenge_id = $1 and user_id = current_user_id() and book_id = $2 limit 1', [
      params.challengeId,
      favoriteBook,
    ]);
    if (!rows.length) throw badRequest('Your favourite book has to be one you logged in this challenge.');
  }
  if (favoritePrompt) {
    const rows = await q('select 1 from prompts where id = $1 and challenge_id = $2', [favoritePrompt, params.challengeId]);
    if (!rows.length) throw badRequest('That prompt is not part of this challenge.');
  }

  const [row] = await q(
    `insert into challenge_reflections (challenge_id, user_id, thoughts, favorite_book_id, favorite_prompt_id, private)
     values ($1, current_user_id(), $2, $3, $4, $5)
     on conflict (challenge_id, user_id) do update
       set thoughts = excluded.thoughts, favorite_book_id = excluded.favorite_book_id,
           favorite_prompt_id = excluded.favorite_prompt_id, private = excluded.private, updated_at = now()
     returning id`,
    [params.challengeId, thoughts, favoriteBook, favoritePrompt, body.private === true],
  );
  return { id: row.id };
});

route('DELETE', '/api/challenges/:challengeId/reflection', async ({ q, params }) => {
  await q('delete from challenge_reflections where challenge_id = $1 and user_id = current_user_id()', [params.challengeId]);
  return { ok: true };
});

/** Note that you have opened the comments on someone's thoughts */
async function markReflectionRead(q: Query, reflectionId: string) {
  await q(
    `insert into reflection_comment_reads (reflection_id, user_id, last_read_at)
     values ($1, current_user_id(), now())
     on conflict (reflection_id, user_id) do update set last_read_at = now()`,
    [reflectionId],
  );
}

// Comments on someone's thoughts
route('GET', '/api/reflections/:reflectionId/comments', async ({ q, params }) => {
  const [reflection] = await q('select id from challenge_reflections where id = $1', [params.reflectionId]);
  if (!reflection) throw notFound('Those thoughts were not found, or are private.');
  const comments = await q(
    `select * from (
       select k.id, k.user_id, k.body, k.spoiler, k.created_at, k.edited_at,
              json_build_object('display_name', p.display_name) as profiles
       from reflection_comments k
       join profiles p on p.id = k.user_id
       where k.reflection_id = $1
       order by k.created_at desc
       limit ${MAX_MESSAGES_SHOWN}) latest
     order by created_at`,
    [params.reflectionId],
  );
  await markReflectionRead(q, params.reflectionId);
  return comments;
});

route('POST', '/api/reflections/:reflectionId/comments', async ({ q, params, body }) => {
  const [reflection] = await q('select id from challenge_reflections where id = $1', [params.reflectionId]);
  if (!reflection) throw notFound('Those thoughts were not found, or are private.');
  const input = messageInput(body);
  const [row] = await q(
    'insert into reflection_comments (reflection_id, user_id, body, spoiler) values ($1, current_user_id(), $2, $3) returning id',
    [params.reflectionId, input.text, input.spoiler],
  );
  await markReflectionRead(q, params.reflectionId);
  return { id: row.id };
});

route('PUT', '/api/reflection-comments/:commentId', async ({ q, params, body }) => {
  const input = messageInput(body);
  const rows = await q(
    'update reflection_comments set body = $2, spoiler = $3, edited_at = now() where id = $1 and user_id = current_user_id() returning id',
    [params.commentId, input.text, input.spoiler],
  );
  if (!rows.length) throw new HttpError(403, 'You can only edit your own comments.');
  return { id: rows[0].id };
});

route('DELETE', '/api/reflection-comments/:commentId', async ({ q, params }) => {
  const rows = await q('delete from reflection_comments where id = $1 returning id', [params.commentId]);
  if (!rows.length) {
    throw new HttpError(403, 'You can only delete your own comments (the author of the thoughts, organisers and group admins can delete any).');
  }
  return { ok: true };
});

// A person's profile: their groups, challenges, and the books they've read, are reading or are
// considering. The database's access rules decide what you may see, so for someone else it's only
// what you share with them (groups you're both in, and those challenges' books). Their email is
// never included.

route('GET', '/api/people/:userId', async ({ q, params }) => {
  const [person] = await q(
    `select p.id, p.display_name, p.avatar, p.avatar_preset, p.featured_note,
            case when b.id is null then null
                 else json_build_object('id', b.id, 'title', b.title, 'author', b.author, 'cover_url', b.cover_url, 'open_library_key', b.open_library_key, 'cover_added_by', b.cover_added_by) end as featured_book
     from profiles p left join books b on b.id = p.featured_book_id
     where p.id = $1`,
    [params.userId],
  );
  if (!person) throw notFound("This person doesn't exist, or you don't share a group with them.");

  const groups = await q(
    `select g.id, g.name, g.description, m.role,
            (select count(*)::int from group_members x where x.group_id = g.id) as member_count
     from groups g join group_members m on m.group_id = g.id and m.user_id = $1
     order by g.created_at`,
    [person.id],
  );

  // Challenges in those groups, with how far this person has got in each
  const challenges = await q(
    `select c.id, c.group_id, c.title, c.status, c.starts_on::text, c.ends_on::text, g.name as group_name,
            (select count(*)::int from prompts p where p.challenge_id = c.id) as prompt_count,
            (select count(distinct e.prompt_id)::int from entries e
             where e.challenge_id = c.id and e.user_id = $1) as read_count,
            (select count(distinct k.prompt_id)::int from considerations k
             where k.challenge_id = c.id and k.user_id = $1 and k.status = 'reading'
               and not exists (select 1 from entries e where e.prompt_id = k.prompt_id and e.user_id = $1)) as reading_count,
            (select count(distinct k.prompt_id)::int from considerations k
             where k.challenge_id = c.id and k.user_id = $1 and k.status = 'considering'
               and not exists (select 1 from entries e where e.prompt_id = k.prompt_id and e.user_id = $1)) as considering_count
     from challenges c join groups g on g.id = c.group_id
     where c.group_id in (select group_id from group_members where user_id = $1)
     order by (c.status = 'draft') desc, c.created_at desc`,
    [person.id],
  );

  const entries = await q(
    `select e.id, e.finished_on::text, e.rating, e.notes, e.reread, e.created_at,
            json_build_object('id', b.id, 'title', b.title, 'author', b.author, 'cover_url', b.cover_url, 'open_library_key', b.open_library_key, 'cover_added_by', b.cover_added_by) as books,
            pr.id as prompt_id, pr.title as prompt_title, c.id as challenge_id, c.title as challenge_title
     from entries e
     join books b on b.id = e.book_id
     join prompts pr on pr.id = e.prompt_id
     join challenges c on c.id = e.challenge_id
     where e.user_id = $1
     order by coalesce(e.finished_on, e.created_at::date) desc, e.created_at desc`,
    [person.id],
  );

  const considerations = await q(
    `select k.id, k.status, k.progress, k.started_on::text, k.reread, k.reason, k.created_at,
            json_build_object('id', b.id, 'title', b.title, 'author', b.author, 'cover_url', b.cover_url, 'open_library_key', b.open_library_key, 'cover_added_by', b.cover_added_by) as books,
            pr.id as prompt_id, pr.title as prompt_title, c.id as challenge_id, c.title as challenge_title
     from considerations k
     join books b on b.id = k.book_id
     join prompts pr on pr.id = k.prompt_id
     join challenges c on c.id = k.challenge_id
     where k.user_id = $1
     order by k.created_at desc`,
    [person.id],
  );

  return { person, groups, challenges, entries, considerations };
});

// Tags. A suggested library (db/tags_seed.sql) plus tags people add. Each person tags books
// separately; a book's tags are shown with how many people chose each one.

const MAX_TAGS_PER_BOOK = 30;

/** Every tag, with how many books carry it */
route('GET', '/api/tags', async ({ q }) =>
  q(`
    select t.id, t.name, t.category, t.suggested, t.position,
           (select count(distinct bt.book_id)::int from book_tags bt where bt.tag_id = t.id) as book_count
    from tags t
    order by t.name`),
);

/** Add your own tag (or get the existing one with the same name) */
route('POST', '/api/tags', async ({ q, body }) => {
  const name = text(body.name, 'Tag', { max: 40, required: true })!.replace(/\s+/g, ' ');
  const slug = name.toLowerCase();
  await q(
    `insert into tags (name, slug, category, suggested, created_by)
     values ($1, $2, 'custom', false, current_user_id())
     on conflict (slug) do nothing`,
    [name, slug],
  );
  const [tag] = await q('select id, name, category, suggested, position from tags where slug = $1', [slug]);
  return { ...tag, book_count: 0 };
});

// Covers. A cover can only be added to a book that has none; after that only the person who added
// it, or a site admin, can change or remove it (the database function enforces this).

/** Choose a cover from Open Library */
route('PUT', '/api/books/:bookId/cover', async ({ q, params, body }) => {
  const url = text(body.coverUrl, 'Cover', { max: 200, required: true })!;
  if (!new RegExp('^https://covers[.]openlibrary[.]org/b/id/[0-9]{1,12}-M[.]jpg$').test(url)) throw badRequest('That cover is not valid.');
  await q('select set_book_cover($1, $2)', [params.bookId, url]);
  return { ok: true };
});

/** Upload a cover: a small JPEG (the app crops it to 300 x 450 first) */
route('POST', '/api/books/:bookId/cover-image', async ({ q, params, body }) => {
  const image = body.image;
  if (typeof image !== 'string' || !new RegExp('^data:image/jpeg;base64,[A-Za-z0-9+/=]+$').test(image)) {
    throw badRequest('The cover must be a JPEG image.');
  }
  if (image.length > 120_000) throw badRequest('That picture is too large.');
  await q('select upload_book_cover($1, $2)', [params.bookId, image]);
  return { ok: true };
});

/** Take a cover off, so the book counts as missing one again */
route('DELETE', '/api/books/:bookId/cover', async ({ q, params }) => {
  await q('select remove_book_cover($1)', [params.bookId]);
  return { ok: true };
});

/** A book's tags: how many people chose each, and whether you did */
async function bookTagSummary(q: Query, bookId: string) {
  return q(
    `select t.id, t.name, t.category, count(*)::int as count, bool_or(bt.user_id = current_user_id()) as mine
     from book_tags bt join tags t on t.id = bt.tag_id
     where bt.book_id = $1
     group by t.id
     order by count(*) desc, t.name`,
    [bookId],
  );
}

route('GET', '/api/books/:bookId/tags', async ({ q, params }) => bookTagSummary(q, params.bookId));

/** Replace your tags on a book */
/** Has this person logged this book before (in any challenge)? Used to pre-tick "re-read". */
route('GET', '/api/books/:bookId/read-before', async ({ q, params }) => {
  const [row] = await q(
    'select exists(select 1 from entries where book_id = $1 and user_id = current_user_id()) as read_before',
    [params.bookId],
  );
  return { readBefore: row.read_before };
});

route('PUT', '/api/books/:bookId/my-tags', async ({ q, params, body }) => {
  const raw = Array.isArray(body.tagIds) ? body.tagIds : null;
  if (!raw) throw badRequest('tagIds must be a list.');
  if (!raw.every((id: unknown) => typeof id === 'string' && new RegExp(`^${UUID}$`).test(id))) {
    throw badRequest('One of the tags is not valid.');
  }
  const tagIds = [...new Set(raw as string[])];
  if (tagIds.length > MAX_TAGS_PER_BOOK) throw badRequest(`You can put up to ${MAX_TAGS_PER_BOOK} tags on a book.`);

  const [book] = await q('select id from books where id = $1', [params.bookId]);
  if (!book) throw notFound('That book was not found.');

  await q('delete from book_tags where book_id = $1 and user_id = current_user_id() and not (tag_id = any($2::uuid[]))', [
    book.id,
    tagIds,
  ]);
  await q(
    `insert into book_tags (book_id, tag_id, user_id)
     select $1, t.id, current_user_id() from tags t where t.id = any($2::uuid[])
     on conflict do nothing`,
    [book.id, tagIds],
  );
  return bookTagSummary(q, book.id);
});

/**
 * Find books by tags (books carrying all of them) and/or title or author text.
 * With no filters: books with tags, or read or considered in your groups, most recent first.
 * Each result lists its tags and who in your groups read or is considering it.
 */
route('POST', '/api/books/search', async ({ q, body }) => {
  const tagIds = Array.isArray(body.tagIds)
    ? body.tagIds.filter((id: unknown) => typeof id === 'string' && new RegExp(`^${UUID}$`).test(id)).slice(0, 20)
    : [];
  const words = text(body.q, 'Search', { max: 200 });
  const like = words ? `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;

  return q(
    `select b.id, b.title, b.author, b.cover_url, b.open_library_key, b.cover_added_by,
            coalesce((select json_agg(x order by x.count desc, x.name) from (
                select t.id, t.name, t.category, count(*)::int as count, bool_or(bt.user_id = current_user_id()) as mine
                from book_tags bt join tags t on t.id = bt.tag_id
                where bt.book_id = b.id group by t.id) x), '[]') as tags,
            coalesce((select json_agg(r order by r.created_at desc) from (
                select e.created_at, e.rating, e.reread, p.display_name, pr.title as prompt_title,
                       c.id as challenge_id, c.title as challenge_title
                from entries e
                join profiles p on p.id = e.user_id
                join prompts pr on pr.id = e.prompt_id
                join challenges c on c.id = e.challenge_id
                where e.book_id = b.id
                order by e.created_at desc limit 10) r), '[]') as reads,
            coalesce((select json_agg(r order by r.created_at desc) from (
                select k.created_at, k.reason, p.display_name, pr.title as prompt_title,
                       c.id as challenge_id, c.title as challenge_title
                from considerations k
                join profiles p on p.id = k.user_id
                join prompts pr on pr.id = k.prompt_id
                join challenges c on c.id = k.challenge_id
                where k.book_id = b.id
                order by k.created_at desc limit 10) r), '[]') as considering,
            (select count(*)::int from prompt_messages m where m.book_id = b.id) as discussion_count,
            coalesce((select json_agg(d order by d.created_at desc) from (
                select m.id, m.body, m.spoiler, m.created_at, m.user_id, p.display_name, m.prompt_id,
                       pr.title as prompt_title, c.id as challenge_id, c.title as challenge_title
                from prompt_messages m
                join profiles p on p.id = m.user_id
                join prompts pr on pr.id = m.prompt_id
                join challenges c on c.id = m.challenge_id
                where m.book_id = b.id
                order by m.created_at desc limit 3) d), '[]') as discussions
     from books b
     where (cardinality($1::uuid[]) = 0
            or (select count(distinct bt.tag_id) from book_tags bt
                where bt.book_id = b.id and bt.tag_id = any($1::uuid[])) = cardinality($1::uuid[]))
       and ($2::text is null or b.title ilike $2 or b.author ilike $2)
       and (cardinality($1::uuid[]) > 0 or $2::text is not null
            or exists (select 1 from book_tags bt where bt.book_id = b.id)
            or exists (select 1 from entries e where e.book_id = b.id)
            or exists (select 1 from considerations k where k.book_id = b.id)
            or exists (select 1 from prompt_messages m where m.book_id = b.id))
     order by greatest(
       (select max(created_at) from prompt_messages where book_id = b.id),
       (select max(created_at) from book_tags where book_id = b.id),
       (select max(created_at) from entries where book_id = b.id),
       (select max(created_at) from considerations where book_id = b.id),
       b.created_at) desc
     limit 60`,
    [tagIds, like],
  );
});

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export async function handle(req: ApiRequest): Promise<ApiResponse> {
  try {
    const path = req.path.split('?')[0].replace(/\/+$/, '') || '/';
    if (path === '/api/health') return { status: 200, body: { ok: true } };

    // An uploaded cover picture. Public (no sign-in) so it can be used as an image address; the
    // book's id is not guessable and covers are not private.
    const coverMatch = req.method.toUpperCase() === 'GET' ? new RegExp(`^/api/covers/${UUID}$`).exec(path) : null;
    if (coverMatch) {
      const [row] = await asPublic((q) => q('select book_cover_image($1) as image', [coverMatch[1]]));
      const image: string | undefined = row?.image;
      if (!image) return { status: 404, body: { error: 'No cover.' } };
      return {
        status: 200,
        // The address changes whenever the cover does (?v=...), so it can be kept for a long time
        binary: { contentType: 'image/jpeg', base64: image.slice(image.indexOf(',') + 1), cacheSeconds: 31_536_000 },
      };
    }

    let matched: { handler: Handler; params: Params } | null = null;
    let pathExists = false;
    for (const [method, pattern, keys, handler] of routes) {
      const m = pattern.exec(path);
      if (!m) continue;
      pathExists = true;
      if (method !== req.method.toUpperCase()) continue;
      matched = { handler, params: Object.fromEntries(keys.map((k, i) => [k, m[i + 1]])) };
      break;
    }
    if (!matched) return { status: pathExists ? 405 : 404, body: { error: pathExists ? 'Method not allowed' : 'Not found' } };

    let body: any = {};
    if (req.body) {
      if (req.body.length > 150_000) throw badRequest('Request is too large.');
      try {
        body = JSON.parse(req.body);
      } catch {
        throw badRequest('Request body must be JSON.');
      }
      if (typeof body !== 'object' || body === null) throw badRequest('Request body must be a JSON object.');
    }

    const userId = await verifyRequest(req.headers['authorization']);
    const { handler, params } = matched;
    const result = await asUser(userId, async (q) => {
      await noteVisit(q);
      return handler({ q, params, body });
    });
    return { status: 200, body: result };
  } catch (e: any) {
    if (e instanceof HttpError) return { status: e.status, body: { error: e.message } };
    console.error(e);
    return { status: 500, body: { error: 'Something went wrong. Please try again.' } };
  }
}
