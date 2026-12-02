/**
 * Editing an animated property must land on the track, not on the static field.
 *
 * The bug: with a position track the mesh is driven by the sampled value, so writing the
 * object's `pos` was overwritten on the next frame and the drag appeared to snap back.
 *
 *   node tools/animated-edit.test.mjs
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
await page.evaluate(() => {
  window.fetch = async () => new Response('{}', { status: 500 });
  const scene = {
    version: 2, units: 'm', duration: 10, fps: 30,
    tracks: {
      'object/box-seed/pos': [
        { t: 0, v: [0, 0, 0], ease: 'linear' },
        { t: 10, v: [4, 0, 0] },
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

const storyboard = () =>
  page.evaluate(() => {
    const raw = window.localStorage.getItem('dsh-3d-director/scene/v1');
    const scene = raw ? JSON.parse(raw) : null;
    return scene;
  });
const posInputs = page
  .locator('#panel-host .insp .vec-field')
  .filter({ has: page.locator('b', { hasText: '位置' }) })
  .locator('input');

await page.locator('#panel-host .col-left .rowitem').first().click();
await page.waitForTimeout(500);

/* ---- typing a position on an animated object lands on the track ---- */
{
  const before = await storyboard();
  const trackBefore = before.tracks['object/box-seed/pos'];

  await posInputs.first().click();
  await posInputs.first().fill('2.5');
  await posInputs.first().press('Tab');
  await page.waitForTimeout(700);

  const after = await storyboard();
  const track = after.tracks['object/box-seed/pos'];
  /*
   * The playhead sits at 0, where the seeded track already has a key, so the edit REPLACES
   * that key rather than adding one — exactly what an editor does when you type over a
   * keyed property at a keyframe's time.
   */
  check('the key count is unchanged at an existing keyframe', track.length === trackBefore.length,
    `${trackBefore.length} -> ${track.length}`);
  check(
    'the keyframe under the playhead takes the typed value',
    track[0].t === 0 && Math.abs(track[0].v[0] - 2.5) < 1e-6,
    JSON.stringify(track[0]),
  );
  check(
    'the later keyframe is untouched',
    Math.abs(track[track.length - 1].v[0] - 4) < 1e-6,
    JSON.stringify(track[track.length - 1]),
  );

  const shown = await posInputs.first().inputValue();
  check('the field still shows the typed value after a frame', shown === '2.5', shown);
}

/* ---- an object without a track keeps plain static behaviour ---- */
{
  const inputs = page
    .locator('#panel-host .insp .vec-field')
    .filter({ has: page.locator('b', { hasText: '尺寸' }) })
    .locator('input');
  await inputs.first().click();
  await inputs.first().fill('1.4');
  await inputs.first().press('Tab');
  await page.waitForTimeout(600);

  const s = await storyboard();
  const box = s.objects.find((o) => o.id === 'box-seed');
  check('a non-animated property writes the static field', Math.abs(box.size[0] - 1.4) < 1e-6, JSON.stringify(box.size));
  check('no track was created for size', !s.tracks['object/box-seed/size'], 'unexpected track');
}

/* ---- scrubbing away from the key shows the interpolated pose ---- */
{
  const ruler = await page.locator('#panel-host .tl-ruler').boundingBox();
  await page.mouse.click(ruler.x + ruler.width * 0.9, ruler.y + ruler.height / 2);
  await page.waitForTimeout(500);
  const shown = await posInputs.first().inputValue();
  /*
   * The track now runs 2.5 at t=0 to 4 at t=10, so at 90% the interpolated pose is about
   * 3.85. Seeing the typed 2.5 here would mean the field is not reading the sampled value.
   */
  check('scrubbing moves the shown pose off the edited value', Math.abs(Number(shown) - 2.5) > 0.5, shown);
  check('the scrubbed pose matches the interpolation', Math.abs(Number(shown) - 3.85) < 0.35, shown);
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} animated-edit check(s) failed` : '\nall animated-edit checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
