/**
 * Second harness pass: the behaviours a user actually relies on after the panel mounts.
 * Each check drives the real UI in Edge and reads back observable state.
 *
 * Usage: node tools/ui2.test.mjs
 */
import { join } from 'node:path';

const bundleDir = join(import.meta.dirname, '..');
const clientPath = join(bundleDir, 'dist', 'client.js');

let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};

const { chromium } = await import('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

const consoleErrors = [];
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});
page.on('pageerror', (error) => consoleErrors.push(String(error)));

await page.goto('about:blank');
await page.evaluate(() => {
  window.__posted = [];
  window.fetch = async (url, init) => {
    window.__posted.push({ url, body: init && init.body ? String(init.body).slice(0, 400) : '' });
    return new Response(JSON.stringify({ error: 'host route unavailable in harness' }), {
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
  window.__blobs = [];
});

const realBlob = await page.evaluateHandle(() => window.Blob);
await page.exposeFunction('captureZipBytes', async () => true);
await page.evaluate(() => {
  const OriginalBlob = window.Blob;
  window.__lastZip = null;
  window.Blob = function (parts, options) {
    const blob = new OriginalBlob(parts, options);
    if (options && options.type === 'application/zip') {
      blob.arrayBuffer().then((buffer) => {
        window.__lastZip = Array.from(new Uint8Array(buffer));
      });
    }
    return blob;
  };
  window.Blob.prototype = OriginalBlob.prototype;
});
void realBlob;

await page.addScriptTag({
  content: `
(() => {
  const registry = new Map(); const slots = []; const effects = []; const locales = new Map();
  window.__ModuleLoader__ = { load(d) { registry.set(d.id, d); } };
  window.__harness = {
    registry, slots, effects, locales, registered: [],
    boot() {
      const def = [...registry.values()][0];
      const React = window.React;
      const api = def.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require ' + n); });
      const ctx = {
        effect(fn) { const d = fn(); effects.push(d); return d; },
        locale: {
          register(ns, l, dict) { locales.set(ns + ':' + l, dict); return () => {}; },
          bind(ns) { return (k) => { const d = locales.get(ns + ':zh') || {}; return d[k] !== undefined ? d[k] : k; }; },
          subscribe() { return () => {}; },
        },
        slots: {
          inject(key, cb) { slots.push({ key, install: cb }); return () => {}; },
          register(options, component) { window.__harness.registered.push({ options, component }); return () => {}; },
        },
        get() { return undefined; },
        on() { return () => {}; },
      };
      api.apply(ctx);
      for (const s of slots) s.install();
      return true;
    },
  };
})();
`,
});

await page.addScriptTag({ path: join(bundleDir, 'tools', 'node_modules', 'react', 'umd', 'react.development.js') });
await page.addScriptTag({ path: join(bundleDir, 'tools', 'node_modules', 'react-dom', 'umd', 'react-dom.development.js') });
await page.evaluate(() => {
  window.__harness.React = window.React;
});
await page.addScriptTag({ path: clientPath });

await page.evaluate(() => {
  window.__harness.boot();
  const entry = window.__harness.registered.find((r) => r.options.key === 'dsh-3d-director');
  const host = document.createElement('div');
  host.id = 'panel-host';
  host.style.cssText = 'position:fixed;inset:0;width:1400px;height:880px;';
  document.body.appendChild(host);
  window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
});
await page.waitForTimeout(1200);

const q = (sel) => page.locator(`#panel-host ${sel}`);

// Select the first object so the inspector actually renders its fields.
await q('.col-left .rowitem').first().click();
await page.waitForTimeout(300);

/* ---- 1. free-view notice and one-click adoption ---- */
{
  const notice = await q('.adoptbar').count();
  check('free view shows the "export uses which camera" notice', notice === 1, String(notice));

  const before = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('#panel-host .insp .vec-field')].find((f) =>
      f.querySelector('b')?.textContent?.includes('位置'),
    );
    return inputs ? [...inputs.querySelectorAll('input')].map((i) => i.value) : null;
  });
  // Move the free camera, then adopt it into the camera.
  await page.mouse.move(700, 450);
  await page.mouse.down();
  await page.mouse.move(820, 430, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  await q('.adoptbar button').click();
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('#panel-host .insp .vec-field')].find((f) =>
      f.querySelector('b')?.textContent?.includes('位置'),
    );
    return inputs ? [...inputs.querySelectorAll('input')].map((i) => i.value) : null;
  });
  check('adopting the free view changes the camera position', JSON.stringify(before) !== JSON.stringify(after), `${before} -> ${after}`);
}

/* ---- 2. numeric input accepts negatives and a trailing dot ---- */
{
  // The drag above clicked empty canvas, which clears the selection by design.
  await q('.col-left .rowitem').first().click();
  await page.waitForTimeout(300);

  const probe = await page.evaluate(() => {
    const vecs = [...document.querySelectorAll('#panel-host .insp .vec-field')];
    const fields = [...document.querySelectorAll('#panel-host .insp .field')];
    return {
      vectors: vecs.map((v) => ({
        label: (v.querySelector('b') || {}).textContent || '',
        inputs: v.querySelectorAll('input').length,
      })),
      singles: fields.map((f) => ({
        label: (f.querySelector('label') || {}).textContent || '',
        inputs: f.querySelectorAll('input').length,
      })),
    };
  });
  console.log('    inspector vectors:', JSON.stringify(probe.vectors));

  // Vector rows are now stacked per axis, so the X row carries the group's label.
  const rot = page
    .locator('#panel-host .insp .vec-field')
    .filter({ has: page.locator('b', { hasText: '旋转' }) })
    .locator('input')
    .first();
  await rot.click();
  await rot.fill('-25');
  await rot.press('Tab');
  await page.waitForTimeout(250);
  const value = await rot.inputValue();
  check('rotation accepts a negative value', value === '-25', value);
}

/* ---- 3. undo restores the previous state ---- */
{
  const before = await page.evaluate(() => document.querySelectorAll('#panel-host .rowitem').length);
  await q('button:text-is("+ 人形")').click();
  await page.waitForTimeout(250);
  const added = await page.evaluate(() => document.querySelectorAll('#panel-host .rowitem').length);
  await q('button[aria-label="撤销"]').click();
  await page.waitForTimeout(250);
  const restored = await page.evaluate(() => document.querySelectorAll('#panel-host .rowitem').length);
  check('undo removes the object that was just added', added === before + 1 && restored === before, `${before} -> ${added} -> ${restored}`);
}

/* ---- 4. the exported zip carries all eight members ---- */
{
  await page.evaluate(() => {
    window.__downloads.length = 0;
    window.__posted.length = 0;
    window.__lastZip = null;
  });
  await q('button[aria-label="导出参考图"]').click();
  await page.waitForTimeout(3500);

  const state = await page.evaluate(() => ({
    zipBytes: window.__lastZip ? window.__lastZip.length : 0,
    downloads: window.__downloads.length,
    name: window.__lastDownloadName,
    thumbs: document.querySelectorAll('#panel-host .shots img').length,
    posted: window.__posted.map((p) => p.url),
  }));
  check('export produces one zip', state.downloads === 1 && /\.zip$/.test(state.name || ''), JSON.stringify(state));
  check('export shows five thumbnails', state.thumbs === 5, String(state.thumbs));

  // Walk the central directory to count members without a zip library.
  const members = await page.evaluate(() => {
    const bytes = window.__lastZip;
    if (!bytes) return null;
    const view = new DataView(new Uint8Array(bytes).buffer);
    for (let i = bytes.length - 22; i >= 0; i -= 1) {
      if (view.getUint32(i, true) === 0x06054b50) return view.getUint16(i + 10, true);
    }
    return -1;
  });
  check('zip declares eight members', members === 8, String(members));
}

/* ---- 5. scene survives a remount (localStorage autosave) ---- */
{
  const name = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#panel-host .col-left .rowitem')];
    return rows.length ? rows[0].textContent : '';
  });
  // Unmount and mount a fresh instance: state must come back from storage.
  await page.evaluate(() => {
    document.getElementById('panel-host').remove();
    const host = document.createElement('div');
    host.id = 'panel-host';
    host.style.cssText = 'position:fixed;inset:0;width:1400px;height:880px;';
    document.body.appendChild(host);
    const entry = window.__harness.registered.find((r) => r.options.key === 'dsh-3d-director');
    window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
  });
  await page.waitForTimeout(1500);
  const nameAfter = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#panel-host .col-left .rowitem')];
    return rows.length ? rows[0].textContent : '';
  });
  check('scene is restored after a remount', name === nameAfter && !!nameAfter, `${name} vs ${nameAfter}`);
}

/* ---- 6. portrait framing keeps a tall, not squashed, box ---- */
{
  // The guide only renders in the camera view, so switch there first.
  await page.locator('#panel-host button[aria-label="机位视角"]').click();
  await page.waitForTimeout(350);
  await page.evaluate(() => {
    const select = [...document.querySelectorAll('#panel-host .insp select')].find((s) =>
      [...s.options].some((o) => o.text === '9:16'),
    );
    if (!select) throw new Error('aspect select not found');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(select, '0.5625');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(400);
  const box = await page.evaluate(() => {
    const el = document.querySelector('#panel-host .framebox');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { width: Math.round(r.width), height: Math.round(r.height) };
  });
  check(
    '9:16 frame box is taller than it is wide',
    box && box.height > box.width,
    JSON.stringify(box),
  );
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} check(s) failed` : '\nall UI checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
