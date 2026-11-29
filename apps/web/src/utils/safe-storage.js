/**
 * Safely reads `localStorage` or `sessionStorage` from a window/global host.
 * Never evaluates the storage getter outside a `try/catch`, so browsers that
 * throw `SecurityError` (e.g. strict third-party iframe/privacy modes) degrade
 * cleanly to in-memory state instead of crashing boot.
 */
export function safeGetStorage(kind, host = undefined) {
  if (kind !== "localStorage" && kind !== "sessionStorage") return null;
  try {
    const target = host === undefined ? (globalThis.window ?? globalThis) : host;
    const storage = target?.[kind];
    return storage && typeof storage.getItem === "function" ? storage : null;
  } catch {
    return null;
  }
}
