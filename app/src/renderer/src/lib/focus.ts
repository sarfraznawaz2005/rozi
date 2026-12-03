import { useEffect, useSyncExternalStore } from 'react';

/**
 * The item a notification click asked to open (TASK-097). The page with that item scrolls to it and marks it.
 * It stays until another click replaces it, so a page that loads late still finds it.
 */
let focus: string | null = null;
const subs = new Set<() => void>();

export function setFocus(id: string | null): void {
  focus = id;
  for (const s of subs) s();
}

export function useFocus(): string | null {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    () => focus,
  );
}

/** Scrolls the element with data-focus-id = the focused id into view when it appears. */
export function useScrollToFocus(ready: unknown): string | null {
  const f = useFocus();
  useEffect(() => {
    if (!f) return;
    const el = document.querySelector(`[data-focus-id="${CSS.escape(f)}"]`);
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [f, ready]);
  return f;
}
