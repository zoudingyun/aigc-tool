/**
 * Prepares the repository for building and for the Node-side tests.
 *
 * `src/anim.js` imports `three` at module scope, and Node resolves a bare specifier by walking
 * up from the importing file — so a checkout where dependencies live only in `tools/node_modules`
 * cannot import it. This links the runtime library next to `src/` so both the bundler and a plain
 * `node tools/anim.test.mjs` work from a fresh clone.
 *
 * Everything it creates is generated and gitignored.
 */
import { existsSync, mkdirSync, symlinkSync, cpSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const from = join(here, 'node_modules', 'three');
const to = join(root, 'node_modules', 'three');

export function prepare() {
  if (!existsSync(from)) {
    return { ok: false, reason: 'three is not installed; run `cd tools && pnpm install`' };
  }
  if (existsSync(to)) return { ok: true, created: false };

  mkdirSync(dirname(to), { recursive: true });
  try {
    // A directory symlink keeps the checkout small; fall back to a copy where that is denied.
    symlinkSync(from, to, 'junction');
  } catch {
    cpSync(from, to, { recursive: true });
  }
  return { ok: true, created: true };
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const result = prepare();
  console.log(result.ok ? (result.created ? 'prepared three' : 'three already available') : result.reason);
  process.exit(result.ok ? 0 : 1);
}
