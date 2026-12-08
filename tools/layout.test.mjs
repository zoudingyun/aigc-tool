/**
 * Layout assertions: every primary control must be inside the viewport at common widths.
 * A control the user cannot see is a control that does not exist.
 *
 *   node tools/layout.test.mjs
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

const boot = `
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
})();`;

for (const width of [1400, 1180, 1000]) {
  const page = await browser.newPage({ viewport: { width, height: 860 } });
  await page.goto('about:blank');
  await page.evaluate(() => {
    window.fetch = async () =>
      new Response(JSON.stringify({ error: 'offline' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  });
  await page.addScriptTag({ content: boot });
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
    host.style.cssText = `position:fixed;inset:0;width:${window.innerWidth}px;height:${window.innerHeight}px;`;
    document.body.appendChild(host);
    window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
  });
  await page.waitForTimeout(1000);

  const measured = await page.evaluate(() => {
    const host = document.getElementById('panel-host').getBoundingClientRect();
    const buttons = [...document.querySelectorAll('#panel-host .topbar button')].map((b) => {
      const r = b.getBoundingClientRect();
      return {
        // Toolbar buttons are icons now, so identify them by accessible name rather than text.
        text: b.getAttribute('aria-label') || b.textContent.trim(),
        left: Math.round(r.left),
        right: Math.round(r.right),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        // Clipped when it falls outside the panel or fully outside the stage column.
        visible: r.width > 0 && r.height > 0 && r.left >= host.left - 1 && r.right <= host.right + 1 && r.bottom <= host.bottom + 1,
      };
    });
    const toolbar = document.querySelector('#panel-host .topbar').getBoundingClientRect();
    const viewport = document.querySelector('#panel-host .monitor').getBoundingClientRect();
    return { buttons, toolbarHeight: Math.round(toolbar.height), viewportTop: Math.round(viewport.top), viewportHeight: Math.round(viewport.height) };
  });

  const names = ['自由视角', '机位视角', '三分线', '撤销', '重置', '保存场景', '导出分镜稿', '导出参考图'];
  const found = measured.buttons.map((b) => b.text);
  check(`${width}px: all toolbar controls are rendered`, names.every((n) => found.includes(n)), found.join('|'));

  for (const button of measured.buttons) {
    check(`${width}px: "${button.text}" is fully visible`, button.visible, JSON.stringify(button));
  }

  check(`${width}px: monitor keeps usable height`, measured.viewportHeight > 300, JSON.stringify(measured));

  if (width === 1400) console.log('  toolbar:', JSON.stringify(measured.buttons.map((b) => `${b.text}@${b.top}`)));
  await page.close();
}

await browser.close();
for (const r of results) {
  if (!r.ok || r.name.includes('all toolbar')) {
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
  }
}
console.log(failures ? `\n${failures} layout check(s) failed` : '\nall layout checks passed');
process.exit(failures ? 1 : 0);
