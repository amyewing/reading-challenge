import { useEffect } from 'react';
import { api } from '../lib/api';
import type { Prompt, Reflection } from '../lib/types';
import Avatar from './Avatar';
import BookCover from './BookCover';
import PersonLink from './PersonLink';
import PromptChat from './PromptChat';
import RichText from './RichText';

interface Props {
  challengeId: string;
  reflection: Reflection;
  challengeTitle: string;
  person: { name: string; avatar?: string | null; preset?: string | null };
  prompts: Prompt[];
  myId: string;
  /** Organisers and group admins can delete anyone's comment (the author of the thoughts can too) */
  canModerate: boolean;
  onClose: () => void;
  /** Counts on the page may be out of date */
  onChanged: () => void;
  onEdit: () => void;
}

/** What one person shared on finishing the challenge, with the comments under it */
export default function ReflectionDialog({ challengeId, reflection, challengeTitle, person, prompts, myId, canModerate, onClose, onChanged, onEdit }: Props) {
  const mine = reflection.user_id === myId;
  const promptIndex = prompts.findIndex((p) => p.id === reflection.favorite_prompt_id);
  const favoritePrompt = promptIndex >= 0 ? prompts[promptIndex] : null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function remove() {
    if (!confirm('Remove your thoughts and the comments on them?')) return;
    try {
      await api(`/api/challenges/${challengeId}/reflection`, { method: 'DELETE' });
      onChanged();
      onClose();
    } catch (e: any) {
      alert(e.message);
    }
  }

  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog reflection" role="dialog" aria-modal="true" aria-labelledby="reflection-title" onClick={(e) => e.stopPropagation()}>
        <div className="reflection-head">
          <Avatar name={person.name} src={person.avatar} preset={person.preset} size="md" />
          <div className="grow">
            <p className="eyebrow">Finished {challengeTitle}</p>
            <h2 id="reflection-title">
              <PersonLink id={reflection.user_id} name={person.name} />
              {mine && ' (you)'}
            </h2>
          </div>
        </div>
        {reflection.private && (
          <p className="small muted">Only shared with the organisers.</p>
        )}

        {reflection.favorite_book && (
          <div className="reflection-fav">
            <BookCover book={reflection.favorite_book} small />
            <div>
              <p className="eyebrow">Favourite book</p>
              <strong>{reflection.favorite_book.title}</strong>
              {reflection.favorite_book.author && <div className="small muted">{reflection.favorite_book.author}</div>}
            </div>
          </div>
        )}
        {favoritePrompt && (
          <div>
            <p className="eyebrow">Favourite prompt</p>
            <p>{promptIndex + 1}. {favoritePrompt.title}</p>
          </div>
        )}
        {reflection.thoughts && (
          <div>
            <p className="eyebrow">Thoughts</p>
            <RichText text={reflection.thoughts} />
          </div>
        )}

        {mine && (
          <div className="row">
            <button onClick={onEdit}>Edit</button>
            <button className="link danger" onClick={remove}>Remove</button>
          </div>
        )}

        <div className="reflection-comments">
          <p className="eyebrow">Comments</p>
          <PromptChat
            key={reflection.id}
            threadUrl={`/api/reflections/${reflection.id}/comments`}
            messageBase="/api/reflection-comments"
            emptyText={`No comments yet. Say something to ${mine ? 'start the conversation' : person.name}.`}
            placeholder="Write a comment…"
            myId={myId}
            canModerate={canModerate || mine}
            unread={reflection.unread_count}
            onChanged={onChanged}
          />
        </div>

        <div className="row dialog-actions">
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

