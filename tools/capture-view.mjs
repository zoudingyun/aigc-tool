/**
 * Renders the free view so the gizmo and camera helpers can be inspected visually.
 *   node tools/capture-view.mjs
 */
import { join } from 'node:path';

const bundleDir = join(import.meta.dirname, '..');
const outDir = join(bundleDir, 'tools', '.capture');
const { chromium } = await import('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

await page.route('http://director.test/**', (route) =>
  route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
);
await page.goto('http://director.test/');
await page.addStyleTag({
  content: `:root{--dsw-alias-bg-base:#fff;--dsw-alias-bg-layer-1:#f6f8fa;--dsw-alias-label-primary:#1b2530;
  --dsw-alias-label-secondary:#64748b;--dsw-alias-border-l1:#d8e0e8;--dsw-alias-brand-primary:#3b82f6;
  --dsw-alias-state-error-primary:#dc2626}body{margin:0}`,
});
await page.evaluate(() => {
  window.fetch = async () =>
    new Response(JSON.stringify({ error: 'offline' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
});
await page.addScriptTag({
  content: `
(() => {
  const registry = new Map(); const slots = []; const locales = new Map();
  window.__ModuleLoader__ = { load(d) { registry.set(d.id, d); } };
  window.__harness = { registered: [], boot() {
    const def = [...registry.values()][0]; const React = window.React;
    const api = def.factory((n) => { if (n === 'react') return React; throw new Error('require ' + n); });
    const ctx = {
      effect(fn) { return fn(); },
      locale: { register(ns,l,d){ locales.set(ns+':'+l,d); return ()=>{}; },
        bind(ns){ return (k)=>{ const d=locales.get(ns+':zh')||{}; return d[k]!==undefined?d[k]:k; }; },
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
  host.style.cssText = 'position:fixed;inset:0;width:1400px;height:900px;';
  document.body.appendChild(host);
  window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
});
await page.waitForTimeout(1300);

// Select the box so the gizmo shows, and record two keys so the camera path draws.
await page.locator('#panel-host .col-left .rowitem').first().click();
await page.waitForTimeout(400);
// Park the pointer off the gizmo: the axis highlight lines span the whole view by design.
await page.mouse.move(40, 860);
await page.waitForTimeout(400);
await page.screenshot({ path: join(outDir, 'view-gizmo.png') });

await page.locator('#panel-host button:text-is("记录关键帧")').click();
await page.waitForTimeout(300);
// Orbit the free view so the second key is visibly apart from the first.
await page.mouse.move(700, 450);
await page.mouse.down();
await page.mouse.move(1010, 520, { steps: 15 });
await page.mouse.up();
await page.waitForTimeout(400);
await page.locator('#panel-host button:text-is("记录关键帧")').click();
await page.waitForTimeout(600);
await page.mouse.move(40, 860);
await page.waitForTimeout(400);
await page.screenshot({ path: join(outDir, 'view-camera-path.png') });

await browser.close();
console.log('captured view-gizmo.png and view-camera-path.png');
