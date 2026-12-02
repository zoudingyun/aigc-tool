import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { copyFileSync, existsSync } from 'node:fs';
import { prepare } from './prepare.mjs';

// Resolve everything relative to this file so the repository works from any checkout path.
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const outfile = join(root, 'dist', 'client.js');

const ready = prepare();
if (!ready.ok) {
  console.error(`cannot build: ${ready.reason}`);
  process.exit(1);
}

await build({
  entryPoints: [join(root, 'src', 'client.src.js')],
  outfile,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  // `react` is supplied by the host browser module table at runtime.
  external: ['react'],
  nodePaths: [join(here, 'node_modules')],
  logLevel: 'info',
});

/*
 * The detached window is a separate page: it cannot import the package entry and it does not
 * get the host's module table, so it needs its own copy of the panel bundle and of React.
 * Copying them here keeps every surface in lockstep — a stale popout bundle used to make the
 * window behave differently from the panel.
 */
const popout = join(root, 'popout');
copyFileSync(outfile, join(popout, 'client.js'));

const vendor = [
  [join(here, 'node_modules', 'react', 'umd', 'react.production.min.js'), join(popout, 'react.js')],
  [join(here, 'node_modules', 'react-dom', 'umd', 'react-dom.production.min.js'), join(popout, 'react-dom.js')],
];
for (const [from, to] of vendor) {
  if (existsSync(from)) copyFileSync(from, to);
  else console.warn(`missing ${from} — run pnpm install in tools/ to enable the detached window`);
}

console.log('BUILD_OK');
