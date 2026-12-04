const KEY = 'streamlab.viewer_id';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A random anonymous viewer id (uuid), created once and kept in localStorage. */
export function getViewerId(): string {
  const stored = localStorage.getItem(KEY);
  if (stored && UUID.test(stored)) return stored;
  const id = crypto.randomUUID();
  localStorage.setItem(KEY, id);
  return id;
}
