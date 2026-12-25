// The query after the add-on id in the address ('#/addons/<id>?…'), where inventory-based add-ons keep their view.
/** The query after the add-on id in the address ('#/addons/<id>?…'). */
export const readQuery = () => new URLSearchParams(window.location.hash.split('?')[1] ?? '')
/** Replaces the query, keeping the add-on id; empty values are omitted. */
export function writeQuery(fallbackBase: string, values: Record<string, string | undefined>) {
  const query = new URLSearchParams(Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1])))
  const base = window.location.hash.split('?')[0] || fallbackBase
  const next = query.size ? `${base}?${query}` : base
  if (next !== window.location.hash) window.history.replaceState(window.history.state, '', next)
}
