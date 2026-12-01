import { useEffect, useState } from 'react';
import { api } from './api';

/** Whether you have logged this book before, in any challenge. Used to pre-tick "re-read". */
export function useReadBefore(bookId: string | null): boolean {
  const [readBefore, setReadBefore] = useState(false);
  useEffect(() => {
    setReadBefore(false);
    if (!bookId) return;
    let cancelled = false;
    api<{ readBefore: boolean }>(`/api/books/${bookId}/read-before`)
      .then((r) => {
        if (!cancelled && r?.readBefore) setReadBefore(true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [bookId]);
  return readBefore;
}
