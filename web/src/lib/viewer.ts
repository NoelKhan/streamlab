const KEY = 'streamlab.viewer_id';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let memoryId: string | null = null;

/**
 * A random anonymous viewer id (uuid), created once and kept in localStorage. When storage is unavailable
 * (private mode, blocked cookies) the id lives in memory for the page's lifetime.
 */
export function getViewerId(): string {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored && UUID.test(stored)) return stored;
  } catch {
    // fall through to memory
  }
  const id = memoryId ?? crypto.randomUUID();
  memoryId = id;
  try {
    localStorage.setItem(KEY, id);
  } catch {
    // keep the in-memory id
  }
  return id;
}
