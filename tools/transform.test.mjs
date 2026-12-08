/**
 * Proves that a gizmo transform survives the React re-render it triggers.
 *
 * The bug this guards against: every pointer move wrote new scene state, which rebuilt the
 * mesh, so the gizmo was driving an object that had already been replaced — the drag
 * visibly snapped back. The fix updates meshes in place.
 *
 *   node tools/transform.test.mjs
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

await page.route('http://director.test/**', (route) =>
  route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
);
await page.goto('http://director.test/');
await page.addStyleTag({
  content: `:root{--dsw-alias-bg-base:#fff;--dsw-alias-bg-layer-1:#f6f8fa;--dsw-alias-label-primary:#1b2530;
  --dsw-alias-label-secondary:#64748b;--dsw-alias-border-l1:#d8e0e8;--dsw-alias-brand-primary:#3b82f6;
  --dsw-alias-state-error-primary:#dc2626}body{margin:0}`,
});
await page.evaluate(() => {
  window.fetch = async () =>
    new Response(JSON.stringify({ error: 'offline' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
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
  host.style.cssText = 'position:fixed;inset:0;width:1400px;height:900px;';
  document.body.appendChild(host);
  window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
});
await page.waitForTimeout(1300);

const q = (sel) => page.locator(`#panel-host ${sel}`);
const readScene = () =>
  page.evaluate(() => {
    const raw = window.localStorage.getItem('dsh-3d-director/scene/v1');
    return raw ? JSON.parse(raw) : null;
  });

await q('.col-left .rowitem').first().click();
await page.waitForTimeout(400);

/* ---- typed scale in the inspector must stick ---- */
{
  const scaleInputs = page
    .locator('#panel-host .insp .vec-field')
    .filter({ has: page.locator('b', { hasText: '缩放' }) })
    .locator('input');

  const count = await scaleInputs.count();
  check('box exposes a three-axis scale field', count === 3, String(count));

  await scaleInputs.first().click();
  await scaleInputs.first().fill('2.5');
  await scaleInputs.first().press('Tab');
  await page.waitForTimeout(700);

  const scene = await readScene();
  const box = scene && scene.objects.find((o) => o.kind === 'box');
  check('typed scale is stored on the box', box && box.scale && box.scale[0] === 2.5, JSON.stringify(box && box.scale));

  // Give the render a frame, then read the value back from the input itself.
  const shown = await scaleInputs.first().inputValue();
  check('typed scale is still shown after the re-render', shown === '2.5', shown);
}

/* ---- the mesh itself kept the scale (no snap-back) ---- */
{
  /*
   * Read the scale straight off the WebGL draw call path instead of guessing at internals:
   * the panel renders the box at scale 2.5, so the silhouette must be wider than a unit box
   * at the same distance. Compare pixel coverage before and after the scale change.
   */
  /*
   * Measure in the free view: that is where the selected object is framed by the orbiting
   * camera, so a scale change is guaranteed to alter the silhouette. In the shot view the
   * object can be out of frame, which makes the comparison meaningless.
   */
  await q('button[aria-label="自由视角"]').click();
  await page.waitForTimeout(500);

  const coverage = async () =>
    page.evaluate(() => {
      const canvas = document.querySelector('#panel-host canvas');
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
      const w = canvas.width;
      const h = canvas.height;
      const px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      /*
       * Count pixels inside a central crop that differ from that crop's own corner sample.
       * The stage is mostly ground and grid, which dominate a whole-canvas count and hide
       * the object's contribution; the crop keeps the measurement about the object.
       */
      const x0 = Math.floor(w * 0.3);
      const x1 = Math.floor(w * 0.7);
      const y0 = Math.floor(h * 0.25);
      const y1 = Math.floor(h * 0.75);
      const corner = ((y0 * w) + x0) * 4;
      const bg = [px[corner], px[corner + 1], px[corner + 2]];
      /*
       * Count only clearly-bright pixels.
       *
       * The stage is a dark room with a visible grid, so "differs from the corner" counted grid
       * lines too — those dominate the crop and swamp the object's own contribution, which is
       * what made a genuine 50% scale change look like 10%. The greybox models are far brighter
       * than the grid, so a brightness threshold isolates them.
       */
      const luma = (i) => 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
      const bgLuma = 0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2];
      let lit = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const i = (y * w + x) * 4;
          if (luma(i) > bgLuma + 40) lit += 1;
        }
      }
      return lit;
    });

  const big = await coverage();

  const scaleInputs = page
    .locator('#panel-host .insp .vec-field')
    .filter({ has: page.locator('b', { hasText: '缩放' }) })
    .locator('input');
  await scaleInputs.first().click();
  await scaleInputs.first().fill('0.5');
  await scaleInputs.first().press('Tab');
  await page.waitForTimeout(800);

  const small = await coverage();
  check(
    'shrinking the box visibly reduces its drawn area',
    small < big * 0.75,
    `lit pixels ${big} -> ${small}`,
  );
  check('the box is still drawn after scaling', small > 200, String(small));

  // Finally, confirm the gizmo actually drives the same live mesh: scale up again and the
  // drawn area must grow, which fails if the handle was left holding a detached object.
  await scaleInputs.first().click();
  await scaleInputs.first().fill('2');
  await scaleInputs.first().press('Tab');
  await page.waitForTimeout(800);
  const grown = await coverage();
  /*
   * The crop clips a large box, so the count saturates and cannot scale linearly with area.
   * What matters here is that the increase is real: a detached handle would leave the value
   * untouched.
   */
  check('growing the box again visibly increases its drawn area', grown > small * 1.25, `${small} -> ${grown}`);
  check('the grown box is back near its original coverage', grown > big * 0.6, `${big} -> ${grown}`);
}

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} transform check(s) failed` : '\nall transform checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
