// Keep only route-like paths. No query strings, fragments other than hash routes,
// credentials, request bodies or arbitrary headers in the coverage payload.
export function route(raw: string, base?: string) {
  try {
    if (!raw) return '';
    const u = new URL(raw, base);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return '';
    const path = u.hash.startsWith('#/') ? u.hash.slice(1).split(/[?#]/)[0] : u.pathname;
    if (!/^\/(?!\/)[A-Za-z0-9_./-]*$/.test(path) || path.length > 300 ||
        /\/(?:login|sso|oauth2?|token|password|reset|auth|callback)(?:\/|$)/i.test(path)) return '';
    return path.split('/').map(s => /^(?:\d+|[a-f0-9-]{16,}|[\w.-]{32,})$/i.test(s) ? ':id' : s).join('/');
  } catch { return ''; }
}

export function watchPages(page: any) {
  const rows: any[] = [];
  const cleanup: Array<() => void> = [];
  const pending = new Map<any, any>();
  const listen = (target: any, event: string, fn: any) => {
    const safe = (arg: any) => { try { fn(arg); } catch { /* optional telemetry */ } };
    target.on(event, safe);
    cleanup.push(() => target.off(event, safe));
  };
  function track(p: any) {
    const visit = (state: string) => {
      const path = route(p.url());
      if (path && rows.length < 300) rows.push({ path, host: new URL(p.url()).hostname, state, at: Date.now() });
    };
    listen(p, 'framenavigated', (frame: any) => {
      if (frame === p.mainFrame()) visit('navigation');
    });
    listen(p, 'load', () => visit('load'));
    listen(p, 'request', (req: any) => {
      if (!['fetch','xhr'].includes(req.resourceType()) || rows.length >= 300) return;
      const frame = req.frame();
      let path = route(frame.url());
      const api = route(req.url());
      if (!api || !path) return;
      const ref = req.headers().referer;
      // The driver can receive pushState before a previously dispatched request.
      // A full same-origin Referer preserves its original path. Origin-only
      // headers and fragment routers cannot supply that information.
      const refPath = ref ? route(ref) : '';
      if (refPath && refPath !== '/' && !frame.url().includes('#/') &&
          new URL(ref).origin === new URL(frame.url()).origin) path = refPath;
      const row = { path, host: new URL(frame.url()).hostname, api, method: req.method(), at: Date.now(),
        frame: frame !== p.mainFrame(), top: route(p.url()),
        referer: refPath === '/' ? '' : refPath };
      rows.push(row);
      pending.set(req, row);
    });
    listen(p, 'response', (res: any) => {
      const row = pending.get(res.request());
      if (row) row.status = res.status();
    });
    listen(p, 'requestfailed', (req: any) => {
      const row = pending.get(req);
      if (row) row.status = 0;
    });
  }
  try {
    const context = page.context();
    for (const p of context.pages()) track(p);
    listen(context, 'page', track);
  } catch { /* unavailable in mock contexts */ }
  return { rows, stop() { for (const off of cleanup) { try { off(); } catch {} } pending.clear(); } };
}

export type RefererLookup = (item: {method: string; url: string; originPath: string; at: number}, until: number) => string;

export async function readAut(cdp: any, since: number, referer?: RefererLookup) {
  try {
    const raw = await cdp.evaluateInAut(`(() => {
      window.dispatchEvent(new Event('keve:flush-diagnostics'));
      return (document.documentElement.dataset.keveDiagnostics || '').slice(0, 1000000)
    })()`);
    const snap = JSON.parse(raw);
    const rows: any[] = [];
    for (const item of [...(snap.visits || []), ...(snap.network || [])]) {
      if (!Number.isSafeInteger(item.at) || item.at < since || rows.length >= 300) continue;
      const path = route(item.originPath);
      if (!path) continue;
      const host = new URL(item.originPath).hostname;
      if (item.state === 'load' || item.state === 'navigation') {
        rows.push({ path, host, state: item.state, at: item.at });
      } else {
        const api = route(item.url, item.originPath);
        if (api && /^[A-Z]{3,8}$/.test(item.method)) rows.push({ path, host, api, method: item.method,
          referer: referer?.(item, item.at + Number(item.durationMs || 0)) || '',
          at: item.at, status: Number(item.status) || 0 });
      }
    }
    return rows;
  } catch { return []; }
}
