/**
 * The four reported defects, each asserted by behaviour rather than by code shape.
 *
 *   node tools/export-quality.test.mjs
 */
import { join } from 'node:path';
import { promises as fsp } from 'node:fs';
import { pathToFileURL } from 'node:url';

const bundleDir = join(import.meta.dirname, '..');
const workspace = join(import.meta.dirname, '.quality-workspace');

let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};

await fsp.rm(workspace, { recursive: true, force: true });
await fsp.mkdir(workspace, { recursive: true });

/* ---- 1. host resolves a nested, user-chosen export directory ---- */
{
  const mod = await import(pathToFileURL(join(bundleDir, 'index.js')).href);
  const routes = new Map();
  await mod.apply({
    connection: { fetch: { register(r) { routes.set(r.path, r); return () => {}; } } },
    get(n) {
      if (n === 'workingDirectory') return { defaultDirectory: workspace, get: () => workspace };
      if (n === 'tools') return { register: () => () => {} };
      return undefined;
    },
    effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {}; },
  });

  const save = routes.get('/api/3d-director/save');
  const post = (body) =>
    save.fetch(new Request('http://127.0.0.1/api/3d-director/save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));

  const nested = await post({ name: 'shot', subdir: 'renders/cam-a', files: [{ name: 'a.txt', text: 'x' }] });
  const nestedBody = await nested.json();
  check('a nested export directory is accepted', nested.status === 200, JSON.stringify(nestedBody).slice(0, 140));
  check('the reported path includes the subdirectory',
    String(nestedBody.dir || '').replace(/\\/g, '/').startsWith('renders/cam-a/'), nestedBody.dir);

  const onDisk = await fsp.stat(join(workspace, 'renders', 'cam-a', 'shot', 'a.txt')).catch(() => null);
  check('the files land in that directory', !!onDisk, 'missing');

  /* Default behaviour is unchanged when no directory is given. */
  const plain = await post({ name: 'dflt', files: [{ name: 'a.txt', text: 'x' }] });
  const plainBody = await plain.json();
  check('with no subdirectory it still uses .dsh-3d-shots',
    String(plainBody.dir || '').replace(/\\/g, '/').startsWith('.dsh-3d-shots/'), plainBody.dir);

  /* Escapes are refused rather than silently clamped. */
  for (const [label, subdir] of [
    ['parent traversal', '../outside'],
    ['absolute windows path', 'C:/Windows/Temp'],
    ['absolute posix path', '/tmp/nope'],
  ]) {
    const res = await post({ name: 'bad', subdir, files: [{ name: 'a.txt', text: 'x' }] });
    check(`it refuses ${label}`, res.status === 400, String(res.status));
  }
}

/* ---- 2 & 4: rendered frames carry no editor markers, and colours are respected ---- */
const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.route('http://director.test/**', async (route) => {
  const url = new URL(route.request().url());
  if (url.pathname.startsWith('/api/3d-director/')) {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, canAssemble: false, ffmpeg: false, files: [], dir: 'x' }),
    });
  }
  return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' });
});

await page.goto('http://director.test/');
await page.addStyleTag({ content: 'body{margin:0}' });
await page.evaluate(() => {
  const scene = {
    version: 2, units: 'm', duration: 1, fps: 10, tracks: {},
    light: { azimuth: 42, elevation: 38, intensity: 2.4 },
    // A strongly coloured object: if the renderer honours `color`, the frame is unmistakably red.
    objects: [
      { id: 'box-seed', kind: 'box', name: '方块 1', pos: [0, 0, 0], rot: [0, 0, 0], size: [1, 1, 1], tone: 0, color: '#ff0000', material: 'matte' },
    ],
    cameras: [
      { id: 'cam-seed', name: '机位 A', pos: [5, 3, 7], target: [0, 1, 0], fov: 40, aspect: 1.7778, near: 0.1, far: 200 },
    ],
    activeCamera: 'cam-seed',
  };
  window.localStorage.setItem('dsh-3d-director/scene/v1', JSON.stringify(scene));
});
await page.addScriptTag({
  content: `(() => {
    const reg = new Map(); const slots = []; const locales = new Map();
    window.__ModuleLoader__ = { load(d) { reg.set(d.id, d); } };
    window.__harness = { reg: [], boot() { const def = [...reg.values()][0]; const React = window.React;
      const api = def.factory((n) => { if (n === 'react') return React; throw new Error(n); });
      const ctx = { effect(fn) { return fn(); },
        locale: { register(n,l,d){locales.set(n+':'+l,d); return ()=>{};}, bind(n){return (k)=>{const d=locales.get(n+':zh')||{}; return d[k]!==undefined?d[k]:k;};}, subscribe(){return ()=>{};} },
        slots: { inject(k,cb){slots.push({k,install:cb}); return ()=>{};}, register(o,c){window.__harness.reg.push({options:o,component:c}); return ()=>{};} },
        get(){ return undefined; }, on(){ return ()=>{}; } };
      api.apply(ctx); for (const s of slots) s.install(); return true; } };
  })();`,
});
await page.addScriptTag({ path: join(bundleDir, 'tools', 'node_modules', 'react', 'umd', 'react.development.js') });
await page.addScriptTag({ path: join(bundleDir, 'tools', 'node_modules', 'react-dom', 'umd', 'react-dom.development.js') });
await page.evaluate(() => { window.__harness.React = window.React; });
await page.addScriptTag({ path: join(bundleDir, 'dist', 'client.js') });
await page.evaluate(() => {
  window.__harness.boot();
  const e = window.__harness.reg.find((r) => r.options.key === 'dsh-3d-director');
  const h = document.createElement('div');
  h.id = 'panel-host';
  h.style.cssText = 'position:fixed;inset:0;width:1400px;height:900px;';
  document.body.appendChild(h);
  window.ReactDOM.createRoot(h).render(window.React.createElement(e.component, {}));
});
await page.waitForTimeout(1600);

/* Camera view shows the shot exactly as it will export. */
await page.locator('#panel-host .topbar button[aria-label="机位视角"]').click();
await page.waitForTimeout(700);

/* ---- 2. no blue marker box in the exported frame ---- */
{
  const probe = await page.evaluate(() => {
    const c = document.querySelector('#panel-host canvas');
    if (!c) return null;
    const t = document.createElement('canvas');
    t.width = 240; t.height = 135;
    const g = t.getContext('2d');
    g.drawImage(c, 0, 0, 240, 135);
    const d = g.getImageData(0, 0, 240, 135).data;
    /*
     * The camera marker is a saturated blue outline. Count pixels that are clearly blue-dominant
     * — the object is red and the background is grey, so any such pixel is a leaked marker.
     */
    let blue = 0;
    for (let i = 0; i < d.length; i += 4) {
      const [r, gg, b] = [d[i], d[i + 1], d[i + 2]];
      if (b > 150 && b - r > 60 && b - gg > 40) blue += 1;
    }
    return { blue, total: d.length / 4 };
  });
  check('no camera marker is drawn into the shot', probe && probe.blue < 20, JSON.stringify(probe));
}

/* ---- 4. the custom colour reaches the render ---- */
{
  const probe = await page.evaluate(() => {
    const c = document.querySelector('#panel-host canvas');
    const t = document.createElement('canvas');
    t.width = 240; t.height = 135;
    const g = t.getContext('2d');
    g.drawImage(c, 0, 0, 240, 135);
    const d = g.getImageData(0, 0, 240, 135).data;
    let red = 0;
    for (let i = 0; i < d.length; i += 4) {
      const [r, gg, b] = [d[i], d[i + 1], d[i + 2]];
      if (r > 90 && r - gg > 45 && r - b > 45) red += 1;
    }
    return red;
  });
  check('a custom object colour reaches the viewport', probe > 80, String(probe));
}

/* ---- 4b. changing the colour in the inspector updates the scene data ---- */
{
  await page.locator('#panel-host .col-left .rowitem').first().click();
  await page.waitForTimeout(500);
  // Appearance lives in its own tab now, so open it before looking for the colour control.
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await page.waitForTimeout(300);
  const changed = await page.evaluate(async () => {
    const input = document.querySelector('#panel-host .col-right .swatch');
    if (!input) return { found: false };
    // React listens to input events for controlled inputs.
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '#00ff00');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    const s = JSON.parse(window.localStorage.getItem('dsh-3d-director/scene/v1'));
    return { found: true, color: s.objects[0].color };
  });
  check('the inspector exposes a colour control', changed.found === true, JSON.stringify(changed));
  check('editing the colour persists to the scene', changed.color === '#00ff00', JSON.stringify(changed.color));
}

/* ---- 3. a progress bar appears while exporting and clears afterwards ---- */
{
  const before = await page.evaluate(() => !!document.querySelector('#panel-host .progress'));
  check('no progress bar is shown while idle', before === false, String(before));

  await page.locator('#panel-host .topbar button[aria-label="导出视频"]').click();
  // Sampling right after the click catches the bar while frames are being produced.
  const during = await page.waitForFunction(
    () => !!document.querySelector('#panel-host .progress'),
    null,
    { timeout: 15000 },
  ).then(() => true).catch(() => false);
  check('a progress bar appears during export', during === true);

  const filled = await page.evaluate(() => {
    const bar = document.querySelector('#panel-host .progress > i');
    return bar ? { width: bar.style.width, text: (document.querySelector('#panel-host .progress > em') || {}).textContent } : null;
  });
  check('the bar reports numeric progress', !!filled && /%/.test(filled.width), JSON.stringify(filled));

  await page.waitForFunction(
    () => !document.querySelector('#panel-host .progress'),
    null,
    { timeout: 60000 },
  ).catch(() => {});
  const after = await page.evaluate(() => !!document.querySelector('#panel-host .progress'));
  check('the progress bar clears when the export finishes', after === false, String(after));
}

/* ---- 1b. the export directory field is present and persists ---- */
{
  const field = await page.evaluate(() => {
    const input = document.querySelector('#panel-host .exportdir input');
    return input ? { found: true, value: input.value, placeholder: input.placeholder } : { found: false };
  });
  check('the panel offers an export directory field', field.found === true, JSON.stringify(field));
  check('it defaults to the shots folder hint', (field.placeholder || '').includes('.dsh-3d-shots'), JSON.stringify(field.placeholder));

  await page.evaluate(() => {
    const input = document.querySelector('#panel-host .exportdir input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'my-renders');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForTimeout(600);
  const stored = await page.evaluate(() => window.localStorage.getItem('dsh-3d-director/exportDir/v1'));
  check('the chosen directory is remembered', stored === 'my-renders', String(stored));
}

check('no uncaught errors', errors.length === 0, errors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} export-quality check(s) failed` : '\nall export-quality checks passed');
await browser.close();
await fsp.rm(workspace, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
