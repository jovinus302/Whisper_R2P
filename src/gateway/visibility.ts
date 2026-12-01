/** Page visibility as the gateway client needs it (injectable for tests). */
export interface VisibilitySource {
  isVisible(): boolean;
  /** Counts how often the page went to the background; a change during a request means it was hidden meanwhile. */
  hiddenCount(): number;
  /** Resolves as soon as the page is visible (immediately when it already is). */
  waitVisible(): Promise<void>;
}

/** Visibility source on top of `document.visibilityState` / `visibilitychange`. */
export function documentVisibility(doc: Document = document): VisibilitySource {
  let hidden = 0;
  const waiters = new Set<() => void>();
  const visible = (): boolean => doc.visibilityState !== 'hidden';
  doc.addEventListener('visibilitychange', () => {
    if (!visible()) {
      hidden++;
      return;
    }
    for (const w of [...waiters]) w();
    waiters.clear();
  });
  return {
    isVisible: visible,
    hiddenCount: () => hidden,
    waitVisible: () =>
      visible()
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiters.add(resolve);
          }),
  };
}
