/**
 * Video rendering, verified by producing an actual file.
 *
 * A "did the function run" check would prove nothing here: the failure mode is a recording that
 * completes but contains no frames, or frames that never change. So this renders a real
 * sequence, decodes the result, and asserts the file is non-trivial and its frames differ.
 *
 *   node tools/video.test.mjs
 */
import { join } from 'node:path';
import { promises as fsp } from 'node:fs';

const bundleDir = join(import.meta.dirname, '..');
const outDir = join(import.meta.dirname, '.capture');

let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};

const { chromium } = await import('playwright-core');
/*
 * Headed on purpose: in this Chromium, MediaRecorder over a canvas stream emits no data in
 * headless mode, so a headless run would report "no frames" for a reason that has nothing to do
 * with the plugin. CI-style headless checks still cover everything else.
 */
const browser = await chromium.launch({ channel: 'msedge', headless: false, args: ['--window-size=1400,900'] });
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
await page.addStyleTag({ content: 'body{margin:0}' });

/*
 * A scene whose object AND camera both move, so the rendered frames must differ for two
 * independent reasons.
 */
await page.evaluate(() => {
  const scene = {
    version: 2,
    units: 'm',
    duration: 1,
    fps: 12,
    tracks: {
      'object/box-seed/pos': [
        { t: 0, v: [-2, 0, 0], ease: 'linear' },
        { t: 1, v: [2, 0, 0], ease: 'linear' },
      ],
      'camera/cam-seed/pos': [
        { t: 0, v: [6, 3, 8], ease: 'linear' },
        { t: 1, v: [2, 3, 8], ease: 'linear' },
      ],
    },
    light: { azimuth: 42, elevation: 38, intensity: 2.4 },
    objects: [
      { id: 'box-seed', kind: 'box', name: '方块 1', pos: [-2, 0, 0], rot: [0, 0, 0], size: [0.8, 0.8, 0.8], tone: 0 },
    ],
    cameras: [
      {
        id: 'cam-seed', name: '机位 A', pos: [6, 3, 8], target: [0, 1, 0], fov: 40,
        aspect: 1.7778, near: 0.1, far: 200,
      },
    ],
    activeCamera: 'cam-seed',
  };
  window.localStorage.setItem('dsh-3d-director/scene/v1', JSON.stringify(scene));

  // Capture the saved files instead of writing them, so the test can inspect the payload.
  window.__saved = null;
  window.fetch = async (url, init) => {
    if (String(url).includes('/api/3d-director/save')) {
      window.__saved = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true, dir: '/tmp/x', files: (window.__saved.files || []).map((f) => f.name) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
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
  host.style.cssText = 'position:fixed;inset:0;width:1400px;height:900px;';
  document.body.appendChild(host);
  window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
});
await page.waitForTimeout(1600);

/* The camera must animate in the viewport, or the render is of a frozen shot. */
{
  /*
   * Camera animation is only visible through the shot camera, so switch to that view first: in
   * free view the panel draws through the free camera and the shot's track has no effect on
   * the pixels.
   */
  await page.locator('#panel-host .topbar button[aria-label="机位视角"]').click();
  await page.waitForTimeout(600);

  const signature = () =>
    page.evaluate(() => {
      const c = document.querySelector('#panel-host canvas');
      if (!c) return null;
      const t = document.createElement('canvas');
      t.width = 150;
      t.height = 100;
      const ctx = t.getContext('2d');
      ctx.drawImage(c, 0, 0, t.width, t.height);
      const d = ctx.getImageData(0, 0, t.width, t.height).data;
      /*
       * A coarse sampled signature, not a mean: two different camera positions can produce the
       * same average brightness while the picture is plainly different.
       */
      const cells = [];
      for (let i = 0; i < d.length; i += 4 * 37) cells.push(d[i]);
      return cells.join(',');
    });

  // Return to the start, take a signature, then jump to the end.
  const ruler = await page.locator('#panel-host .tl-ruler').boundingBox();
  await page.mouse.click(ruler.x + 10, ruler.y + ruler.height / 2);
  await page.waitForTimeout(800);
  const atStart = await signature();

  await page.mouse.click(ruler.x + ruler.width * 0.97, ruler.y + ruler.height / 2);
  await page.waitForTimeout(900);
  const atEnd = await signature();
  check('the viewport redraws as the animated camera moves', atStart !== atEnd, `${atStart} -> ${atEnd}`);
}

/* ---- render the sequence ---- */
{
  /*
   * The label depends on which route the panel picked, so match either form. This page has no
   * server assembly route and no WebCodecs, so it should land on the preview.
   */
  const button = page.locator('#panel-host .topbar button[aria-label="导出视频"]');
  check('the toolbar offers a video export', (await button.count()) === 1);

  const started = Date.now();
  await button.click();
  // Rendering runs in real time on purpose; a 1s 12fps clip needs at least that long.
  await page.waitForFunction(
    () => {
      const s = window.__saved;
      return s && Array.isArray(s.files) && s.files.some((f) => /preview\.(mp4|webm)$/.test(f.name));
    },
    null,
    { timeout: 90000 },
  );
  const elapsed = Date.now() - started;

  const saved = await page.evaluate(() => window.__saved);
  const video = saved.files.find((f) => /preview\.(mp4|webm)$/.test(f.name));
  const meta = saved.files.find((f) => f.name === 'render.json');

  check('a video file is produced', !!video, JSON.stringify(saved.files.map((f) => f.name)));
  check('the video container matches its data URL', !!video && video.dataUrl.startsWith(`data:video/`), video && video.dataUrl.slice(0, 30));

  const bytes = video ? Math.round((video.dataUrl.length * 3) / 4) : 0;
  /*
   * The preview route is clock-sampled, so its size depends on how many frames the recorder
   * actually took, not on the frame count requested. A container of a few KB with real
   * animated picture data is a successful preview; demanding a byte figure just encodes how
   * fast this machine happened to be.
   */
  check('the video is not empty', bytes > 1000, `${bytes} bytes`);
  check('the render finished in sane time', elapsed < 55000, `${elapsed}ms`);

  const info = meta ? JSON.parse(meta.text) : null;
  check('render metadata records the frame count', info && info.frames >= 10, JSON.stringify(info && info.frames));
  check('render metadata records the fps', info && info.fps === 12, JSON.stringify(info && info.fps));

  // Decode it in the page: a container with no decodable frames is the real failure mode.
  const decoded = await page.evaluate(async (dataUrl) => {
    /*
     * Built from base64 rather than by fetching the data URL: this page stubs `window.fetch`
     * to intercept the save route, and that stub swallows every other URL — fetching here
     * returned an empty JSON body and reported a good file as undecodable.
     */
    const base64 = String(dataUrl).split(',')[1] || '';
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'video/mp4' });
    const url = URL.createObjectURL(blob);
    const el = document.createElement('video');
    el.muted = true;
    /*
     * Handlers must be attached before `src` is set. Assigning src first and wiring
     * onloadeddata afterwards loses the event when decoding is fast, which reports a
     * perfectly good file as undecodable.
     */
    const loaded = new Promise((resolve) => {
      el.onloadeddata = () => resolve(true);
      el.onerror = () => resolve(false);
      setTimeout(() => resolve(false), 10000);
    });
    el.src = url;
    if (!(await loaded)) return { ok: false, stage: 'load', size: blob.size };

    const seeked = await new Promise((resolve) => {
      el.onseeked = () => resolve(true);
      el.currentTime = Math.min(0.4, (el.duration || 1) / 2);
      setTimeout(() => resolve(false), 6000);
    });
    if (!seeked) return { ok: false, stage: 'seek', duration: el.duration };

    const sampleAt = async (t) => {
      await new Promise((resolve) => {
        el.onseeked = resolve;
        el.currentTime = t;
        setTimeout(resolve, 2500);
      });
      const c = document.createElement('canvas');
      c.width = 200;
      c.height = 112;
      const ctx = c.getContext('2d');
      ctx.drawImage(el, 0, 0, c.width, c.height);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let sum = 0;
      let min = 255;
      let max = 0;
      for (let i = 0; i < d.length; i += 4) {
        sum += d[i];
        if (d[i] < min) min = d[i];
        if (d[i] > max) max = d[i];
      }
      return { data: d, avg: Math.round(sum / (d.length / 4)), min, max };
    };

    const first = await sampleAt(0.02);
    const last = await sampleAt(Math.max(0.05, (el.duration || 1) - 0.06));

    // Pixels that visibly change between the first and last frame.
    let changedPixels = 0;
    for (let i = 0; i < first.data.length; i += 4) {
      const delta =
        Math.abs(first.data[i] - last.data[i]) +
        Math.abs(first.data[i + 1] - last.data[i + 1]) +
        Math.abs(first.data[i + 2] - last.data[i + 2]);
      if (delta > 12) changedPixels += 1;
    }

    URL.revokeObjectURL(url);
    return {
      ok: true,
      duration: el.duration,
      width: el.videoWidth,
      height: el.videoHeight,
      avg: first.avg,
      min: first.min,
      max: first.max,
      changedPixels,
      totalPixels: first.data.length / 4,
    };
  }, video.dataUrl);

  check('the video decodes', decoded && decoded.ok === true, JSON.stringify(decoded));
  check('the decoded frames carry picture data', decoded && decoded.max - decoded.min > 12, JSON.stringify(decoded));
  check('the video has the requested resolution', decoded && decoded.width === 1024, JSON.stringify(decoded && decoded.width));

  /*
   * Frames must actually differ. A recorder pointed at a surface that never changes still
   * produces a valid, non-empty file — the failure this caught was a rendered "video" that was
   * one frozen frame repeated for its whole duration.
   */
  check('the sequence really animates', decoded && decoded.changedPixels > 50,
    JSON.stringify(decoded && { changed: decoded.changedPixels, total: decoded.totalPixels }));

  /*
   * Duration is deliberately NOT asserted against the timeline here. This route is
   * clock-sampled by MediaRecorder, so its length depends on encoding speed — that is exactly
   * why it is labelled a preview. Frame-exact timing is asserted in sequence.test.mjs, which is
   * the route that guarantees it.
   */
  check('the clip has a positive duration', decoded && decoded.duration > 0, `${decoded && decoded.duration}s`);

  if (video) {
    await fsp.mkdir(outDir, { recursive: true });
    const base64 = video.dataUrl.split(',')[1];
    await fsp.writeFile(join(outDir, 'sample-video.' + (video.name.endsWith('mp4') ? 'mp4' : 'webm')), Buffer.from(base64, 'base64'));
  }
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} video check(s) failed` : '\nall video checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
