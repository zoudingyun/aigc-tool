import { join } from 'node:path';
const bundleDir = process.cwd();
const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true });

for (const scheme of ['dark', 'light']) {
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 }, colorScheme: scheme });
  await page.route('http://director.test/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }));
  await page.goto('http://director.test/');
  await page.addStyleTag({ content: 'body{margin:0}' });
  await page.evaluate(() => {
    window.fetch = async () => new Response('{}', { status: 500 });
    const scene = {
      version: 2, units: 'm', duration: 5, fps: 30,
      tracks: {
        'object/box-seed/pos': [
          { t: 0, v: [-3.2, 0, 1.2], ease: 'easeInOut' },
          { t: 1.6, v: [-0.6, 1.1, -2.2], ease: 'easeOut' },
          { t: 3.1, v: [2.4, 0.4, 1.6], ease: 'easeIn' },
          { t: 5, v: [3.6, 0, -1.4] },
        ],
        'object/man-seed/rot': [
          { t: 0, v: [0, -90, 0], ease: 'linear' },
          { t: 5, v: [0, 90, 0] },
        ],
      },
      light: { azimuth: 42, elevation: 38, intensity: 2.4 },
      objects: [
        { id: 'box-seed', kind: 'box', name: '方块 1', pos: [0, 0, 0], rot: [0, 0, 0], size: [0.8, 0.8, 0.8], tone: 0 },
        { id: 'man-seed', kind: 'mannequin', name: '人形 1', pos: [2.4, 0, 0.6], rot: [0, -25, 0], scale: 1, tone: 1, pose: 'walk' },
      ],
      cameras: [{ id: 'cam-seed', name: '机位 A', pos: [5.4, 2.4, 6.2], target: [0.6, 1, 0], fov: 40, aspect: 1.7778, near: 0.1, far: 200 }],
      activeCamera: 'cam-seed',
    };
    window.localStorage.setItem('dsh-3d-director/scene/v1', JSON.stringify(scene));
  });
  await page.addScriptTag({ content: `(() => {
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
  })();` });
  await page.addScriptTag({ path: join(bundleDir, 'tools/node_modules/react/umd/react.development.js') });
  await page.addScriptTag({ path: join(bundleDir, 'tools/node_modules/react-dom/umd/react-dom.development.js') });
  await page.evaluate(() => { window.__harness.React = window.React; });
  await page.addScriptTag({ path: join(bundleDir, 'dist/client.js') });
  await page.evaluate(() => {
    window.__harness.boot();
    const entry = window.__harness.registered.find(r => r.options.key === 'dsh-3d-director');
    const host = document.createElement('div'); host.id = 'panel-host';
    host.style.cssText = 'position:fixed;inset:0;width:1500px;height:950px;';
    document.body.appendChild(host);
    window.ReactDOM.createRoot(host).render(window.React.createElement(entry.component, {}));
  });
  await page.waitForTimeout(1600);
  await page.locator('#panel-host .rowitem').first().click();
  await page.waitForTimeout(500);
  await page.mouse.move(40, 930);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(bundleDir, 'tools/.capture', `ui-${scheme}.png`) });
  await page.close();
}
await browser.close();
console.log('captured dark and light');
