/**
 * Browser harness: loads the built client bundle in the real Edge (WebGL) or a
 * jsdom-free DOM shim, wires the fake `__ModuleLoader__` / `ctx` surface, and
 * drives the panel like a user would.
 *
 * Usage: node tools/ui.test.mjs [--engine=chromium|jsdom]
 */
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const bundleDir = join(import.meta.dirname, '..');
const clientPath = join(bundleDir, 'dist', 'client.js');
const engineArg = process.argv.find((a) => a.startsWith('--engine='));
const engine = engineArg ? engineArg.split('=')[1] : 'chromium';

let failures = 0;
const results = [];
const check = (name, condition, detail) => {
  results.push({ name, ok: !!condition, detail });
  if (!condition) failures += 1;
};

/* ------------------------------------------------------------------ */
/* A minimal DOM + module-loader surface, used to execute client.js.   */
/* ------------------------------------------------------------------ */

const BOOT = `
(() => {
  const registry = new Map();
  const slots = [];
  const effects = [];
  const locales = new Map();
  const listeners = new Map();

  window.__ModuleLoader__ = {
    load(def) { registry.set(def.id, def); },
  };
  window.__harness = {
    registry, slots, effects, locales, listeners,
    boot() {
      const def = [...registry.values()][0];
      if (!def) throw new Error('client bundle did not register a module');
      const React = window.__harness.React;
      const moduleApi = def.factory((name) => {
        if (name === 'react') return React;
        throw new Error('unexpected require: ' + name);
      });
      const ctx = {
        effect(fn) { const d = fn(); effects.push(d); return d; },
        locale: {
          register(ns, locale, dict) { locales.set(ns + ':' + locale, dict); return () => {}; },
          bind(ns) {
            return (key) => {
              const dict = locales.get(ns + ':zh') || {};
              return dict[key] !== undefined ? dict[key] : key;
            };
          },
          subscribe() { return () => {}; },
        },
        slots: {
          inject(key, cb) { slots.push({ key, install: cb }); return () => {}; },
          register(options, component) {
            window.__harness.registered.push({ options, component });
            return () => {};
          },
        },
        get(name) { return name === 'layout' ? { selectPanel() {} } : undefined; },
        on() { return () => {}; },
      };
      moduleApi.apply(ctx);
      // Install every slot injection exactly as the host would.
      for (const entry of slots) entry.install();
      return { moduleApi, ctx };
    },
    registered: [],
  };
})();
`;

async function runInChromium() {
  const { chromium } = await import('playwright-core');

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(String(error)));

  // Stub the host network surface: the panel only calls these two endpoints.
  // Installed with evaluate rather than addInitScript, because a fresh page is
  // already at about:blank and init scripts would not apply retroactively.
  await page.goto('about:blank');
  await page.evaluate(() => {
    window.__posted = [];
    window.fetch = async (url, init) => {
      window.__posted.push({ url, body: init && init.body ? String(init.body).slice(0, 200) : '' });
      return new Response(JSON.stringify({ error: 'offline in harness' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    window.__downloads = [];
    const realCreate = URL.createObjectURL;
    URL.createObjectURL = (blob) => {
      window.__downloads.push({ size: blob.size, type: blob.type });
      return realCreate.call(URL, blob);
    };
    HTMLAnchorElement.prototype.click = function () {
      window.__lastDownloadName = this.download;
    };
    window.confirm = () => true;
  });

  await page.addScriptTag({ content: BOOT });
  await page.addScriptTag({ path: join(bundleDir, 'tools', 'node_modules', 'react', 'umd', 'react.development.js') });
  await page.addScriptTag({ path: join(bundleDir, 'tools', 'node_modules', 'react-dom', 'umd', 'react-dom.development.js') });
  await page.evaluate(() => {
    window.__harness.React = window.React;
  });
  await page.addScriptTag({ path: clientPath });

  const boot = await page.evaluate(() => {
    try {
      window.__harness.boot();
      return { ok: true, slots: window.__harness.registered.map((r) => ({ key: r.options.id || r.options.key, label: r.options.label })) };
    } catch (error) {
      return { ok: false, error: String(error && error.stack ? error.stack : error) };
    }
  });
  check('client bundle boots and registers its slots', boot.ok, boot.error);
  if (!boot.ok) {
    await browser.close();
    return { consoleErrors, page: null };
  }

  const slotIds = (boot.slots || []).map((s) => s.key);
  check('registers a sidebar entry', slotIds.includes('dsh-3d-director'), JSON.stringify(slotIds));

  // Mount the main panel the way the host would.
  const mount = await page.evaluate(() => {
    const entry = window.__harness.registered.find((r) => r.options.key === 'dsh-3d-director');
    if (!entry) return { ok: false, error: 'no main panel registered' };
    const host = document.createElement('div');
    host.id = 'panel-host';
    host.style.cssText = 'position:fixed;inset:0;width:1400px;height:860px;';
    document.body.appendChild(host);
    const React = window.React;
    const ReactDOM = window.ReactDOM;
    try {
      ReactDOM.createRoot(host).render(React.createElement(entry.component, {}));
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error && error.stack ? error.stack : error) };
    }
  });
  check('main panel mounts', mount.ok, mount.error);

  await page.waitForTimeout(1200);

  // WebGL canvas really exists and has drawn something.
  const canvas = await page.evaluate(() => {
    const el = document.querySelector('#panel-host canvas');
    if (!el) return { found: false };
    const gl = el.getContext('webgl2') || el.getContext('webgl');
    if (!gl) return { found: true, context: false };
    const pixels = new Uint8Array(4 * 64 * 64);
    gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    let distinct = new Set();
    for (let i = 0; i < pixels.length; i += 4) distinct.add(pixels[i] + ',' + pixels[i + 1] + ',' + pixels[i + 2]);
    return {
      found: true,
      context: true,
      width: el.width,
      height: el.height,
      version: gl.getParameter(gl.VERSION),
      distinctColors: distinct.size,
    };
  });
  check('renders a WebGL canvas', canvas.found && canvas.context, JSON.stringify(canvas));
  check('canvas actually draws geometry', canvas.distinctColors > 1, JSON.stringify(canvas));

  // Interaction: add a box, then confirm the rail lists it.
  const before = await page.evaluate(() => document.querySelectorAll('#panel-host .rowitem').length);
  await page.click('#panel-host button:text-is("+ 方块")').catch(() => {});
  await page.waitForTimeout(250);
  const after = await page.evaluate(() => document.querySelectorAll('#panel-host .rowitem').length);
  check('adding an object updates the rail', after === before + 1, `${before} -> ${after}`);

  // Export produces a downloadable archive when the Host route is unavailable.
  await page.evaluate(() => {
    window.__downloads.length = 0;
    window.__posted.length = 0;
  });
  await page.click('#panel-host button[aria-label="导出参考图"]');
  await page.waitForTimeout(2500);
  const exported = await page.evaluate(() => ({
    posted: window.__posted.map((p) => p.url),
    downloads: window.__downloads,
    downloadName: window.__lastDownloadName,
    status: (document.querySelector('#panel-host .statusbar') || {}).textContent || '',
    thumbs: document.querySelectorAll('#panel-host .shots img').length,
  }));
  check('posts to the Host save route', exported.posted.includes('/api/3d-director/save'), JSON.stringify(exported.posted));
  check('falls back to one zip download', exported.downloads.length === 1 && /\.zip$/.test(exported.downloadName || ''), JSON.stringify(exported));
  check('zip is a real archive', exported.downloads.length === 1 && exported.downloads[0].size > 5000, JSON.stringify(exported.downloads));
  check('shows five pass thumbnails after export', exported.thumbs === 5, String(exported.thumbs));

  // No crash must reach the console.
  check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

  return { consoleErrors, page, browser };
}

/* ------------------------------------------------------------------ */

const outcome = await runInChromium();

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} check(s) failed` : '\nall UI checks passed');
if (outcome && outcome.browser) await outcome.browser.close();
process.exit(failures ? 1 : 0);
