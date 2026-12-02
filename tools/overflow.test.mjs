/**
 * Measures the inspector for horizontal overflow and checks that numeric fields stay inside
 * their column at the panel's real size.
 *
 *   node tools/overflow.test.mjs
 */
import { join } from 'node:path';

const bundleDir = join(import.meta.dirname, '..');
let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};

const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true });

for (const scheme of ['dark', 'light']) {
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 }, colorScheme: scheme });
  await page.route('http://director.test/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
  );
  await page.goto('http://director.test/');
  await page.addStyleTag({ content: 'body{margin:0}' });
  await page.evaluate(() => {
    window.fetch = async () => new Response('{}', { status: 500 });
  });
  await page.addScriptTag({
    content: `(() => {
      const registry = new Map(); const slots = []; const locales = new Map();
      window.__ModuleLoader__ = { load(d) { registry.set(d.id, d); } };
      window.__harness = { registered: [], boot() {
        const def = [...registry.values()][0]; const React = window.React;
        const api = def.factory((n) => { if (n === 'react') return React; throw new Error('require ' + n); });
        const ctx = {
          effect(fn) { return fn(); },
          locale: { register(n,l,d){ locales.set(n+':'+l,d); return ()=>{}; },
            bind(n){ return (k)=>{ const d=locales.get(n+':zh')||{}; return d[k]!==undefined?d[k]:k; }; },
            subscribe(){ return ()=>{}; } },
          slots: { inject(k,cb){ slots.push({k,install:cb}); return ()=>{}; },
            register(o,c){ window.__harness.registered.push({options:o,component:c}); return ()=>{}; } },
          get(){ return undefined; }, on(){ return ()=>{}; },
        };
        api.apply(ctx); for (const s of slots) s.install(); return true;
      } };
    })();`,
  });
  await page.addScriptTag({ path: join(bundleDir, 'tools', 'node_modules', 'react', 'umd', 'react.development.js') });
  await page.addScriptTag({ path: join(bundleDir, 'tools', 'node_modules', 'react-dom', 'umd', 'react-dom.development.js') });
  await page.evaluate(() => {
    window.__harness.React = window.React;
  });
  await page.addScriptTag({ path: join(bundleDir, 'dist', 'client.js') });
  await page.evaluate(() => {
    window.__harness.boot();
    const entry = window.__harness.registered.find((r) => r.options.key === 'dsh-3d-director');
    const host = document.createElement('div');
    host.id = 'panel-host';
    host.style.cssText = 'position:fixed;inset:0;width:1500px;height:950px;';
    document.body.appendChild(host);
    window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
  });
  await page.waitForTimeout(1300);
  await page.locator('#panel-host .rowitem').first().click();
  await page.waitForTimeout(500);

  const measured = await page.evaluate(() => {
    const panel = document.querySelector('#panel-host .col-right');
    const pr = panel.getBoundingClientRect();
    const clipped = [];
    for (const el of panel.querySelectorAll('input, select, button')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0) continue;
      if (r.right > pr.right + 0.5 || r.left < pr.left - 0.5) {
        clipped.push({ tag: el.tagName, right: Math.round(r.right), panelRight: Math.round(pr.right) });
      }
    }
    return {
      panelWidth: Math.round(pr.width),
      scrollWidth: panel.scrollWidth,
      clientWidth: panel.clientWidth,
      clipped: clipped.slice(0, 5),
      clippedCount: clipped.length,
    };
  });

  check(`${scheme}: inspector has no horizontal scroll`, measured.scrollWidth <= measured.clientWidth + 1,
    `scroll ${measured.scrollWidth} vs client ${measured.clientWidth}`);
  check(`${scheme}: no control is clipped by the inspector edge`, measured.clippedCount === 0,
    JSON.stringify(measured.clipped));

  // The whole layout must stay inside the window with no page-level scrollbar.
  const layout = await page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
    scrollH: document.documentElement.scrollHeight,
    clientH: document.documentElement.clientHeight,
  }));
  check(`${scheme}: layout fits the window`, layout.scrollW <= layout.clientW + 1 && layout.scrollH <= layout.clientH + 1,
    JSON.stringify(layout));

  await page.close();
}

await browser.close();
for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} overflow check(s) failed` : '\nall overflow checks passed');
process.exit(failures ? 1 : 0);
