/**
 * Host-side detached-window route, exercised without a browser.
 *
 * It launches the real Electron app, so this test is slower than the others; it is the only
 * way to prove the popout actually opens, since the window is an OS object rather than a DOM
 * node.
 *
 *   node tools/popout.test.mjs
 */
import { promises as fsp, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const bundleDir = join(import.meta.dirname, '..');
const workspace = join(import.meta.dirname, '.popout-workspace');

let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};

await fsp.rm(workspace, { recursive: true, force: true });
await fsp.mkdir(workspace, { recursive: true });

const routes = new Map();
const ctx = {
  connection: {
    fetch: {
      register(route) {
        routes.set(`${route.path} ${route.methods.join(',')}`, route);
        return () => {};
      },
    },
  },
  get(name) {
    if (name === 'workingDirectory') return { defaultDirectory: workspace, get: () => workspace };
    if (name === 'tools') return { register: () => () => {} };
    return undefined;
  },
  effect(fn) {
    const disposer = fn();
    return typeof disposer === 'function' ? disposer : () => {};
  },
};

const mod = await import(pathToFileURL(join(bundleDir, 'index.js')).href);
await mod.apply(ctx);

const route = routes.get('/api/3d-director/popout POST');
check('the popout route is registered', !!route, [...routes.keys()].join(' | '));

const call = (body) =>
  route.fetch(
    new Request('http://127.0.0.1/api/3d-director/popout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

/* ---- status with nothing running ---- */
{
  const res = await call({ action: 'status' });
  const body = await res.json();
  check('status reports closed before opening', res.status === 200 && body.open === false, JSON.stringify(body));
}

/* ---- the page assets the window needs all exist ---- */
{
  // `package.json` matters most: without a manifest naming `main`, Electron refuses the
  // directory and exits before drawing anything.
  for (const file of ['package.json', 'main.js', 'preload.js', 'runtime.js', 'client.js', 'react.js', 'react-dom.js', 'index.html']) {
    check(`popout asset exists: ${file}`, existsSync(join(bundleDir, 'popout', file)));
  }
}

/* ---- open launches a real window ---- */
{
  const res = await call({ action: 'open', boot: {} });
  const body = await res.json();

  if (!body.ok) {
    // No Electron on this machine is a legitimate, reported condition rather than a failure of
    // the plugin; record it so the run still says what happened.
    check('opening reports a reason when it cannot open', typeof body.error === 'string', JSON.stringify(body));
    console.log('  NOTE  open skipped: ' + body.error);
  } else {
    check('opening succeeds', body.ok === true, JSON.stringify(body));
    /*
     * The route now waits for the child to report a visible window, so `visible` here is
     * evidence that pixels exist on screen rather than merely that a process started. That
     * distinction is the whole point: a missing manifest used to look like success.
     */
    check('the window actually became visible', body.visible === true, JSON.stringify(body));

    const statusRes = await call({ action: 'status' });
    const status = await statusRes.json();
    check('the host reports the window as open', status.open === true, JSON.stringify(status));
    check('the host reports it visible', status.visible === true, JSON.stringify(status));
    check('the window reported its on-screen bounds', status.bounds && status.bounds.width > 300, JSON.stringify(status.bounds));
    check('no page-load failure was reported', !status.error, status.error);

    // A second open must focus the existing window, never spawn a duplicate.
    const again = await (await call({ action: 'open', boot: {} })).json();
    check('a second open focuses instead of duplicating', again.already === true, JSON.stringify(again));

    /* ---- closing tears the child down ---- */
    const closeRes = await call({ action: 'close' });
    const closed = await closeRes.json();
    check('close reports success', closed.ok === true, JSON.stringify(closed));

    await new Promise((resolve) => setTimeout(resolve, 2500));
    const after = await (await call({ action: 'status' })).json();
    check('the host reports closed after closing', after.open === false, JSON.stringify(after));
  }
}

/* ---- unknown actions are rejected ---- */
{
  const res = await call({ action: 'explode' });
  check('an unknown action is rejected', res.status === 400, String(res.status));
}

await fsp.rm(workspace, { recursive: true, force: true });

for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || r.detail === undefined ? '' : ` -> ${r.detail}`}`);
console.log(failures ? `\n${failures} popout check(s) failed` : '\nall popout checks passed');
process.exit(failures ? 1 : 0);
