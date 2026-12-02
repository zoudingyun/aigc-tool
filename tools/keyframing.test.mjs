/**
 * JianYing-style keyframe recording.
 *
 * The contract, mirrored from JianYing and Premiere/AE:
 *   - every animatable parameter carries a diamond switch;
 *   - turning it on immediately stores the current value at the playhead (the anchor);
 *   - from then on, ANY edit to that parameter writes a keyframe at the playhead instead of
 *     changing a constant — typed value, gizmo drag or toolbar action alike;
 *   - turning it off removes the track.
 *
 *   node tools/keyframing.test.mjs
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
await page.addStyleTag({ content: 'body{margin:0}' });
await page.evaluate(() => {
  // A clean scene with no tracks, so every assertion starts from "recording is off".
  const scene = {
    version: 2, units: 'm', duration: 10, fps: 30, tracks: {},
    light: { azimuth: 42, elevation: 38, intensity: 2.4 },
    objects: [{ id: 'box-seed', kind: 'box', name: '方块 1', pos: [0, 0, 0], rot: [0, 0, 0], size: [0.8, 0.8, 0.8], tone: 0 }],
    cameras: [{ id: 'cam-seed', name: '机位 A', pos: [4, 3, 8], target: [0, 1, 0], fov: 40, aspect: 1.7778, near: 0.1, far: 200 }],
    activeCamera: 'cam-seed',
  };
  window.localStorage.setItem('dsh-3d-director/scene/v1', JSON.stringify(scene));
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
await page.waitForTimeout(1500);

const tracks = () =>
  page.evaluate(() => {
    const raw = window.localStorage.getItem('dsh-3d-director/scene/v1');
    if (!raw) return {};
    return JSON.parse(raw).tracks || {};
  });

const seekTo = async (fraction) => {
  const ruler = await page.locator('#panel-host .tl-ruler').boundingBox();
  await page.mouse.click(ruler.x + ruler.width * fraction, ruler.y + ruler.height / 2);
  await page.waitForTimeout(420);
};

await page.locator('#panel-host .col-left .rowitem').first().click();
await page.waitForTimeout(500);

/* ---- every animatable parameter carries a diamond ---- */
{
  const switches = await page.evaluate(() =>
    [...document.querySelectorAll('#panel-host .col-right .kf')].map((k) => ({
      title: k.getAttribute('title') || '',
      state: k.className.replace('kf', '').trim(),
    })),
  );
  check('the inspector shows a keyframe switch per parameter', switches.length >= 5, String(switches.length));

  const labelled = switches.filter((s) => /位置|旋转|缩放|透明度/.test(s.title)).length;
  check('the switches name their parameter', labelled >= 4, JSON.stringify(switches.map((s) => s.title).slice(0, 6)));
  check('every switch starts off', switches.every((s) => s.state === ''), JSON.stringify(switches.map((s) => s.state)));
}

/* ---- turning a switch on immediately records an anchor keyframe ---- */
{
  await seekTo(0.2);
  const time = await page.evaluate(() => {
    const m = /(\d{2}):(\d{2}):(\d{2}):(\d{2})/.exec(document.querySelector('#panel-host .tl-clock').textContent);
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 30 : null;
  });

  const posSwitch = page.locator('#panel-host .col-right .kf').filter({ hasNot: page.locator('[title]') });
  void posSwitch;
  // The position switch is the first diamond inside the transform block.
  const firstSwitch = page.locator('#panel-host .col-right .kf').first();
  await firstSwitch.click();
  await page.waitForTimeout(700);

  const after = await tracks();
  const track = after['object/box-seed/pos'];
  check('turning the switch on creates a position track', Array.isArray(track), JSON.stringify(Object.keys(after)));
  check('the anchor keyframe sits at the playhead', !!track && track.length === 1 && Math.abs(track[0].t - time) < 0.05,
    JSON.stringify(track && track.map((k) => k.t)));

  const state = await page.evaluate(() =>
    document.querySelector('#panel-host .col-right .kf').className.replace('kf', '').trim(),
  );
  check('the switch shows a keyframe under the playhead', state === 'at-key', state);
}

/* ---- moving the playhead off the key leaves the switch armed, not empty ---- */
{
  await seekTo(0.6);
  const state = await page.evaluate(() =>
    document.querySelector('#panel-host .col-right .kf').className.replace('kf', '').trim(),
  );
  check('away from a keyframe the switch shows armed', state === 'armed', state);
}

/* ---- editing a value at another time records a second keyframe automatically ---- */
{
  const posInputs = page
    .locator('#panel-host .col-insp .vec-field, #panel-host .col-right .vec-field')
    .filter({ has: page.locator('b', { hasText: '位置' }) })
    .locator('input');

  await posInputs.first().click();
  await posInputs.first().fill('2.5');
  await posInputs.first().press('Tab');
  await page.waitForTimeout(800);

  const after = await tracks();
  const track = after['object/box-seed/pos'] || [];
  check('editing an armed parameter adds a keyframe automatically', track.length === 2, JSON.stringify(track.map((k) => k.t)));
  // The anchor sits at the earlier time, so the edited key is the latest one, not simply "t > 1".
  const latest = [...track].sort((a, b) => a.t - b.t)[track.length - 1];
  check('the new keyframe carries the edited value', latest && Math.abs(latest.v[0] - 2.5) < 1e-6, JSON.stringify(latest));
}

/* ---- a parameter whose switch is off still changes a constant ---- */
{
  const scaleInputs = page
    .locator('#panel-host .col-right .vec-field')
    .filter({ has: page.locator('b', { hasText: '缩放' }) })
    .locator('input');
  await scaleInputs.first().click();
  await scaleInputs.first().fill('1.8');
  await scaleInputs.first().press('Tab');
  await page.waitForTimeout(700);

  const after = await tracks();
  check('an unarmed parameter creates no track', !after['object/box-seed/scale'], JSON.stringify(Object.keys(after)));
  const stored = await page.evaluate(() => {
    const s = JSON.parse(window.localStorage.getItem('dsh-3d-director/scene/v1'));
    return s.objects.find((o) => o.id === 'box-seed').scale;
  });
  check('an unarmed parameter still writes the constant', Math.abs(stored[0] - 1.8) < 1e-6, JSON.stringify(stored));
}

/* ---- the timeline shows the recorded keys ---- */
{
  const shown = await page.evaluate(() => document.querySelectorAll('#panel-host .tl-key').length);
  check('the timeline renders the recorded keyframes', shown >= 2, String(shown));
}

/* ---- turning the switch off removes the track ---- */
{
  await page.locator('#panel-host .col-right .kf').first().click();
  await page.waitForTimeout(700);
  const after = await tracks();
  check('turning the switch off removes the track', !after['object/box-seed/pos'], JSON.stringify(Object.keys(after)));
  const state = await page.evaluate(() =>
    document.querySelector('#panel-host .col-right .kf').className.replace('kf', '').trim(),
  );
  check('the switch returns to off', state === '', state);
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} keyframing check(s) failed` : '\nall keyframing checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
