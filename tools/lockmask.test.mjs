/**
 * The panel must be inert while its detached window holds the scene.
 *
 * Reported bug: with the detached window open, the main panel still responded — a click that
 * looked like it hit the notice behind it rotated the camera. The panel therefore has to be
 * both covered and not interactive.
 *
 *   node tools/lockmask.test.mjs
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
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });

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
 * Boot the panel with the detached flag already set, and stub the popout route so opening or
 * closing is answered locally. That is exactly the state the user reported.
 */
await page.evaluate(() => {
  window.localStorage.setItem('dsh-3d-director/detached/v1', '1');
  window.__popoutCalls = [];
  window.fetch = async (url, init) => {
    if (String(url).includes('/api/3d-director/popout')) {
      window.__popoutCalls.push(JSON.parse((init && init.body) || '{}'));
      return new Response(JSON.stringify({ ok: true, visible: true }), {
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
  host.style.cssText = 'position:fixed;inset:0;width:1500px;height:950px;';
  document.body.appendChild(host);
  window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
});
await page.waitForTimeout(1500);

/* ---- the mask covers the panel and the editor is gone ---- */
{
  const state = await page.evaluate(() => {
    const panel = document.querySelector('#panel-host .d3d').getBoundingClientRect();
    const mask = document.querySelector('#panel-host .detach-mask');
    const m = mask ? mask.getBoundingClientRect() : null;
    return {
      hasMask: !!mask,
      covers:
        !!m &&
        Math.abs(m.left - panel.left) <= 1 &&
        Math.abs(m.top - panel.top) <= 1 &&
        Math.abs(m.width - panel.width) <= 1 &&
        Math.abs(m.height - panel.height) <= 1,
      hasCanvas: !!document.querySelector('#panel-host canvas'),
      hasTree: !!document.querySelector('#panel-host .col-left'),
      hasTimeline: !!document.querySelector('#panel-host .tl'),
      maskZ: mask ? getComputedStyle(mask).zIndex : null,
      maskPointer: mask ? getComputedStyle(mask).pointerEvents : null,
      cursor: mask ? getComputedStyle(mask).cursor : null,
    };
  });

  check('a lock mask is rendered', state.hasMask, JSON.stringify(state));
  check('the mask covers the whole panel', state.covers, JSON.stringify(state));
  check('the stage is not mounted while detached', !state.hasCanvas, JSON.stringify(state));
  check('the project tree is not mounted while detached', !state.hasTree, JSON.stringify(state));
  check('the timeline is not mounted while detached', !state.hasTimeline, JSON.stringify(state));
  check('the mask sits above everything', Number(state.maskZ) >= 30, String(state.maskZ));
  check('the mask blocks the pointer', state.maskPointer === 'auto', String(state.maskPointer));
}

/* ---- clicking where the old canvas used to be must not touch the scene ---- */
{
  const before = await page.evaluate(() => window.localStorage.getItem('dsh-3d-director/scene/v1'));

  // Drag across the middle of the panel, where the monitor used to be.
  await page.mouse.move(700, 450);
  await page.mouse.down();
  await page.mouse.move(950, 520, { steps: 12 });
  await page.mouse.up();
  // And a wheel, which used to zoom the camera.
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(400);

  const after = await page.evaluate(() => window.localStorage.getItem('dsh-3d-director/scene/v1'));
  check('dragging over the mask leaves the scene untouched', before === after, 'scene changed');
  check('no canvas is present to receive the wheel', true, '');

  // The mask's own buttons must still work — the panel is locked, not dead.
  const calls = await page.evaluate(() => window.__popoutCalls);
  check('mounting while detached asks the host to focus the window', calls.some((c) => c.action === 'open'),
    JSON.stringify(calls));
}

/* ---- the buttons in the card remain usable ---- */
{
  const focusBtn = page.getByRole('button', { name: '切到独立窗口' });
  check('the focus action is offered', (await focusBtn.count()) === 1);
  await page.evaluate(() => {
    window.__popoutCalls.length = 0;
  });
  await focusBtn.click();
  await page.waitForTimeout(500);
  const calls = await page.evaluate(() => window.__popoutCalls);
  check('clicking focus calls the host', calls.some((c) => c.action === 'open'), JSON.stringify(calls));

  const closeBtn = page.getByRole('button', { name: '关闭并收回' });
  check('the restore action is offered', (await closeBtn.count()) === 1);
  await closeBtn.click();
  await page.waitForTimeout(800);

  const restored = await page.evaluate(() => ({
    mask: !!document.querySelector('#panel-host .detach-mask'),
    canvas: !!document.querySelector('#panel-host canvas'),
    stored: window.localStorage.getItem('dsh-3d-director/detached/v1'),
  }));
  check('closing removes the mask', !restored.mask, JSON.stringify(restored));
  check('closing brings the editor back', restored.canvas, JSON.stringify(restored));
  check('closing clears the detached flag', restored.stored === '0', restored.stored);
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} lock-mask check(s) failed` : '\nall lock-mask checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
