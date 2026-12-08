/**
 * End-to-end: a rendered video written through the REAL host route.
 *
 * The reported failure was "视频渲染失败：cannot decode preview.mp4": the route rejected the
 * data URL a video Blob produces. This test wires the panel to the actual host handler so the
 * whole path is exercised, not a stub.
 */
import { join } from 'node:path';
import { promises as fsp } from 'node:fs';
import { pathToFileURL } from 'node:url';

const bundleDir = process.cwd();
const workspace = join(bundleDir, 'tools', '.video-workspace');
let failures = 0;
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); if (!ok) failures += 1; };

await fsp.rm(workspace, { recursive: true, force: true });
await fsp.mkdir(workspace, { recursive: true });

// Boot the real Host half and capture its routes.
const routes = new Map();
const ctx = {
  connection: { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } },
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
check('the host save route is registered', !!saveRoute);

const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: false, args: ['--window-size=1400,900'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

/*
 * Route the page's /api/ calls into the real host handler, bridging Playwright's request
 * object to a standard Request/Response pair.
 */
await page.route('http://director.test/**', async (route) => {
  const url = new URL(route.request().url());
  if (url.pathname.startsWith('/api/3d-director/')) {
    const method = route.request().method();
    // Routes register as "path METHOD"; a GET carries no body and must not be given one.
    const handler =
      routes.get(`${url.pathname} ${method}`) || routes.get(url.pathname) || routes.get(`${url.pathname} GET`);
    if (!handler) return route.fulfill({ status: 404, body: '{}' });
    const postData = route.request().postData();
    const init = { method, headers: { 'Content-Type': 'application/json' } };
    if (postData) init.body = postData;
    const req = new Request('http://127.0.0.1' + url.pathname, init);
    const res = await handler.fetch(req);
    const text = await res.text();
    return route.fulfill({ status: res.status, contentType: 'application/json', body: text });
  }
  return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' });
});

await page.goto('http://director.test/');
await page.addStyleTag({ content: 'body{margin:0}' });
await page.evaluate(() => {
  const scene = {
    version: 2, units: 'm', duration: 0.6, fps: 10,
    tracks: { 'camera/cam-seed/pos': [{ t: 0, v: [6, 3, 8], ease: 'linear' }, { t: 0.6, v: [3, 3, 8], ease: 'linear' }] },
    light: { azimuth: 42, elevation: 38, intensity: 2.4 },
    objects: [{ id: 'box-seed', kind: 'box', name: '方块 1', pos: [0, 0, 0], rot: [0, 0, 0], size: [0.8, 0.8, 0.8], tone: 0 }],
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
await page.locator('#panel-host .topbar button[aria-label="机位视角"]').click();
await page.waitForTimeout(400);

/*
 * The label follows the route the panel selected from real capability probes, so match either
 * form rather than pinning one: this host has no ffmpeg route wired in the test, so the panel
 * falls back to whichever encoder the page has.
 */
await page.locator('#panel-host .topbar button[aria-label="导出视频"]').click();
await page.waitForFunction(() => {
  const t = (document.querySelector('#panel-host .statusbar, #panel-host .status') || {}).textContent || '';
  // All three routes end with their own wording: server assembly, in-page encoding, or preview.
  return /已渲染|已编码|已在服务端合成|失败/.test(t);
}, null, { timeout: 90000 });

const status = await page.evaluate(() => (document.querySelector('#panel-host .statusbar, #panel-host .status') || {}).textContent || '');
check('the render reports success, not a decode failure',
  /已渲染|已编码|已在服务端合成/.test(status) && !/cannot decode/.test(status), status.slice(0, 120));

// The files must exist on disk, written by the real route.
const dirs = await fsp.readdir(join(workspace, '.dsh-3d-shots')).catch(() => []);
check('the host wrote an output directory', dirs.length > 0, JSON.stringify(dirs));
let video = null;
for (const d of dirs) {
  const files = await fsp.readdir(join(workspace, '.dsh-3d-shots', d)).catch(() => []);
  // Each route names its output: preview.mp4 from the recorder, clip.mp4 from the encoder.
  const hit = files.find((f) => /^(preview|clip)\.(mp4|webm)$/.test(f));
  if (hit) { video = join(workspace, '.dsh-3d-shots', d, hit); break; }
}
check('a real video file landed on disk', !!video, JSON.stringify(dirs));
if (video) {
  const stat = await fsp.stat(video);
  /*
   * Size is proportional to frame count, so a fixed byte figure only measures how long this
   * particular test clip is. The meaningful check is that the file is a real container with
   * real content: an encoder failure produces a ~100-byte header-only file.
   */
  check('the on-disk video has real content', stat.size > 1500, `${stat.size} bytes`);
  const head = (await fsp.readFile(video)).subarray(0, 12);
  const isMp4 = head.subarray(4, 8).toString('latin1') === 'ftyp';
  const isWebm = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
  check('the file header is a real video container', isMp4 || isWebm, head.toString('hex'));
}

check('no uncaught errors', errors.length === 0, errors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} e2e check(s) failed` : '\nall e2e checks passed');
await browser.close();
await fsp.rm(workspace, { recursive: true, force: true });
process.exit(failures ? 1 : 0);


