/**
 * Animation math checks. Run with: node tools/anim.test.mjs
 */
import {
  cubicBezier,
  EASE_PRESETS,
  handlesFor,
  sampleTrack,
  sampleTracks,
  findSegment,
  buildPath,
  polylineLength,
  pointOnPath,
  timeAtArcFraction,
  nearestArcFraction,
  upsertKeyframe,
  removeKeyframe,
} from '../src/anim.js';

let failures = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures += 1;
};
const near = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps;

/* ---------------- easing curves ---------------- */
{
  const linear = cubicBezier(1 / 3, 1 / 3, 2 / 3, 2 / 3);
  check('linear bezier is the identity', near(linear(0.25), 0.25) && near(linear(0.5), 0.5) && near(linear(0.75), 0.75),
    [linear(0.25), linear(0.5), linear(0.75)].join(','));

  const easeIn = cubicBezier(0.42, 0, 1, 1);
  check('ease-in starts slow', easeIn(0.5) < 0.5, String(easeIn(0.5)));
  check('ease-in starts at zero', near(easeIn(0), 0), String(easeIn(0)));
  check('ease-in ends at one', near(easeIn(1), 1), String(easeIn(1)));
  check('ease-in is monotonic', (() => {
    let prev = -1;
    for (let i = 0; i <= 20; i += 1) {
      const v = easeIn(i / 20);
      if (v < prev - 1e-6) return false;
      prev = v;
    }
    return true;
  })());

  const easeOut = cubicBezier(0, 0, 0.58, 1);
  check('ease-out starts fast', easeOut(0.5) > 0.5, String(easeOut(0.5)));

  const easeInOut = cubicBezier(0.42, 0, 0.58, 1);
  check('ease-in-out is symmetric about the midpoint', near(easeInOut(0.5), 0.5), String(easeInOut(0.5)));

  // Every preset must be usable and stay inside [0,1].
  for (const [name, label, x1, y1, x2, y2] of EASE_PRESETS) {
    const fn = cubicBezier(x1, y1, x2, y2);
    let ok = true;
    for (let i = 0; i <= 10; i += 1) {
      const v = fn(i / 10);
      if (!Number.isFinite(v) || v < -1e-6 || v > 1 + 1e-6) ok = false;
    }
    check(`preset "${label}" stays within 0..1`, ok, name);
  }
}

/* ---------------- handles ---------------- */
{
  check('a preset keyframe yields its bezier handles', (() => {
    const h = handlesFor({ ease: 'easeInOut' });
    return h[0] === 0.42 && h[1] === 0 && h[2] === 0.58 && h[3] === 1;
  })());
  check('a custom keyframe yields its stored handles', (() => {
    const h = handlesFor({ ease: 'custom', out: [0.2, 0.9], in: [0.7, 0.1] });
    return h[0] === 0.2 && h[1] === 0.9 && h[2] === 0.7 && h[3] === 0.1;
  })());
  check('a bare keyframe falls back to linear', (() => {
    const h = handlesFor({});
    return h[0] === 1 / 3 && h[3] === 2 / 3;
  })());
}

/* ---------------- sampling ---------------- */
{
  const scalar = [
    { t: 0, v: 0, ease: 'linear' },
    { t: 2, v: 10, ease: 'linear' },
  ];
  check('scalar track interpolates linearly', near(sampleTrack(scalar, 1), 5), String(sampleTrack(scalar, 1)));
  check('sampling before the first key clamps', near(sampleTrack(scalar, -5), 0), String(sampleTrack(scalar, -5)));
  check('sampling after the last key clamps', near(sampleTrack(scalar, 99), 10), String(sampleTrack(scalar, 99)));

  const vector = [
    { t: 0, v: [0, 0, 0], ease: 'linear' },
    { t: 1, v: [2, 4, 6], ease: 'linear' },
  ];
  const mid = sampleTrack(vector, 0.5);
  check('vector tracks interpolate per component', mid[0] === 1 && mid[1] === 2 && mid[2] === 3, JSON.stringify(mid));

  const eased = [
    { t: 0, v: 0, ease: 'easeIn' },
    { t: 1, v: 100 },
  ];
  check('ease-in slows the start of a segment', sampleTrack(eased, 0.5) < 50, String(sampleTrack(eased, 0.5)));

  const twoSegments = [
    { t: 0, v: 0, ease: 'linear' },
    { t: 1, v: 10, ease: 'linear' },
    { t: 2, v: 0, ease: 'linear' },
  ];
  check('multi-segment track hits its middle key exactly', near(sampleTrack(twoSegments, 1), 10), String(sampleTrack(twoSegments, 1)));
  check('multi-segment track descends after the middle key', near(sampleTrack(twoSegments, 1.5), 5), String(sampleTrack(twoSegments, 1.5)));

  check('an empty track samples to undefined', sampleTrack([], 1) === undefined);
  check('a single-key track is constant', near(sampleTrack([{ t: 5, v: 7 }], 0), 7));

  const sampled = sampleTracks({ pos: vector, opacity: scalar }, 0.5);
  check('sampleTracks returns only animated properties', 'pos' in sampled && 'opacity' in sampled, JSON.stringify(Object.keys(sampled)));
  check('sampleTracks skips empty tracks', sampleTracks({ a: [] }, 1).a === undefined);
}

/* ---------------- segment lookup ---------------- */
{
  const track = [
    { t: 0, v: 0 },
    { t: 1, v: 1 },
    { t: 3, v: 2 },
  ];
  const s = findSegment(track, 2);
  check('findSegment picks the containing segment', s.i === 1 && near(s.x, 0.5), JSON.stringify({ i: s.i, x: s.x }));
  check('findSegment clamps before the start', findSegment(track, -1).x === 0);
  check('findSegment clamps after the end', findSegment(track, 9).x === 1);
}

/* ---------------- motion path ---------------- */
{
  const track = [
    { t: 0, v: [0, 0, 0], ease: 'linear' },
    { t: 1, v: [4, 0, 0], ease: 'linear' },
    { t: 2, v: [4, 0, 4], ease: 'linear' },
  ];
  const path = buildPath(track);
  check('path is built for a multi-key position track', !!path, 'null');
  check('path maps every keyframe to a fraction', path.fractions.length === 3, JSON.stringify(path.fractions));
  check('the first keyframe is at fraction zero', near(path.fractions[0], 0), String(path.fractions[0]));
  check('the last keyframe is at fraction one', near(path.fractions[2], 1), String(path.fractions[2]));
  check('fractions increase monotonically', path.fractions[0] < path.fractions[1] && path.fractions[1] < path.fractions[2],
    JSON.stringify(path.fractions));

  /*
   * A catmull-rom spline through three points bows OUTSIDE the polyline at the corner, so it
   * is longer than the straight run, not shorter. Assert the geometry that actually matters:
   * the path deviates from the sharp corner, and the arc-length parameterisation is sane.
   */
  const straight = polylineLength(track.map((k) => k.v));
  check('smooth path length is within a small margin of the polyline', path.total > straight * 0.9 && path.total < straight * 1.25,
    `${path.total.toFixed(3)} vs ${straight}`);

  /*
   * Catmull-rom passes exactly through its control points, so the corner IS touched; what a
   * smooth path buys is a curving approach, not corner-cutting. Assert that instead.
   */
  const corner = pointOnPath(path, track, 1);
  check('the path passes through the corner keyframe', near(corner.x, 4) && near(corner.z, 0), JSON.stringify(corner));

  const beforeCorner = pointOnPath(path, track, 0.8);
  check(
    'the approach to the corner bows away from the straight run',
    Math.abs(beforeCorner.z) > 0.01,
    JSON.stringify(beforeCorner),
  );

  const startPoint = pointOnPath(path, track, 0);
  check('point at t=0 sits on the first keyframe', near(startPoint.x, 0) && near(startPoint.z, 0), JSON.stringify(startPoint));
  const endPoint = pointOnPath(path, track, 2);
  check('point at the last key sits on the last keyframe', near(endPoint.x, 4) && near(endPoint.z, 4), JSON.stringify(endPoint));

  const mid = pointOnPath(path, track, 0.5);
  check('the midpoint lies between the keyframes on both axes', mid.x > 0 && mid.x <= 4.3 && Math.abs(mid.z) < 1,
    JSON.stringify(mid));
}

/* ---------------- arc fraction <-> time ---------------- */
{
  const track = [
    { t: 0, v: [0, 0, 0], ease: 'linear' },
    { t: 2, v: [10, 0, 0], ease: 'linear' },
  ];
  const path = buildPath(track);
  check('half the arc length is half the time on a straight run', near(timeAtArcFraction(path, track, 0.5), 1, 0.02),
    String(timeAtArcFraction(path, track, 0.5)));
  check('fraction 0 maps to the first time', timeAtArcFraction(path, track, 0) === 0);
  check('fraction 1 maps to the last time', timeAtArcFraction(path, track, 1) === 2);

  const point = pointOnPath(path, track, 1);
  const fraction = nearestArcFraction(path, point);
  check('the midpoint projects back to fraction 0.5', near(fraction, 0.5, 0.02), String(fraction));
  const roundTrip = pointOnPath(path, track, timeAtArcFraction(path, track, fraction));
  check('time -> point -> time round-trips', near(roundTrip.x, point.x, 0.05) && near(roundTrip.z, point.z, 0.05),
    `${JSON.stringify(roundTrip)} vs ${JSON.stringify(point)}`);
}

/* ---------------- eased timing interacts with arc length ---------------- */
{
  // With ease-in the object must cover LESS than half the path at half the time.
  const track = [
    { t: 0, v: [0, 0, 0], ease: 'easeIn' },
    { t: 1, v: [10, 0, 0] },
  ];
  const path = buildPath(track);
  const p = pointOnPath(path, track, 0.5);
  check('ease-in covers less than half the path at mid time', p.x < 5, String(p.x));

  const back = timeAtArcFraction(path, track, 0.5);
  check('half the path is reached later than mid time under ease-in', back > 0.5, String(back));
}

/* ---------------- keyframe editing ---------------- */
{
  const track = [{ t: 0, v: [0, 0, 0] }, { t: 2, v: [2, 0, 0] }];
  const added = upsertKeyframe(track, 1, [1, 0, 0], 'easeInOut');
  check('inserting keeps the track sorted', added.map((k) => k.t).join(',') === '0,1,2', added.map((k) => k.t).join(','));
  check('the inserted key carries its value', JSON.stringify(added[1].v) === '[1,0,0]', JSON.stringify(added[1].v));
  check('the inserted key carries its easing', added[1].ease === 'easeInOut', added[1].ease);

  const replaced = upsertKeyframe(added, 1, [9, 9, 9], 'linear');
  check('re-inserting at the same time replaces instead of duplicating', replaced.length === 3, String(replaced.length));
  check('the replacement updates the value', JSON.stringify(replaced[1].v) === '[9,9,9]', JSON.stringify(replaced[1].v));
  // Replacing at an existing time keeps that key's own easing; only the value changes.
  check('the replacement keeps the key\'s existing easing', replaced[1].ease === 'easeInOut', replaced[1].ease);

  const removed = removeKeyframe(added, 1);
  check('removing drops exactly one key', removed.length === 2, String(removed.length));
  check('removing a missing time is a no-op', removeKeyframe(added, 5).length === 3);
}

for (const r of results) {
  if (!r.ok) console.log(`  FAIL  ${r.name}${r.detail === undefined ? '' : ` -> ${r.detail}`}`);
}
console.log(failures ? `\n${failures} of ${results.length} animation check(s) failed` : `\nall ${results.length} animation checks passed`);
process.exit(failures ? 1 : 0);
