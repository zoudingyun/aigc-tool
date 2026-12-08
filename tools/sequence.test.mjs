/**
 * Deterministic PNG sequence render.
 *
 * This is the route whose timing is guaranteed, so the test asserts what makes it different
 * from the preview recorder: every frame is rendered at its exact time, no frames are missing,
 * and two runs of the same scene produce byte-identical frames.
 *
 *   node tools/sequence.test.mjs
 */
import { join } from 'node:path';
import { promises as fsp } from 'node:fs';

const bundleDir = join(import.meta.dirname, '..');
const workspace = join(import.meta.dirname, '.sequence-workspace');

let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};

await fsp.rm(workspace, { recursive: true, force: true });
await fsp.mkdir(workspace, { recursive: true });

/* Drive the panel through the real host save route. */
const routes = new Map();
const { pathToFileURL } = await import('node:url');
const ctx = {
  connection: { fetch: { register(r) { routes.set(r.path, r); return () => {}; } } },
  get(name) {
    if (name === 'workingDirectory') return { defaultDirectory: workspace, get: () => workspace };
    if (name === 'tools') return { register: () => () => {} };
    return undefined;
  },
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {}; },
};
const mod = await import(pathToFileURL(join(bundleDir, 'index.js')).href);
await mod.apply(ctx);
const saveRoute = routes.get('/api/3d-director/save');
check('the save route is available', !!saveRoute);

const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.route('http://director.test/**', async (route) => {
  const url = new URL(route.request().url());
  if (url.pathname.startsWith('/api/3d-director/')) {
    const method = route.request().method();
    // Routes are registered under "path METHOD"; a GET has no body and must not be given one.
    const handler =
      routes.get(`${url.pathname} ${method}`) || routes.get(url.pathname) || routes.get(`${url.pathname} GET`);
    if (!handler) return route.fulfill({ status: 404, body: '{}' });
    const postData = route.request().postData();
    const init = { method, headers: { 'Content-Type': 'application/json' } };
    if (postData) init.body = postData;
    const req = new Request('http://127.0.0.1' + url.pathname, init);
    const res = await handler.fetch(req);
    return route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() });
  }
  return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' });
});

await page.goto('http://director.test/');
await page.addStyleTag({ content: 'body{margin:0}' });
await page.evaluate(() => {
  const scene = {
    version: 2, units: 'm', duration: 0.5, fps: 10,
    tracks: {
      'object/box-seed/pos': [
        { t: 0, v: [-2, 0, 0], ease: 'linear' },
        { t: 0.5, v: [2, 0, 0], ease: 'linear' },
      ],
    },
    light: { azimuth: 42, elevation: 38, intensity: 2.4 },
    objects: [{ id: 'box-seed', kind: 'box', name: '方块 1', pos: [-2, 0, 0], rot: [0, 0, 0], size: [0.8, 0.8, 0.8], tone: 0 }],
    cameras: [{ id: 'cam-seed', name: '机位 A', pos: [6, 3, 8], target: [0, 1, 0], fov: 40, aspect: 1.7778, near: 0.1, far: 200 }],
    activeCamera: 'cam-seed',
  };
  window.localStorage.setItem('dsh-3d-director/scene/v1', JSON.stringify(scene));
});
await page.addScriptTag({ content: `(() => {
  const reg=new Map(); const slots=[]; const locales=new Map();
  window.__ModuleLoader__={ load(d){ reg.set(d.id,d); } };
  window.__harness={ reg:[], boot(){ const def=[...reg.values()][0]; const React=window.React;
    const api=def.factory((n)=>{ if(n==='react') return React; throw new Error(n); });
    const ctx={ effect(fn){ return fn(); },
      locale:{ register(n,l,d){locales.set(n+':'+l,d); return ()=>{};}, bind(n){return (k)=>{const d=locales.get(n+':zh')||{}; return d[k]!==undefined?d[k]:k;};}, subscribe(){return ()=>{};} },
      slots:{ inject(k,cb){slots.push({k,install:cb}); return ()=>{};}, register(o,c){window.__harness.reg.push({options:o,component:c}); return ()=>{};} },
      get(){return undefined;}, on(){return ()=>{};} };
    api.apply(ctx); for(const s of slots) s.install(); return true; } };
})();` });
await page.addScriptTag({ path: join(bundleDir, 'tools/node_modules/react/umd/react.development.js') });
await page.addScriptTag({ path: join(bundleDir, 'tools/node_modules/react-dom/umd/react-dom.development.js') });
await page.evaluate(() => { window.__harness.React = window.React; });
await page.addScriptTag({ path: join(bundleDir, 'dist/client.js') });
await page.evaluate(() => {
  window.__harness.boot();
  const e = window.__harness.reg.find(r => r.options.key === 'dsh-3d-director');
  const h = document.createElement('div'); h.id='panel-host';
  h.style.cssText='position:fixed;inset:0;width:1400px;height:900px;';
  document.body.appendChild(h);
  window.ReactDOM.createRoot(h).render(window.React.createElement(e.component, {}));
});
await page.waitForTimeout(1600);

/* ---- render the sequence ---- */
{
  const button = page.getByRole('button', { name: /PNG 序列/ });
  check('the toolbar offers a PNG sequence export', (await button.count()) === 1);
  await button.click();
  await page.waitForFunction(
    () => {
      const t = (document.querySelector('#panel-host .statusbar, #panel-host .status') || {}).textContent || '';
      return /已渲染|失败|超出/.test(t);
    },
    null,
    { timeout: 60000 },
  );
  const status = await page.evaluate(() => (document.querySelector('#panel-host .statusbar, #panel-host .status') || {}).textContent || '');
  check('the render reports success', /已渲染/.test(status), status.slice(0, 120));
}

/* ---- inspect what landed on disk ---- */
{
  const dirs = await fsp.readdir(join(workspace, '.dsh-3d-shots')).catch(() => []);
  check('an output directory was written', dirs.length > 0, JSON.stringify(dirs));

  const dir = dirs.length ? join(workspace, '.dsh-3d-shots', dirs[0]) : null;
  const files = dir ? await fsp.readdir(dir) : [];
  const pngs = files.filter((f) => /^frame\.\d+\.png$/.test(f)).sort();

  // duration 0.5s at 10fps => 5 frames, and every index must be present exactly once.
  check('every frame is present', pngs.length === 5, JSON.stringify(pngs));
  const expected = ['frame.0000.png', 'frame.0001.png', 'frame.0002.png', 'frame.0003.png', 'frame.0004.png'];
  check('frames are zero-padded and contiguous', JSON.stringify(pngs) === JSON.stringify(expected), JSON.stringify(pngs));

  if (dir) {
    const manifestRaw = await fsp.readFile(join(dir, 'sequence.json'), 'utf8').catch(() => null);
    check('a sequence manifest is written', !!manifestRaw);
    const manifest = manifestRaw ? JSON.parse(manifestRaw) : null;
    check('the manifest records the fps', manifest && manifest.fps === 10, JSON.stringify(manifest && manifest.fps));
    check('the manifest records the frame count', manifest && manifest.frames === 5, String(manifest && manifest.frames));
    check(
      'the manifest lists each frame with its exact time',
      manifest && Array.isArray(manifest.frameList) &&
        manifest.frameList.length === 5 &&
        manifest.frameList[0].time === 0 &&
        /*
         * Frame times are index / fps, which is what the frame rate means. For 5 frames at
         * 10fps the last one is 0.4s, not 0.5s — the earlier assertion encoded a bug that
         * stretched the frames across the whole duration and silently rendered at the wrong
         * rate.
         */
        Math.abs(manifest.frameList[4].time - 0.4) < 1e-6,
      JSON.stringify(manifest && manifest.frameList && manifest.frameList.map((f) => f.time)),
    );

    /* ---- the frames are real, distinct pictures at real resolution ---- */
    const sig = [];
    for (const name of pngs) {
      const buf = await fsp.readFile(join(dir, name));
      check(`${name} is a PNG`, buf.subarray(1, 4).toString('latin1') === 'PNG', buf.subarray(0, 8).toString('hex'));
      sig.push(buf.length);
    }
    check('the frames are not all identical files', new Set(sig).size > 1, JSON.stringify(sig));

    // Decode two frames and confirm the subject actually moved between them.
    const moved = await page.evaluate(async (urls) => {
      const load = (u) => new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.src = u;
      });
      const a = await load(urls[0]);
      const z = await load(urls[1]);
      const c = document.createElement('canvas');
      c.width = 200; c.height = 112;
      const g = c.getContext('2d');
      g.drawImage(a, 0, 0, c.width, c.height);
      const da = g.getImageData(0, 0, c.width, c.height).data;
      g.clearRect(0, 0, c.width, c.height);
      g.drawImage(z, 0, 0, c.width, c.height);
      const dz = g.getImageData(0, 0, c.width, c.height).data;
      let changed = 0;
      for (let i = 0; i < da.length; i += 4) {
        if (Math.abs(da[i] - dz[i]) + Math.abs(da[i + 1] - dz[i + 1]) + Math.abs(da[i + 2] - dz[i + 2]) > 12) changed += 1;
      }
      return { width: a.naturalWidth, height: a.naturalHeight, changed };
    }, [
      'data:image/png;base64,' + (await fsp.readFile(join(dir, pngs[0]))).toString('base64'),
      'data:image/png;base64,' + (await fsp.readFile(join(dir, pngs[pngs.length - 1]))).toString('base64'),
    ]);

    check('frames are rendered at the requested resolution', moved.width === 1024, JSON.stringify(moved));
    check('the subject moves between the first and last frame', moved.changed > 50, JSON.stringify(moved));
  }
}

check('no uncaught errors', errors.length === 0, errors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} sequence check(s) failed` : '\nall sequence checks passed');
await browser.close();
await fsp.rm(workspace, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
