/**
 * Region resizing: every divider drags, sizes are clamped, and the layout survives a reload.
 *
 *   node tools/splitter.test.mjs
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
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });

const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));

await page.route('http://director.test/**', (route) =>
  route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
);
await page.goto('http://director.test/');

const mount = async () => {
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
};

await page.addStyleTag({ content: 'body{margin:0}' });
await mount();

const sizes = () =>
  page.evaluate(() => {
    const pick = (sel) => {
      const el = document.querySelector(`#panel-host ${sel}`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    };
    return { left: pick('.col-left'), center: pick('.col-center'), right: pick('.col-right'), tl: pick('.tl') };
  });

/* ---- three dividers exist ---- */
{
  const dividers = await page.evaluate(() =>
    [...document.querySelectorAll('#panel-host .splitter')].map((d) => d.getAttribute('aria-orientation')),
  );
  check('three dividers are present', dividers.length === 3, JSON.stringify(dividers));
  check('two dividers resize horizontally', dividers.filter((o) => o === 'vertical').length === 2, JSON.stringify(dividers));
  check('one divider resizes vertically', dividers.filter((o) => o === 'horizontal').length === 1, JSON.stringify(dividers));
}

/* ---- dragging the left divider widens the project tree ---- */
{
  const before = await sizes();
  const handle = await page.locator('#panel-host .splitter.v').first().boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 200);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 90, handle.y + 200, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);

  const after = await sizes();
  check('dragging the left divider widens the tree', after.left.w > before.left.w + 60, `${before.left.w} -> ${after.left.w}`);
  check('the centre column absorbs the change', after.center.w < before.center.w - 60, `${before.center.w} -> ${after.center.w}`);
}

/* ---- dragging the right divider left makes the inspector wider ---- */
{
  const before = await sizes();
  const handle = await page.locator('#panel-host .splitter.v').last().boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 200);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 - 100, handle.y + 200, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);

  const after = await sizes();
  check('dragging the right divider left widens the inspector', after.right.w > before.right.w + 70, `${before.right.w} -> ${after.right.w}`);
}

/* ---- dragging the horizontal divider resizes the timeline ---- */
{
  const before = await sizes();
  const handle = await page.locator('#panel-host .splitter.h').first().boundingBox();
  await page.mouse.move(handle.x + 400, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 400, handle.y + handle.height / 2 - 90, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);

  const after = await sizes();
  check('dragging the timeline divider up makes it taller', after.tl.h > before.tl.h + 60, `${before.tl.h} -> ${after.tl.h}`);
}

/* ---- clamping keeps the layout usable ---- */
{
  const handle = await page.locator('#panel-host .splitter.v').first().boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 200);
  await page.mouse.down();
  // Drag far past the minimum.
  await page.mouse.move(handle.x - 600, handle.y + 200, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const tiny = await sizes();
  check('the left column stops at its minimum', tiny.left.w >= 148, String(tiny.left.w));
  check('the centre column stays usable', tiny.center.w > 300, String(tiny.center.w));

  // And past the maximum.
  const handle2 = await page.locator('#panel-host .splitter.v').first().boundingBox();
  await page.mouse.move(handle2.x + handle2.width / 2, handle2.y + 200);
  await page.mouse.down();
  await page.mouse.move(handle2.x + 1400, handle2.y + 200, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const big = await sizes();
  check('the left column stops before swallowing the row', big.center.w > 250, `${big.left.w} / ${big.center.w}`);
}

/* ---- the layout survives a remount ---- */
{
  const saved = await sizes();
  await page.evaluate(() => document.getElementById('panel-host').remove());
  await page.evaluate(() => {
    const entry = window.__harness.registered.find((r) => r.options.key === 'dsh-3d-director');
    const host = document.createElement('div');
    host.id = 'panel-host';
    host.style.cssText = 'position:fixed;inset:0;width:1500px;height:950px;';
    document.body.appendChild(host);
    window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
  });
  await page.waitForTimeout(1400);
  const restored = await sizes();
  check('the left width is restored after a remount', Math.abs(restored.left.w - saved.left.w) <= 2,
    `${saved.left.w} -> ${restored.left.w}`);
  check('the timeline height is restored after a remount', Math.abs(restored.tl.h - saved.tl.h) <= 2,
    `${saved.tl.h} -> ${restored.tl.h}`);
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} splitter check(s) failed` : '\nall splitter checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
