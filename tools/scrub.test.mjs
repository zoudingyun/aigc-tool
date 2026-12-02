/**
 * Playhead and scrubbing.
 *
 * Two defects this guards against:
 *   - the seek maths subtracted the label column twice, so dragging barely moved the time;
 *   - the playhead was drawn inside the ruler only, not across the tracks.
 *
 *   node tools/scrub.test.mjs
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

await page.route('http://director.test/**', (route) =>
  route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
);
await page.goto('http://director.test/');
await page.evaluate(() => {
  window.fetch = async () => new Response('{}', { status: 500 });
  const scene = {
    version: 2, units: 'm', duration: 10, fps: 30,
    tracks: {
      'object/box-seed/pos': [
        { t: 0, v: [-3, 1, 0], ease: 'linear' },
        { t: 5, v: [0, 1, 0], ease: 'linear' },
        { t: 10, v: [3, 1, 0] },
      ],
    },
    light: { azimuth: 42, elevation: 38, intensity: 2.4 },
    objects: [{ id: 'box-seed', kind: 'box', name: '方块 1', pos: [0, 0, 0], rot: [0, 0, 0], size: [0.6, 0.6, 0.6], tone: 0 }],
    cameras: [{ id: 'cam-seed', name: '机位 A', pos: [4, 3, 8], target: [0, 1, 0], fov: 40, aspect: 1.7778, near: 0.1, far: 200 }],
    activeCamera: 'cam-seed',
  };
  window.localStorage.setItem('dsh-3d-director/scene/v1', JSON.stringify(scene));
});
await page.addStyleTag({ content: 'body{margin:0}' });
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
await page.waitForTimeout(1400);

const clock = () => page.locator('#panel-host .tl-clock').textContent();
/* The transport now shows HH:MM:SS:FF, so parse frames instead of a seconds suffix. */
const readTime = async () => {
  const text = (await clock()) || '';
  const m = /(\d{2}):(\d{2}):(\d{2}):(\d{2})/.exec(text);
  if (!m) return NaN;
  const [, hh, mm, ss, ff] = m.map(Number);
  return hh * 3600 + mm * 60 + ss + ff / 30;
};

/* ---- the playhead spans the whole timeline, not just the ruler ---- */
{
  const geom = await page.evaluate(() => {
    const head = document.querySelector('#panel-host .tl-playhead');
    const lanes = document.querySelector('#panel-host .tl-lanes');
    const ruler = document.querySelector('#panel-host .tl-ruler');
    if (!head || !lanes || !ruler) return null;
    const h = head.getBoundingClientRect();
    const l = lanes.getBoundingClientRect();
    const r = ruler.getBoundingClientRect();
    return {
      headTop: Math.round(h.top),
      headBottom: Math.round(h.bottom),
      headHeight: Math.round(h.height),
      lanesHeight: Math.round(l.height),
      rulerHeight: Math.round(r.height),
      laneTop: Math.round(l.top),
    };
  });
  check('a playhead element exists', !!geom, 'missing');
  check(
    'playhead runs the full lane height',
    geom && geom.headHeight >= geom.lanesHeight - 2,
    JSON.stringify(geom),
  );
  check(
    'playhead is taller than the ruler alone',
    geom && geom.headHeight > geom.rulerHeight * 2,
    JSON.stringify(geom),
  );
  check(
    'playhead starts at the top of the lane column',
    geom && Math.abs(geom.headTop - geom.laneTop) <= 2,
    JSON.stringify(geom),
  );
}

/* ---- dragging on the ruler scrubs, and the line follows ---- */
{
  const ruler = await page.locator('#panel-host .tl-ruler').boundingBox();
  const midX = ruler.x + ruler.width / 2;
  const midY = ruler.y + ruler.height / 2;

  await page.mouse.move(midX, midY);
  await page.mouse.down();
  await page.waitForTimeout(120);
  await page.mouse.up();
  await page.waitForTimeout(200);

  const atMid = await readTime();
  check('clicking the middle of the ruler seeks to about half the duration', Math.abs(atMid - 5) < 1.2, String(atMid));

  // Drag from a quarter to three quarters and confirm the time follows the pointer.
  const q1 = ruler.x + ruler.width * 0.25;
  const q3 = ruler.x + ruler.width * 0.75;
  await page.mouse.move(q1, midY);
  await page.mouse.down();
  await page.waitForTimeout(80);
  const during = await readTime();
  await page.mouse.move(q3, midY, { steps: 12 });
  await page.waitForTimeout(120);
  const after = await readTime();
  await page.mouse.up();
  await page.waitForTimeout(150);

  check('dragging right increases the time', after > during + 2, `${during} -> ${after}`);
  check('the drag ends near three quarters of the duration', Math.abs(after - 7.5) < 1.2, String(after));

  const headLeft = await page.evaluate(() => {
    const head = document.querySelector('#panel-host .tl-playhead');
    const layer = document.querySelector('#panel-host .tl-playlayer');
    const h = head.getBoundingClientRect();
    const l = layer.getBoundingClientRect();
    return { offset: h.left - l.left, width: l.width };
  });
  check('the playhead moved with the scrub', headLeft.offset > headLeft.width * 0.6, JSON.stringify(headLeft));
}

/* ---- scrubbing still works when the pointer leaves the ruler vertically ---- */
{
  const ruler = await page.locator('#panel-host .tl-ruler').boundingBox();
  await page.mouse.move(ruler.x + ruler.width * 0.2, ruler.y + ruler.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(80);
  // Move far below the ruler, into the track area.
  await page.mouse.move(ruler.x + ruler.width * 0.4, ruler.y + 160, { steps: 10 });
  await page.waitForTimeout(120);
  const during = await readTime();
  await page.mouse.up();
  check('dragging continues below the ruler', Math.abs(during - 4) < 1.2, String(during));
}

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} scrub check(s) failed` : '\nall scrub checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
