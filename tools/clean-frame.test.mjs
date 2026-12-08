/**
 * The shot camera's own marker must never appear inside the camera view: standing at the
 * shot position it projects into the frame and would contaminate what the user composes.
 *
 *   node tools/clean-frame.test.mjs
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

/*
 * Sample the rendered pixels rather than the scene graph: the assertion that matters is
 * "no blue marker in the picture", which holds only if nothing draws there.
 */
const countBlueish = () =>
  page.evaluate(() => {
    const canvas = document.querySelector('#panel-host canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    const w = canvas.width;
    const h = canvas.height;
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    // The marker tint is #3b82f6: strongly blue, low red, mid green.
    let hits = 0;
    for (let i = 0; i < px.length; i += 4) {
      const r = px[i];
      const g = px[i + 1];
      const b = px[i + 2];
      if (b > 150 && b - r > 70 && b - g > 40) hits += 1;
    }
    return hits;
  });

const freeBlue = await countBlueish();
check('the camera marker is drawn in the free view', freeBlue > 100, `blue pixels ${freeBlue}`);

await page.locator('#panel-host button[aria-label="机位视角"]').click();
await page.waitForTimeout(700);

const camBlue = await countBlueish();
check('no camera marker leaks into the camera view', camBlue === 0, `blue pixels ${camBlue}`);

await page.locator('#panel-host button[aria-label="自由视角"]').click();
await page.waitForTimeout(500);
const backBlue = await countBlueish();
check('the marker returns when going back to the free view', backBlue > 100, `blue pixels ${backBlue}`);

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} clean-frame check(s) failed` : '\nall clean-frame checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
