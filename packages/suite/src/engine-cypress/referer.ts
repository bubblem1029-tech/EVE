import { route, type RefererLookup } from '../page-agent/page-evidence.js';

// Per-test, in memory only. Match on the original destination (including IDs)
// before route() normalizes it. Never keep query values or raw headers.
export function createRefererCapture() {
  const records: Array<{ key: string; at: number; path: string }> = [];
  function key(method: string, url: URL) {
    return method.toUpperCase() + ' ' + url.origin + url.pathname;
  }
  function observe(req: any) {
    try {
      if (req.resourceType && !['xhr', 'fetch'].includes(req.resourceType)) return;
      const raw = req.headers?.referer ?? req.headers?.Referer;
      const ref = typeof raw === 'string' ? route(raw) : '';
      records.push({ key: key(req.method, new URL(req.url)), at: Date.now(),
        path: ref === '/' ? '' : ref });
      if (records.length > 600) records.shift();
    } catch { /* Observation must not change the request. */ }
  }
  const lookup: RefererLookup = (item, until) => {
    try {
      const target = key(item.method, new URL(item.url, item.originPath));
      // Concurrent identical requests cannot be paired by completion order.
      const matches = records.filter(r => r.key === target && r.at >= item.at && r.at <= until);
      return matches.length === 1 ? matches[0].path : '';
    } catch { return ''; }
  };
  return { observe, lookup };
}
