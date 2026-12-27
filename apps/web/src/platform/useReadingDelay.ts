import { useEffect, useState } from 'react';

const READING_MS = 600;

/**
 * false until `page` has been on screen for a moment, and again whenever it changes.
 * A confirm button can lie where the button before it was: the second half of a double
 * click must not write what nobody has read. null = the page is not complete yet.
 */
export function useReadingDelay(page: unknown): boolean {
  const [isReadable, setReadable] = useState(false);
  useEffect(() => {
    if (page === null) return;
    const timer = setTimeout(() => setReadable(true), READING_MS);
    return () => {
      clearTimeout(timer);
      setReadable(false);
    };
  }, [page]);
  return isReadable;
}
