import { FormEvent, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useMe, useOpenTutorial } from '../App';
import { useAsync } from '../lib/useAsync';
import { timeAgo } from '../components/ChatMessage';
import type { UnreadDiscussion } from '../lib/types';

interface GroupRow {
  id: string;
  name: string;
  description: string | null;
  member_count: number;
  challenge_count: number;
}

/** Where a discussion in the "New in discussions" list opens (the challenge page, at that thread) */
function discussionLink(d: UnreadDiscussion) {
  const base = `/challenges/${d.challenge_id}`;
  if (d.kind === 'reflection') return `${base}?thoughts=${d.reflection_id}`;
  if (d.kind === 'book') return `${base}?discuss=${d.prompt_id}&book=${d.book_id}`;
  return `${base}?discuss=${d.prompt_id}`;
}

/** What the discussion is about, from the group down: "Group › Challenge › Prompt › Book" */
function discussionPath(d: UnreadDiscussion, myId: string) {
  const tail =
    d.kind === 'reflection'
      ? [d.reflection_user_id === myId ? 'Your thoughts on finishing' : `${d.reflection_owner ?? 'Someone'}’s thoughts on finishing`]
      : [d.prompt_title, d.kind === 'book' ? d.book_title : null];
  return [d.group_name, d.challenge_title, ...tail].filter(Boolean).join(' › ');
}

export default function Home() {
  const navigate = useNavigate();
  const me = useMe();
  const openTutorial = useOpenTutorial();
  const groups = useAsync(() => api<GroupRow[]>('/api/groups'), []);
  // Discussions with posts you haven't read. A failure here just hides the list: it isn't worth an error.
  const unread = useAsync(() => api<UnreadDiscussion[]>('/api/me/unread-discussions'), []);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function createGroup(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const { id } = await api<{ id: string }>('/api/groups', { method: 'POST', body: { name, description } });
      navigate(`/groups/${id}`);
    } catch (err: any) {
      setError(err.message);
      setCreating(false);
    }
  }

  return (
    <>
      {unread.data && unread.data.length > 0 && (
        <section className="card new-discussions" aria-labelledby="new-discussions-heading">
          <h2 id="new-discussions-heading">New in discussions</h2>
          <ul>
            {unread.data.map((d) => (
              <li key={`${d.kind}:${d.prompt_id ?? ''}:${d.book_id ?? ''}:${d.reflection_id ?? ''}`}>
                <Link to={discussionLink(d)} className="new-discussion-link">
                  <span className="new-discussion-path">{discussionPath(d, me.id)}</span>
                  <span className="new-discussion-meta small muted">
                    {d.last_author ? `${d.last_author} · ` : ''}
                    {timeAgo(d.last_at)}
                  </span>
                  <span className={d.new_thread ? 'badge new-badge' : 'new-count'}>
                    {d.new_thread ? 'New discussion' : `${d.unread} new`}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <h1>Your groups</h1>
      {groups.loading && <p className="muted">Loading…</p>}
      {groups.error && <p className="error">{groups.error}</p>}
      {groups.data && groups.data.length === 0 && (
        <p className="muted">
          You're not in any groups yet. Create one below, or ask someone for an invite link. Books are logged inside a
          group's challenges.{' '}
          <button className="link" onClick={openTutorial}>How it works</button>
        </p>
      )}
      <div className="cards">
        {groups.data?.map((g) => (
          <Link key={g.id} to={`/groups/${g.id}`} className="card card-link">
            <div className="strip">
              <span>
                {g.member_count} {g.member_count === 1 ? 'member' : 'members'} · {g.challenge_count}{' '}
                {g.challenge_count === 1 ? 'challenge' : 'challenges'}
              </span>
            </div>
            <h3>{g.name}</h3>
            {g.description && <p className="muted">{g.description}</p>}
          </Link>
        ))}
      </div>

      <section className="card">
        <h2>Create a group</h2>
        <form onSubmit={createGroup} className="form">
          <label>
            Group name
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. The Book Ladies" required maxLength={100} />
          </label>
          <label>
            Description <span className="muted">(optional)</span>
            <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Who's in it, what it's for" />
          </label>
          {error && <p className="error">{error}</p>}
          <button className="primary" disabled={creating || !name.trim()}>
            {creating ? 'Creating…' : 'Create group'}
          </button>
        </form>
      </section>
    </>
  );
}
