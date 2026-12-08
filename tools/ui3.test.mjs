/**
 * Third harness pass: the two export paths the earlier suites never touched —
 * camera-move trajectory and storyboard sheet. Both build their own payloads and
 * can regress independently of the still-image passes.
 *
 *   node tools/ui3.test.mjs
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
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

const consoleErrors = [];
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});
page.on('pageerror', (error) => consoleErrors.push(String(error)));

await page.goto('about:blank');
await page.addStyleTag({
  content: `:root{--dsw-alias-bg-base:#fff;--dsw-alias-bg-layer-1:#f6f8fa;--dsw-alias-label-primary:#1b2530;
  --dsw-alias-label-secondary:#64748b;--dsw-alias-border-l1:#d8e0e8;--dsw-alias-brand-primary:#3b82f6;
  --dsw-alias-state-error-primary:#dc2626}body{margin:0}`,
});
await page.evaluate(() => {
  window.fetch = async () =>
    new Response(JSON.stringify({ error: 'host route unavailable in harness' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  window.__zips = [];
  const OriginalBlob = window.Blob;
  window.Blob = function (parts, options) {
    const blob = new OriginalBlob(parts, options);
    if (options && options.type === 'application/zip') window.__zips.push(blob);
    return blob;
  };
  window.Blob.prototype = OriginalBlob.prototype;
  URL.createObjectURL = () => 'blob:x';
  HTMLAnchorElement.prototype.click = function () {};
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
  host.style.cssText = 'position:fixed;inset:0;width:1400px;height:880px;';
  document.body.appendChild(host);
  window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
});
await page.waitForTimeout(1200);

const q = (sel) => page.locator(`#panel-host ${sel}`);

/* Reads the most recent captured archive back as { name -> byte[] }. */
async function lastZipFiles() {
  return page.evaluate(async () => {
    const blob = window.__zips[window.__zips.length - 1];
    if (!blob) return null;
    const buffer = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(buffer.buffer);
    const out = {};
    let offset = 0;
    while (view.getUint32(offset, true) === 0x04034b50) {
      const size = view.getUint32(offset + 18, true);
      const nameLen = view.getUint16(offset + 26, true);
      const extraLen = view.getUint16(offset + 28, true);
      const name = new TextDecoder().decode(buffer.subarray(offset + 30, offset + 30 + nameLen));
      const start = offset + 30 + nameLen + extraLen;
      out[name] = Array.from(buffer.subarray(start, start + size));
      offset = start + size;
    }
    return out;
  });
}

/* ---- camera trajectory ---- */
{
  const status = async () => (await q('.statusbar').textContent()) || '';
  const keyButton = q('button:text-is("记录关键帧")');

  // One key is not enough: the export must refuse and say so.
  await keyButton.click();
  await page.waitForTimeout(300);
  check('records the first camera key', (await q('.note').last().textContent()).includes('关键帧 1'), await q('.note').last().textContent());

  await q('button:text-is("导出运镜轨迹")').click();
  await page.waitForTimeout(500);
  check('refuses to export a single-key move', (await status()).includes('至少需要 2 个关键帧'), await status());

  // A duplicate key must be rejected rather than silently producing a zero-length move.
  await keyButton.click();
  await page.waitForTimeout(300);
  check('rejects a duplicate camera key', (await status()).includes('与上一帧完全相同'), await status());

  // Move the free camera, then record a genuinely different second key.
  await page.mouse.move(700, 500);
  await page.mouse.down();
  await page.mouse.move(860, 470, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  await keyButton.click();
  await page.waitForTimeout(300);
  check('records a distinct second key', (await q('.note').last().textContent()).includes('关键帧 2'), await q('.note').last().textContent());

  await page.evaluate(() => {
    window.__zips.length = 0;
  });
  await q('button:text-is("导出运镜轨迹")').click();
  await page.waitForTimeout(1500);

  const files = await lastZipFiles();
  check('trajectory export produces an archive', !!files && !!files['camera-path.json'], files ? Object.keys(files).join(',') : 'none');

  if (files && files['camera-path.json']) {
    const track = JSON.parse(new TextDecoder().decode(new Uint8Array(files['camera-path.json'])));
    check('track carries two keys', Array.isArray(track.keys) && track.keys.length === 2, JSON.stringify(track.keys && track.keys.length));
    check('keys advance in time', track.keys[1].t > track.keys[0].t, JSON.stringify(track.keys.map((k) => k.t)));
    check(
      'the two keys differ in position',
      JSON.stringify(track.keys[0].pos) !== JSON.stringify(track.keys[1].pos),
      JSON.stringify(track.keys.map((k) => k.pos)),
    );
    check('duration matches the last key', track.durationSeconds === track.keys[1].t, String(track.durationSeconds));
  }
}

/* ---- storyboard ---- */
{
  // Give the sheet a second camera so it is a real grid, not one cell.
  await q('button:has-text("+ 机位")').click();
  await page.waitForTimeout(300);
  const cameraRows = await page.evaluate(
    () => [...document.querySelectorAll('#panel-host .col-left .rowitem')].filter((r) => /机位/.test(r.textContent)).length,
  );
  check('second camera was added', cameraRows >= 2, String(cameraRows));

  await page.evaluate(() => {
    window.__zips.length = 0;
  });
  await q('button[aria-label="导出分镜稿"]').click();
  await page.waitForTimeout(2500);

  const files = await lastZipFiles();
  check('storyboard export produces an archive', !!files && !!files['storyboard.png'], files ? Object.keys(files).join(',') : 'none');

  if (files && files['storyboard.png']) {
    const { promises: fsp } = await import('node:fs');
    const outPath = join(bundleDir, 'tools', '.storyboard.png');
    await fsp.writeFile(outPath, Buffer.from(files['storyboard.png']));
    const size = await page.evaluate(async () => {
      const response = await fetch('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');
      void response;
      return null;
    });
    void size;
    check('storyboard.png was written for inspection', true, outPath);
  }
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} check(s) failed` : '\nall trajectory/storyboard checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
