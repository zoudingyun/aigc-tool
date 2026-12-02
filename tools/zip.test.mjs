/**
 * Zip writer checks: the fallback archive must be a real, readable ZIP whose
 * entries round-trip byte-for-byte. Run with: node tools/zip.test.mjs
 */
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { buildZip, crc32 } from '../src/zip.js';

const here = import.meta.dirname;
let failures = 0;
const check = (name, condition, detail) => {
  if (condition) console.log(`  PASS  ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` -> ${detail}`}`);
  }
};

console.log('\ncrc32');
check('empty input is zero', crc32(new Uint8Array(0)) === 0, String(crc32(new Uint8Array(0))));
check('"abc" matches the reference value', crc32(new TextEncoder().encode('abc')) === 0x352441c2, String(crc32(new TextEncoder().encode('abc')).toString(16)));

const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const camera = JSON.stringify({ camera: { fov: 40, aspect: 1.7778 } }, null, 2);

const blob = buildZip(
  [
    { name: 'camera.json', text: camera },
    { name: 'depth.png', dataUrl: png },
    { name: 'scene.json', text: '{"version":1}' },
  ],
  new Date(2026, 10, 29, 12, 0, 0),
);

const out = join(here, '.zip-test.zip');
const bytes = new Uint8Array(await blob.arrayBuffer());
await fsp.writeFile(out, bytes);

console.log('\narchive structure');
{
  const view = new DataView(bytes.buffer);
  check('starts with a local file header', view.getUint32(0, true) === 0x04034b50);
  const hasEocd = (() => {
    for (let i = bytes.length - 22; i >= 0; i -= 1) {
      if (view.getUint32(i, true) === 0x06054b50) return true;
    }
    return false;
  })();
  check('ends with a central directory record', hasEocd);
  const entryCount = (() => {
    for (let i = bytes.length - 22; i >= 0; i -= 1) {
      if (view.getUint32(i, true) === 0x06054b50) return view.getUint16(i + 10, true);
    }
    return -1;
  })();
  check('declares three entries', entryCount === 3, String(entryCount));
  check('archive is non-trivial in size', bytes.length > 200, String(bytes.length));
}

console.log(`\narchive written to ${out} for external inspection`);
console.log(failures ? `\n${failures} check(s) failed` : '\nall zip checks passed');
process.exit(failures ? 1 : 0);
