/**
 * Deep copy of plain JSON-like data (settings, segment plans).
 *
 * `structuredClone` only exists from Chrome 98, and Obsidian on Android runs in the system WebView, which can be
 * older than that on tablets whose WebView was never updated. There the plugin used to fail at load with
 * "structuredClone is not defined". The fallback is equivalent for the plain data this is used on.
 */
export function clonePlain<T>(value: T): T {
  if (typeof globalThis.structuredClone === 'function') return globalThis.structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}
