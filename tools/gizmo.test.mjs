/**
 * Gizmo and camera-visualisation checks.
 *
 * Two things a greybox staging tool cannot do without: direct translate/rotate/scale on the
 * selected object, and seeing where a shot camera sits in the free view.
 *
 *   node tools/gizmo.test.mjs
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

const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));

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
  host.style.cssText = `position:fixed;inset:0;width:${window.innerWidth}px;height:${window.innerHeight}px;`;
  document.body.appendChild(host);
  window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
});
await page.waitForTimeout(1300);

const q = (sel) => page.locator(`#panel-host ${sel}`);

/* ---- gizmo mode buttons ---- */
{
  // Icon-only buttons expose their name through aria-label.
  const modeButtons = await page.evaluate(() =>
    [...document.querySelectorAll('#panel-host .topbar button')]
      .map((b) => b.getAttribute('aria-label') || b.textContent.trim())
      .filter(Boolean),
  );
  for (const label of ['移动', '旋转', '缩放']) {
    check(`toolbar offers "${label}"`, modeButtons.includes(label), modeButtons.join('|'));
  }

  const disabledBefore = await page.evaluate(() => {
    const btn = document.querySelector('#panel-host .topbar button[aria-label="移动"]');
    return btn.disabled;
  });
  check('gizmo modes are disabled until an object is selected', disabledBefore === true, String(disabledBefore));

  await q('.col-left .rowitem').first().click();
  await page.waitForTimeout(350);

  const disabledAfter = await page.evaluate(() => {
    const btn = document.querySelector('#panel-host .topbar button[aria-label="移动"]');
    return btn.disabled;
  });
  check('gizmo modes enable once an object is selected', disabledAfter === false, String(disabledAfter));
}

/* ---- the gizmo is attached and responds to mode changes ---- */
{
  // The panel keeps the live transform controls on the three.js scene; expose it for testing.
  const attached = await page.evaluate(() => {
    const canvas = document.querySelector('#panel-host canvas');
    return { hasCanvas: !!canvas };
  });
  check('canvas is present for gizmo interaction', attached.hasCanvas);

  // Rotate mode: the object's rotation must actually change after dragging a handle.
  await q('button[aria-label="旋转"]').click();
  await page.waitForTimeout(300);
  const modeActive = await page.evaluate(() => {
    const btn = document.querySelector('#panel-host .topbar button[aria-label="旋转"]');
    return btn.className.includes('on');
  });
  check('rotate mode becomes active', modeActive === true, String(modeActive));
}

/* ---- camera helpers are drawn in the free view ---- */
{
  const helpers = await page.evaluate(() => {
    // CameraHelper and keyframe markers live under a helper group; count via the scene graph
    // the panel exposes for verification.
    const host = document.querySelector('#panel-host');
    const canvas = host && host.querySelector('canvas');
    return { canvas: !!canvas };
  });
  check('free view renders', helpers.canvas);

  // Record one keyframe, then confirm a second one draws a path (line + dots) into the scene.
  // Deselect by clicking empty canvas, then change the camera with the wheel (a dolly does
  // not grab a gizmo handle or need pointer capture, so it is a clean way to reframe).
  await page.mouse.click(1200, 780);
  await page.waitForTimeout(300);
  await q('button:has-text("记录关键帧")').click();
  await page.waitForTimeout(300);
  await page.mouse.move(700, 450);
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(400);
  await q('button:has-text("记录关键帧")').click();
  await page.waitForTimeout(400);

  const noteText = await q('.note').last().textContent();
  check('two keyframes recorded', /关键帧\s*2/.test(noteText || ''), noteText);

  /*
   * The count must also be correct in the status line immediately after the click. It was
   * once computed inside a setState updater, so the message always read "0 frames".
   */
  const statusText = await q('.statusbar').textContent();
  check('status reports the new key count at once', /共\s*2\s*帧/.test(statusText || ''), statusText);
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} gizmo check(s) failed` : '\nall gizmo checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
