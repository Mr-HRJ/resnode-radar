// When each saved plan was last looked at: { [savedKey]: snapshot generatedAt in ms }. Browser-local.
export const SAVED_SEEN_STORAGE_KEY = "resnode-radar:saved-seen:v1";

export function loadSavedSeen(storage) {
  try {
    const parsed = JSON.parse(storage?.getItem(SAVED_SEEN_STORAGE_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    return new Map(Object.entries(parsed).filter(([, ms]) => Number.isFinite(ms)));
  } catch {
    return new Map();
  }
}

// A failed write (quota, private mode) leaves the in-memory map working for this session.
export function saveSavedSeen(seen, storage) {
  try {
    storage?.setItem(SAVED_SEEN_STORAGE_KEY, JSON.stringify(Object.fromEntries(seen)));
  } catch {
    // Only the reminder is lost; the saved list itself is stored separately.
  }
}
