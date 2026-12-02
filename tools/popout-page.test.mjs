/**
 * The detached window's own page: does the panel actually mount inside it?
 *
 * A visible window that renders nothing looks identical to a working one from the host's point
 * of view, so this loads `popout/index.html` in a browser and drives its boot script.
 *
 *   node tools/popout-page.test.mjs
 */
import { join } from 'node:path';
import { existsSync } from 'node:fs';

const bundleDir = join(import.meta.dirname, '..');
const popoutDir = join(bundleDir, 'popout');

let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};

for (const file of ['client.js', 'react.js', 'react-dom.js']) {
  if (!existsSync(join(popoutDir, file))) {
    console.log(`  SKIP  ${file} is missing — run node tools/build.mjs first`);
    process.exit(0);
  }
}

const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });

const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));

/* The popout window's preload normally supplies this; the page must cope with it either way. */
await page.addInitScript(() => {
  window.d3dPopout = { boot: {}, getBounds: async () => null, focus: async () => true };
});

await page.route('http://popout.test/**', (route) => {
  const url = new URL(route.request().url());
  /*
   * API calls are answered here rather than treated as files. The panel probes its host for
   * capabilities on mount, and serving that from the static folder tried to open a path that
   * does not exist.
   */
  if (url.pathname.startsWith('/api/')) {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, ffmpeg: false, canAssemble: false }),
    });
  }
  const file = url.pathname === '/' ? '/index.html' : url.pathname;
  return route.fulfill({
    status: 200,
    contentType: file.endsWith('.js') ? 'text/javascript' : 'text/html',
    path: join(popoutDir, file.replace(/^\//, '')),
  });
});

await page.goto('http://popout.test/');
await page.waitForTimeout(2000);

/* ---- the boot script mounted the panel ---- */
{
  const root = await page.evaluate(() => {
    const el = document.getElementById('root');
    return {
      exists: !!el,
      children: el ? el.children.length : 0,
      hasPanel: !!document.querySelector('#root .d3d'),
      hasCanvas: !!document.querySelector('#root canvas'),
      topbarButtons: [...document.querySelectorAll('#root .topbar button')].map((b) => b.textContent.trim()),
      error: (document.getElementById('boot-error') || {}).textContent || '',
    };
  });

  check('the panel mounted inside the popout page', root.hasPanel, JSON.stringify(root).slice(0, 300));
  check('the popout renders its own canvas', root.hasCanvas, 'no canvas');
  check('the top bar is populated', root.topbarButtons.length > 0, JSON.stringify(root.topbarButtons));
  check('no boot error is shown', root.error === '', root.error.slice(0, 200));
}

/* ---- the popout still exposes the whole app, not a stripped view ---- */
{
  const parts = await page.evaluate(() => ({
    tree: !!document.querySelector('#root .col-left'),
    monitor: !!document.querySelector('#root .monitor'),
    inspector: !!document.querySelector('#root .col-right'),
    timeline: !!document.querySelector('#root .tl'),
  }));
  check('the project tree renders', parts.tree, JSON.stringify(parts));
  check('the monitor renders', parts.monitor, JSON.stringify(parts));
  check('the inspector renders', parts.inspector, JSON.stringify(parts));
  check('the timeline renders', parts.timeline, JSON.stringify(parts));
}

/* ---- a save attempt reaches the configured server, not a relative path ---- */
{
  const requested = await page.evaluate(async () => {
    const calls = [];
    const original = window.fetch;
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input && input.url;
      calls.push({ url, headers: Object.keys((init && init.headers) || {}) });
      return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    };
    const button = [...document.querySelectorAll('#root .topbar button')].find((b) => b.textContent.includes('导出参考图'));
    button?.click();
    await new Promise((r) => setTimeout(r, 900));
    window.fetch = original;
    return calls;
  });
  check(
    'saving targets the panel save route',
    Array.isArray(requested) && requested.some((c) => String(c.url).includes('/api/3d-director/save')),
    JSON.stringify(requested && requested.slice(0, 2)),
  );
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} popout-page check(s) failed` : '\nall popout-page checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
