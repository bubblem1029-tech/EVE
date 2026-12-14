import { describe, expect, it } from 'vitest';
import { createRefererCapture } from '../src/engine-cypress/referer.js';
import { readAut } from '../src/page-agent/page-evidence.js';

const item = { method: 'GET', url: '/api/list/42', originPath: 'https://app.test/one', at: 1 };
function request(referer?: string) {
  return { method: 'GET', url: 'https://app.test/api/list/42?key=hidden',
    resourceType: 'fetch', headers: { referer } };
}

describe('Cypress request Referer', () => {
  it('uses the header path without changing the page path or leaking query values', async () => {
    const refs = createRefererCapture();
    refs.observe(request('https://app.test/source/123?key=hidden'));
    const network = [{ ...item, durationMs: Date.now(), status: 200 }];
    const rows = await readAut({evaluateInAut: () => JSON.stringify({network})}, 0, refs.lookup);
    expect(rows[0]).toMatchObject({ path: '/one', referer: '/source/:id', api: '/api/list/:id' });
    expect(JSON.stringify(rows)).not.toContain('hidden');
  });
  it('keeps origin-only, missing, ambiguous and unrelated headers out', () => {
    for (const value of ['https://app.test/', undefined, 'not a URL']) {
      const refs = createRefererCapture();
      refs.observe(request(value));
      expect(refs.lookup(item, Date.now())).toBe('');
    }
    const refs = createRefererCapture();
    refs.observe(request('https://app.test/a'));
    expect(refs.lookup({...item,method:'POST'}, Date.now())).toBe('');
    expect(refs.lookup({...item,url:'/api/list/43'}, Date.now())).toBe('');
    expect(refs.lookup({...item,url:'https://other.test/api/list/42'}, Date.now())).toBe('');
    expect(refs.lookup(item, 2)).toBe('');
    refs.observe(request('https://app.test/b'));
    expect(refs.lookup(item, Date.now())).toBe('');
    expect(createRefererCapture().lookup(item,Date.now())).toBe('');
  });
});
