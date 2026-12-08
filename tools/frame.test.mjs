/**
 * Framing-box geometry at the panel's real size, plus new-object placement.
 *
 * The thirds box is the tool's composing guide, so its shape must equal the camera
 * aspect exactly; a stretched box silently misleads every composition decision.
 *
 *   node tools/frame.test.mjs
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

// localStorage is unavailable on about:blank; serve the harness from a real origin.
await page.route('http://director.test/**', (route) =>
  route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
);
await page.goto('http://director.test/');
// The panel writes the scene back to localStorage, so a remount can prove persistence.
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
  host.style.cssText = `position:fixed;inset:0;width:${window.innerWidth}px;height:${window.innerHeight}px;`;
  document.body.appendChild(host);
  window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
});
await page.waitForTimeout(1200);

const q = (sel) => page.locator(`#panel-host ${sel}`);

async function setAspect(name) {
  await page.evaluate((want) => {
    const select = [...document.querySelectorAll('#panel-host .insp select')].find((s) =>
      [...s.options].some((o) => o.text === '9:16'),
    );
    const option = [...select.options].find((o) => o.text === want);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(select, option.value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, name);
  await page.waitForTimeout(400);
}

const readBox = () =>
  page.evaluate(() => {
    const el = document.querySelector('#panel-host .framebox');
    const viewport = document.querySelector('#panel-host .monitor').getBoundingClientRect();
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      width: Math.round(r.width),
      height: Math.round(r.height),
      ratio: Number((r.width / r.height).toFixed(3)),
      insideViewport:
        r.top >= viewport.top - 1 &&
        r.left >= viewport.left - 1 &&
        r.bottom <= viewport.bottom + 1 &&
        r.right <= viewport.right + 1,
      viewport: { w: Math.round(viewport.width), h: Math.round(viewport.height) },
    };
  });

/* ---- the guide belongs to the shot: absent in free view, present in camera view ---- */
{
  await page.waitForTimeout(200);
  const inFree = await readBox();
  check('thirds guide is hidden in the free view', inFree === null, JSON.stringify(inFree));

  const toggleStateFree = await page.evaluate(() => {
    // Icon-only buttons are found by accessible name; their text content is just an SVG.
    const btn = document.querySelector('#panel-host .topbar button[aria-label="三分线"]');
    return { disabled: btn.disabled, title: btn.title, primary: btn.className.includes('primary') };
  });
  check('the toggle is disabled in the free view', toggleStateFree.disabled === true, JSON.stringify(toggleStateFree));
  check('the toggle explains why it is unavailable', /机位/.test(toggleStateFree.title || ''), toggleStateFree.title);

  await page.locator('#panel-host button[aria-label="机位视角"]').click();
  await page.waitForTimeout(400);
  const inCam = await readBox();
  check('thirds guide appears in the camera view', inCam !== null, JSON.stringify(inCam));

  const toggleStateCam = await page.evaluate(() => {
    const btn = document.querySelector('#panel-host .topbar button[aria-label="三分线"]');
    return { disabled: btn.disabled, primary: btn.className.includes('on') };
  });
  check('the toggle is enabled in the camera view', toggleStateCam.disabled === false, JSON.stringify(toggleStateCam));
  check('the toggle reads as active while the guide shows', toggleStateCam.primary === true, JSON.stringify(toggleStateCam));

  // The toolbar toggle must switch it off inside the camera view.
  await page.locator('#panel-host button[aria-label="三分线"]').click();
  await page.waitForTimeout(300);
  const off = await readBox();
  check('the toggle hides the guide in the camera view', off === null, JSON.stringify(off));

  await page.locator('#panel-host button[aria-label="三分线"]').click();
  await page.waitForTimeout(300);
  const backOn = await readBox();
  check('the toggle brings the guide back', backOn !== null, JSON.stringify(backOn));

  // Switching back to the free view must hide it again.
  await page.locator('#panel-host button[aria-label="自由视角"]').click();
  await page.waitForTimeout(300);
  const freeAgain = await readBox();
  check('returning to the free view hides the guide again', freeAgain === null, JSON.stringify(freeAgain));
}

for (const aspect of ['16:9', '9:16', '4:3', '1:1', '2.39:1']) {
  // The guide only renders in the camera view now.
  await page.locator('#panel-host button[aria-label="机位视角"]').click();
  await page.waitForTimeout(250);
  await setAspect(aspect);
  const box = await readBox();
  const [w, h] = aspect.split(':').map(Number);
  const expected = w / h;
  check(
    `${aspect} thirds box matches the camera aspect`,
    box && Math.abs(box.ratio - expected) < 0.03,
    `want ${expected.toFixed(3)} got ${box && box.ratio} (${box && box.width}x${box && box.height})`,
  );
  check(`${aspect} thirds box stays inside the viewport`, box && box.insideViewport, JSON.stringify(box));
}

/* ---- the guide sits exactly on the letterboxed render ---- */
{
  // The aspect loop above leaves the camera at 2.39:1; start from a known value.
  await setAspect('16:9');
  await page.locator('#panel-host button[aria-label="机位视角"]').click();
  await page.waitForTimeout(400);

  const read = () =>
    page.evaluate(() => {
      const box = document.querySelector('#panel-host .framebox');
      const host = document.querySelector('#panel-host .stagebox');
      if (!box || !host) return null;
      const b = box.getBoundingClientRect();
      const h = host.getBoundingClientRect();
      return {
        box: { w: Math.round(b.width), h: Math.round(b.height) },
        stage: { w: Math.round(h.width), h: Math.round(h.height) },
        ratio: Number((b.width / b.height).toFixed(3)),
        centeredX: Math.abs((b.left + b.right) / 2 - (h.left + h.right) / 2) <= 2,
        centeredY: Math.abs((b.top + b.bottom) / 2 - (h.top + h.bottom) / 2) <= 2,
      };
    });

  const wide = await read();
  check('guide is centred in the stage', wide && wide.centeredX && wide.centeredY, JSON.stringify(wide));
  /*
   * The stage is taller than 16:9, so a 16:9 shot is width-bound: it fills the width and is
   * letterboxed vertically. Asserting the opposite would encode the wrong geometry.
   */
  check(
    '16:9 guide fills the stage width and is letterboxed',
    wide && Math.abs(wide.box.w - wide.stage.w) <= 2 && wide.box.h < wide.stage.h - 4,
    JSON.stringify(wide),
  );

  await setAspect('9:16');
  await page.waitForTimeout(300);
  const tall = await read();
  check(
    '9:16 guide fills the stage height and is pillarboxed',
    tall && Math.abs(tall.box.h - tall.stage.h) <= 2 && tall.box.w < tall.stage.w - 4,
    JSON.stringify(tall),
  );
  check('9:16 guide keeps a tall ratio', Math.abs(tall.ratio - 0.5625) < 0.02, String(tall.ratio));

  await setAspect('16:9');
  await page.locator('#panel-host button[aria-label="自由视角"]').click();
  await page.waitForTimeout(300);
}

/* ---- new objects must not spawn inside each other ---- */
{
  await page.locator('#panel-host button[aria-label="自由视角"]').click();
  await page.waitForTimeout(250);
  await setAspect('16:9');
  // Select nothing so the spawn point comes from the view target.
  const spawn = async () => {
    const before = await page.evaluate(() => document.querySelectorAll('#panel-host .col-left .rowitem').length);
    await q('button:text-is("+ 方块")').click();
    await page.waitForTimeout(220);
    const after = await page.evaluate(() => document.querySelectorAll('#panel-host .col-left .rowitem').length);
    return after === before + 1;
  };

  const added = [];
  for (let i = 0; i < 3; i += 1) added.push(await spawn());
  check('each add really created an object', added.every(Boolean), JSON.stringify(added));
  // The autosave effect is debounced by 400ms; read only after it must have flushed.
  await page.waitForTimeout(700);

  const positions = await page.evaluate(() => {
    // The scene is mirrored into localStorage by the autosave effect.
    const raw = window.localStorage.getItem('dsh-3d-director/scene/v1');
    if (!raw) return null;
    const scene = JSON.parse(raw);
    return scene.objects.map((o) => ({ name: o.name, kind: o.kind, pos: o.pos }));
  });

  check('the scene is readable from autosave', Array.isArray(positions) && positions.length >= 5, JSON.stringify(positions && positions.length));

  if (Array.isArray(positions)) {
    const boxes = positions.filter((p) => p.kind === 'box');
    let overlapping = null;
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i].pos;
        const b = boxes[j].pos;
        const dx = Math.abs(a[0] - b[0]);
        const dz = Math.abs(a[2] - b[2]);
        // Unit boxes: closer than 1.0 on both axes means they intersect.
        if (dx < 1 && dz < 1) overlapping = `${boxes[i].name} & ${boxes[j].name} at ${a} / ${b}`;
      }
    }
    check('new boxes do not spawn inside each other', overlapping === null, overlapping || '');
  }
}

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} frame check(s) failed` : '\nall frame checks passed');

await browser.close();
process.exit(failures ? 1 : 0);
