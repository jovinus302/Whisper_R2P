export interface WakeLockHandle {
  release(): Promise<void>;
}

interface WakeLockSentinelLike {
  release(): Promise<void>;
}

/**
 * Keeps the screen on while a long job runs. Feature-detected; returns null when unsupported. A denied request is
 * silent. The browser drops the lock when the page is hidden, so it is requested again when visible.
 */
export async function acquireWakeLock(): Promise<WakeLockHandle | null> {
  const nav = (typeof navigator !== 'undefined' ? navigator : undefined) as
    | (Navigator & { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> } })
    | undefined;
  if (!nav?.wakeLock) return null;
  let sentinel: WakeLockSentinelLike | null = null;
  let active = true;
  const request = async (): Promise<void> => {
    try {
      const s = await nav.wakeLock!.request('screen');
      if (!active) {
        // released while the request was in flight
        await s.release().catch(() => undefined);
        return;
      }
      sentinel = s;
    } catch {
      sentinel = null;
    }
  };
  const onVisible = (): void => {
    if (active && document.visibilityState === 'visible') void request();
  };
  document.addEventListener('visibilitychange', onVisible);
  await request();
  return {
    async release() {
      active = false;
      document.removeEventListener('visibilitychange', onVisible);
      try {
        await sentinel?.release();
      } catch {
        /* already released */
      }
      sentinel = null;
    },
  };
}
