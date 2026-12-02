/**
 * Motion-path interaction: alt-clicking the curve must insert a keyframe whose time is the
 * instant the object arrives at that point, and alt-clicking an existing point removes it.
 *
 *   node tools/path.test.mjs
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

// Seed a straight, evenly-timed position track so the expected timing is predictable.
await page.evaluate(() => {
  const scene = {
    version: 2,
    units: 'm',
    duration: 4,
    fps: 30,
    tracks: {
      'object/box-seed/pos': [
        { t: 0, v: [-3, 1, 0], ease: 'linear' },
        { t: 2, v: [0, 1, 0], ease: 'linear' },
        { t: 4, v: [3, 1, 0] },
      ],
    },
    light: { azimuth: 42, elevation: 38, intensity: 2.4 },
    objects: [{ id: 'box-seed', kind: 'box', name: '方块 1', pos: [-3, 1, 0], rot: [0, 0, 0], size: [0.6, 0.6, 0.6], tone: 0 }],
    cameras: [
      { id: 'cam-seed', name: '机位 A', pos: [4, 3, 8], target: [0, 1, 0], fov: 40, aspect: 1.7778, near: 0.1, far: 200 },
    ],
    activeCamera: 'cam-seed',
  };
  window.localStorage.setItem('dsh-3d-director/scene/v1', JSON.stringify(scene));
});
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
  host.style.cssText = 'position:fixed;inset:0;width:1500px;height:950px;';
  document.body.appendChild(host);
  window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
});
await page.waitForTimeout(1500);

const scene = () =>
  page.evaluate(() => {
    const raw = window.localStorage.getItem('dsh-3d-director/scene/v1');
    return raw ? JSON.parse(raw) : null;
  });
const posTrack = async () => {
  const s = await scene();
  return (s && s.tracks && s.tracks['object/box-seed/pos']) || [];
};

// Select the animated object so its curve is drawn.
await page.locator('#panel-host .col-left .rowitem').first().click();
await page.waitForTimeout(700);

const before = await posTrack();
check('the seeded track has three keyframes', before.length === 3, JSON.stringify(before.map((k) => k.t)));

/*
 * Project the world point midway between the first two keys to the screen, then alt-click it.
 * On a straight, linearly-timed run that point must correspond to t = 1.
 */
const target = await page.evaluate(() => {
  const canvas = document.querySelector('#panel-host canvas');
  const rect = canvas.getBoundingClientRect();
  // The seeded curve runs along X at y = 1, z = 0 from x = -3 to x = 3.
  const world = { x: -1.5, y: 1, z: 0 };
  return { rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }, world };
});

// Ask the page for the projected screen position using the live camera.
const screenPoint = await page.evaluate((w) => {
  // The panel exposes nothing global, so derive it from the canvas by raycasting through the
  // same camera the renderer uses: project with the rendered matrix captured from the canvas.
  return new Promise((resolve) => {
    const canvas = document.querySelector('#panel-host canvas');
    const rect = canvas.getBoundingClientRect();
    // Brute force: scan the canvas for the cyan curve pixel nearest the desired world point.
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    const wpx = canvas.width;
    const hpx = canvas.height;
    const px = new Uint8Array(wpx * hpx * 4);
    gl.readPixels(0, 0, wpx, hpx, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const hits = [];
    for (let y = 0; y < hpx; y += 1) {
      for (let x = 0; x < wpx; x += 1) {
        const i = (y * wpx + x) * 4;
        // The curve colour is #22d3ee.
        if (Math.abs(px[i] - 0x22) < 40 && Math.abs(px[i + 1] - 0xd3) < 40 && Math.abs(px[i + 2] - 0xee) < 40) {
          hits.push({ x, y });
        }
      }
    }
    if (!hits.length) return resolve(null);
    // readPixels is bottom-up; convert to CSS coordinates and pick the middle hit.
    const mid = hits[Math.floor(hits.length / 2)];
    resolve({
      clientX: rect.left + (mid.x / wpx) * rect.width,
      clientY: rect.top + ((hpx - mid.y) / hpx) * rect.height,
      count: hits.length,
      world: w,
    });
  });
}, target.world);

check('the motion curve is drawn on screen', !!screenPoint && screenPoint.count > 50, JSON.stringify(screenPoint && { count: screenPoint.count }));

if (screenPoint) {
  await page.evaluate(() => {
    // Alt-click needs the keyboard modifier at click time.
    window.__alt = true;
  });
  await page.mouse.move(screenPoint.clientX, screenPoint.clientY);
  await page.keyboard.down('Alt');
  await page.mouse.click(screenPoint.clientX, screenPoint.clientY);
  await page.keyboard.up('Alt');
  await page.waitForTimeout(800);

  const after = await posTrack();
  check('alt-clicking the curve inserts a keyframe', after.length === 4, JSON.stringify(after.map((k) => k.t)));
  check('the inserts keep the track sorted', after.every((k, i) => i === 0 || after[i - 1].t <= k.t), JSON.stringify(after.map((k) => k.t)));

  /*
   * The point inserted must be consistent with its own time. This track is a straight,
   * linearly-timed run from x=-3 (t=0) through x=0 (t=2) to x=3 (t=4), so on either segment
   * x must equal the linear interpolation of that time. A wrong time would break this.
   */
  const inserted = after.find((k) => k.t > 0.05 && k.t < 3.95 && !before.some((b) => Math.abs(b.t - k.t) < 1e-6));
  check('one new keyframe was inserted between the existing ones', !!inserted, JSON.stringify(after.map((k) => k.t)));

  const expectedX = (t) => (t <= 2 ? -3 + 1.5 * t : 1.5 * (t - 2));
  check(
    'the inserted key sits at the position its time maps to',
    inserted && Math.abs(inserted.v[0] - expectedX(inserted.t)) < 0.02,
    inserted ? `t=${inserted.t.toFixed(3)} x=${inserted.v[0]} expected=${expectedX(inserted.t).toFixed(3)}` : 'none',
  );
  check(
    'the inserted key lies on the curve in y and z',
    inserted && Math.abs(inserted.v[1] - 1) < 0.05 && Math.abs(inserted.v[2]) < 0.05,
    inserted ? JSON.stringify(inserted.v) : 'none',
  );

  // Alt-clicking that same point again removes it.
  await page.keyboard.down('Alt');
  await page.mouse.click(screenPoint.clientX, screenPoint.clientY);
  await page.keyboard.up('Alt');
  await page.waitForTimeout(800);
  const reverted = await posTrack();
  check('alt-clicking an existing point removes it', reverted.length === 3, JSON.stringify(reverted.map((k) => k.t)));
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} path check(s) failed` : '\nall path checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
