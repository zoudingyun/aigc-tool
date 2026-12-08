/**
 * Runs every automated check this bundle owns, in the order a regression would show up.
 *
 *   node tools/test-all.mjs
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { prepare } from './prepare.mjs';

const here = import.meta.dirname;

// `src/anim.js` imports `three`; make it resolvable from a checkout where dependencies live
// in tools/node_modules before the Node-side suites start.
const ready = prepare();
if (!ready.ok) {
  console.log(`\ncannot run the suites: ${ready.reason}\n`);
  process.exit(1);
}

const suites = [
  ['animation math', 'anim.test.mjs'],
  ['host save route', 'host.test.mjs'],
  ['zip writer', 'zip.test.mjs'],
  ['panel boots and renders', 'ui.test.mjs'],
  ['panel behaviours', 'ui2.test.mjs'],
  ['timeline', 'timeline.test.mjs'],
  ['playhead and scrubbing', 'scrub.test.mjs'],
  ['timecode and transport line', 'timecode.test.mjs'],
  ['editing animated properties', 'animated-edit.test.mjs'],
  ['keyframe recording', 'keyframing.test.mjs'],
  ['video sequence render', 'video.test.mjs'],
  ['frame-exact PNG sequence', 'sequence.test.mjs'],
  ['video through the host route', 'video-host.test.mjs'],
  ['frame-exact encoder in Electron', 'encode-electron.test.mjs'],
  ['server-side video assembly', 'assemble.test.mjs'],
  ['export quality', 'export-quality.test.mjs'],
  ['motion path editing', 'path.test.mjs'],
  ['trajectory and storyboard', 'ui3.test.mjs'],
  ['toolbar layout', 'layout.test.mjs'],
  ['inspector overflow', 'overflow.test.mjs'],
  ['region resizing', 'splitter.test.mjs'],
  ['detached window', 'popout.test.mjs'],
  ['detached window page', 'popout-page.test.mjs'],
  ['detached lock mask', 'lockmask.test.mjs'],
  ['restore keeps the same view', 'restore-identity.test.mjs'],
  ['framing box and spawn placement', 'frame.test.mjs'],
  ['camera view stays clean', 'clean-frame.test.mjs'],
  ['gizmo and camera helpers', 'gizmo.test.mjs'],
  ['transform persistence', 'transform.test.mjs'],
  ['render a real export, then check the palette', ['capture.mjs', 'palette.test.mjs']],
];

const run = (file) =>
  spawnSync(process.execPath, [join(here, file)], { stdio: 'inherit', cwd: join(here, '..') });

let failed = 0;
for (const [label, entry] of suites) {
  process.stdout.write(`\n== ${label} ==\n`);
  const files = Array.isArray(entry) ? entry : [entry];
  let ok = true;
  for (const file of files) {
    if (run(file).status !== 0) {
      ok = false;
      process.stdout.write(`   suite failed: ${file}\n`);
    }
  }
  if (!ok) failed += 1;
}

process.stdout.write(failed ? `\n${failed} suite(s) failed\n` : '\nall suites passed\n');
process.exit(failed ? 1 : 0);
