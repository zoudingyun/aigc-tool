/**
 * Animation screenshot: builds a multi-keyframe position track, then captures the free view
 * so the motion curve and the camera view can be checked by eye.
 *
 *   node tools/capture-anim.mjs
 */
import { join } from 'node:path';

const bundleDir = join(import.meta.dirname, '..');
const outDir = join(bundleDir, 'tools', '.capture');
const { chromium } = await import('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });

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

  // Seed a scene with a curved position track so the screenshot shows real animation data.
  const scene = {
    version: 2,
    units: 'm',
    duration: 5,
    fps: 30,
    tracks: {},
    light: { azimuth: 42, elevation: 38, intensity: 2.4 },
    objects: [
      { id: 'box-seed', kind: 'box', name: '方块 1', pos: [0, 0, 0], rot: [0, 0, 0], size: [0.8, 0.8, 0.8], tone: 0 },
      { id: 'man-seed', kind: 'mannequin', name: '人形 1', pos: [2.4, 0, 0.6], rot: [0, -25, 0], scale: 1, tone: 1, pose: 'walk' },
    ],
    cameras: [
      { id: 'cam-seed', name: '机位 A', pos: [5.4, 2.4, 6.2], target: [0.6, 1, 0], fov: 40, aspect: 1.7778, near: 0.1, far: 200 },
    ],
    activeCamera: 'cam-seed',
  };
  scene.tracks['object/box-seed/pos'] = [
    { t: 0, v: [-3.2, 0, 1.2], ease: 'easeInOut' },
    { t: 1.6, v: [-0.6, 1.1, -2.2], ease: 'easeOut' },
    { t: 3.1, v: [2.4, 0.4, 1.6], ease: 'easeIn' },
    { t: 5, v: [3.6, 0, -1.4] },
  ];
  scene.tracks['object/man-seed/rot'] = [
    { t: 0, v: [0, -90, 0], ease: 'linear' },
    { t: 5, v: [0, 90, 0] },
  ];
  window.localStorage.setItem('dsh-3d-director/scene/v1', JSON.stringify(scene));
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

// Select the animated box so its motion curve is drawn.
await page.locator('#panel-host .col-left .rowitem').first().click();
await page.waitForTimeout(600);
await page.mouse.move(60, 900);
await page.waitForTimeout(400);
await page.screenshot({ path: join(outDir, 'anim-path.png') });

// Scrub to the middle of the timeline to prove the pose follows the tracks.
const ruler = await page.locator('#panel-host .tl-ruler').boundingBox();
await page.mouse.click(ruler.x + ruler.width * 0.42, ruler.y + ruler.height / 2);
await page.waitForTimeout(600);
await page.mouse.move(60, 900);
await page.screenshot({ path: join(outDir, 'anim-mid.png') });

await browser.close();
console.log('captured anim-path.png and anim-mid.png');
