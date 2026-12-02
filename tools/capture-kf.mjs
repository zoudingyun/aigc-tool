import { join } from 'node:path';
const bundleDir = process.cwd();
const { chromium } = await import('playwright-core');
const b = await chromium.launch({ channel: 'msedge', headless: true });
for (const scheme of ['dark','light']) {
  const p = await b.newPage({ viewport: { width: 1500, height: 950 }, colorScheme: scheme });
  await p.route('http://director.test/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><body></body>' }));
  await p.goto('http://director.test/');
  await p.addStyleTag({ content: 'body{margin:0}' });
  await p.evaluate(() => {
    const scene = { version:2, units:'m', duration:10, fps:30,
      tracks: { 'object/box-seed/pos': [{t:0,v:[0,0,0],ease:'easeInOut'},{t:4,v:[2.5,0,1],ease:'easeInOut'}] },
      light:{azimuth:42,elevation:38,intensity:2.4},
      objects:[{id:'box-seed',kind:'box',name:'方块 1',pos:[0,0,0],rot:[0,0,0],size:[0.8,0.8,0.8],tone:0}],
      cameras:[{id:'cam-seed',name:'机位 A',pos:[4,3,8],target:[0,1,0],fov:40,aspect:1.7778,near:0.1,far:200}],
      activeCamera:'cam-seed' };
    window.localStorage.setItem('dsh-3d-director/scene/v1', JSON.stringify(scene));
    window.fetch = async () => new Response('{}',{status:500});
  });
  await p.addScriptTag({ content: `(() => {
    const reg=new Map(); const slots=[]; const locales=new Map();
    window.__ModuleLoader__={ load(d){ reg.set(d.id,d); } };
    window.__harness={ reg:[], boot(){ const def=[...reg.values()][0]; const React=window.React;
      const api=def.factory((n)=>{ if(n==='react') return React; throw new Error(n); });
      const ctx={ effect(fn){ return fn(); },
        locale:{ register(n,l,d){locales.set(n+':'+l,d); return ()=>{};}, bind(n){return (k)=>{const d=locales.get(n+':zh')||{}; return d[k]!==undefined?d[k]:k;};}, subscribe(){return ()=>{};} },
        slots:{ inject(k,cb){slots.push({k,install:cb}); return ()=>{};}, register(o,c){window.__harness.reg.push({options:o,component:c}); return ()=>{};} },
        get(){return undefined;}, on(){return ()=>{};} };
      api.apply(ctx); for(const s of slots) s.install(); return true; } };
  })();` });
  await p.addScriptTag({ path: join(bundleDir,'tools/node_modules/react/umd/react.development.js') });
  await p.addScriptTag({ path: join(bundleDir,'tools/node_modules/react-dom/umd/react-dom.development.js') });
  await p.evaluate(() => { window.__harness.React = window.React; });
  await p.addScriptTag({ path: join(bundleDir,'dist/client.js') });
  await p.evaluate(() => {
    window.__harness.boot();
    const e = window.__harness.reg.find(r => r.options.key === 'dsh-3d-director');
    const h = document.createElement('div'); h.id='panel-host';
    h.style.cssText='position:fixed;inset:0;width:1500px;height:950px;';
    document.body.appendChild(h);
    window.ReactDOM.createRoot(h).render(window.React.createElement(e.component, {}));
  });
  await p.waitForTimeout(1500);
  await p.locator('#panel-host .col-left .rowitem').first().click();
  await p.waitForTimeout(600);
  await p.screenshot({ path: `tools/.capture/kf-${scheme}.png` });
  await p.close();
}
await b.close();
console.log('captured keyframe UI');
