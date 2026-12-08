/**
 * Timeline behaviour, driven through the real panel.
 *
 *   node tools/timeline.test.mjs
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
await page.waitForTimeout(1400);

const q = (sel) => page.locator(`#panel-host ${sel}`);
const scene = () =>
  page.evaluate(() => {
    const raw = window.localStorage.getItem('dsh-3d-director/scene/v1');
    return raw ? JSON.parse(raw) : null;
  });

/* ---- the timeline is present ---- */
{
  check('timeline panel renders', (await q('.tl').count()) === 1);
  check(
    'timeline shows the duration as timecode',
    /00:00:05:00/.test((await q('.tl-clock').textContent()) || ''),
    await q('.tl-clock').textContent(),
  );
  check('empty timeline explains itself', (await q('.tl-empty').count()) === 1);
}

/* ---- arm a property from the inspector's keyframe diamond ---- */
{
  await q('.col-left .rowitem').first().click();
  await page.waitForTimeout(400);

  /*
   * Tracks are armed with the diamond beside each parameter, as in JianYing, rather than with
   * a separate "+ 轨道" button.
   */
  const switches = page.locator('#panel-host .insp .kf');
  check('inspector offers a keyframe switch per animatable property', (await switches.count()) >= 4, String(await switches.count()));

  await switches.first().click();
  await page.waitForTimeout(600);

  const s = await scene();
  const keys = s ? Object.keys(s.tracks || {}) : [];
  check('arming creates exactly one track', keys.length === 1, JSON.stringify(keys));
  check('the track key encodes kind, id and property', /^object\/.+\/pos$/.test(keys[0] || ''), keys[0]);
  check('the track starts with one keyframe at the playhead', s && s.tracks[keys[0]].length === 1,
    JSON.stringify(s && s.tracks[keys[0]]));

  check('the timeline now lists the track', (await q('.tl-rowlabel').count()) === 1, String(await q('.tl-rowlabel').count()));
  check('the empty hint is gone', (await q('.tl-empty').count()) === 0);
}

/* ---- keyframes can be added at the playhead ---- */
{
  // Move the playhead by clicking the ruler partway along.
  const ruler = await q('.tl-ruler').boundingBox();
  await page.mouse.click(ruler.x + ruler.width * 0.5, ruler.y + ruler.height / 2);
  await page.waitForTimeout(400);
  const clock = await q('.tl-clock').textContent();
  check('clicking the ruler moves the playhead', !/^0\.00s/.test(clock || ''), clock);

  await q('.tl-rowlabel').first().click();
  await page.waitForTimeout(200);
  await page.getByRole('button', { name: '插入关键帧' }).click();
  await page.waitForTimeout(600);

  const s = await scene();
  const key = Object.keys(s.tracks)[0];
  const frames = s.tracks[key];
  check('inserting adds a second keyframe', frames.length === 2, JSON.stringify(frames.map((f) => f.t)));
  check('the new keyframe sits at the playhead time', frames[1].t > 0.5 && frames[1].t < 4.5, String(frames[1].t));
  check('keyframes are sorted by time', frames[0].t < frames[1].t, JSON.stringify(frames.map((f) => f.t)));
  check('the lane draws one marker per keyframe', (await q('.tl-key').count()) === 2, String(await q('.tl-key').count()));
}

/* ---- easing can be changed per keyframe ---- */
{
  await q('.tl-key').first().click();
  await page.waitForTimeout(400);
  check('clicking a keyframe opens the easing menu', (await q('.tl-menu').count()) === 1);

  const menuButtons = await q('.tl-menu button').allTextContents();
  check('the menu offers the easing presets', ['线性', '缓入', '缓出', '缓入缓出'].every((n) => menuButtons.includes(n)), menuButtons.join('|'));

  await page.getByRole('button', { name: '缓出', exact: true }).click();
  await page.waitForTimeout(600);
  const s = await scene();
  const key = Object.keys(s.tracks)[0];
  check('the chosen easing is stored on the keyframe', s.tracks[key][0].ease === 'easeOut', s.tracks[key][0].ease);
}

/* ---- playback moves the playhead ---- */
{
  await page.getByRole('button', { name: '⏮' }).click();
  await page.waitForTimeout(300);
  const before = await q('.tl-clock').textContent();
  await page.getByRole('button', { name: '播放' }).click();
  await page.waitForTimeout(900);
  const during = await q('.tl-clock').textContent();
  check('playback advances the clock', before !== during, `${before} -> ${during}`);
  await page.getByRole('button', { name: '暂停' }).click();
  await page.waitForTimeout(300);
}

/* ---- the timeline can be hidden ---- */
{
  await page.locator('#panel-host button[aria-label="时间轴"]').click();
  await page.waitForTimeout(400);
  check('the toolbar toggle hides the timeline', (await q('.tl').count()) === 0);
  await page.locator('#panel-host button[aria-label="时间轴"]').click();
  await page.waitForTimeout(400);
  check('the toggle brings it back', (await q('.tl').count()) === 1);
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} timeline check(s) failed` : '\nall timeline checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
