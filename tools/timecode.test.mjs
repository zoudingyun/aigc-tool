/**
 * Editor-style time display and a visible transport line.
 *
 *   node tools/timecode.test.mjs
 */
import { join } from 'node:path';

const bundleDir = join(import.meta.dirname, '..');
let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};

const { timecode } = await import('../src/timeline.js');

/* ---- the formatter matches Premiere/AE timecode ---- */
{
  check('zero renders as a full timecode', timecode(0, 30) === '00:00:00:00', timecode(0, 30));
  check('one second at 30fps', timecode(1, 30) === '00:00:01:00', timecode(1, 30));
  check('half a second is 15 frames', timecode(0.5, 30) === '00:00:00:15', timecode(0.5, 30));
  check('two and a half seconds', timecode(2.5, 30) === '00:00:02:15', timecode(2.5, 30));
  check('minutes roll over', timecode(61, 30) === '00:01:01:00', timecode(61, 30));
  check('hours roll over', timecode(3661, 30) === '01:01:01:00', timecode(3661, 30));
  check('24fps uses its own frame base', timecode(1, 24) === '00:00:01:00', timecode(1, 24));
  check(
    '24fps rounds to the nearest frame, never overflowing the base',
    timecode(0.99, 24) === '00:00:01:00' && timecode(0.95, 24) === '00:00:00:23',
    `${timecode(0.99, 24)} / ${timecode(0.95, 24)}`,
  );
  check('negative input clamps to zero', timecode(-5, 30) === '00:00:00:00', timecode(-5, 30));
}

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
await page.evaluate(() => {
  window.fetch = async () => new Response('{}', { status: 500 });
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
await page.waitForTimeout(1400);

/* ---- the transport reads as timecode, not seconds ---- */
{
  const clock = (await page.locator('#panel-host .tl-clock').textContent()) || '';
  check('the transport clock shows timecode', /^\d{2}:\d{2}:\d{2}:\d{2}/.test(clock), clock);
  check('the transport clock shows the duration too', /\d{2}:\d{2}:\d{2}:\d{2}\s*\/\s*\d{2}:\d{2}:\d{2}:\d{2}/.test(clock.replace(/\s+/g, ' ')), clock);

  const labels = await page.evaluate(() =>
    [...document.querySelectorAll('#panel-host .tl-tick em')].map((e) => e.textContent),
  );
  check('ruler labels are timecode', labels.length > 0 && labels.every((l) => /^\d{2}:\d{2}:\d{2}(:|$)/.test(l)), JSON.stringify(labels.slice(0, 4)));
}

/* ---- the playhead is visibly thick and carries a label ---- */
{
  const head = await page.evaluate(() => {
    const el = document.querySelector('#panel-host .tl-playhead');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const b = el.querySelector('b');
    return {
      width: Math.round(r.width),
      hasLabel: !!b,
      label: b ? b.textContent : '',
      background: getComputedStyle(el).backgroundColor,
      labelInside: b
        ? (() => {
            const lb = b.getBoundingClientRect();
            const lane = document.querySelector('#panel-host .tl-playlayer').getBoundingClientRect();
            return lb.left >= lane.left - 1 && lb.right <= lane.right + 1;
          })()
        : false,
    };
  });
  check('the playhead is at least 2px wide', head && head.width >= 2, JSON.stringify(head && head.width));
  check('the playhead is a saturated blue, not a faint grey', head && /rgb\(7[0-9], 1[0-9][0-9], 2[0-9][0-9]\)/.test(head.background), head && head.background);
  check('the playhead carries its own timecode', head && head.hasLabel && /^\d{2}:\d{2}:\d{2}:\d{2}$/.test(head.label), head && head.label);
  check('the label sits inside the lane column at time zero', head && head.labelInside, JSON.stringify(head && head.labelInside));
}

/* ---- the label stays inside at the end of the timeline ---- */
{
  const ruler = await page.locator('#panel-host .tl-ruler').boundingBox();
  await page.mouse.click(ruler.x + ruler.width - 6, ruler.y + ruler.height / 2);
  await page.waitForTimeout(400);
  const inside = await page.evaluate(() => {
    const b = document.querySelector('#panel-host .tl-playhead b');
    const lane = document.querySelector('#panel-host .tl-playlayer').getBoundingClientRect();
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), laneLeft: Math.round(lane.left), laneRight: Math.round(lane.right) };
  });
  check('the label stays inside at the far end', inside && inside.left >= inside.laneLeft - 1 && inside.right <= inside.laneRight + 1, JSON.stringify(inside));
}

/* ---- resizing no longer reallocates the canvas every frame ---- */
{
  const handle = await page.locator('#panel-host .splitter.v').first().boundingBox();
  const sizes = [];
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 200);
  await page.mouse.down();
  for (let i = 1; i <= 8; i += 1) {
    await page.mouse.move(handle.x + handle.width / 2 + i * 8, handle.y + 200);
    await page.waitForTimeout(40);
    const s = await page.evaluate(() => {
      const c = document.querySelector('#panel-host canvas');
      return { w: c.width, h: c.height };
    });
    sizes.push(s);
    void sizes;
  }
  await page.mouse.up();
  await page.waitForTimeout(200);

  /*
   * The drawing buffer must never be cleared to zero mid-drag; that zero frame is the flash.
   * Every sample has to stay at a real resolution.
   */
  const zeroed = sizes.filter((s) => s.w === 0 || s.h === 0);
  check('the canvas never collapses to a zero-sized buffer while dragging', zeroed.length === 0, JSON.stringify(sizes));
  const widths = sizes.map((s) => s.w);
  check('the canvas tracks the drag', Math.max(...widths) - Math.min(...widths) > 20, JSON.stringify(widths));
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} timecode check(s) failed` : '\nall timecode checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
