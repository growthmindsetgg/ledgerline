/**
 * A value that outlives the component showing it. A run of two minutes starts in one page and goes on
 * when the person looks at another, so its progress is kept here and any page can show it again.
 * Read it with useSyncExternalStore(k.watch, k.get, k.get).
 */
export function kept<T>(first: T) {
  let value = first;
  const watchers = new Set<() => void>();
  return {
    get: () => value,
    set(change: (now: T) => T) {
      value = change(value);
      watchers.forEach((w) => w());
    },
    watch(w: () => void) {
      watchers.add(w);
      return () => {
        watchers.delete(w);
      };
    },
  };
}
