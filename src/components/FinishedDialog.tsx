import { FormEvent, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import type { Book, Prompt, Reflection } from '../lib/types';
import BookCover from './BookCover';
import { CelebrateIcon } from './Icon';

interface Props {
  challengeId: string;
  challengeTitle: string;
  prompts: Prompt[];
  /** The books this person logged in the challenge (one favourite can be picked from them) */
  books: Book[];
  /** Their thoughts so far, when editing */
  existing: Reflection | null;
  /** The congratulations window that appears the moment they finish (confetti, "Maybe later") */
  celebrate: boolean;
  onClose: () => void;
  onSaved: () => void;
}

/** A few bits of confetti: where they start, when they fall and what colour they are */
const CONFETTI = Array.from({ length: 28 }, (_, i) => ({
  left: `${(i * 37) % 100}%`,
  delay: `${((i * 53) % 90) / 100}s`,
  hue: ['#2f4a3a', '#8a3b2e', '#c9a55a', '#9db3a2'][i % 4],
  tilt: `${(i * 47) % 360}deg`,
}));

/**
 * "You finished!" and the form for what they thought: a favourite book, a favourite prompt and some
 * thoughts. The whole group can read it (and comment) unless they choose to share it only with the
 * organisers. Also used to edit it later.
 */
export default function FinishedDialog({
  challengeId,
  challengeTitle,
  prompts,
  books,
  existing,
  celebrate,
  onClose,
  onSaved,
}: Props) {
  const [thoughts, setThoughts] = useState(existing?.thoughts ?? '');
  const [bookId, setBookId] = useState<string | null>(existing?.favorite_book?.id ?? null);
  const [promptId, setPromptId] = useState<string>(existing?.favorite_prompt_id ?? '');
  const [privateOnly, setPrivateOnly] = useState(existing?.private ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const empty = !thoughts.trim() && !bookId && !promptId;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (empty || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api(`/api/challenges/${challengeId}/reflection`, {
        method: 'PUT',
        body: {
          thoughts: thoughts.trim() || null,
          favoriteBookId: bookId,
          favoritePromptId: promptId || null,
          private: privateOnly,
        },
      });
      onSaved();
    } catch (err: any) {
      setError(err.message);
      setSaving(false);
    }
  }

  return (
    <div className="overlay" onClick={onClose}>
      <form
        className="dialog finished"
        role="dialog"
        aria-modal="true"
        aria-labelledby="finished-title"
        tabIndex={-1}
        ref={box as any}
        onSubmit={save}
        onClick={(e) => e.stopPropagation()}
      >
        {celebrate && (
          <div className="confetti" aria-hidden="true">
            {CONFETTI.map((c, i) => (
              <span key={i} style={{ left: c.left, animationDelay: c.delay, background: c.hue, transform: `rotate(${c.tilt})` }} />
            ))}
          </div>
        )}
        <div className="finished-head">
          <span className="finished-icon"><CelebrateIcon size={34} /></span>
          <p className="eyebrow">{celebrate ? 'Challenge complete' : 'Your thoughts'}</p>
          <h2 id="finished-title">{celebrate ? `You finished ${challengeTitle}!` : challengeTitle}</h2>
          <p className="muted">
            {celebrate
              ? 'Congratulations! What did you think? Everyone in the group will be able to read this and reply.'
              : 'Everyone in the group can read this and reply.'}
          </p>
        </div>

        {books.length > 0 && (
          <fieldset className="fav-books">
            <legend>Your favourite book <span className="muted">(optional)</span></legend>
            <div className="fav-grid">
              {books.map((b) => (
                <button
                  type="button"
                  key={b.id}
                  className={`fav-book ${bookId === b.id ? 'on' : ''}`}
                  aria-pressed={bookId === b.id}
                  onClick={() => setBookId(bookId === b.id ? null : b.id)}
                >
                  <BookCover book={b} small />
                  <span className="fav-title small">{b.title}</span>
                </button>
              ))}
            </div>
          </fieldset>
        )}

        <label>
          Your favourite prompt <span className="muted">(optional)</span>
          <select value={promptId} onChange={(e) => setPromptId(e.target.value)}>
            <option value="">No favourite</option>
            {prompts.map((p, i) => (
              <option key={p.id} value={p.id}>{i + 1}. {p.title}</option>
            ))}
          </select>
        </label>

        <label>
          What did you think?
          <textarea
            rows={5}
            value={thoughts}
            maxLength={4000}
            onChange={(e) => setThoughts(e.target.value)}
            placeholder="What stuck with you? Anything you'd tell the group, or do differently next time?"
          />
        </label>

        <label className="toggle small">
          <input type="checkbox" checked={privateOnly} onChange={(e) => setPrivateOnly(e.target.checked)} />
          Only share with the organisers
        </label>

        {error && <p className="error">{error}</p>}
        <div className="row dialog-actions">
          <button className="primary" disabled={empty || saving}>{saving ? 'Saving…' : 'Share'}</button>
          <button type="button" onClick={onClose}>{celebrate ? 'Maybe later' : 'Cancel'}</button>
        </div>
        {celebrate && (
          <p className="small muted">
            No rush: “Share your thoughts” stays next to your name in the progress list.
          </p>
        )}
      </form>
    </div>
  );
}
