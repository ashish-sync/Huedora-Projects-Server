/**
 * The generic read-only card for lists of records (requests, notifications, documents, stock …).
 * `to` is always an in-app path, never an outside address. Fields without a value are dropped.
 */
export const MAX_CARD_ITEMS = 8;

export function recordsCard({ label, items, total = items.length, to = '', linkLabel = '' }) {
  if (!items.length) return null;
  return {
    kind: 'records',
    label,
    items: items.slice(0, MAX_CARD_ITEMS).map((it, i) => ({
      id: String(it.id || i),
      title: String(it.title || ''),
      sub: String(it.sub || ''),
      to: it.to || '',
      fields: Object.entries(it.fields || {})
        .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
        .map(([name, v]) => ({ label: name, value: String(v) })),
    })),
    more: Math.max(0, total - Math.min(items.length, MAX_CARD_ITEMS)),
    link: to ? { to, label: linkLabel || 'Open' } : null,
  };
}
