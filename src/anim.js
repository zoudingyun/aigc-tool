/**
 * Animation math shared by the timeline UI, the renderer and the node tests.
 *
 * Model
 * -----
 * A track is an array of keyframes sorted by time:
 *     { t: number, v: number[] | number, ease?: string, out?: [x, y], in?: [x, y] }
 *
 * `ease` names the timing function for the segment that STARTS at that keyframe. A custom
 * curve stores its two cubic-bezier handles in `out` (P1) and `in` (P2).
 *
 * Position tracks additionally drive a smooth motion path. Keyframe i sits at curve
 * parameter i/(n-1); its arc-length fraction is precomputed so that timing and geometry can
 * be converted in both directions — which is what lets a point picked on the curve be turned
 * back into the instant the object arrives there.
 */
import * as THREE from 'three';

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Named timing functions as cubic-bezier handles, in CSS order. */
export const EASE_PRESETS = [
  ['linear', '线性', 1 / 3, 1 / 3, 2 / 3, 2 / 3],
  ['easeIn', '缓入', 0.42, 0, 1, 1],
  ['easeOut', '缓出', 0, 0, 0.58, 1],
  ['easeInOut', '缓入缓出', 0.42, 0, 0.58, 1],
];

const LINEAR_HANDLES = [1 / 3, 1 / 3, 2 / 3, 2 / 3];

/** The bezier handles a segment uses, given the keyframe that starts it. */
export function handlesFor(kf) {
  if (!kf) return LINEAR_HANDLES;
  if (kf.ease === 'custom' && Array.isArray(kf.out) && Array.isArray(kf.in)) {
    return [kf.out[0], kf.out[1], kf.in[0], kf.in[1]];
  }
  const preset = EASE_PRESETS.find(([name]) => name === kf.ease);
  if (!preset) return LINEAR_HANDLES;
  return [preset[2], preset[3], preset[4], preset[5]];
}

/**
 * CSS-style cubic-bezier timing function: x is the elapsed fraction of the segment, y the
 * fraction of the value change. Solved with Newton-Raphson, bisecting when it fails.
 */
export function cubicBezier(x1, y1, x2, y2) {
  const a = (p, q) => 1 - 3 * q + 3 * p;
  const b = (p, q) => 3 * q - 6 * p;
  const c = (p) => 3 * p;
  const at = (t, p, q) => ((a(p, q) * t + b(p, q)) * t + c(p)) * t;
  const slope = (t, p, q) => 3 * a(p, q) * t * t + 2 * b(p, q) * t + c(p);
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 8; i += 1) {
      const err = at(t, x1, x2) - x;
      if (Math.abs(err) < 1e-7) return at(t, y1, y2);
      const s = slope(t, x1, x2);
      if (Math.abs(s) < 1e-6) break;
      t -= err / s;
    }
    let lo = 0;
    let hi = 1;
    t = x;
    for (let i = 0; i < 40; i += 1) {
      const v = at(t, x1, x2);
      if (v < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return at(t, y1, y2);
  };
}

/** Invert a monotonic x -> y timing function. Used when a curve point must become a time. */
export function invertEase(fn, y) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 40; i += 1) {
    const mid = (lo + hi) / 2;
    if (fn(mid) < y) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** The timing function of the segment between two adjacent keyframes. */
export function segmentEase(a, b) {
  if (!a || !b) return (x) => x;
  const [x1, y1, x2, y2] = handlesFor(a);
  const linear = x1 === x2 && y1 === y2;
  if (linear) return (x) => x;
  return cubicBezier(x1, y1, x2, y2);
}

function lerpValue(a, b, t) {
  if (Array.isArray(a)) return a.map((v, i) => v + ((b[i] ?? v) - v) * t);
  return a + (b - a) * t;
}

/** Locate the segment containing `time`, with its local 0..1 progress. */
export function findSegment(track, time) {
  if (!track || track.length < 2) return null;
  if (time <= track[0].t) return { i: 0, x: 0, a: track[0], b: track[1] };
  const last = track.length - 1;
  if (time >= track[last].t) return { i: last - 1, x: 1, a: track[last - 1], b: track[last] };
  for (let i = 0; i < last; i += 1) {
    const a = track[i];
    const b = track[i + 1];
    if (time >= a.t && time <= b.t) {
      const span = b.t - a.t;
      return { i, x: span > 0 ? (time - a.t) / span : 0, a, b };
    }
  }
  return { i: last - 1, x: 1, a: track[last - 1], b: track[last] };
}

/** Sample one track at a time, clamped outside its keyframe range. */
export function sampleTrack(track, time) {
  if (!Array.isArray(track) || track.length === 0) return undefined;
  if (track.length === 1) return track[0].v;
  const seg = findSegment(track, time);
  if (!seg) return track[0].v;
  const { x, a, b } = seg;
  if (x <= 0) return a.v;
  if (x >= 1) return b.v;
  return lerpValue(a.v, b.v, segmentEase(a, b)(x));
}

/** Sample every track of an object at a time, returning only the properties it animates. */
export function sampleTracks(tracks, time) {
  const out = {};
  if (!tracks) return out;
  for (const [prop, track] of Object.entries(tracks)) {
    if (!Array.isArray(track) || !track.length) continue;
    out[prop] = sampleTrack(track, time);
  }
  return out;
}

/**
 * Build the smooth motion path through a position track.
 *
 * Fractions map each keyframe to its arc-length position, computed on a sampling grid that
 * lands exactly on the keyframe parameters, so the mapping is exact rather than approximate.
 */
export function buildPath(track, samplesPerSegment = 24) {
  if (!Array.isArray(track) || track.length < 2) return null;
  const points = track.map((k) => new THREE.Vector3(k.v[0], k.v[1], k.v[2]));
  const curve = new THREE.CatmullRomCurve3(points, false, 'centripetal', 0.5);
  const k = Math.max(4, samplesPerSegment);
  const divisions = (points.length - 1) * k;
  const lengths = curve.getLengths(divisions);
  const total = lengths[divisions] || 1;
  const fractions = points.map((_, i) => lengths[i * k] / total);
  return { curve, total, fractions, points };
}

/** Worst-case straight-line length through the keyframes, for comparison in tests. */
export function polylineLength(points) {
  let sum = 0;
  for (let i = 1; i < points.length; i += 1) {
    sum += Math.hypot(
      points[i][0] - points[i - 1][0],
      points[i][1] - points[i - 1][1],
      points[i][2] - points[i - 1][2],
    );
  }
  return sum;
}

/** Position along the smooth path at a time, honouring each segment's easing. */
export function pointOnPath(path, track, time) {
  const seg = findSegment(track, time);
  if (!seg) return null;
  const y = segmentEase(seg.a, seg.b)(seg.x);
  const f0 = path.fractions[seg.i];
  const f1 = path.fractions[seg.i + 1];
  const f = clamp01(f0 + (f1 - f0) * y);
  return path.curve.getPointAt(f);
}

/**
 * The time at which the animation reaches a given arc-length fraction.
 * This is the inverse of pointOnPath and is what turns a point picked on the curve into a
 * keyframe time.
 */
export function timeAtArcFraction(path, track, fraction) {
  const f = clamp01(fraction);
  if (f <= path.fractions[0]) return track[0].t;
  const last = track.length - 1;
  if (f >= path.fractions[last]) return track[last].t;
  for (let i = 0; i < last; i += 1) {
    const f0 = path.fractions[i];
    const f1 = path.fractions[i + 1];
    if (f >= f0 && f <= f1) {
      const y = f1 > f0 ? (f - f0) / (f1 - f0) : 0;
      const x = invertEase(segmentEase(track[i], track[i + 1]), y);
      return track[i].t + x * (track[i + 1].t - track[i].t);
    }
  }
  return track[last].t;
}

/** Closest arc-length fraction on the path to a world point, by dense sampling. */
export function nearestArcFraction(path, point, samples = 400) {
  let best = 0;
  let bestDistance = Infinity;
  const probe = new THREE.Vector3();
  for (let i = 0; i <= samples; i += 1) {
    path.curve.getPointAt(i / samples, probe);
    const d = probe.distanceToSquared(point);
    if (d < bestDistance) {
      bestDistance = d;
      best = i / samples;
    }
  }
  return best;
}

/** Insert or replace the keyframe at a time, keeping the track sorted. */
export function upsertKeyframe(track, time, value, ease) {
  const list = Array.isArray(track) ? track.slice() : [];
  const t = Math.max(0, time);
  const existing = list.findIndex((k) => Math.abs(k.t - t) < 1e-4);
  if (existing >= 0) {
    list[existing] = { ...list[existing], v: value };
    return list;
  }
  list.push({ t, v: value, ease: ease || 'linear' });
  list.sort((a, b) => a.t - b.t);
  return list;
}

/** Remove the keyframe at a time; returns the new track. */
export function removeKeyframe(track, time) {
  return (track || []).filter((k) => Math.abs(k.t - time) >= 1e-4);
}
