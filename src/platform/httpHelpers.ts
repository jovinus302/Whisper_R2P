/** Lower-cases header keys (Obsidian returns whatever case the server sent). */
export function lowerCaseHeaders(headers: Record<string, string> | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = v;
  return out;
}

export const TIMEOUT_PREFIX = '요청 시간 초과';

/** Races a promise against a timeout. `timeoutMs` undefined/<=0 means no timeout. */
export function withTimeout<T>(p: Promise<T>, timeoutMs: number | undefined, label: string): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${TIMEOUT_PREFIX} (${Math.round(timeoutMs / 1000)}초): ${label}`)),
      timeoutMs,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Wraps a low-level failure into a clear error that never includes headers or bodies (may hold keys). */
export function networkError(url: string, cause: unknown): Error {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    /* keep raw */
  }
  const msg = cause instanceof Error ? cause.message : String(cause);
  return new Error(`네트워크 오류 (${host}): ${msg}`);
}
