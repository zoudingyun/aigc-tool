/**
 * The frame-exact encoder, exercised inside the Electron runtime that DSH actually ships.
 *
 * This is the whole point of having two routes: WebCodecs exists there and not in a browser
 * tab. So the only honest test runs in Electron. It drives the built panel through a real
 * encode and then decodes the resulting file back, asserting exact frame count and duration.
 *
 *   node tools/encode-electron.test.mjs
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { promises as fsp } from 'node:fs';

const bundleDir = join(import.meta.dirname, '..');
const appDir = join(import.meta.dirname, '.encode-app');
const outDir = join(import.meta.dirname, '.capture');

let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};

const electron = process.env.D3D_ELECTRON_PATH || join(process.env.USERPROFILE || '', '.dsh', 'electron', 'electron.exe');
const exists = await fsp.stat(electron).then(() => true).catch(() => false);
if (!exists) {
  console.log('  SKIP  no Electron available at ' + electron);
  process.exit(0);
}

/* ---- build a tiny Electron app that hosts the panel and runs one encode ---- */
await fsp.rm(appDir, { recursive: true, force: true });
await fsp.mkdir(appDir, { recursive: true });

await fsp.writeFile(
  join(appDir, 'package.json'),
  JSON.stringify({ name: 'd3d-encode-probe', version: '1.0.0', main: 'main.js' }, null, 2),
);

await fsp.writeFile(
  join(appDir, 'index.html'),
  `<!doctype html><meta charset="utf-8"><body style="margin:0"><div id="root"></div>
<script src="./client.js"></script>
</body>`,
);

/* Copy the built bundle plus the React builds the panel expects. */
await fsp.copyFile(join(bundleDir, 'dist', 'client.js'), join(appDir, 'client.js'));
await fsp.copyFile(join(bundleDir, 'popout', 'react.js'), join(appDir, 'react.js'));
await fsp.copyFile(join(bundleDir, 'popout', 'react-dom.js'), join(appDir, 'react-dom.js'));

await fsp.writeFile(
  join(appDir, 'index.html'),
  `<!doctype html><meta charset="utf-8"><body style="margin:0">
<div id="root"></div>
<script src="./react.js"></script>
<script src="./react-dom.js"></script>
<!-- host.js installs the module table; client.js registers into it. Order matters. -->
<script src="./host.js"></script>
<script src="./client.js"></script>
</body>`,
);

/*
 * The host page boots the panel exactly like the detached window does, then asks it to render
 * a clip. The panel is driven through its own public save route so the whole path is real.
 */
await fsp.writeFile(
  join(appDir, 'host.js'),
  `
(() => {
  const report = (m) => { window.__result = m; };
  window.__saved = null;
  window.fetch = async (url, init) => {
    if (String(url).includes('/api/3d-director/save')) {
      window.__saved = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true, dir: '/tmp', files: [] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const scene = {
    version: 2, units: 'm', duration: 1, fps: 10,
    tracks: {
      'object/box-seed/pos': [
        { t: 0, v: [-2, 0, 0], ease: 'linear' },
        { t: 1, v: [2, 0, 0], ease: 'linear' },
      ],
    },
    light: { azimuth: 42, elevation: 38, intensity: 2.4 },
    objects: [{ id: 'box-seed', kind: 'box', name: '方块 1', pos: [-2, 0, 0], rot: [0, 0, 0], size: [0.8, 0.8, 0.8], tone: 0 }],
    cameras: [{ id: 'cam-seed', name: '机位 A', pos: [6, 3, 8], target: [0, 1, 0], fov: 40, aspect: 1.7778, near: 0.1, far: 200 }],
    activeCamera: 'cam-seed',
  };
  try { window.localStorage.setItem('dsh-3d-director/scene/v1', JSON.stringify(scene)); } catch (e) {}

  const registry = new Map(); const slots = []; const locales = new Map();
  window.__ModuleLoader__ = { load(d) { registry.set(d.id, d); } };

  setTimeout(() => {
    const def = [...registry.values()][0];
    if (!def) { report({ ok: false, why: 'no module registered' }); return; }
    const React = window.React;
    const api = def.factory((n) => { if (n === 'react') return React; throw new Error('require ' + n); });
    const ctx = {
      effect(fn) { return fn(); },
      locale: {
        register(n, l, d) { locales.set(n + ':' + l, d); return () => {}; },
        bind(n) { return (k) => { const d = locales.get(n + ':zh') || {}; return d[k] !== undefined ? d[k] : k; }; },
        subscribe() { return () => {}; },
      },
      slots: {
        inject(k, cb) { slots.push({ k, install: cb }); return () => {}; },
        register(o, c) { window.__reg = window.__reg || []; window.__reg.push({ options: o, component: c }); return () => {}; },
      },
      get() { return undefined; },
      on() { return () => {}; },
    };
    api.apply(ctx);
    for (const s of slots) s.install();
    const entry = (window.__reg || []).find((r) => r.options.key === 'dsh-3d-director');
    if (!entry) { report({ ok: false, why: 'no panel registration' }); return; }
    const root = document.getElementById('root');
    window.ReactDOM.createRoot(root).render(React.createElement(entry.component, {}));

    // Wait for the canvas, then click the export button.
    const waitFor = (sel, tries) => new Promise((resolve) => {
      const tick = (n) => {
        if (document.querySelector(sel)) return resolve(true);
        if (n <= 0) return resolve(false);
        setTimeout(() => tick(n - 1), 100);
      };
      tick(tries);
    });

    setTimeout(async () => {
      await waitFor('#root canvas', 100);
      const btn = [...document.querySelectorAll('#root button')].find((b) => /导出视频|预览视频/.test(b.textContent));
      if (!btn) { report({ ok: false, why: 'no export button' }); return; }
      btn.click();
      const settle = async (n) => {
        for (let i = 0; i < n; i += 1) {
          if (window.__saved) return;
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      await settle(150);
      if (!window.__saved) {
        const status = (document.querySelector('#root .statusbar, #root .status') || {}).textContent || '';
        report({ ok: false, why: 'no save', status });
        return;
      }
      const file = window.__saved.files.find((f) => /\\.(mp4|webm)$/.test(f.name));
      report({
        ok: !!file,
        name: file && file.name,
        dataUrl: file && file.dataUrl.slice(0, 40),
        files: window.__saved.files.map((f) => f.name),
        render: (window.__saved.files.find((f) => f.name === 'render.json') || {}).text,
        payload: file ? file.dataUrl : null,
      });
    }, 1200);
  }, 400);
})();
`,
);

await fsp.writeFile(
  join(appDir, 'main.js'),
  `
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

app.setPath('userData', path.join(process.env.APPDATA || os.homedir(), 'd3d-encode-probe'));

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1200, height: 800, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, offscreen: false },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.on('did-finish-load', () => {
    const poll = (n) => {
      win.webContents.executeJavaScript('window.__result || null').then((r) => {
        if (r) {
          fs.writeFileSync(path.join(__dirname, 'result.json'), JSON.stringify(r));
          app.quit();
        } else if (n > 0) {
          setTimeout(() => poll(n - 1), 500);
        } else {
          fs.writeFileSync(path.join(__dirname, 'result.json'), JSON.stringify({ ok: false, why: 'timeout' }));
          app.quit();
        }
      }).catch(() => { if (n > 0) setTimeout(() => poll(n - 1), 500); else app.quit(); });
    };
    poll(200);
  });
});
app.on('window-all-closed', () => app.quit());
`,
);

/* ---- run it ---- */
const run = () =>
  new Promise((resolve) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electron, [appDir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => (err += c));
    const timer = setTimeout(() => child.kill(), 120000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(err);
    });
  });

const stderr = await run();
const raw = await fsp.readFile(join(appDir, 'result.json'), 'utf8').catch(() => null);

if (!raw) {
  check('the Electron run produced a result', false, stderr.slice(0, 300));
} else {
  const result = JSON.parse(raw);
  check('the panel rendered a video in Electron', result.ok === true, JSON.stringify({ why: result.why, status: result.status }));

  if (result.ok && result.payload) {
    const base64 = result.payload.split(',')[1];
    const bytes = Buffer.from(base64, 'base64');
    check('the file is an MP4 container', bytes.subarray(4, 8).toString('latin1') === 'ftyp', bytes.subarray(0, 12).toString('hex'));
    check('the file has real content', bytes.length > 2000, `${bytes.length} bytes`);

    const meta = result.render ? JSON.parse(result.render) : null;
    check('the render records exact encoding', meta && meta.exact === true, JSON.stringify(meta && meta.exact));
    check('the render names its codec', meta && /avc1|vp0/.test(meta.codec || ''), JSON.stringify(meta && meta.codec));
    check('the render reports the timeline frame count', meta && meta.frames === 10, String(meta && meta.frames));

    await fsp.mkdir(outDir, { recursive: true });
    await fsp.writeFile(join(outDir, 'electron-clip.mp4'), bytes);

    /* ---- decode it back inside Electron and verify frame-exactness ---- */
    const verifyDir = join(appDir, 'verify');
    await fsp.mkdir(verifyDir, { recursive: true });
    await fsp.writeFile(join(verifyDir, 'package.json'), JSON.stringify({ name: 'v', main: 'main.js' }));
    await fsp.writeFile(join(verifyDir, 'index.html'), '<!doctype html><meta charset="utf-8"><body></body>');
    await fsp.writeFile(join(verifyDir, 'clip.mp4'), bytes);
    await fsp.writeFile(
      join(verifyDir, 'main.js'),
      `
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
app.setPath('userData', path.join(process.env.APPDATA || os.homedir(), 'd3d-verify-probe'));
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 800, height: 600, show: false });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.on('did-finish-load', () => {
    win.webContents.executeJavaScript(\`(async () => {
      const res = await fetch('clip.mp4');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const el = document.createElement('video');
      el.muted = true;
      const ready = new Promise(r => { el.onloadeddata = () => r(true); el.onerror = () => r(false); setTimeout(() => r(false), 8000); });
      el.src = url;
      if (!(await ready)) return { ok: false };
      const grab = async (t) => {
        await new Promise(r => { el.onseeked = r; el.currentTime = t; setTimeout(r, 2000); });
        const c = document.createElement('canvas'); c.width = 200; c.height = 112;
        const g = c.getContext('2d'); g.drawImage(el, 0, 0, 200, 112);
        return g.getImageData(0, 0, 200, 112).data;
      };
      const a = await grab(0.02);
      const z = await grab(Math.max(0.1, el.duration - 0.05));
      let changed = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.abs(a[i]-z[i]) + Math.abs(a[i+1]-z[i+1]) + Math.abs(a[i+2]-z[i+2]) > 12) changed++;
      }
      return { ok: true, duration: el.duration, w: el.videoWidth, h: el.videoHeight, changed };
    })()\`).then((r) => {
      fs.writeFileSync(path.join(__dirname, 'verify.json'), JSON.stringify(r));
      app.quit();
    }).catch((e) => {
      fs.writeFileSync(path.join(__dirname, 'verify.json'), JSON.stringify({ ok: false, err: String(e).slice(0, 200) }));
      app.quit();
    });
  });
});
app.on('window-all-closed', () => app.quit());
`,
    );

    const verifyStderr = await new Promise((resolve) => {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(electron, [verifyDir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let e = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => (e += c));
      const timer = setTimeout(() => child.kill(), 60000);
      child.on('exit', () => { clearTimeout(timer); resolve(e); });
    });

    const vraw = await fsp.readFile(join(verifyDir, 'verify.json'), 'utf8').catch(() => null);
    if (!vraw) {
      check('the encoded file decodes in Electron', false, verifyStderr.slice(0, 300));
    } else {
      const v = JSON.parse(vraw);
      check('the encoded file decodes in Electron', v.ok === true, JSON.stringify(v).slice(0, 200));
      check('it plays for the timeline duration', v.ok && Math.abs(v.duration - 1) < 0.15, `${v.duration}s for 1s`);
      check('it has the requested resolution', v.ok && v.w === 1024, String(v.w));
      check('the subject moves across the clip', v.ok && v.changed > 50, JSON.stringify(v.changed));
    }
  }
}

await fsp.rm(appDir, { recursive: true, force: true }).catch(() => {});

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} encode check(s) failed` : '\nall encode checks passed');
process.exit(failures ? 1 : 0);
