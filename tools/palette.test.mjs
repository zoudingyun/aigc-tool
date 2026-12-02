/**
 * Verifies the segmentation pass against its palette: the colour in seg.png at an
 * object's silhouette must equal the rgb recorded in seg-palette.json.
 *
 *   node tools/palette.test.mjs
 */
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '.capture');
let failures = 0;
const check = (name, ok, detail) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : ` -> ${detail}`}`);
  if (!ok) failures += 1;
};

const palette = JSON.parse(await fsp.readFile(join(dir, 'seg-palette.json'), 'utf8'));
const segBytes = await fsp.readFile(join(dir, 'seg.png'));
const segDataUrl = `data:image/png;base64,${segBytes.toString('base64')}`;

const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage();
await page.goto('about:blank');

const samples = await page.evaluate(async (dataUrl) => {
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const counts = new Map();
  for (let i = 0; i < data.length; i += 4) {
    const key = `${data[i]},${data[i + 1]},${data[i + 2]}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return { width: canvas.width, height: canvas.height, colors: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6) };
}, segDataUrl);

await browser.close();

console.log('  dominant colours:', JSON.stringify(samples.colors.slice(0, 4)));

const observed = samples.colors.map(([key, count]) => ({ rgb: key.split(',').map(Number), count }));

for (const entry of palette) {
  // Antialiased edges shift colour slightly; allow a small per-channel tolerance.
  const match = observed.find((o) => o.rgb.every((v, i) => Math.abs(v - entry.rgb[i]) <= 8));
  check(
    `seg colour for "${entry.name}" matches its palette entry`,
    !!match,
    `wanted ${entry.rgb.join(',')} got ${observed.map((o) => o.rgb.join(',')).join(' | ')}`,
  );
}

const background = observed.find((o) => o.rgb.every((v) => v === 0));
check('background is pure black', !!background, JSON.stringify(observed.map((o) => o.rgb)));

console.log(failures ? `\n${failures} palette check(s) failed` : '\nall palette checks passed');
process.exit(failures ? 1 : 0);
