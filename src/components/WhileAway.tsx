import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useMe } from '../App';
import { useAsync } from '../lib/useAsync';
import { timeAgo } from './ChatMessage';
import PersonLink from './PersonLink';
import type { ActivityFeed, ActivityItem, UnreadDiscussion } from '../lib/types';

/** Where a discussion in the list opens (the challenge page, at that thread) */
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

/** One line of the list: what happened, where it happened, and when */
interface Line {
  key: string;
  at: string;
  /** The sentence, as a person link followed by plain text and links */
  what: ReactNode;
  where: string;
}

/** Turn activity into lines. One person adding several books to their list in one challenge is a single line. */
function activityLines(items: ActivityItem[]): Line[] {
  const lines: Line[] = [];
  const lists = new Map<string, { first: ActivityItem; count: number }>();

  for (const a of items) {
    const who = <PersonLink id={a.actor_id} name={a.actor_name} />;
    const challenge = a.challenge_id ? `/challenges/${a.challenge_id}` : null;
    const where = [a.group_name, a.challenge_title].filter(Boolean).join(' › ');
    const book = a.book_title ? (
      <Link to={challenge ?? `/groups/${a.group_id}`}>
        <em>{a.book_title}</em>
      </Link>
    ) : null;
    const prompt = a.prompt_title ? <> for “{a.prompt_title}”</> : null;

    switch (a.kind) {
      case 'finished':
        lines.push({
          key: `finished:${a.actor_id}:${a.prompt_id}:${a.book_id}`,
          at: a.at,
          where,
          what: (
            <>
              {who} finished {book}
              {a.reread && ' (a re-read)'}
              {prompt}
              {a.rating ? <span className="activity-stars" aria-label={`${a.rating} out of 5 stars`}> {'★'.repeat(a.rating)}</span> : null}
            </>
          ),
        });
        break;
      case 'completed':
        lines.push({
          key: `completed:${a.actor_id}:${a.challenge_id}`,
          at: a.at,
          where,
          what: (
            <>
              {who} finished every prompt in <Link to={challenge!}>{a.challenge_title}</Link>
            </>
          ),
        });
        break;
      case 'thoughts':
        lines.push({
          key: `thoughts:${a.reflection_id}`,
          at: a.at,
          where,
          what: (
            <>
              {who} shared{' '}
              <Link to={`${challenge}?thoughts=${a.reflection_id}`}>their thoughts on finishing</Link> {a.challenge_title}
            </>
          ),
        });
        break;
      case 'reading':
        lines.push({
          key: `reading:${a.actor_id}:${a.prompt_id}:${a.book_id}`,
          at: a.at,
          where,
          what: (
            <>
              {who} started reading {book}
              {a.reread && ' (a re-read)'}
              {prompt}
            </>
          ),
        });
        break;
      case 'considering': {
        // Newest first, so the first one seen sets where the combined line goes in the list
        const k = `${a.actor_id}:${a.challenge_id}`;
        const group = lists.get(k);
        if (group) {
          group.count += 1;
        } else {
          lists.set(k, { first: a, count: 1 });
          lines.push({ key: `considering:${k}`, at: a.at, where, what: null });
        }
        break;
      }
      case 'joined':
        lines.push({
          key: `joined:${a.actor_id}:${a.group_id}`,
          at: a.at,
          where: '',
          what: (
            <>
              {who} joined <Link to={`/groups/${a.group_id}`}>{a.group_name}</Link>
            </>
          ),
        });
        break;
      case 'launched':
        lines.push({
          key: `launched:${a.challenge_id}`,
          at: a.at,
          where: a.group_name,
          what: (
            <>
              {who} launched <Link to={challenge!}>{a.challenge_title}</Link>
            </>
          ),
        });
        break;
    }
  }

  // Fill in the combined "added to their list" lines now that each one's count is known
  return lines.map((line) => {
    if (!line.key.startsWith('considering:')) return line;
    const { first: a, count } = lists.get(line.key.slice('considering:'.length))!;
    const who = <PersonLink id={a.actor_id} name={a.actor_name} />;
    const challenge = `/challenges/${a.challenge_id}`;
    return {
      ...line,
      what:
        count === 1 ? (
          <>
            {who} is thinking about{' '}
            <Link to={challenge}>
              <em>{a.book_title}</em>
            </Link>{' '}
            for “{a.prompt_title}”
          </>
        ) : (
          <>
            {who} added <Link to={challenge}>{count} books</Link> to their list
          </>
        ),
    };
  });
}

const SHOWN_FIRST = 10;

/**
 * Home's "While you were away": discussions with posts you haven't read, then what other people have
 * done in your groups since you were last here. Hidden when there is nothing; a failure to load just
 * hides it, as it isn't worth an error.
 */
export default function WhileAway() {
  const me = useMe();
  const unread = useAsync(() => api<UnreadDiscussion[]>('/api/me/unread-discussions'), []);
  const activity = useAsync(() => api<ActivityFeed>('/api/me/activity'), []);
  const [showAll, setShowAll] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const discussions = unread.data ?? [];
  const lines = activityLines(activity.data?.items ?? []);
  if (discussions.length === 0 && lines.length === 0) return null;

  const shown = showAll ? lines : lines.slice(0, SHOWN_FIRST);
  const since = activity.data?.since;

  async function markSeen() {
    setClearing(true);
    setError(null);
    try {
      await api('/api/me/caught-up', { method: 'POST' });
      await Promise.all([unread.reload(), activity.reload()]);
      setShowAll(false);
    } catch (e: any) {
      setError(e.message ?? 'That did not work. Please try again.');
    } finally {
      setClearing(false);
    }
  }

  return (
    <section className="card while-away" aria-labelledby="while-away-heading">
      <div className="while-away-head">
        <div>
          <h2 id="while-away-heading">While you were away</h2>
          {since && lines.length > 0 && <p className="small muted">Since {timeAgo(since)}</p>}
        </div>
        <button onClick={markSeen} disabled={clearing}>
          {clearing ? 'Clearing…' : 'Mark all as seen'}
        </button>
      </div>
      {error && <p className="error">{error}</p>}

      {discussions.length > 0 && (
        <>
          {lines.length > 0 && <h3>Discussions</h3>}
          <ul>
            {discussions.map((d) => (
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
        </>
      )}

      {lines.length > 0 && (
        <>
          {discussions.length > 0 && <h3>Activity</h3>}
          <ul>
            {shown.map((line) => (
              <li key={line.key} className="activity-line">
                <span className="activity-what">{line.what}</span>
                <span className="activity-meta small muted">
                  {line.where ? `${line.where} · ` : ''}
                  {timeAgo(line.at)}
                </span>
              </li>
            ))}
          </ul>
          {lines.length > SHOWN_FIRST && (
            <button className="link" onClick={() => setShowAll(!showAll)}>
              {showAll ? 'Show fewer' : `Show ${lines.length - SHOWN_FIRST} more`}
            </button>
          )}
        </>
      )}
    </section>
  );
}
