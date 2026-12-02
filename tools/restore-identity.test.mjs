/**
 * A detach round-trip must be visually and functionally invisible.
 *
 * Reported: after closing the detached window the panel showed something different. The scene
 * was rebuilt on restore, so anything living only in the old three.js scene — the free-camera
 * pose, the motion path, the selection — silently reset.
 *
 *   node tools/restore-identity.test.mjs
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
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme: 'dark' });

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
  window.fetch = async () =>
    new Response(JSON.stringify({ ok: true, visible: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
});
await page.addScriptTag({
  content: `(() => {
    const reg = new Map(); const slots = []; const locales = new Map();
    window.__ModuleLoader__ = { load(d){ reg.set(d.id, d); } };
    window.__harness = { reg: [], boot(){ const def=[...reg.values()][0]; const React=window.React;
      const api=def.factory((n)=>{ if(n==='react') return React; throw new Error(n); });
      const ctx={ effect(fn){ return fn(); },
        locale:{ register(n,l,d){locales.set(n+':'+l,d); return ()=>{};}, bind(n){return (k)=>{const d=locales.get(n+':zh')||{}; return d[k]!==undefined?d[k]:k;};}, subscribe(){return ()=>{};} },
        slots:{ inject(k,cb){slots.push({k,install:cb}); return ()=>{};}, register(o,c){window.__harness.reg.push({options:o,component:c}); return ()=>{};} },
        get(){return undefined;}, on(){return ()=>{};} };
      api.apply(ctx); for(const s of slots) s.install(); return true; } };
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
  const entry = window.__harness.reg.find((r) => r.options.key === 'dsh-3d-director');
  const host = document.createElement('div');
  host.id = 'panel-host';
  host.style.cssText = 'position:fixed;inset:0;width:1400px;height:900px;';
  document.body.appendChild(host);
  window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
});
await page.waitForTimeout(1600);

/* Give the scene a real motion path and a selection, so the round-trip has state to lose. */
await page.locator('#panel-host .col-left .rowitem').first().click();
await page.waitForTimeout(600);

/** A cheap perceptual signature of the canvas. */
const canvasSignature = () =>
  page.evaluate(() => {
    const c = document.querySelector('#panel-host canvas');
    if (!c) return null;
    const t = document.createElement('canvas');
    t.width = 160;
    t.height = 110;
    const ctx = t.getContext('2d');
    ctx.drawImage(c, 0, 0, t.width, t.height);
    const d = ctx.getImageData(0, 0, t.width, t.height).data;
    let sum = 0;
    const cells = [];
    for (let i = 0; i < d.length; i += 4) {
      const v = d[i];
      sum += v;
      cells.push(v);
    }
    return { avg: Math.round(sum / (d.length / 4)), sample: cells.filter((_, i) => i % 97 === 0) };
  });

/* Orbit away from the default framing so a reset would be unmistakable. */
const poseBefore = await page.evaluate(() => window.__d3dCamPose || null);
{
  const monitor = await page.locator('#panel-host .monitor').boundingBox();
  /*
   * Drag empty space, not an object: grabbing the box would move it. Clicking empty canvas
   * also clears the selection by design, so the object is re-selected afterwards.
   */
  await page.mouse.move(monitor.x + monitor.width * 0.22, monitor.y + monitor.height * 0.78);
  await page.mouse.down();
  await page.mouse.move(monitor.x + monitor.width * 0.45, monitor.y + monitor.height * 0.7, { steps: 18 });
  await page.mouse.up();
  await page.waitForTimeout(700);
  // Wheel zooms, which also has to survive.
  await page.mouse.wheel(0, -260);
  await page.waitForTimeout(700);
  // Restore the selection this orbit cleared, so the round-trip has it to preserve.
  await page.locator('#panel-host .col-left .rowitem').first().click();
  await page.waitForTimeout(500);
}
const orbited = await page.evaluate(() => window.__d3dCamPose || null);
check(
  'orbiting actually moved the camera',
  !!orbited && !!poseBefore && JSON.stringify(orbited.position) !== JSON.stringify(poseBefore.position),
  `${JSON.stringify(poseBefore && poseBefore.position)} -> ${JSON.stringify(orbited && orbited.position)}`,
);

/* Re-signature after the orbit: this is the picture that must come back. */
const before = await canvasSignature();
check('the viewport is drawing before the round-trip', before && before.avg > 0, JSON.stringify(before && before.avg));

/* ---- detach, then restore ---- */
await page.getByRole('button', { name: /独立窗口/ }).click();
await page.waitForTimeout(1200);
const masked = await page.evaluate(() => !!document.querySelector('#panel-host .detach-mask'));
check('the panel locks while detached', masked === true, String(masked));

await page.getByRole('button', { name: '关闭并收回' }).click();
await page.waitForTimeout(2600);

const after = await canvasSignature();
check('the viewport is drawing after the round-trip', after && after.avg > 0, JSON.stringify(after && after.avg));

/* ---- the picture must be the same one ---- */
{
  const same = before && after && Math.abs(before.avg - after.avg) <= 2;
  check('the restored view matches what was on screen before', same, `${before && before.avg} -> ${after && after.avg}`);
}

/* ---- the selection survives ---- */
{
  const selected = await page.evaluate(() => {
    // `.rowitem.on` also marks the active camera, so compare the object row specifically.
    const rows = [...document.querySelectorAll('#panel-host .col-left .rowitem.on')];
    const headings = [...document.querySelectorAll('#panel-host .col-right h3')].map((e) => (e.textContent || '').trim());
    return {
      objectRowSelected: rows.some((r) => r.textContent.includes('方块')),
      // The camera section is always listed; the object section appears only when selected.
      firstHeading: headings[0] || null,
      hasEmpty: !!document.querySelector('#panel-host .col-right .empty'),
    };
  });
  check('the selected object is still selected', selected.objectRowSelected, JSON.stringify(selected));
  check('the inspector still shows that object', selected.firstHeading && selected.firstHeading.includes('方块'), JSON.stringify(selected));
  check('the inspector is not showing its empty state', !selected.hasEmpty, JSON.stringify(selected));
}

/* ---- the motion path is drawn again ---- */
{
  const hasPath = await page.evaluate(() => {
    // The path is a cyan line; look for a reasonable count of its pixels in the viewport.
    const c = document.querySelector('#panel-host canvas');
    if (!c) return 0;
    const t = document.createElement('canvas');
    t.width = 300;
    t.height = 220;
    const ctx = t.getContext('2d');
    ctx.drawImage(c, 0, 0, t.width, t.height);
    const d = ctx.getImageData(0, 0, t.width, t.height).data;
    let cyan = 0;
    for (let i = 0; i < d.length; i += 4) {
      const [r, g, b] = [d[i], d[i + 1], d[i + 2]];
      if (b > 80 && g > 70 && b > r + 25 && g > r + 10) cyan += 1;
    }
    return cyan;
  });
  check('the motion path is drawn again', hasPath > 20, String(hasPath));
}

/* ---- the free-camera pose is preserved exactly ---- */
{
  const poseAfter = await page.evaluate(() => window.__d3dCamPose || null);
  check('a camera pose is remembered for rebuilds', !!poseAfter, JSON.stringify(poseAfter));
  check(
    'the orbited camera position is restored, not reset to the default',
    !!poseAfter && !!orbited &&
      poseAfter.position.every((v, i) => Math.abs(v - orbited.position[i]) < 0.01),
    `${JSON.stringify(orbited && orbited.position)} -> ${JSON.stringify(poseAfter && poseAfter.position)}`,
  );
  check(
    'the orbit target is restored too',
    !!poseAfter && !!orbited &&
      poseAfter.target.every((v, i) => Math.abs(v - orbited.target[i]) < 0.01),
    `${JSON.stringify(orbited && orbited.target)} -> ${JSON.stringify(poseAfter && poseAfter.target)}`,
  );
}

check('no uncaught console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} restore check(s) failed` : '\nall restore checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
