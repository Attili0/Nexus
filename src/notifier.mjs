/**
 * Native notifications are shown by the BROWSER (dashboard tab + Notification API).
 * The broker never starts processes to notify: launching hidden shells is exactly
 * what antivirus heuristics flag as malware.
 *
 * `planBrowserNotifications` is pure and self-contained: the dashboard embeds its
 * source (`planBrowserNotifications.toString()`), so the same logic is unit-tested here.
 *
 * Given notifications not yet announced (`os_notified_at` NULL), decide what to show:
 * - quiet hours: show nothing, mark all as announced;
 * - fewer than `minIntervalMs` since the last popup: show nothing, keep them for later;
 * - one item: "Nexus · <team>" with its summary, deep link `#n=<id>`;
 * - several: a single "<n> novas notificações".
 */
export function planBrowserNotifications({ pending = [], quiet = false, lastShownAt = -Infinity, now = Date.now(), minIntervalMs = 5000 } = {}) {
  if (!pending || pending.length === 0) return { show: [], markIds: [], deferred: false };
  const ids = pending.map((n) => n.id);
  if (quiet) return { show: [], markIds: ids, deferred: false };
  if (now - lastShownAt < minIntervalMs) return { show: [], markIds: [], deferred: true };
  if (pending.length > 1) {
    return { show: [{ title: 'Nexus', body: `${pending.length} novas notificações`, tag: 'nexus-batch', hash: '' }], markIds: ids, deferred: false };
  }
  const n = pending[0];
  return {
    show: [{ title: `Nexus · ${n.from_team || 'sistema'}`, body: String(n.summary || ''), tag: n.id, hash: `#n=${n.id}` }],
    markIds: ids,
    deferred: false,
  };
}
