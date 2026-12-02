/**
 * Server-side video assembly.
 *
 * This is the route that matters for a web deployment: the Host runs in Node, so one ffmpeg
 * there serves every browser. The test drives the real route with real PNG frames and inspects
 * the MP4 it produces.
 *
 *   node tools/assemble.test.mjs
 */
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const bundleDir = join(import.meta.dirname, '..');
const workspace = join(import.meta.dirname, '.assemble-workspace');

let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};

await fsp.rm(workspace, { recursive: true, force: true });
await fsp.mkdir(workspace, { recursive: true });

const routes = new Map();
const ctx = {
  connection: { fetch: { register(r) { routes.set(`${r.path} ${(r.methods || ['GET']).join(',')}`, r); return () => {}; } } },
  get(name) {
    if (name === 'workingDirectory') return { defaultDirectory: workspace, get: () => workspace };
    if (name === 'tools') return { register: () => () => {} };
    return undefined;
  },
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {}; },
};

/* Allow the test to point at a specific binary. */
if (process.env.D3D_FFMPEG_PATH) process.env.D3D_FFMPEG_PATH = process.env.D3D_FFMPEG_PATH;

const mod = await import(pathToFileURL(join(bundleDir, 'index.js')).href);
await mod.apply(ctx);

const capsRoute = routes.get('/api/3d-director/capabilities GET');
const assembleRoute = routes.get('/api/3d-director/assemble POST');
check('the capabilities route is registered', !!capsRoute);
check('the assemble route is registered', !!assembleRoute);

/* ---- capability reporting ---- */
const caps = await (await capsRoute.fetch(new Request('http://127.0.0.1/api/3d-director/capabilities'))).json();
check('capabilities report ffmpeg availability', typeof caps.canAssemble === 'boolean', JSON.stringify(caps));
check('capabilities expose the encoder path when present', !caps.canAssemble || typeof caps.ffmpegPath === 'string',
  JSON.stringify(caps.ffmpegPath));

if (!caps.canAssemble) {
  console.log(`  NOTE  no ffmpeg on this machine (${caps.ffmpegPath || 'none'}) — assembly checks skipped`);
  console.log('  NOTE  set D3D_FFMPEG_PATH to an ffmpeg binary to run them');
} else {
  /* ---- build a tiny real PNG sequence and post it ---- */
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage();
  await page.goto('about:blank');

  const frames = await page.evaluate(() => {
    const out = [];
    for (let i = 0; i < 8; i += 1) {
      const c = document.createElement('canvas');
      c.width = 320;
      c.height = 180;
      const g = c.getContext('2d');
      const v = Math.round((i / 7) * 255);
      g.fillStyle = `rgb(${v},80,140)`;
      g.fillRect(0, 0, 320, 180);
      g.fillStyle = '#fff';
      g.font = '48px monospace';
      g.fillText(String(i), 20, 110);
      out.push(c.toDataURL('image/png'));
    }
    return out;
  });
  await browser.close();
  check('the test produced PNG frames', frames.length === 8 && frames.every((f) => f.startsWith('data:image/png')));

  const res = await assembleRoute.fetch(
    new Request('http://127.0.0.1/api/3d-director/assemble', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'clip-test', fps: 8, frames }),
    }),
  );
  const payload = await res.json();
  check('assembly succeeds', res.status === 200 && payload.ok === true, JSON.stringify(payload).slice(0, 240));

  if (payload.ok) {
    check('the route reports the frame count', payload.frames === 8, String(payload.frames));
    check('the route reports which encoder ran', !!payload.encoder, JSON.stringify(payload.encoder));

    const file = join(workspace, payload.dir, payload.file);
    const stat = await fsp.stat(file).catch(() => null);
    check('an MP4 landed on disk', !!stat && stat.size > 1000, stat ? `${stat.size} bytes` : 'missing');

    const head = (await fsp.readFile(file)).subarray(0, 12);
    check('the file is an MP4 container', head.subarray(4, 8).toString('latin1') === 'ftyp', head.toString('hex'));

    /*
     * Scratch frames must be cleaned up: leaving a few hundred PNGs beside the video would be
     * both surprising and wasteful.
     */
    const leftovers = await fsp.readdir(join(workspace, payload.dir)).catch(() => []);
    check('no scratch frame directory is left behind', !leftovers.includes('.frames'), JSON.stringify(leftovers));
    check('the video sits beside its folder', leftovers.includes('clip.mp4'), JSON.stringify(leftovers));

    /* ---- decode the assembled file and verify its timing ---- */
    const b2 = await (await import('playwright-core')).chromium.launch({ channel: 'msedge', headless: false });
    const p2 = await b2.newPage();
    await p2.goto('about:blank');
    const decoded = await p2.evaluate(async (b64) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
      const el = document.createElement('video');
      el.muted = true;
      const ready = new Promise((r) => { el.onloadeddata = () => r(true); el.onerror = () => r(false); setTimeout(() => r(false), 8000); });
      el.src = url;
      if (!(await ready)) return { ok: false };
      const grab = async (t) => {
        await new Promise((r) => { el.onseeked = r; el.currentTime = t; setTimeout(r, 2000); });
        const c = document.createElement('canvas');
        c.width = 160; c.height = 90;
        const g = c.getContext('2d');
        g.drawImage(el, 0, 0, 160, 90);
        return g.getImageData(0, 0, 160, 90).data;
      };
      const a = await grab(0.02);
      const z = await grab(Math.max(0.1, el.duration - 0.06));
      let changed = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.abs(a[i] - z[i]) + Math.abs(a[i + 1] - z[i + 1]) + Math.abs(a[i + 2] - z[i + 2]) > 12) changed += 1;
      }
      return { ok: true, duration: el.duration, w: el.videoWidth, h: el.videoHeight, changed };
    }, (await fsp.readFile(file)).toString('base64'));
    await b2.close();

    check('the assembled video decodes', decoded.ok === true, JSON.stringify(decoded));
    // 8 frames at 8 fps is exactly one second.
    check('its duration matches frames / fps', decoded.ok && Math.abs(decoded.duration - 1) < 0.1, `${decoded.duration}s`);
    check('it keeps the frame resolution', decoded.ok && decoded.w === 320, String(decoded.w));
    check('the frames differ from each other', decoded.ok && decoded.changed > 20, String(decoded.changed));
  }
}

/* ---- malformed requests are rejected with a reason ---- */
if (caps.canAssemble) {
  const empty = await assembleRoute.fetch(
    new Request('http://127.0.0.1/api/3d-director/assemble', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x', fps: 8, frames: [] }),
    }),
  );
  check('an empty frame list is rejected', empty.status === 400, String(empty.status));
} else {
  /*
   * With no ffmpeg the route reports that capability gap first (503), which is the more useful
   * answer than complaining about the payload. Assert that, so the no-encoder path is covered
   * rather than silently skipped.
   */
  const attempt = await assembleRoute.fetch(
    new Request('http://127.0.0.1/api/3d-director/assemble', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x', fps: 8, frames: ['data:image/png;base64,AAAA', 'data:image/png;base64,AAAA'] }),
    }),
  );
  const body = await attempt.json();
  check('without ffmpeg the route explains what is missing', attempt.status === 503 && /ffmpeg/.test(body.error || ''),
    JSON.stringify(body).slice(0, 160));
}

await fsp.rm(workspace, { recursive: true, force: true });

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} assemble check(s) failed` : '\nall assemble checks passed');
process.exit(failures ? 1 : 0);
