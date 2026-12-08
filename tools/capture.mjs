/**
 * Renders one export through the real panel and writes the PNG passes to disk,
 * so the output can be inspected visually without involving the running app.
 *
 *   node tools/capture.mjs
 */
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';

const bundleDir = join(import.meta.dirname, '..');
const outDir = join(bundleDir, 'tools', '.capture');
const { chromium } = await import('playwright-core');

await fsp.rm(outDir, { recursive: true, force: true });
await fsp.mkdir(outDir, { recursive: true });

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

await page.goto('about:blank');
// The real app defines these tokens; without them buttons render borderless here.
await page.addStyleTag({
  content: `
:root{
  --dsw-alias-bg-base:#ffffff; --dsw-alias-bg-layer-1:#f6f8fa;
  --dsw-alias-label-primary:#1b2530; --dsw-alias-label-secondary:#64748b;
  --dsw-alias-border-l1:#d8e0e8; --dsw-alias-brand-primary:#3b82f6;
  --dsw-alias-state-error-primary:#dc2626;
}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;}
`,
});
await page.evaluate(() => {
  window.fetch = async () =>
    new Response(JSON.stringify({ error: 'offline' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  window.__downloads = [];
  window.__zipParts = null;
  const OriginalBlob = window.Blob;
  window.Blob = function (parts, options) {
    const blob = new OriginalBlob(parts, options);
    if (options && options.type === 'application/zip') {
      window.__zipParts = parts.map((p) => ({ type: typeof p, size: p.size || p.length, name: p.name }));
      window.__zipBlob = blob;
    }
    return blob;
  };
  window.Blob.prototype = OriginalBlob.prototype;
  URL.createObjectURL = () => 'blob:captured';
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

// Switch to the camera view so the captured framing matches what a user would export.
await page.locator('#panel-host button[aria-label="机位视角"]').click();
await page.waitForTimeout(400);
await page.screenshot({ path: join(outDir, 'panel.png') });

await page.locator('#panel-host button[aria-label="导出参考图"]').click();
await page.waitForTimeout(4000);

// Pull the entry bytes straight out of the archive the panel built.
const files = await page.evaluate(async () => {
  const blob = window.__zipBlob;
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

await browser.close();

if (!files) {
  console.log('no archive captured');
  process.exit(1);
}

for (const [name, bytes] of Object.entries(files)) {
  await fsp.writeFile(join(outDir, name), Buffer.from(bytes));
}
console.log('captured:', Object.keys(files).join(', '));
console.log('written to', outDir);
