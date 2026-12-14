import { strict as assert } from 'node:assert';
import { chromium } from '@playwright/test';
import { watchPages, readAut, route } from '../src/page-agent/page-evidence';
import { diagnosticsSource } from '../src/engine-cypress/pageOps';
import { collectPageEvidence } from '../src/core/generateReport/reportData';

async function test() {
  assert.equal(route('https://example.test/#/edit/123?secret=abc'), '/edit/:id');
  assert.equal(route('https://example.test/login?secret=abc'), '');
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage();
    await page.addInitScript(diagnosticsSource());
    await page.route('**/*', r => r.fulfill({contentType:'text/html', body:'<html><body>ok</body></html>'}));
    const monitor = watchPages(page);
    await page.goto('https://example.test/one?secret=abc');
    await page.evaluate(async () => {
      const first = fetch('/api/shared?secret=abc');
      history.pushState({}, '', '/two');
      await first;
      await new Promise(resolve => {
        const x = new XMLHttpRequest();
        x.open('GET','/api/shared');
        x.onloadend = resolve;
        x.send();
      });
    });
    monitor.stop();
    const cy = await readAut({evaluateInAut: (expr:string) => page.evaluate(expr)},0);
    for (const rows of [monitor.rows, cy]) {
      assert.deepEqual(rows.filter(x=>x.api).map(x=>x.path), ['/one','/two']);
      assert(rows.some(x=>x.state==='load' && x.path==='/one'));
      assert(rows.some(x=>x.state==='navigation' && x.path==='/two'));
      const body = Buffer.from(JSON.stringify({pageEvidence:rows,order:2})).toString('base64');
      const report = collectPageEvidence([{name:'keveGoalResult',body}]);
      assert(report?.length === rows.length && !JSON.stringify(report).includes('secret'));
      assert((report[0] as any).stepOrder === 2);
    }
    assert.equal(monitor.rows.find(e=>e.api).referer,'/one');
    assert.deepEqual(await readAut({},0),[]);
  } finally { await browser.close(); }
}
test().catch(e=>{console.error(e);process.exitCode=1});
