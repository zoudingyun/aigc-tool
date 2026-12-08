import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { buildZip } from './zip.js';
import { sampleTrack, buildPath, pointOnPath, nearestArcFraction, timeAtArcFraction, upsertKeyframe } from './anim.js';
import { Timeline, trackKey } from './timeline.js';
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { encodable, pickEncoder, encodeMp4 } from './encode.js';

const ID = '@local/dsh-3d-director';
const SAVE_ROUTE = '/api/3d-director/save';
const POPOUT_ROUTE = '/api/3d-director/popout';
const CAPABILITIES_ROUTE = '/api/3d-director/capabilities';
const ASSEMBLE_ROUTE = '/api/3d-director/assemble';

/* `react` comes from the DSH browser module table and is assigned inside the factory. */
let React;
const h = (...args) => React.createElement(...args);

const uid = (prefix) => `${prefix}-${Math.random().toString(36).slice(2, 7)}`;
const round = (value) => Math.round(value * 1000) / 1000;
/* Diffusion backends reject dimensions that are not multiples of 8. */
const round8 = (value) => Math.max(8, Math.round(value / 8) * 8);
const DEG = 180 / Math.PI;
const RAD = Math.PI / 180;

/*
 * Greybox palette. Warm-neutral rather than cool blue, because the scene is meant to read as
 * clay under studio light rather than as a technical diagram.
 */
const TONES = [0xd6cfc6, 0xbfc6cc, 0xd8c9b8, 0xc2ccc0];
const POSES = [
  ['stand', '站立'],
  ['walk', '行走'],
  ['sit', '坐'],
  ['point', '指向'],
  ['look', '注视'],
];

const POSE_LIB = {
  stand: { arms: [0.06, 0.06], legs: [0, 0], drop: 0 },
  walk: { arms: [0.6, -0.6], legs: [0.42, -0.42], drop: 0.02 },
  sit: { arms: [0.35, 0.35], legs: [-1.35, -1.35], drop: 0.62 },
  point: { arms: [1.15, 0.06], legs: [0, 0], drop: 0 },
  look: { arms: [0.06, 0.06], legs: [0, 0], drop: 0 },
};

/* Transform handles offered in the top bar. */
const GIZMO_MODES = [
  ['translate', '移动'],
  ['rotate', '旋转'],
  ['scale', '缩放'],
];

const ASPECTS = [  ['16:9', 1.7778],
  ['9:16', 0.5625],
  ['4:3', 1.3333],
  ['3:2', 1.5],
  ['1:1', 1],
  ['2.39:1', 2.39],
];

/*
 * The scene is the product's real artifact: the agent reads and writes it too, so it
 * survives a panel remount through localStorage rather than living only in memory.
 */
const STORE_KEY = 'dsh-3d-director/scene/v1';

function seedScene() {
  const s = defaultScene();
  s.activeCamera = s.cameras[0].id;
  return s;
}

function loadScene() {
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.objects) || !Array.isArray(parsed.cameras)) return null;
    if (!parsed.cameras.length) return null;
    if (!parsed.cameras.some((c) => c.id === parsed.activeCamera)) parsed.activeCamera = parsed.cameras[0].id;
    return parsed;
  } catch {
    return null;
  }
}

function persistScene(scene) {
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(scene));
    return true;
  } catch {
    return false;
  }
}

function defaultScene() {
  return {
    version: 2,
    units: 'm',
    // Animation lives beside the static values; the static value is the pose at t = 0 when a
    // property has a track, so the inspector and the timeline never disagree.
    duration: 5,
    fps: 30,
    tracks: {},
    light: { azimuth: 42, elevation: 38, intensity: 2.4 },
    objects: [
      { id: uid('box'), kind: 'box', name: '方块 1', pos: [0, 0, 0], rot: [0, 0, 0], size: [1, 1, 1], tone: 0 },
      {
        id: uid('man'),
        kind: 'mannequin',
        name: '人形 1',
        pos: [1.8, 0, 0.3],
        rot: [0, -25, 0],
        scale: 1,
        tone: 1,
        pose: 'stand',
      },
    ],
    cameras: [
      {
        id: uid('cam'),
        name: '机位 A',
        pos: [4.4, 1.8, 5.2],
        target: [0.5, 1, 0],
        fov: 40,
        aspect: 1.7778,
        near: 0.1,
        far: 200,
      },
    ],
    activeCamera: null,
  };
}

/* ---------------- animation property registry ---------------- */

/*
 * Every animatable property, with how to read and write it on an object and which editor it
 * needs. `vec` is the arity of the value, so the timeline knows how many sub-rows to draw.
 */
const ANIMATABLE = {
  object: [
    { key: 'pos', label: '位置', vec: 3, read: (o) => o.pos, write: (o, v) => ({ ...o, pos: v }) },
    { key: 'rot', label: '旋转', vec: 3, read: (o) => o.rot || [0, 0, 0], write: (o, v) => ({ ...o, rot: v }) },
    {
      key: 'scale',
      label: '缩放',
      vec: 3,
      read: (o) => objectScale(o),
      write: (o, v) => ({ ...o, scale: v }),
    },
    { key: 'opacity', label: '透明度', vec: 1, read: (o) => [o.opacity ?? 1], write: (o, v) => ({ ...o, opacity: v[0] }) },
    { key: 'tone', label: '色调', vec: 1, read: (o) => [o.tone ?? 0], write: (o, v) => ({ ...o, tone: v[0] }) },
  ],
  camera: [
    { key: 'pos', label: '位置', vec: 3, read: (c) => c.pos, write: (c, v) => ({ ...c, pos: v }) },
    { key: 'target', label: '朝向点', vec: 3, read: (c) => c.target, write: (c, v) => ({ ...c, target: v }) },
    { key: 'fov', label: '视场角', vec: 1, read: (c) => [c.fov], write: (c, v) => ({ ...c, fov: v[0] }) },
  ],
  light: [{ key: 'light', label: '灯光', vec: 1, read: (l) => [l.intensity], write: (l, v) => ({ ...l, intensity: v[0] }) }],
};

const ANIM_TARGETS = {
  object: { label: '物体', list: (s) => s.objects },
  camera: { label: '机位', list: (s) => s.cameras },
};

/** Read every animated property of one target at a time, keyed by property name. */
function sampleObjectTracks(scene, kind, id, time) {
  const tracks = scene.tracks || {};
  const out = {};
  for (const [key, frames] of Object.entries(tracks)) {
    const [k, targetId, prop] = key.split('/');
    if (k !== kind || targetId !== id) continue;
    const value = sampleTrack(frames, time);
    if (value !== undefined) out[prop] = value;
  }
  return out;
}

/* ---------------- geometry ---------------- */

/**
 * Resolve an object's surface appearance.
 *
 * `tone` is the original palette index and stays the fallback, so scenes authored before custom
 * looks existed still render the same. `color` overrides it with an sRGB hex, and `material`
 * selects a finish. One resolver keeps boxes and mannequins consistent — they used to build
 * their materials separately, which is how a change would land on one and not the other.
 */
const MATERIAL_KINDS = [
  ['matte', '哑光'],
  ['gloss', '光泽'],
  ['metal', '金属'],
  ['emit', '自发光'],
  ['glass', '半透明'],
];

function surfaceOf(o) {
  const materials = {
    matte: { roughness: 0.88, metalness: 0.02 },
    gloss: { roughness: 0.28, metalness: 0.06 },
    metal: { roughness: 0.32, metalness: 0.85 },
    emit: { roughness: 0.6, metalness: 0, emissiveIntensity: 0.85 },
    glass: { roughness: 0.12, metalness: 0.1, transparent: true, opacity: 0.42 },
  };
  const kind = Object.prototype.hasOwnProperty.call(materials, o.material) ? o.material : 'matte';
  const base = typeof o.color === 'string' && /^#[0-9a-f]{6}$/i.test(o.color)
    ? o.color
    : `#${new THREE.Color(TONES[(o.tone || 0) % TONES.length]).getHexString()}`;

  const finish = materials[kind];
  const params = {
    color: new THREE.Color(base),
    roughness: finish.roughness,
    metalness: finish.metalness,
  };
  if (finish.transparent) {
    params.transparent = true;
    params.opacity = finish.opacity;
  }
  if (finish.emissiveIntensity) {
    // Emission reuses the base colour so "self-lit" still reads as the object's own colour.
    params.emissive = new THREE.Color(base);
    params.emissiveIntensity = finish.emissiveIntensity;
  }
  return params;
}

/** The `shapeKey` parts that force a rebuild rather than an in-place update. */
function surfaceKey(o) {
  return `${o.tone || 0}|${o.color || ''}|${o.material || ''}`;
}

function boxMesh(size, surface) {
  const geo = new THREE.BoxGeometry(size[0], size[1], size[2]);
  const mat = new THREE.MeshStandardMaterial(surface);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.y = size[1] / 2;
  return mesh;
}

function mannequinMesh(surface, pose) {
  const group = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial(surface);
  const p = POSE_LIB[pose] || POSE_LIB.stand;
  const drop = p.drop || 0;

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.115, 20, 16), mat);
  head.position.y = 1.62 - drop;
  group.add(head);

  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.08, 12), mat);
  neck.position.y = 1.5 - drop;
  group.add(neck);

  const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.185, 0.155, 0.5, 16), mat);
  torso.position.y = 1.21 - drop;
  group.add(torso);

  const hip = new THREE.Mesh(new THREE.CylinderGeometry(0.155, 0.135, 0.2, 14), mat);
  hip.position.y = 0.87 - drop;
  group.add(hip);

  [-1, 1].forEach((side, i) => {
    const arm = new THREE.Group();
    arm.position.set(side * 0.235, 1.42 - drop, 0);
    arm.rotation.z = side * -0.12;
    arm.rotation.x = p.arms[i];
    const upper = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.24, 6, 12), mat);
    upper.position.y = -0.16;
    arm.add(upper);
    const fore = new THREE.Mesh(new THREE.CapsuleGeometry(0.048, 0.22, 6, 12), mat);
    fore.position.y = -0.46;
    arm.add(fore);
    group.add(arm);
  });

  [-1, 1].forEach((side, i) => {
    const leg = new THREE.Group();
    leg.position.set(side * 0.095, 0.8 - drop, 0);
    leg.rotation.x = p.legs[i];
    const thigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.072, 0.32, 6, 12), mat);
    thigh.position.y = -0.24;
    leg.add(thigh);
    const shin = new THREE.Mesh(new THREE.CapsuleGeometry(0.06, 0.3, 6, 12), mat);
    shin.position.y = -0.66;
    leg.add(shin);
    group.add(leg);
  });

  return group;
}

/*
 * Scale is a three-component vector for every kind of object. Boxes carry their base
 * dimensions in `size` and their handle-driven scale on top, so rebuilding the mesh never
 * discards a scale the user just applied.
 */
function objectScale(o) {
  const s = o.scale;
  if (Array.isArray(s)) return [s[0] || 1, s[1] || 1, s[2] || 1];
  if (typeof s === 'number' && Number.isFinite(s)) return [s, s, s];
  return [1, 1, 1];
}

function buildObject(o) {
  const holder = new THREE.Group();
  holder.userData.id = o.id;
  const surface = surfaceOf(o);
  const body =
    o.kind === 'mannequin' ? mannequinMesh(surface, o.pose || 'stand') : boxMesh(o.size || [1, 1, 1], surface);
  body.traverse((child) => {
    if (child.isMesh) child.userData.ownerId = o.id;
  });
  holder.add(body);
  holder.position.set(o.pos[0], o.pos[1], o.pos[2]);
  // Scene files store rotation in degrees because that is what the inspector shows.
  holder.rotation.set((o.rot[0] || 0) * RAD, (o.rot[1] || 0) * RAD, (o.rot[2] || 0) * RAD);
  const [sx, sy, sz] = objectScale(o);
  holder.scale.set(sx, sy, sz);
  return holder;
}

function disposeTree(root) {
  root.traverse((child) => {
    if (!child.isMesh) return;
    child.geometry?.dispose?.();
    if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose?.());
    else child.material?.dispose?.();
  });
}

/* ---------------- render passes ---------------- */

const DEPTH_VERT = `
varying float vDepth;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

/*
 * ControlNet depth maps put near geometry at white and far geometry at black.
 * Normalising against the camera's near/far planes wastes almost the whole range on
 * empty space, so the export narrows the window to the scene's own depth extent.
 */
const DEPTH_FRAG = `
varying float vDepth;
uniform float nearF;
uniform float farF;
void main() {
  float d = clamp((vDepth - nearF) / max(farF - nearF, 0.0001), 0.0, 1.0);
  gl_FragColor = vec4(vec3(1.0 - d), 1.0);
}`;

const NORMAL_VERT = `
varying vec3 vN;
void main() {
  vN = normalize(normalMatrix * normal);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const NORMAL_FRAG = `
varying vec3 vN;
void main() {
  gl_FragColor = vec4(normalize(vN) * 0.5 + 0.5, 1.0);
}`;

let normalMaterialInstance = null;
function normalMaterial() {
  if (!normalMaterialInstance) {
    normalMaterialInstance = new THREE.ShaderMaterial({
      vertexShader: NORMAL_VERT,
      fragmentShader: NORMAL_FRAG,
      side: THREE.DoubleSide,
    });
  }
  return normalMaterialInstance;
}

function depthMaterial(camera) {
  return new THREE.ShaderMaterial({
    vertexShader: DEPTH_VERT,
    fragmentShader: DEPTH_FRAG,
    uniforms: { nearF: { value: camera.near }, farF: { value: camera.far } },
    side: THREE.DoubleSide,
  });
}

/**
 * Depth extent of the scene along the camera's view axis, padded so the
 * nearest and farthest surfaces never clip to the ends of the ramp.
 */
function depthWindow(scene, camera) {
  camera.updateMatrixWorld(true);
  const inverse = camera.matrixWorldInverse.clone();
  const point = new THREE.Vector3();
  let near = Infinity;
  let far = -Infinity;
  scene.updateMatrixWorld(true);
  scene.traverse((object) => {
    if (!object.isMesh || object.userData.helper) return;
    const geometry = object.geometry;
    if (!geometry) return;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const box = geometry.boundingBox;
    if (!box) return;
    for (let i = 0; i < 8; i += 1) {
      point.set(
        i & 1 ? box.max.x : box.min.x,
        i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z,
      );
      point.applyMatrix4(object.matrixWorld).applyMatrix4(inverse);
      const depth = -point.z;
      if (!Number.isFinite(depth)) continue;
      if (depth < near) near = depth;
      if (depth > far) far = depth;
    }
  });
  if (!Number.isFinite(near) || !Number.isFinite(far) || far <= near) {
    return { near: camera.near, far: Math.min(camera.far, camera.near + 50) };
  }
  const pad = Math.max(0.15, (far - near) * 0.08);
  return { near: near - pad, far: far + pad };
}

/**
 * Stable palette index → sRGB bytes, shared by the segmentation pass and its palette file.
 *
 * Computed with plain arithmetic instead of `THREE.Color.setHSL`, because three works in
 * linear-sRGB and the renderer converts on output — the recorded value and the rendered
 * pixel would otherwise disagree, making the palette useless for mask extraction.
 */
function segColor(index) {
  const hue = (index * 0.61803398875 + 0.08) % 1;
  const s = 0.75;
  const l = 0.55;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue * 6) % 2) - 1));
  const m = l - c / 2;
  const sector = Math.floor(hue * 6) % 6;
  const [r1, g1, b1] = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x],
  ][sector];
  return [Math.round((r1 + m) * 255), Math.round((g1 + m) * 255), Math.round((b1 + m) * 255)];
}

function segMaterialFor(index) {
  const [r, g, b] = segColor(index);
  // Declared as sRGB so the rendered pixel matches the recorded palette byte-for-byte.
  const colour = new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
  return new THREE.MeshBasicMaterial({ color: colour, side: THREE.DoubleSide });
}

function cannyFrom(imageData, width, height) {
  const src = imageData.data;
  const grey = new Float32Array(width * height);
  for (let i = 0, p = 0; i < src.length; i += 4, p += 1) {
    grey[p] = (src[i] * 0.299 + src[i + 1] * 0.587 + src[i + 2] * 0.114) / 255;
  }
  const out = new Uint8ClampedArray(width * height * 4);
  const at = (x, y) => grey[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const tl = at(x - 1, y - 1);
      const t = at(x, y - 1);
      const tr = at(x + 1, y - 1);
      const l = at(x - 1, y);
      const r = at(x + 1, y);
      const bl = at(x - 1, y + 1);
      const b = at(x, y + 1);
      const br = at(x + 1, y + 1);
      const gx = -tl - 2 * l - bl + tr + 2 * r + br;
      const gy = -tl - 2 * t - tr + bl + 2 * b + br;
      const v = Math.sqrt(gx * gx + gy * gy) > 0.42 ? 0 : 255;
      const i = (y * width + x) * 4;
      out[i] = v;
      out[i + 1] = v;
      out[i + 2] = v;
      out[i + 3] = 255;
    }
  }
  return new ImageData(out, width, height);
}

function cameraObject(def) {
  const cam = new THREE.PerspectiveCamera(def.fov, def.aspect, def.near, def.far);
  cam.position.set(def.pos[0], def.pos[1], def.pos[2]);
  cam.lookAt(new THREE.Vector3(def.target[0], def.target[1], def.target[2]));
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld(true);
  return cam;
}

/**
 * A shot camera resolved at one time, honouring its animation tracks.
 *
 * Cameras are ordinary animated targets, but the render loop and every export used to read the
 * stored static pose, so a keyframed camera move never showed up on screen and would never have
 * appeared in a rendered sequence either.
 */
function sampledCamera(scene, def, time) {
  if (!def) return null;
  const sampled = sampleObjectTracks(scene, 'camera', def.id, time);
  return Object.keys(sampled).length ? { ...def, ...sampled } : def;
}

/* Pick the best container/codec this browser will actually encode. */
function pickVideoMime() {
  const candidates = [
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4;codecs=avc1',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (const type of candidates) {
    try {
      if (window.MediaRecorder.isTypeSupported(type)) return type;
    } catch {
      /* fall through to the next candidate */
    }
  }
  return '';
}

/**
 * Pose every animated mesh and light in a scene at one instant.
 *
 * The viewport keeps meshes alive and updates them in place, but a sequence render has to walk
 * time without React re-rendering between frames, so it drives the same three.js objects
 * directly. Values come from the same sampler the viewport uses, so a rendered frame matches
 * what the editor shows at that time.
 */
function applyAnimationAt(sc, scene, time) {
  /*
   * Objects are built as a Group carrying `userData.id`, with the actual meshes nested inside
   * and stamped `userData.ownerId`. Keying the lookup on `isMesh && userData.id` matched
   * nothing at all, so every rendered frame showed the same static pose and the video was a
   * still image. Accept either marker.
   */
  const nodes = new Map();
  sc.traverse((node) => {
    const data = node.userData || {};
    if (data.helper) return;
    if (data.id) nodes.set(data.id, node);
    else if (data.ownerId && !nodes.has(data.ownerId)) nodes.set(data.ownerId, node.parent || node);
  });

  for (const object of scene.objects) {
    const mesh = nodes.get(object.id);
    if (!mesh) continue;
    const sampled = sampleObjectTracks(scene, 'object', object.id, time);
    const pose = Object.keys(sampled).length ? { ...object, ...sampled } : object;

    mesh.position.set(pose.pos[0], pose.pos[1], pose.pos[2]);
    mesh.rotation.set(
      ((pose.rot || [0, 0, 0])[0] * Math.PI) / 180,
      ((pose.rot || [0, 0, 0])[1] * Math.PI) / 180,
      ((pose.rot || [0, 0, 0])[2] * Math.PI) / 180,
    );
    const [sx, sy, sz] = objectScale(pose);
    mesh.scale.set(sx, sy, sz);
    mesh.updateMatrixWorld(true);

    const opacity = typeof pose.opacity === 'number' ? pose.opacity : 1;
    mesh.traverse((child) => {
      if (!child.isMesh || !child.material) return;
      child.material.opacity = opacity;
      child.material.transparent = opacity < 1;
      child.material.needsUpdate = true;
    });
  }

  const light = sc.userData.key;
  if (light) {
    const lightAnim = sampleObjectTracks(scene, 'light', 'light', time);
    const azimuth = lightAnim.light ? lightAnim.light[0] : scene.light.azimuth;
    const el = (scene.light.elevation * Math.PI) / 180;
    const az = (azimuth * Math.PI) / 180;
    light.position.set(Math.cos(el) * Math.sin(az) * 12, Math.sin(el) * 12, Math.cos(el) * Math.cos(az) * 12);
    light.intensity = scene.light.intensity;
  }
}

/* One animation frame, even when the tab is throttled: the recorder needs a fresh surface. */
function nextFrame() {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    requestAnimationFrame(finish);
    // A backgrounded window may never paint, so fall back to a timer tied to a frame budget.
    setTimeout(finish, 40);
  });
}

/**
 * Hold each rendered frame for at least one frame's worth of wall-clock time.
 *
 * MediaRecorder samples a canvas stream on its own schedule. Pacing the loop with
 * requestAnimationFrame alone rendered 12 frames in ~200 ms, so at 12 fps the recorder's
 * sampling window ended before it took a single frame and the file came out with no picture.
 * Waiting the real duration is what makes the output correct; it also means a render takes
 * about as long as the clip plays.
 */
async function paceFrame(fps) {
  /*
   * Hold for one frame period, measured from the moment the frame was drawn. Waiting on the
   * animation clock AND a full timer period double-counted, so a 5 s clip came out 6.2 s long:
   * the encoded duration has to match the timeline or the move plays back too slow.
   */
  const until = performance.now() + 1000 / fps;
  await nextFrame();
  const remaining = until - performance.now();
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.ceil(remaining)));
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('无法读取编码结果'));
    reader.readAsDataURL(blob);
  });
}

/* Only scenery that must not appear in a reference pass; lights must stay visible. */
/**
 * The exact timeline time of rendered frame `index`.
 *
 * This must be `index / fps`, because that is what the timeline's frame rate means. The obvious
 * looking `index / (frames - 1) * duration` instead stretches the frames across the whole
 * duration, which silently renders at a *different* rate than the sequence claims: 150 frames
 * over 5 s works out to 29.8 fps, not 30. Every exported frame then sits a fraction of a frame
 * early, and the error grows along the clip — the exported motion no longer matches the timeline
 * the user actually authored.
 *
 * Clamped at the end so a duration that is not a whole number of frames cannot sample past it.
 */
function frameTime(index, fps, duration) {
  const rate = Math.max(1, Math.round(fps) || 30);
  return Math.min(duration, index / rate);
}

/** How many frames a duration covers at this rate, minimum two so a clip has motion. */
function frameCount(duration, fps) {
  const rate = Math.max(1, Math.round(fps) || 30);
  return Math.max(2, Math.round(Math.max(0.1, duration) * rate));
}

/**
 * Render one frame to a canvas, without any editor-only scenery.
 *
 * Everything the editor draws for navigation — grid, ground, camera markers, motion paths —
 * is tagged `userData.helper`. Hiding by that tag rather than by a hand-maintained list is what
 * keeps markers out of exports: the list only ever held the grid and ground, so camera markers
 * leaked into every render as a blue box floating in the shot.
 *
 * Lights are exempt: they are not scenery, and hiding them renders the scene pitch black.
 */
function grab(renderer, scene, camera, width, height) {
  const prevAspect = camera.aspect;
  camera.aspect = width / height;
  camera.updateProjectionMatrix();

  const hidden = [];
  scene.traverse((node) => {
    if (!node.userData || !node.userData.helper) return;
    if (node.isLight) return;
    if (!node.visible) return;
    hidden.push(node);
    node.visible = false;
  });

  renderer.render(scene, camera);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(renderer.domElement, 0, 0);

  for (const node of hidden) node.visible = true;

  camera.aspect = prevAspect;
  camera.updateProjectionMatrix();
  return canvas;
}


/* Brand glyph, drawn once at module scope and reused by the panel header. */
function CubeGlyph(props) {
  const size = (props && props.size) || 20;
  const h = (...args) => React.createElement(...args);
  return h(
    'svg',
    { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.7, 'aria-hidden': true },
    h('path', { d: 'M3 8.5 12 3.5l9 5v7l-9 5-9-5z', strokeLinejoin: 'round' }),
    h('path', { d: 'M3 8.5 12 13.5l9-5M12 13.5v7', strokeLinejoin: 'round' }),
    h('circle', { cx: 17.6, cy: 15.6, r: 2.6 }),
  );
}

/*
 * Icon set.
 *
 * Text-only toolbar buttons are what made the panel read as a debug dashboard: every control is
 * a word, so nothing is scannable at a glance and the labels dominate the chrome. These are
 * plain stroked paths on a 24-unit grid, drawn with the same weight so the row reads as one set.
 */
const ICONS = {
  free: ['M12 3v3M12 18v3M3 12h3M18 12h3', 'M12 8.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6'],
  camera: ['M3 7h11v10H3z', 'M14 10.5 21 7v10l-7-3.5', 'M7.5 7V4.5h4V7'],
  move: ['M12 3v18M3 12h18', 'M12 3 9.5 6M12 3l2.5 3M12 21l-2.5-3M12 21l2.5-3', 'M3 12l3-2.5M3 12l3 2.5M21 12l-3-2.5M21 12l-3 2.5'],
  rotate: ['M20 12a8 8 0 1 1-2.4-5.7', 'M20 4v4.2h-4.2'],
  scale: ['M4 20 20 4', 'M4 20v-5.5M4 20h5.5', 'M20 4v5.5M20 4h-5.5'],
  thirds: ['M4 4h16v16H4z', 'M9.33 4v16M14.66 4v16M4 9.33h16M4 14.66h16'],
  timeline: ['M3 6h18M3 18h18', 'M6 12h4M12 12h3M17 12h2'],
  panel: ['M4 4h16v16H4z', 'M10 4v16'],
  undo: ['M4 9h10a5 5 0 0 1 0 10H8', 'M4 9l4-4M4 9l4 4'],
  reset: ['M4 12a8 8 0 1 0 2.4-5.7', 'M4 4v4.2h4.2'],
  save: ['M5 4h11l3 3v13H5z', 'M8 4v5h7V4', 'M8 20v-6h8v6'],
  board: ['M4 5h6v6H4zM14 5h6v6h-6zM4 13h6v6H4zM14 13h6v6h-6z'],
  video: ['M4 7h11v10H4z', 'M15 10.5 20 7v10l-5-3.5'],
  image: ['M4 5h16v14H4z', 'M4 15l4.5-4.5 3.5 3.5 3-3L20 15', 'M8.5 9.2a.9.9 0 1 0 0-1.8.9.9 0 0 0 0 1.8'],
  frames: ['M4 5h16v14H4z', 'M8 5v14M16 5v14', 'M4 12h16'],
  window: ['M3 5h18v14H3z', 'M3 9h18', 'M6 7h.01M8.5 7h.01'],
};

function Icon(props) {
  const size = props.size || 16;
  const paths = ICONS[props.name] || [];
  const h = (...args) => React.createElement(...args);
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: props.weight || 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
      className: 'icon',
    },
    paths.map((d, i) => h('path', { key: i, d })),
  );
}

/* ---------------- styles ---------------- */

/*
 * Colour system taken from Blender's shipped default theme, whose values are published in
 * `release/datafiles/userdef/userdef_default_theme.c`:
 *   panel / viewport #3d3d3d, top bar #181818, widget #545454, text #e6e6e6,
 *   dim text #838383, selection #4772b3, keyframe #bfbfbf, playhead #4772b3.
 * Earlier palettes were blue-tinted dark greys with heavy contrast, which is what made the
 * panel read as a web form instead of a production tool. Neutrals plus one saturated accent
 * is the whole trick.
 *
 * The light variant shifts the same relationships upward rather than inventing a second look.
 */
const CSS = `
.d3d{
  /*
   * Dark glass design language.
   *
   * The reference is a deep blue-black base with a coloured ambient glow behind it, panels that
   * are translucent so that glow reads through, and a single blue→violet brand gradient. Depth
   * comes from light rather than from borders: surfaces are lighter than the page and carry an
   * inset top highlight, so they look like glass lifted off the background instead of boxes
   * drawn on it.
   *
   * Everything is a token, so the whole appearance retunes from here.
   */
  --bg:#070b17;
  --bg-header:rgba(14,19,32,.72);
  --bg-panel:rgba(20,26,41,.72);
  --bg-panel-solid:#141a29;
  --bg-control:rgba(255,255,255,.055);
  --bg-control-hover:rgba(255,255,255,.10);
  --bg-row:rgba(255,255,255,.03);
  --bg-row-alt:rgba(255,255,255,.055);
  --bg-field:rgba(255,255,255,.045);
  --bg-timeline:rgba(14,19,32,.6);
  --bg-ruler:rgba(255,255,255,.04);
  --line:rgba(255,255,255,.10);
  --line-strong:rgba(255,255,255,.18);
  --text:#e9edf7; --text-dim:#a8b2c9; --text-faint:#7b87a5;
  --sel:#4a6bff; --sel-hover:#6b8aff; --accent:#22d3ee; --danger:#fb7185;
  --key:#cfd6e6; --curve:#22d3ee;
  --radius:14px; --radius-sm:9px;
  --glass-shadow:0 1px 0 0 rgba(255,255,255,.075) inset, 0 18px 44px -24px rgba(0,0,0,.95);
  --glass-shadow-sm:0 1px 0 0 rgba(255,255,255,.06) inset, 0 12px 28px -20px rgba(0,0,0,.9);
  --glow:0 10px 30px -12px rgba(74,107,255,.75);
  display:flex;flex-direction:column;height:100%;overflow:hidden;position:relative;
  background:var(--bg);color:var(--text);user-select:none;
  font:12px/1.5 "PingFang SC","Microsoft YaHei","Noto Sans SC","Inter",system-ui,sans-serif;
  -webkit-font-smoothing:antialiased;
  text-rendering:optimizeLegibility;
}
.d3d *{box-sizing:border-box}

/*
 * The ambient layer: the coloured light the glass is meant to sit on.
 *
 * Glassmorphism needs something behind it to blur. Without this the translucent panels resolve
 * to flat grey and the whole effect collapses. It is deliberately static — an animated backdrop
 * forces every backdrop-filter to recompute each frame, which in the reference project measured
 * 116 fps down to 19.7.
 */
.d3d::before{
  content:'';position:fixed;inset:-12%;z-index:0;pointer-events:none;
  background:
    radial-gradient(46rem 34rem at 6% -6%, rgba(88,120,255,.42), transparent 60%),
    radial-gradient(40rem 30rem at 92% 2%, rgba(150,100,255,.34), transparent 60%),
    radial-gradient(64rem 44rem at 50% 28%, rgba(80,105,220,.18), transparent 70%),
    radial-gradient(44rem 34rem at 78% 104%, rgba(34,211,238,.22), transparent 62%),
    radial-gradient(38rem 28rem at 12% 100%, rgba(107,140,255,.26), transparent 60%);
}
.d3d > *{position:relative;z-index:1}

@media (prefers-color-scheme: light){
  .d3d{
    --bg:#eef1f8;
    --bg-header:rgba(255,255,255,.78);
    --bg-panel:rgba(255,255,255,.76);
    --bg-panel-solid:#ffffff;
    --bg-control:rgba(15,23,42,.05);
    --bg-control-hover:rgba(15,23,42,.09);
    --bg-row:rgba(15,23,42,.025);
    --bg-row-alt:rgba(15,23,42,.05);
    --bg-field:rgba(255,255,255,.9);
    --bg-timeline:rgba(255,255,255,.6);
    --bg-ruler:rgba(15,23,42,.04);
    --line:rgba(15,23,42,.10);
    --line-strong:rgba(15,23,42,.18);
    --text:#0f172a; --text-dim:#475569; --text-faint:#7b87a5;
    --sel:#4a6bff; --sel-hover:#3651f2; --accent:#0891b2; --danger:#e11d48;
    --key:#475569; --curve:#0891b2;
    --glass-shadow:0 1px 0 0 rgba(255,255,255,.9) inset, 0 18px 44px -28px rgba(15,23,42,.35);
    --glass-shadow-sm:0 1px 0 0 rgba(255,255,255,.9) inset, 0 12px 28px -22px rgba(15,23,42,.3);
    --glow:0 10px 30px -14px rgba(74,107,255,.5);
  }
  .d3d::before{
    background:
      radial-gradient(46rem 34rem at 6% -6%, rgba(88,120,255,.22), transparent 60%),
      radial-gradient(40rem 30rem at 92% 2%, rgba(150,100,255,.18), transparent 60%),
      radial-gradient(64rem 44rem at 50% 28%, rgba(80,105,220,.10), transparent 70%),
      radial-gradient(44rem 34rem at 78% 104%, rgba(34,211,238,.14), transparent 62%);
  }
}

.d3d button,.d3d select,.d3d input{
  font:inherit;color:var(--text);background:var(--bg-control);
  border:1px solid transparent;border-radius:var(--radius-sm);padding:5px 10px;
  transition:background .12s ease, border-color .12s ease, box-shadow .12s ease;
}
.d3d button{cursor:pointer;white-space:nowrap;font-weight:500}
.d3d button:hover{background:var(--bg-control-hover)}
.d3d button:active{transform:translateY(.5px)}
.d3d button:disabled{opacity:.4;cursor:default}
.d3d button.primary{background:var(--sel);color:#fff;box-shadow:0 1px 2px rgba(0,0,0,.18)}
.d3d button.primary:hover{background:var(--sel-hover)}
.d3d button.tiny{padding:3px 8px;font-size:11px}
.d3d input[type=text],.d3d input[type=number]{background:var(--bg-field);border:1px solid var(--line);border-radius:var(--radius-sm)}
.d3d input:focus,.d3d select:focus{outline:none;border-color:var(--sel);box-shadow:0 0 0 2px color-mix(in srgb, var(--sel) 22%, transparent)}
.d3d ::-webkit-scrollbar{width:10px;height:10px}
.d3d ::-webkit-scrollbar-thumb{background:var(--line-strong);border-radius:6px;border:2px solid transparent;background-clip:padding-box}
.d3d ::-webkit-scrollbar-thumb:hover{background:var(--text-faint);background-clip:padding-box}
.d3d ::-webkit-scrollbar-track{background:transparent}

/* ---------- header ---------- */
.d3d .topbar{display:flex;align-items:center;gap:8px;height:52px;flex:0 0 52px;padding:0 14px;background:transparent;border-bottom:1px solid var(--line)}
.d3d .brand{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;letter-spacing:-.01em;color:var(--text);padding-right:6px;white-space:nowrap}
.d3d .brand .icon{color:#8ea6ff;filter:drop-shadow(0 0 8px rgba(107,140,255,.55))}
.d3d .group{display:flex;align-items:center;gap:2px;padding:2px;border-radius:var(--radius-sm);background:var(--bg-field)}
.d3d .group button{background:transparent;border-color:transparent;color:var(--text-dim);padding:4px 9px;border-radius:5px;font-weight:500;font-size:11px}
.d3d .group button:hover{background:var(--bg-control-hover);color:var(--text)}
.d3d .group button.on{background:var(--bg-control);color:var(--text);box-shadow:0 1px 2px rgba(0,0,0,.14)}
.d3d .spacer{flex:1}

/* ---------- body ---------- */
.d3d .body{flex:1;display:flex;min-height:0;padding:10px;gap:10px}
.d3d .col-left{width:224px;flex:0 0 auto;background:var(--bg-panel);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--glass-shadow);display:flex;flex-direction:column;min-height:0;overflow:hidden}
.d3d .col-center{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--bg-panel);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--glass-shadow);overflow:hidden}
.d3d .col-right{width:272px;flex:0 0 auto;background:var(--bg-panel);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--glass-shadow);overflow-y:auto;overflow-x:hidden;min-height:0}

/* ---------- panel headers ---------- */
.d3d .panel-head{display:flex;align-items:center;justify-content:space-between;height:32px;flex:0 0 32px;padding:0 12px;background:transparent;border-bottom:1px solid var(--line);font-size:11px;font-weight:600;color:var(--text-dim)}
.d3d .tree{flex:1;overflow:auto;padding:6px 6px 2px}
.d3d .tree-title{display:flex;align-items:center;gap:6px;padding:8px 6px 4px;font-size:10px;font-weight:600;letter-spacing:.04em;color:var(--text-faint);text-transform:uppercase}
.d3d .rowitem{display:flex;align-items:center;gap:8px;height:30px;padding:0 8px;border-radius:var(--radius-sm);cursor:pointer;white-space:nowrap;font-size:12px;transition:background .1s ease}
.d3d .rowitem:hover{background:var(--bg-control)}
.d3d .rowitem.on{background:color-mix(in srgb, var(--sel) 18%, transparent);color:var(--text)}
.d3d .rowitem.on .dot{background:var(--sel)}
.d3d .rowitem span{flex:1;overflow:hidden;text-overflow:ellipsis}
.d3d .rowitem em{font-style:normal;font-size:10px;color:var(--text-faint)}
.d3d .rowitem .dot{width:6px;height:6px;border-radius:50%;background:var(--line-strong);flex:0 0 6px}
.d3d .rail-foot{display:flex;gap:6px;padding:10px;border-top:1px solid var(--line);background:transparent}
.d3d .rail-foot button{flex:1;font-size:11px;padding:5px 0}

/* ---------- monitor ---------- */
/*
 * The monitor background must match the stage's own background exactly. It was a separately
 * chosen near-black, so the letterbox bars around a shot read as a thick black frame drawn
 * around the picture instead of simply being empty space.
 */
.d3d .monitor{flex:1;position:relative;min-height:0;background:#11141b;overflow:hidden;border-radius:var(--radius)}
.d3d .stagebox{position:absolute;inset:0}
.d3d .stagebox canvas{display:block;width:100%;height:100%}
.d3d .framebox{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);pointer-events:none}
.d3d .hint{position:absolute;left:12px;bottom:10px;font-size:10px;color:#8a8a8a;pointer-events:none}

/*
 * Viewfinder furniture.
 *
 * These controls used to live in a separate bar under the canvas, which cost a whole row of
 * height and made the layout read as stacked panels. They float over the image instead, the way
 * a camera HUD does, so the stage keeps its area and the chrome stays out of the way.
 */
.d3d .vf-top{position:absolute;left:12px;top:12px;display:flex;align-items:center;gap:6px;z-index:3}
.d3d .vf-chip{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;border-radius:99px;background:rgba(12,16,26,.72);border:1px solid rgba(255,255,255,.10);color:#cfd5e2;font-size:11px;font-weight:500;backdrop-filter:blur(16px) saturate(150%);white-space:nowrap;box-shadow:0 1px 0 0 rgba(255,255,255,.06) inset}
.d3d .vf-chip.dim{color:#8b93a4;font-weight:400}
.d3d .vf-chip label{color:#7c8496;font-size:10px}
.d3d .vf-chip select{height:20px;padding:0 4px;font-size:11px;background:transparent;border:0;color:#cfd5e2;border-radius:4px}
.d3d .vf-chip select:focus{box-shadow:none;border:0}
.d3d .vf-hint{position:absolute;left:14px;bottom:12px;font-size:10px;color:rgba(255,255,255,.34);pointer-events:none;z-index:3}
.d3d .vf-status{position:absolute;right:14px;bottom:12px;max-width:60%;padding:6px 14px;border-radius:99px;background:rgba(12,16,26,.72);border:1px solid rgba(255,255,255,.10);color:#aab2c2;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;backdrop-filter:blur(16px) saturate(150%);box-shadow:0 1px 0 0 rgba(255,255,255,.06) inset;z-index:3}
.d3d .vf-status.bad{color:#ff9a9a;border-color:rgba(229,72,77,.4)}
.d3d .adoptbar{position:absolute;left:50%;transform:translateX(-50%);top:12px;display:flex;align-items:center;gap:10px;padding:6px 12px;border-radius:var(--radius);background:rgba(20,23,31,.9);border:1px solid var(--line);font-size:11px;white-space:nowrap;box-shadow:var(--glass-shadow);z-index:4;backdrop-filter:blur(8px)}
.d3d .adoptbar strong{color:#8fb4ff;font-weight:600}
.d3d .adoptbar button{background:rgba(255,255,255,.10);border-color:rgba(255,255,255,.16);color:#e6ecfa;font-size:11px;padding:4px 10px}
.d3d .adoptbar button:hover{background:rgba(255,255,255,.18);color:#fff}
.d3d .vf-chip select,.d3d .vf-chip option{color:#cfd5e2;background:#0e1320}
.d3d .vf-chip select option{background:#141a29;color:#cfd5e2}

/* ---------- transport ---------- */
.d3d .transport{display:flex;align-items:center;gap:8px;height:28px;flex:0 0 28px;padding:0 8px;background:var(--bg-header);border-top:1px solid var(--line);border-bottom:1px solid var(--line);font-size:11px}
.d3d .transport .tc{font:600 12px/1 "Cascadia Mono",Consolas,ui-monospace,monospace;color:var(--text);background:var(--bg-field);border:1px solid var(--line);border-radius:var(--radius-sm);padding:3px 8px;letter-spacing:.06em}
.d3d .transport .tc small{color:#7a7a7a;font-weight:400;margin-left:3px}
.d3d .transport .seg{display:flex;gap:1px}
.d3d .transport .seg button{padding:3px 8px;font-size:11px}
.d3d .respick{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--text-faint);white-space:nowrap}
.d3d .respick select{padding:2px 4px;font-size:11px}

/* ---------- timeline ---------- */
.d3d .tl{
  flex:0 0 auto;display:flex;flex-direction:column;min-height:168px;max-height:46%;overflow:hidden;
  margin:0 10px 10px;
  background:linear-gradient(158deg,rgba(255,255,255,.09) 0%,rgba(255,255,255,.03) 100%);
  border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--glass-shadow);
  backdrop-filter:blur(26px) saturate(140%);
}
@media (prefers-color-scheme: light){
  .d3d .tl{background:linear-gradient(158deg,rgba(255,255,255,.9) 0%,rgba(255,255,255,.72) 100%)}
}
.d3d .tl-head{display:flex;align-items:center;gap:6px;padding:5px 10px;background:transparent;border-bottom:1px solid var(--line);flex-wrap:nowrap;min-height:34px}
.d3d .tl-transport{display:flex;align-items:center;gap:3px}
.d3d .tl-transport button{padding:2px 8px;font-size:11px}
.d3d .tl-clock{font:600 12px/1.35 "Cascadia Mono",Consolas,ui-monospace,monospace;color:var(--text);margin-left:8px;letter-spacing:.05em;background:var(--bg-field);border:1px solid var(--line);border-radius:var(--radius-sm);padding:3px 8px}
.d3d .tl-clock em{font-style:normal;color:var(--text-faint);margin-left:6px;font-weight:400}
.d3d .tl-field{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--text-faint);margin-left:10px}
.d3d .tl-field input{width:52px;padding:2px 4px;font-size:11px}
.d3d .tl-body{flex:1;min-height:0;display:flex;overflow:auto}
.d3d .tl-labels{width:188px;flex:0 0 188px;background:var(--bg-panel);border-right:1px solid var(--line);position:sticky;left:0;z-index:2}
.d3d .tl-label-head{height:22px;display:flex;align-items:center;padding:0 8px;font-size:10px;letter-spacing:.05em;color:var(--text-faint);background:var(--bg-field);border-bottom:1px solid var(--line)}
.d3d .tl-groupname{height:18px;display:flex;align-items:center;gap:5px;padding:0 8px;font-size:10px;font-weight:600;color:var(--text-dim);background:var(--bg-row-alt);border-bottom:1px solid var(--line);white-space:nowrap;overflow:hidden}

.d3d .tl-rowlabel{height:22px;display:flex;align-items:center;gap:5px;padding:0 8px 0 10px;font-size:11px;cursor:pointer;color:var(--text-dim);white-space:nowrap;overflow:hidden}
/* A colour chip per channel, as Blender colours its animated property rows. */
.d3d .tl-rowlabel .rowbar{flex:0 0 3px;height:12px;border-radius:1px;background:#6f6f6f}
.d3d .tl-rowlabel .rowbar.pos{background:#c8a44a}
.d3d .tl-rowlabel .rowbar.rot{background:#6f9bd1}
.d3d .tl-rowlabel .rowbar.scale{background:#7fb54a}
.d3d .tl-rowlabel .rowbar.opacity{background:#b07ad1}
.d3d .tl-rowlabel .rowbar.tone{background:#c47a7a}
.d3d .tl-rowlabel .rowbar.fov{background:#5fb3b3}
.d3d .tl-rowlabel .rowbar.target{background:#c8a44a}
.d3d .tl-rowlabel .rowbar.light{background:#d1b45f}
.d3d .tl-rowlabel .rn{flex:1;overflow:hidden;text-overflow:ellipsis}
.d3d .tl-rowlabel:hover{background:var(--bg-control);color:var(--text)}

.d3d .tl-rowlabel.on{background:var(--sel);color:#fff}
.d3d .tl-rowlabel.on em{color:#dbe6f5}
.d3d .tl-rowlabel em{font-style:normal;font-size:10px;color:var(--text-faint)}
.d3d .tl-lanes{flex:1;position:relative;min-width:0;cursor:ew-resize}
.d3d .tl-ruler{height:22px;position:relative;background:var(--bg-field);border-bottom:1px solid var(--line);cursor:ew-resize;overflow:hidden}
.d3d .tl-tick{position:absolute;top:0;height:6px;border-left:1px solid #565656}
.d3d .tl-tick.major{height:100%;border-left-color:#7a7a7a}
.d3d .tl-tick em{position:absolute;left:3px;top:4px;font:10px/1 "Cascadia Mono",Consolas,ui-monospace,monospace;color:#9a9a9a;white-space:nowrap;letter-spacing:.02em}
.d3d .tl-lane{height:22px;position:relative;border-bottom:1px solid var(--line)}
.d3d .tl-lane:nth-child(odd){background:var(--bg-row-alt)}
.d3d .tl-track{position:absolute;left:8px;right:8px;top:0;bottom:0}
.d3d .tl-key{position:absolute;top:50%;width:9px;height:9px;margin:-5px 0 0 -4.5px;background:var(--key);border:1px solid #1a1a1a;cursor:pointer;border-radius:1px}
.d3d .tl-key:hover{background:#fff}
.d3d .tl-key.sel{background:var(--accent);border-color:#fff}
.d3d .tl-key.e-in{background:#6f9bd1}
.d3d .tl-key.e-out{background:#b9b9b9}
.d3d .tl-key.e-inout{background:var(--accent)}
.d3d .tl-key.e-linear{background:#8f8f8f}
/* Full-height playhead layer; its inset matches the ruler's and lanes' 8px padding. */
.d3d .tl-playlayer{position:absolute;left:8px;right:8px;top:0;bottom:0;pointer-events:none;z-index:6}
/*
 * Current-time indicator, drawn the way an editor does it: a solid bar wide enough to read
 * at a glance, a squared-off head, and its own timecode label so the exact frame is visible
 * without looking away to the transport.
 */
.d3d .tl-playhead{position:absolute;top:0;bottom:0;width:2px;margin-left:-1px;background:#4d9bf5;pointer-events:none;box-shadow:0 0 0 .5px rgba(0,0,0,.55)}
.d3d .tl-playhead::before{content:'';position:absolute;top:0;left:50%;transform:translateX(-50%);width:0;height:0;border-style:solid;border-width:5px 5px 0 5px;border-color:#4d9bf5 transparent transparent transparent}
.d3d .tl-playhead b{position:absolute;top:5px;left:50%;transform:translateX(-50%);background:#4d9bf5;color:#06121f;font:600 9px/1 "Cascadia Mono",Consolas,ui-monospace,monospace;padding:2px 4px;border-radius:2px;white-space:nowrap;letter-spacing:.02em}
/* Near either end the label would hang outside the lane column, so it is pinned inside. */
.d3d .tl-playhead b.at-start{left:0;transform:translateX(0)}
.d3d .tl-playhead b.at-end{left:auto;right:0;transform:translateX(0)}
.d3d .tl-menu{position:fixed;z-index:70;display:flex;flex-direction:column;min-width:150px;padding:3px;border:1px solid var(--line);border-radius:var(--radius-sm);background:var(--bg-panel);box-shadow:var(--glass-shadow)}
.d3d .tl-menu .menu-label{padding:3px 8px 2px;font-size:10px;letter-spacing:.05em;color:#7a7a7a}
.d3d .tl-menu button{justify-content:flex-start;text-align:left;border:0;background:transparent;padding:4px 8px;border-radius:2px;font-size:11px}
.d3d .tl-menu button:hover{background:var(--sel);color:#fff}
.d3d .tl-menu button.danger{color:#ff7676}
/* An empty timeline should teach, not just report emptiness. */
.d3d .tl-empty{display:flex;flex-direction:column;gap:4px;padding:16px 12px;font-size:11px;line-height:1.6;color:var(--text-faint)}
.d3d .tl-empty strong{font-size:12px;font-weight:600;color:var(--text-dim)}

/* ---------- inspector ---------- */
.d3d .insp section{padding:6px 8px 6px 8px;border-bottom:1px solid #2f2f2f}
/* The keyframe diamond sits at the right edge of a row, so leave it a gutter. */
.d3d .field{padding-right:2px}
.d3d .vec-row{padding-right:2px}
.d3d .insp h3{margin:0 0 5px;font-size:10px;font-weight:600;letter-spacing:.05em;color:var(--text-faint);display:flex;align-items:center;gap:4px}
.d3d .field{display:flex;align-items:center;gap:5px;margin-bottom:3px;min-width:0}
.d3d .field>label{width:54px;flex:0 0 54px;font-size:11px;color:var(--text-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.d3d .field>input,.d3d .field>select{width:100%;min-width:0;padding:2px 4px;font-size:11px}
.d3d .field>button{flex:0 0 auto}
.d3d .triple{display:flex;gap:2px;width:100%;min-width:0}
.d3d .triple input{width:100%;min-width:0;padding:2px 3px 2px 14px;text-align:right;font-size:11px}
/* Axis letter lives inside the field as a fixed prefix, as in every DCC. */
.d3d .axis-field{position:relative;flex:1;min-width:0;display:block}
.d3d .axis-field>i{position:absolute;left:4px;top:50%;transform:translateY(-50%);font-style:normal;font-size:9px;font-weight:600;pointer-events:none;color:var(--text-faint);z-index:1}
.d3d .ax-x>i{color:#e05a5a}
.d3d .ax-y>i{color:#7fb54a}
.d3d .ax-z>i{color:#4a8ad4}

/* Vertical per-axis rows, the way Blender lays out a vector. */
.d3d .vec-field{margin-bottom:6px}
.d3d .vec-row{display:flex;align-items:center;gap:6px;min-width:0;margin-bottom:1px}
.d3d .vec-axis{width:56px;flex:0 0 56px;display:flex;align-items:baseline;gap:3px;font-size:11px;overflow:hidden;white-space:nowrap}
.d3d .vec-axis b{font-weight:500;color:var(--text-dim);font-size:11px;overflow:hidden;text-overflow:ellipsis}
.d3d .vec-axis i{font-style:normal;font-size:10px;font-weight:600;color:var(--text-faint)}
.d3d .vec-axis.ax-x i{color:#e05a5a}
.d3d .vec-axis.ax-y i{color:#7fb54a}
.d3d .vec-axis.ax-z i{color:#4a8ad4}
.d3d .vec-row>input{flex:1;min-width:0;text-align:right;font-size:11px;padding:2px 5px}
.d3d .empty{padding:12px 8px;color:var(--text-faint);font-size:11px;line-height:1.6}
.d3d .note{margin:5px 0 0;font-size:10px;line-height:1.5;color:var(--text-faint)}
.d3d .addrow{display:flex;flex-wrap:wrap;gap:3px;margin-top:5px}

/* ---------- shots ---------- */
.d3d .shots{display:flex;gap:6px;align-items:flex-end;padding:6px 8px;background:transparent;border-top:1px solid var(--line);overflow-x:auto}
.d3d .shots figure{margin:0;cursor:pointer;text-align:center}
.d3d .shots img{width:54px;height:auto;display:block;border:1px solid var(--line);border-radius:4px;background:var(--bg-field)}
.d3d .shots figcaption{font-size:9px;color:var(--text-faint);margin-top:1px}
.d3d .shotpath{display:flex;align-items:center;gap:4px;margin-left:auto;font-size:10px;max-width:40%}
.d3d .shotpath code{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-faint)}
.d3d .lightbox{position:fixed;inset:0;z-index:60;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;cursor:zoom-out}
.d3d .lightbox img{max-width:92vw;max-height:92vh}
.d3d .rename{width:100%;padding:1px 3px;font:inherit}

/* ---------- inspector tabs ---------- */
/* A quiet segmented control: parameters are grouped so the inspector is not one long list. */
.d3d .tabs{display:flex;gap:2px;padding:3px;margin:6px 8px 10px;border-radius:var(--radius-sm);background:var(--bg-field)}
.d3d .tabs button{flex:1;padding:5px 0;font-size:11px;font-weight:500;background:transparent;color:var(--text-dim);border-radius:5px}
.d3d .tabs button:hover{background:var(--bg-control-hover);color:var(--text)}
.d3d .tabs button.on{background:var(--bg-control);color:var(--text);box-shadow:0 1px 2px rgba(0,0,0,.14)}

/* ---------- export destination ---------- *//* Sits under the project tree: a project-level setting, not a per-action one. */
.d3d .exportdir{display:flex;align-items:center;gap:5px;padding:6px 8px;border-top:1px solid #2f2f2f}
.d3d .exportdir>label{flex:0 0 auto;font-size:10px;color:var(--text-faint);white-space:nowrap}
.d3d .exportdir>input{flex:1;min-width:0;font-size:10px;padding:3px 4px}
/* Native colour input, sized to sit in a parameter row like the other fields. */
.d3d .swatch{flex:1;min-width:0;height:18px;padding:1px;border:1px solid var(--bg-control);border-radius:2px;background:var(--bg-field);cursor:pointer}
.d3d .swatch::-webkit-color-swatch-wrapper{padding:0}
.d3d .swatch::-webkit-color-swatch{border:0;border-radius:1px}
.d3d .hintline{flex:1;font-size:10px;color:var(--text-faint)}

/* ---------- export progress ---------- */
/* A slim bar in the toolbar: exports can take a while and silence reads as a hang. */
.d3d .progress{position:relative;display:flex;align-items:center;gap:6px;flex:0 0 168px;height:14px;padding:0 4px;border:1px solid var(--line);border-radius:2px;background:var(--bg-field);overflow:hidden}
.d3d .progress>i{position:absolute;left:0;top:0;bottom:0;background:var(--sel);opacity:.55;transition:width .15s linear}
.d3d .progress>em{position:relative;margin-left:auto;font:10px/1 "Cascadia Mono",Consolas,ui-monospace,monospace;color:var(--text-dim);font-style:normal}

/* ---------- keyframe switch ---------- */
/*
 * The diamond beside an animatable parameter, as JianYing and Premiere/AE draw it:
 * hollow when the property is constant, outlined when recording is armed, filled when a
 * keyframe sits under the playhead.
 */
.d3d .kf{flex:0 0 14px;width:14px;height:14px;padding:0;display:flex;align-items:center;justify-content:center;background:none;border:0;cursor:pointer;opacity:.75}
.d3d .kf:hover{opacity:1}
.d3d .kf>i{display:block;width:7px;height:7px;transform:rotate(45deg);border:1px solid #7d7d7d;background:transparent;border-radius:1px}
.d3d .kf:hover>i{border-color:#b9b9b9}
.d3d .kf.armed>i{border-color:#6fa8e0;background:rgba(111,168,224,.22)}
.d3d .kf.at-key>i{border-color:#4d9bf5;background:#4d9bf5}
.d3d .kf:focus-visible{outline:1px solid var(--sel);outline-offset:1px}
@media (prefers-color-scheme: light){
  .d3d .kf>i{border-color:#8a8a8a}
  .d3d .kf:hover>i{border-color:#555}
  .d3d .kf.armed>i{border-color:#2f6fae;background:rgba(47,111,174,.18)}
  .d3d .kf.at-key>i{border-color:#2f6fae;background:#2f6fae}
}
/* A parameter row whose property is animated gets a subtle marker, as in JianYing. */
.d3d .vec-field.animated .vec-axis b,.d3d .field.animated>label{color:#8fc0ee}

/* Shown over the panel while the real work happens in the detached window. */
.d3d .detach-mask{position:absolute;inset:0;z-index:40;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(12,15,19,.78);backdrop-filter:blur(2px);cursor:not-allowed}
@media (prefers-color-scheme: light){.d3d .detach-mask{background:rgba(232,236,242,.82)}}
.d3d .detach-card{display:flex;flex-direction:column;align-items:center;gap:10px;max-width:520px;padding:26px 30px;text-align:center;border:1px solid var(--line);border-radius:6px;background:var(--bg);box-shadow:0 16px 48px rgba(0,0,0,.45);cursor:default}
.d3d .detach-badge{display:flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:50%;background:var(--sel);color:#fff}
.d3d .detach-card strong{font-size:15px;font-weight:600}
.d3d .detach-card p{margin:0;font-size:12px;line-height:1.75;color:var(--text-dim)}
.d3d .detach-actions{display:flex;gap:8px;margin-top:6px}
.d3d .detach-actions button{min-width:104px;padding:5px 12px}

/* ---------- splitters ---------- */
/*
 * Every region can be resized by dragging its edge. The hit area is 7px wide but visually a
 * 1px line, so the divider stays quiet while remaining easy to grab.
 */
.d3d .splitter{flex:0 0 5px;position:relative;background:transparent;z-index:5;touch-action:none}
.d3d .splitter::after{content:'';position:absolute;background:var(--line);transition:background .12s}
.d3d .splitter.v{cursor:col-resize}
.d3d .splitter.v::after{top:0;bottom:0;left:2px;width:1px}
.d3d .splitter.h{cursor:row-resize;flex:0 0 5px}
.d3d .splitter.h::after{left:0;right:0;top:2px;height:1px}
.d3d .splitter:hover::after,.d3d .splitter.on::after{background:var(--sel);box-shadow:0 0 0 .5px var(--sel)}
.d3d .splitter.v::before,.d3d .splitter.h::before{content:'';position:absolute;inset:-3px}
.d3d .splitter.v{cursor:col-resize}
.d3d .splitter.h{cursor:row-resize}
.d3d ::-webkit-scrollbar{width:10px;height:10px}
.d3d ::-webkit-scrollbar-thumb{background:#5a5a5a;border-radius:5px}
.d3d ::-webkit-scrollbar-thumb:hover{background:#6e6e6e}
.d3d ::-webkit-scrollbar-track{background:transparent}
`;

/*
 * Panel sizes, persisted like the scene so a working layout survives a reload.
 * Values are pixel sizes for the side columns and a pixel height for the timeline.
 */
const LAYOUT_KEY = 'dsh-3d-director/layout/v1';
const LAYOUT_DEFAULT = { left: 232, right: 300, timeline: 168 };

function loadLayout() {
  try {
    const raw = window.localStorage.getItem(LAYOUT_KEY);
    if (!raw) return { ...LAYOUT_DEFAULT };
    const parsed = JSON.parse(raw);
    return {
      left: Number.isFinite(parsed.left) ? parsed.left : LAYOUT_DEFAULT.left,
      right: Number.isFinite(parsed.right) ? parsed.right : LAYOUT_DEFAULT.right,
      timeline: Number.isFinite(parsed.timeline) ? parsed.timeline : LAYOUT_DEFAULT.timeline,
    };
  } catch {
    return { ...LAYOUT_DEFAULT };
  }
}

function persistLayout(layout) {
  try {
    window.localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    /* a full or blocked storage must not break resizing */
  }
}

/*
 * Detached mode.
 *
 * The panel is opened in a real operating-system window by a small Electron app this plugin
 * launches itself — the same technique dsh-pet uses, because DSH exposes no window API and the
 * Electron Chromium here does not implement Document Picture-in-Picture (verified absent in
 * both headed and headless). The panel only remembers whether such a window is open, so it can
 * show instructions and forward a "focus" command when the sidebar icon is clicked again.
 */
const DETACHED_KEY = 'dsh-3d-director/detached/v1';

function loadDetached() {
  try {
    return window.localStorage.getItem(DETACHED_KEY) === '1';
  } catch {
    return false;
  }
}

function persistDetached(value) {
  try {
    window.localStorage.setItem(DETACHED_KEY, value ? '1' : '0');
  } catch {
    /* ignore */
  }
}

/** Letterbox a shot into an arbitrary box, keeping the export aspect exact. */
function fitShot(hostW, hostH, aspect) {
  if (!hostW || !hostH) return null;
  if (hostW / hostH > aspect) return { width: Math.round(hostH * aspect), height: hostH };
  return { width: hostW, height: Math.round(hostW / aspect) };
}

/**
 * A drag handle sitting between two regions.
 *
 * `axis` picks the direction; `invert` maps a drag back onto the leading region's size, since
 * dragging the right column's handle left must make that column WIDER.
 */
function Splitter({ h, React, axis, invert, value, min, max, onResize }) {
  const [active, setActive] = React.useState(false);

  const start = (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    setActive(true);
    const startPos = axis === 'x' ? event.clientX : event.clientY;
    const startValue = value;
    // Measure the container so the clamp adapts to the current window size.
    const host = event.currentTarget.parentElement;
    const hostSize = host ? (axis === 'x' ? host.clientWidth : host.clientHeight) : 0;

    const move = (e) => {
      const now = axis === 'x' ? e.clientX : e.clientY;
      const delta = (now - startPos) * (invert ? -1 : 1);
      let next = startValue + delta;
      // Leave room for the other regions: never take more than 70% of the row.
      const ceiling = Math.max(min, Math.min(max, hostSize ? hostSize * 0.7 : max));
      next = Math.max(min, Math.min(ceiling, next));
      onResize(Math.round(next));
    };
    const up = () => {
      setActive(false);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return h('div', {
    className: `splitter ${axis === 'x' ? 'v' : 'h'}${active ? ' on' : ''}`,
    onPointerDown: start,
    role: 'separator',
    'aria-orientation': axis === 'x' ? 'vertical' : 'horizontal',
    title: axis === 'x' ? '拖动调整宽度' : '拖动调整高度',
  });
}

function NumberInputRename({ initial, onDone }) {  const [text, setText] = React.useState(initial);
  const finish = (value) => onDone(String(value || '').trim());
  return h('input', {
    className: 'rename',
    autoFocus: true,
    value: text,
    onChange: (event) => setText(event.target.value),
    onBlur: () => finish(text),
    onKeyDown: (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(text);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        onDone(null);
      }
    },
    onClick: (event) => event.stopPropagation(),
  });
}

/* ---------------- panel ---------------- */

/*
 * A controlled numeric field that keeps a draft string while the user types, so "-", "0."
 * and an empty box are not overwritten on every keystroke. Parsing happens on blur/Enter.
 */
function NumberInput({ value, step, axis, onCommit }) {
  const [draft, setDraft] = React.useState(String(value));
  const [editing, setEditing] = React.useState(false);

  React.useEffect(() => {
    if (!editing) setDraft(String(value));
  }, [value, editing]);

  const commit = () => {
    setEditing(false);
    const parsed = Number(draft);
    if (draft.trim() === '' || !Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    if (parsed !== value) onCommit(parsed);
  };

  return h('input', {
    type: 'text',
    inputMode: 'decimal',
    step,
    'aria-label': axis,
    placeholder: axis || undefined,
    value: draft,
    onFocus: () => setEditing(true),
    onChange: (event) => setDraft(event.target.value),
    onBlur: commit,
    onKeyDown: (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commit();
        event.currentTarget.blur();
      } else if (event.key === 'Escape') {
        setDraft(String(value));
        setEditing(false);
        event.currentTarget.blur();
      }
    },
  });
}

/**
 * The keyframe switch shown beside every animatable parameter.
 *
 * This is the interaction JianYing and Premiere/AE share: a diamond (or stopwatch) per
 * property that arms keyframe recording. Clicking it ON immediately stores the current value
 * at the playhead — the anchor keyframe — and from then on any edit to that property writes a
 * keyframe at the playhead instead of changing a constant.
 *
 * Three visual states, mirroring what those editors show:
 *   off          hollow grey   — the property is constant
 *   armed        hollow blue   — recording is on, but no key at this time
 *   on-key       filled blue   — a keyframe exists at the playhead
 */
function KeySwitch({ h, active, atKey, onClick, title }) {
  const state = atKey ? 'at-key' : active ? 'armed' : '';
  return h(
    'button',
    {
      type: 'button',
      className: `kf ${state}`.trim(),
      onClick: (event) => {
        event.stopPropagation();
        onClick();
      },
      title,
      'aria-pressed': active,
      'aria-label': title,
    },
    h('i', null),
  );
}

function Director() {
  const [scene, setScene] = React.useState(() => loadScene() || seedScene());
  const [selected, setSelected] = React.useState(null);
  const [view, setView] = React.useState('free');
  const [showFrame, setShowFrame] = React.useState(true);
  const [status, setStatus] = React.useState({ text: '', bad: false });
  const [busy, setBusy] = React.useState('');
  /*
   * Export progress, separate from `busy`.
   *
   * `busy` only says which action is running; a long render needs to report how far along it
   * is. `done`/`total` drive the progress bar, and `label` names the phase (rendering frames vs
   * encoding), because the two halves have very different costs.
   */
  const [progress, setProgress] = React.useState(null);
  /*
   * Where exports are written, relative to the workspace. Empty means the default
   * `.dsh-3d-shots` folder, so existing behaviour is unchanged for anyone who never sets it.
   */
  const [exportDir, setExportDir] = React.useState(() => {
    try {
      return window.localStorage.getItem('dsh-3d-director/exportDir/v1') || '';
    } catch {
      return '';
    }
  });

  React.useEffect(() => {
    try {
      window.localStorage.setItem('dsh-3d-director/exportDir/v1', exportDir);
    } catch {
      /* a full or blocked storage must not break exporting */
    }
  }, [exportDir]);
  const [gizmoMode, setGizmoMode] = React.useState('translate');
  /*
   * Inspector tabs. Properties are grouped by what they do rather than listed in one long
   * column, so the panel stops being a wall of numbers. `selectedTab` is per selection so
   * switching objects keeps the group you were looking at.
   */
  const [inspectorTab, setInspectorTab] = React.useState('transform');
  const [time, setTime] = React.useState(0);
  const [playing, setPlaying] = React.useState(false);
  const [showTimeline, setShowTimeline] = React.useState(true);
  // Left rail can be hidden to give the stage the whole width, as editors do.
  const [showLeft, setShowLeft] = React.useState(true);
  // Detached mode renders the same panel into a floating window instead of the main column.
  const [detached, setDetached] = React.useState(() => loadDetached());
  // Region sizes are user-owned state so every panel can be resized by dragging its edge.
  const [layout, setLayout] = React.useState(() => loadLayout());
  const [layoutHeight, setLayoutHeight] = React.useState(900);

  React.useEffect(() => {
    const timer = window.setTimeout(() => persistLayout(layout), 250);
    return () => window.clearTimeout(timer);
  }, [layout]);

  React.useEffect(() => {
    const measure = () => setLayoutHeight(window.innerHeight || 900);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const resizePart = (part) => (value) => setLayout((current) => ({ ...current, [part]: value }));

  React.useEffect(() => {
    persistDetached(detached);
  }, [detached]);

  /*
   * Detach / restore.
   *
   * "Detach" opens a real OS window: the host launches a small Electron app of its own, the
   * same technique dsh-pet uses, because DSH exposes no window API. The main panel then shows
   * a placeholder telling the user the window is elsewhere, and clicking the sidebar icon
   * brings that window forward instead of opening a second one.
   */
  const [detachBusy, setDetachBusy] = React.useState(false);

  const callPopout = async (action) => {
    const res = await fetch(POPOUT_ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.error) throw new Error(payload.error || `HTTP ${res.status}`);
    return payload;
  };

  const openDetached = async () => {
    setDetachBusy(true);
    try {
      const result = await callPopout('open');
      setDetached(true);
      setStatus({
        text: result.already ? '独立窗口已在运行，已为你聚焦' : '已弹出为独立窗口',
        bad: false,
      });
    } catch (error) {
      setStatus({ text: `弹出失败：${(error && error.message) || error}`, bad: true });
    } finally {
      setDetachBusy(false);
    }
  };

  const closeDetached = async () => {
    setDetachBusy(true);
    try {
      await callPopout('close');
      setDetached(false);
      setStatus({ text: '已收回主面板', bad: false });
    } catch (error) {
      setStatus({ text: `收回失败：${(error && error.message) || error}`, bad: true });
    } finally {
      setDetachBusy(false);
    }
  };

  /*
   * Re-selecting the sidebar entry while detached should focus the window, not open another.
   * The host remounts this panel on every selection, so a mount with detached already true is
   * exactly that gesture.
   */
  React.useEffect(() => {
    if (!detached) return undefined;
    let alive = true;
    callPopout('open')
      .then((result) => {
        if (!alive) return;
        setStatus({ text: result.already ? '独立窗口已在前台' : '已弹出为独立窗口', bad: false });
      })
      .catch(() => {
        /* the window may have been closed by its own controls; stay quiet here */
      });
    return () => {
      alive = false;
    };
    // Only on mount: this effect exists to raise an already-detached window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /*
   * Clicking the sidebar icon while detached must bring the window forward instead of opening
   * another copy. That is handled by the mount effect above.
   */
  const raiseFloat = () => {};
  void raiseFloat;

  const [fatal, setFatal] = React.useState('');
  // Refs filled by the renderer effect are not reactive; this flag makes the free-view
  // notice appear on first paint instead of only after some later state change.
  const [viewerReady, setViewerReady] = React.useState(false);
  /*
   * Bumped every time a fresh three.js scene is built.
   *
   * The effects that populate the scene depend on the data they render, not on the scene
   * object itself. When the editor was unmounted and rebuilt (a detach round-trip) their
   * dependencies were unchanged, so they never re-ran and the new scene stayed empty. This
   * counter is the missing dependency: a new scene means everything must be re-populated.
   */
  const [sceneEpoch, setSceneEpoch] = React.useState(0);
  const [resolution, setResolution] = React.useState(1024);
  const [shots, setShots] = React.useState([]);
  const [lastDir, setLastDir] = React.useState('');
  const [preview, setPreview] = React.useState(null);
  const [renaming, setRenaming] = React.useState(null);

  const boxRef = React.useRef(null);
  const rendererRef = React.useRef(null);
  const sceneRef = React.useRef(null);
  const freeCamRef = React.useRef(null);
  const controlsRef = React.useRef(null);
  // Survives a stage rebuild: the free-camera pose the user had orbited to.
  const freePoseRef = React.useRef(null);
  const objectsRef = React.useRef(new Map());
  const dragRef = React.useRef(null);
  const pathRef = React.useRef(null);
  const exportingRef = React.useRef(false);
  const gizmoRef = React.useRef(null);
  const viewRef = React.useRef(view);
  const stateRef = React.useRef(scene);
  // Pointer handlers run outside render, so the playhead time is mirrored into a ref.
  const timeRef = React.useRef(time);

  viewRef.current = view;
  stateRef.current = scene;
  timeRef.current = time;

  /* Autosave, debounced so dragging does not write on every pointer move. */
  React.useEffect(() => {
    if (!scene) return undefined;
    const timer = window.setTimeout(() => persistScene(scene), 400);
    return () => window.clearTimeout(timer);
  }, [scene]);

  /*
   * Single-level undo. Blocking edits (add / delete / posing) push a snapshot;
   * continuous drags are committed once, on pointer release, by commitDrag().
   */
  const undoRef = React.useRef([]);
  const pushUndo = (snapshot) => {
    undoRef.current.push(snapshot);
    if (undoRef.current.length > 40) undoRef.current.shift();
  };
  const undo = () => {
    const previous = undoRef.current.pop();
    if (!previous) {
      setStatus({ text: '没有可撤销的操作。', bad: false });
      return;
    }
    setScene(previous);
    setStatus({ text: '已撤销。', bad: false });
  };

  /* Edits record the pre-change scene so undo can restore it exactly. */
  const edit = (mutate) =>
    setScene((current) => {
      pushUndo(current);
      return mutate(current);
    });

  React.useEffect(() => {
    const onKey = (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
      const target = event.target;
      const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');
      if (typing) return;
      event.preventDefault();
      undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo]);

  /*
   * The active camera shown in the inspector is sampled at the playhead, for the same reason
   * the selected object is: an animated camera must report the pose the viewport is drawing,
   * not the stored constant. Writes still go through patchCamera onto the track.
   */
  const activeCameraBase = scene.cameras.find((c) => c.id === scene.activeCamera) || scene.cameras[0] || null;
  const activeCamera = sampledCamera(scene, activeCameraBase, time);

  /* Playback: one requestAnimationFrame loop drives the playhead from the clock. */
  React.useEffect(() => {
    if (!playing) return undefined;
    const duration = scene.duration || 5;
    let raf = 0;
    let last = performance.now();
    const tick = (now) => {
      const dt = (now - last) / 1000;
      last = now;
      setTime((current) => {
        const next = current + dt;
        if (next >= duration) {
          setPlaying(false);
          return duration;
        }
        return next;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, scene.duration]);

  const camFor = () => {
    const s = stateRef.current;
    const base = s.cameras.find((c) => c.id === s.activeCamera) || s.cameras[0];
    const def = sampledCamera(s, base, timeRef.current);
    return viewRef.current === 'cam' && def ? cameraObject(def) : freeCamRef.current;
  };

  /* three.js lifecycle */
  React.useEffect(() => {
    const host = boxRef.current;
    if (!host) return undefined;

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    } catch (error) {
      setFatal(`当前浏览器无法创建 WebGL 上下文：${(error && error.message) || error}`);
      return undefined;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    host.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const sc = new THREE.Scene();
    /*
     * The stage is always a dark room, in both themes.
     *
     * A light-grey viewport was the single biggest reason the panel looked washed out: the
     * greybox models are near-white, so on a light background they vanished instead of reading
     * as forms. Keeping the room dark puts the *scene* in focus and makes the surrounding
     * chrome recede, which is what a viewfinder should do regardless of the UI theme.
     */
    const palette = {
      bg: 0x11141b,
      grid: 0x2b3342,
      gridSoft: 0x1e242f,
      ground: 0x171c26,
    };
    sc.background = new THREE.Color(palette.bg);
    sceneRef.current = sc;

    const grid = new THREE.GridHelper(40, 40, palette.grid, palette.gridSoft);
    grid.position.y = 0.002;
    sc.add(grid);

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(60, 60),
      new THREE.MeshStandardMaterial({ color: palette.ground, roughness: 1, metalness: 0 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.002;
    sc.add(ground);

    /*
     * Three-point-ish lighting: a soft warm key from the front-right, a cool rim from behind,
     * and enough ambient to keep shadow faces readable. The rim is what stops the greybox from
     * blending into the dark background — without it the silhouettes disappear.
     */
    const ambient = new THREE.AmbientLight(0xffffff, 0.85);
    sc.add(ambient);
    const key = new THREE.DirectionalLight(0xfff2e0, 2.2);
    key.position.set(6, 9, 5);
    sc.add(key);
    const fill = new THREE.DirectionalLight(0x9dc4ff, 0.55);
    fill.position.set(-7, 4, -6);
    sc.add(fill);
    const rim = new THREE.DirectionalLight(0xcfe0ff, 1.1);
    rim.position.set(-3, 6, -9);
    sc.add(rim);
    sc.userData.key = key;
    sc.userData.palette = palette;
    /*
     * Only the grid and ground are hidden for a pass. An earlier version hid every entry
     * here, which included the lights and rendered every export pitch black.
     */
    [grid, ground].forEach((helper) => {
      helper.userData.helper = true;
    });

    const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 500);
    /*
     * Start far enough back that the scene AND the shot camera standing beside it are both
     * inside the frame; from a closer default the camera indicator sits off-screen and the
     * user has no way to see or reason about where their shot camera is.
     *
     * If this scene is being rebuilt — the editor was unmounted for a detach round-trip — the
     * pose the user had orbited to is reused. Snapping back to the default framing would make
     * the panel look like it had changed its contents.
     */
    const savedPose = freePoseRef.current;
    cam.position.set(9.5, 6.2, 11);
    if (savedPose) cam.position.copy(savedPose.position);
    freeCamRef.current = cam;

    const controls = new OrbitControls(cam, renderer.domElement);
    controls.target.set(0.7, 1, 0);
    if (savedPose) controls.target.copy(savedPose.target);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI / 2 - 0.03;
    controlsRef.current = controls;
    // Expose the live pose so a rebuild can restore it and a test can assert on it.
    const rememberPose = () => {
      const pose = { position: cam.position.clone(), target: controls.target.clone() };
      freePoseRef.current = pose;
      window.__d3dCamPose = { position: pose.position.toArray(), target: pose.target.toArray() };
    };
    rememberPose();
    controls.addEventListener('end', rememberPose);

    let raf = 0;
    /*
     * One owner for the drawing-buffer size.
     *
     * The canvas used to be resized from both a ResizeObserver and the animation loop. During
     * a splitter drag both fired every frame with slightly different values, and each
     * setSize() reallocates and clears the buffer — that double resize is what made the
     * viewport flash. Sizing now happens here, once per frame, and only when the rounded
     * dimensions actually differ.
     */
    const sized = { w: 0, h: 0 };
    const applySize = (w, hgt) => {
      if (sized.w === w && sized.h === hgt) return;
      sized.w = w;
      sized.h = hgt;
      renderer.setSize(w, hgt, false);
      cam.aspect = w / hgt;
      cam.updateProjectionMatrix();
    };

    const loop = () => {
      raf = requestAnimationFrame(loop);
      controls.update();
      // Skip frames while an export is swapping materials on this same scene.
      if (exportingRef.current) return;

      const rect = host.getBoundingClientRect();
      const w = Math.max(1, Math.floor(rect.width));
      const hgt = Math.max(1, Math.floor(rect.height));
      applySize(w, hgt);

      const s = stateRef.current;
      const def = sampledCamera(s, s.cameras.find((c) => c.id === s.activeCamera) || s.cameras[0], timeRef.current);
      const camView = viewRef.current === 'cam' && def;

      if (camView) {
        /*
         * Letterbox the shot instead of stretching it: the frame must occupy exactly the
         * aspect the export will have, so what the user composes is what gets rendered.
         */
        const shotAspect = def.aspect || 1.7778;
        const viewAspect = w / hgt;
        let vw = w;
        let vh = hgt;
        if (viewAspect > shotAspect) {
          vw = Math.round(hgt * shotAspect);
          vh = hgt;
        } else {
          vw = w;
          vh = Math.round(w / shotAspect);
        }
        const vx = Math.round((w - vw) / 2);
        const vy = Math.round((hgt - vh) / 2);

        // Clear the whole canvas first: the letterbox bars must not keep an older frame,
        // which happens as soon as the aspect changes and the drawn rect shrinks.
        /*
         * The letterbox is painted in the stage's own background colour, not a separate black.
         *
         * With a near-black bar the framing read as a heavy black border around the shot — the
         * single most "unfinished" looking element on screen. Using the same colour as the
         * viewport makes the bars disappear into the stage, so the shot simply floats.
         */
        const bar = sc.userData.palette ? sc.userData.palette.bg : 0x11141b;
        renderer.setScissorTest(false);
        renderer.setViewport(0, 0, w, hgt);
        renderer.setClearColor(bar, 1);
        renderer.clear();

        renderer.setScissorTest(true);
        renderer.setViewport(vx, vy, vw, vh);
        renderer.setScissor(vx, vy, vw, vh);
        renderer.setClearColor(bar, 1);
        renderer.clear();
        renderer.render(sc, cameraObject({ ...def, aspect: shotAspect }));
        renderer.setScissorTest(false);
        renderer.setViewport(0, 0, w, hgt);
      } else {
        renderer.setViewport(0, 0, w, hgt);
        renderer.render(sc, freeCamRef.current);
      }
    };

    /*
     * The observer no longer resizes anything — the loop owns that. It only records that a
     * change happened, so the next frame repaints even if the tab was throttled.
     */
    let pending = true;
    const ro = new ResizeObserver(() => {
      pending = true;
    });
    ro.observe(host);
    void pending;
    loop();
    setViewerReady(true);
    // Announce the new scene so the population effects run against it.
    setSceneEpoch((n) => n + 1);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.dispose();
      disposeTree(sc);
      renderer.dispose();
      renderer.domElement.remove();
      rendererRef.current = null;
      sceneRef.current = null;
      /*
       * Every mesh cache belongs to the scene that was just disposed. Leaving them populated
       * made a rebuilt scene believe its objects already existed, so it updated meshes that
       * were no longer attached to anything and drew an empty viewport.
       */
      objectsRef.current.clear();
      shapeKeyRef.current.clear();
      pathRef.current = null;
      gizmoRef.current = null;
      // The pose is deliberately NOT cleared: it is the state a rebuild must restore.
    };
    /*
     * `detached` belongs here: the editor is unmounted while the detached window owns the
     * scene, which tears the canvas out of the DOM. Without re-running on the way back the
     * viewport stayed blank after every detach round-trip.
     */
  }, [detached]);

  /*
   * Object graph sync.
   *
   * Meshes are updated in place whenever their id survives, because the gizmo holds a live
   * reference to the mesh it is dragging: rebuilding on every transform made the handle
   * fight a detached object and the transform snapped back. A rebuild is reserved for the
   * shape-defining properties (kind, pose, tone), which cannot be applied incrementally.
   */
  const shapeKeyRef = React.useRef(new Map());
  React.useEffect(() => {
    const sc = sceneRef.current;
    if (!sc) return;

    /*
     * Animation is applied here, at the single point where scene data becomes meshes. Each
     * object's static values are its pose when the property has no track, so a scene without
     * animation renders exactly as authored.
     */
    const animated = scene.objects.map((o) => {
      const sampled = sampleObjectTracks(scene, 'object', o.id, time);
      return Object.keys(sampled).length ? { ...o, ...sampled } : o;
    });

    const seen = new Set();
    for (const o of animated) {
      seen.add(o.id);
      /*
       * Surface appearance cannot be applied in place on an existing material reliably
       * (transparency and emissive change how the mesh is sorted and lit), so a change to the
       * colour or finish rebuilds the mesh — the same rule already used for kind and pose.
       */
      const shapeKey = `${o.kind}|${o.pose || ''}|${surfaceKey(o)}`;
      const existing = objectsRef.current.get(o.id);
      const needsRebuild = !existing || shapeKeyRef.current.get(o.id) !== shapeKey;

      if (needsRebuild) {
        if (existing) {
          sc.remove(existing);
          disposeTree(existing);
        }
        const mesh = buildObject(o);
        sc.add(mesh);
        objectsRef.current.set(o.id, mesh);
        shapeKeyRef.current.set(o.id, shapeKey);
        continue;
      }

      const [sx, sy, sz] = objectScale(o);
      existing.position.set(o.pos[0], o.pos[1], o.pos[2]);
      existing.rotation.set((o.rot[0] || 0) * RAD, (o.rot[1] || 0) * RAD, (o.rot[2] || 0) * RAD);
      existing.scale.set(sx, sy, sz);
      // Opacity and tone are animation properties too, so they are applied every frame.
      const opacity = typeof o.opacity === 'number' ? o.opacity : 1;
      existing.traverse((child) => {
        if (!child.isMesh) return;
        const mat = child.material;
        if (!mat) return;
        if (mat.opacity !== opacity) {
          mat.opacity = opacity;
          mat.transparent = opacity < 1;
          mat.needsUpdate = true;
        }
      });
      // Trimmed depth/seg passes read this; keep it true even without a rebuild.
      existing.userData.id = o.id;
    }

    for (const [id, mesh] of [...objectsRef.current]) {
      if (seen.has(id)) continue;
      sc.remove(mesh);
      disposeTree(mesh);
      objectsRef.current.delete(id);
      shapeKeyRef.current.delete(id);
    }

    const light = sc.userData.key;
    if (light) {
      const lightAnim = sampleObjectTracks(scene, 'light', 'light', time);
      const azimuth = lightAnim.light ? lightAnim.light[0] : scene.light.azimuth;
      const el = (scene.light.elevation * Math.PI) / 180;
      const az = (azimuth * Math.PI) / 180;
      light.position.set(Math.cos(el) * Math.sin(az) * 12, Math.sin(el) * 12, Math.cos(el) * Math.cos(az) * 12);
      light.intensity = scene.light.intensity;
    }
  }, [scene.objects, scene.light, scene.tracks, time, fatal, sceneEpoch]);

  /*
   * Camera visualisation. Without it the free view cannot show where a shot camera sits or
   * where its recorded keyframes go, which makes authoring a camera move guesswork.
   *
   * It is hidden outright in the camera view: standing at the shot position, the marker and
   * its cone render into the frame and would leak into what the user is composing.
   */
  React.useEffect(() => {
    const sc = sceneRef.current;
    if (!sc) return;

    const group = new THREE.Group();
    group.userData.helper = true;
    // Standing inside a shot, the markers have no navigational value — only occlusion.
    group.visible = view !== 'cam';
    sc.add(group);

    for (const def of scene.cameras) {
      const isActive = def.id === scene.activeCamera;
      const tint = isActive ? 0x3b82f6 : 0x6b7c8f;
      const origin = new THREE.Vector3(def.pos[0], def.pos[1], def.pos[2]);
      const aim = new THREE.Vector3(def.target[0], def.target[1], def.target[2]);
      const forward = aim.clone().sub(origin);
      if (forward.lengthSq() < 1e-6) forward.set(0, 0, -1);
      forward.normalize();

      /*
       * A fixed-size symbol rather than a CameraHelper: the helper draws the shot's real
       * frustum, which becomes enormous whenever the camera sits close to the viewer.
       */
      const body = new THREE.Mesh(
        new THREE.BoxGeometry(0.34, 0.24, 0.42),
        new THREE.MeshBasicMaterial({ color: tint, transparent: true, opacity: 0.55 }),
      );
      body.position.copy(origin);
      body.lookAt(aim);
      body.userData.helper = true;
      group.add(body);

      const slant = 0.62;
      const halfW = 0.24 * Math.tan(((def.fov || 40) * Math.PI) / 360);
      const tip = origin.clone().addScaledVector(forward, slant);
      const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0));
      if (right.lengthSq() < 1e-6) right.set(1, 0, 0);
      right.normalize();
      const up = new THREE.Vector3().crossVectors(right, forward).normalize();
      const corners = [
        tip.clone().addScaledVector(right, -halfW * slant).addScaledVector(up, -halfW * slant),
        tip.clone().addScaledVector(right, halfW * slant).addScaledVector(up, -halfW * slant),
        tip.clone().addScaledVector(right, halfW * slant).addScaledVector(up, halfW * slant),
        tip.clone().addScaledVector(right, -halfW * slant).addScaledVector(up, halfW * slant),
      ];
      const edges = [];
      for (const corner of corners) edges.push(origin.clone(), corner);
      for (let i = 0; i < 4; i += 1) edges.push(corners[i], corners[(i + 1) % 4]);
      const cone = new THREE.LineSegments(
        new THREE.BufferGeometry().setFromPoints(edges),
        new THREE.LineBasicMaterial({ color: tint }),
      );
      cone.userData.helper = true;
      group.add(cone);

      // Keyframe path: a polyline plus a dot per key, so the move is legible in the scene.
      const keys = def.keys || [];
      if (keys.length) {
        const points = keys.map((k) => new THREE.Vector3(k.pos[0], k.pos[1], k.pos[2]));
        if (points.length >= 2) {
          const line = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(points),
            new THREE.LineBasicMaterial({ color: 0xf0a83a, linewidth: 2 }),
          );
          line.userData.helper = true;
          group.add(line);
        }
        for (const key of keys) {
          const dot = new THREE.Mesh(
            new THREE.SphereGeometry(0.14, 14, 12),
            new THREE.MeshBasicMaterial({ color: 0xf0a83a }),
          );
          dot.position.set(key.pos[0], key.pos[1], key.pos[2]);
          dot.userData.helper = true;
          group.add(dot);

          // A short aim line shows which way that key looks.
          const aimDir = new THREE.Vector3(
            key.target[0] - key.pos[0],
            key.target[1] - key.pos[1],
            key.target[2] - key.pos[2],
          );
          if (aimDir.lengthSq() > 1e-6) aimDir.normalize().multiplyScalar(1.1 + aimDir.length() * 0);
          const aim = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints([
              new THREE.Vector3(key.pos[0], key.pos[1], key.pos[2]),
              new THREE.Vector3(key.pos[0], key.pos[1], key.pos[2]).add(aimDir),
            ]),
            new THREE.LineDashedMaterial({ color: 0xf0a83a, dashSize: 0.18, gapSize: 0.12 }),
          );
          aim.computeLineDistances();
          aim.userData.helper = true;
          group.add(aim);
        }
      }
    }

    return () => {
      sc.remove(group);
      disposeTree(group);
      group.traverse((child) => {
        child.geometry?.dispose?.();
        if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose?.());
        else child.material?.dispose?.();
      });
    };
  }, [scene.cameras, scene.activeCamera, view, fatal, sceneEpoch]);

  /*
   * Object gizmo. TransformControls moves the real mesh; while it is attached it owns the
   * pointer, so the drag-to-pick handler below must stand down.
   */
  React.useEffect(() => {
    const renderer = rendererRef.current;
    const sc = sceneRef.current;
    if (!renderer || !sc) return undefined;

    const gizmo = new TransformControls(freeCamRef.current, renderer.domElement);
    const helper = typeof gizmo.getHelper === 'function' ? gizmo.getHelper() : gizmo;
    helper.userData.helper = true;
    sc.add(helper);
    gizmoRef.current = gizmo;

    gizmo.addEventListener('dragging-changed', (event) => {
      if (controlsRef.current) controlsRef.current.enabled = !event.value;
      if (event.value) gizmoRef.current.__before = stateRef.current;
    });

    // Write the transform back into scene state so the inspector and exports agree.
    gizmo.addEventListener('objectChange', () => {
      const target = gizmo.object;
      const id = target && target.userData ? target.userData.id : null;
      if (!id) return;
      const nextScale = [round(target.scale.x), round(target.scale.y), round(target.scale.z)];
      const at = timeRef.current;
      setScene((s) => {
        const moved = {
          pos: [round(target.position.x), round(target.position.y), round(target.position.z)],
          rot: [
            round((target.rotation.x * 180) / Math.PI),
            round((target.rotation.y * 180) / Math.PI),
            round((target.rotation.z * 180) / Math.PI),
          ],
          scale: nextScale,
        };
        let next = {
          ...s,
          objects: s.objects.map((o) => (o.id === id ? { ...o, ...moved } : o)),
        };
        /*
         * Dragging a handle is editing the parameter, so an armed property records a keyframe
         * here exactly as a typed value does. The gizmo moves all three at once, so only the
         * armed ones are written.
         */
        for (const propKey of ['pos', 'rot', 'scale']) {
          next = writeAnimated(next, 'object', id, propKey, moved[propKey], at) || next;
        }
        return next;
      });
    });

    gizmo.addEventListener('mouseUp', () => {
      const before = gizmoRef.current && gizmoRef.current.__before;
      if (before) {
        pushUndo(before);
        gizmoRef.current.__before = null;
      }
    });

    return () => {
      gizmo.detach();
      gizmo.dispose();
      sc.remove(helper);
      gizmoRef.current = null;
    };
    /*
     * `detached` is a dependency because the stage is unmounted while the detached window
     * holds the scene: the host ref is null then, so this effect must run again when the
     * editor comes back or the viewport would stay permanently blank.
     */
  }, [fatal, detached]);

  /* Attach the gizmo to whichever object is selected, and only in free view. */
  React.useEffect(() => {
    const gizmo = gizmoRef.current;
    if (!gizmo) return;
    const mesh = selected ? objectsRef.current.get(selected) : null;
    if (mesh && view === 'free') {
      gizmo.attach(mesh);
      gizmo.setMode(gizmoMode);
    } else {
      gizmo.detach();
    }
  }, [selected, view, gizmoMode, scene.objects, sceneEpoch]);

  /*
   * Motion path for the selected object, drawn in the free view.
   *
   * The curve is a centripetal catmull-rom through the position keyframes, and every keyframe
   * is marked on it. Alt-clicking the curve inserts a keyframe at THAT point, and its time is
   * derived by inverting the arc-length <-> time mapping, so the new key plays at the instant
   * the object actually arrives there. Alt-clicking an existing point removes it.
   */
  React.useEffect(() => {
    const sc = sceneRef.current;
    if (!sc) return undefined;

    const group = new THREE.Group();
    group.userData.helper = true;
    sc.add(group);

    const track = selected && scene.tracks ? scene.tracks[trackKey('object', selected, 'pos')] : null;
    if (track && track.length >= 2 && view === 'free') {
      const path = buildPath(track);
      if (path) {
        const geometry = new THREE.BufferGeometry().setFromPoints(
          Array.from({ length: 97 }, (_, i) => path.curve.getPointAt(i / 96)),
        );
        const line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: 0x22d3ee }));
        line.userData.helper = true;
        group.add(line);

        for (const kf of track) {
          const dot = new THREE.Mesh(
            new THREE.SphereGeometry(0.09, 12, 10),
            new THREE.MeshBasicMaterial({ color: 0x22d3ee }),
          );
          dot.position.set(kf.v[0], kf.v[1], kf.v[2]);
          dot.userData.helper = true;
          group.add(dot);
        }
        pathRef.current = { path, track };
      }
    } else {
      pathRef.current = null;
    }

    return () => {
      pathRef.current = null;
      sc.remove(group);
      disposeTree(group);
    };
  }, [selected, scene.tracks, view, fatal, sceneEpoch]);

  /* Alt-click on the motion curve adds a keyframe; alt-click on a point removes it. */
  React.useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return undefined;
    const el = renderer.domElement;

    /*
     * Pick in SCREEN space, not by intersecting a ground plane: the curve lives at whatever
     * height the keyframes do, so a plane test misses it. Project dense samples and take the
     * nearest one to the pointer, which is exactly what the user is aiming at.
     */
    const onPathClick = (event) => {
      const info = pathRef.current;
      if (!info || !event.altKey) return;
      const rect = el.getBoundingClientRect();
      const cam = freeCamRef.current;
      if (!cam) return;
      // Projecting needs an up-to-date view inverse; OrbitControls writes it lazily.
      cam.updateMatrixWorld();
      cam.matrixWorldInverse.copy(cam.matrixWorld).invert();

      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const projected = new THREE.Vector3();
      let best = null;
      const samples = 240;
      for (let i = 0; i <= samples; i += 1) {
        const f = i / samples;
        info.path.curve.getPointAt(f, projected);
        projected.project(cam);
        const sx = ((projected.x + 1) / 2) * rect.width;
        const sy = ((1 - projected.y) / 2) * rect.height;
        const d = Math.hypot(sx - px, sy - py);
        if (!best || d < best.d) best = { d, f };
      }
      // 14 px is a comfortable click tolerance on a 1px curve.
      if (!best || best.d > 14) return;

      const at = info.path.curve.getPointAt(best.f);
      const t = timeAtArcFraction(info.path, info.track, best.f);
      setScene((s) => {
        const key = trackKey('object', selected, 'pos');
        const frames = s.tracks && s.tracks[key] ? s.tracks[key] : [];
        // A click this close to an existing key removes it instead of stacking a duplicate.
        const near = frames.findIndex(
          (k) => Math.hypot(k.v[0] - at.x, k.v[1] - at.y, k.v[2] - at.z) < 0.3 || Math.abs(k.t - t) < 0.04,
        );
        if (near >= 0) {
          if (frames.length <= 2) return s; // a path needs two points
          return { ...s, tracks: { ...s.tracks, [key]: frames.filter((_, i) => i !== near) } };
        }
        const value = [round(at.x), round(at.y), round(at.z)];
        const next = [...frames, { t, v: value, ease: 'easeInOut' }].sort((a, b) => a.t - b.t);
        return { ...s, tracks: { ...s.tracks, [key]: next } };
      });
      setStatus({ text: `轨迹上已插入关键帧（t=${t.toFixed(2)}s）`, bad: false });
    };

    el.addEventListener('click', onPathClick);
    return () => el.removeEventListener('click', onPathClick);
  }, [selected]);

  /* picking and drag */
  React.useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return undefined;
    const el = renderer.domElement;
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const hit = new THREE.Vector3();

    const aim = (event) => {
      const rect = el.getBoundingClientRect();
      ndc.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      ray.setFromCamera(ndc, camFor());
    };

    const onDown = (event) => {
      if (event.button !== 0) return;
      // The gizmo owns the pointer while it is attached; picking would fight it.
      const gizmo = gizmoRef.current;
      if (gizmo && gizmo.dragging) return;
      aim(event);
      const hits = ray.intersectObjects([...objectsRef.current.values()], true);
      const found = hits.find((x) => x.object.userData.ownerId);
      if (!found) {
        /*
         * Alt-click is reserved for editing the motion curve, which requires a selection.
         * Clearing it here would remove the very path the user is trying to click on.
         */
        if (!event.altKey) setSelected(null);
        return;
      }
      const id = found.object.userData.ownerId;
      setSelected(id);
      // A gizmo handle takes over from here; the drag handler would double-move the object.
      if (gizmo && gizmo.axis) return;
      const mesh = objectsRef.current.get(id);
      if (!mesh) return;
      plane.constant = -mesh.position.y;
      if (ray.ray.intersectPlane(plane, hit)) {
        // Snapshot here, not per move: one drag is one undoable action.
        dragRef.current = { id, offset: mesh.position.clone().sub(hit), before: stateRef.current };
        controlsRef.current.enabled = false;
      }
    };

    const onMove = (event) => {
      const drag = dragRef.current;
      if (!drag) return;
      aim(event);
      if (!ray.ray.intersectPlane(plane, hit)) return;
      const next = hit.clone().add(drag.offset);
      const snap = event.shiftKey ? 0.25 : 0;
      const q = (v) => (snap ? Math.round(v / snap) * snap : round(v));
      const x = q(next.x);
      const z = q(next.z);
      const at = timeRef.current;
      setScene((s) => {
        const current = s.objects.find((o) => o.id === drag.id);
        // Skip identical positions so a still pointer does not churn React state.
        if (!current || (current.pos[0] === x && current.pos[2] === z)) return s;
        let nextState = {
          ...s,
          objects: s.objects.map((o) => (o.id === drag.id ? { ...o, pos: [x, o.pos[1], z] } : o)),
        };
        // An animated object is drawn from its track: write there or the move is undone.
        nextState = writeAnimated(nextState, 'object', drag.id, 'pos', [x, current.pos[1], z], at) || nextState;
        return nextState;
      });
    };

    const onUp = () => {
      const drag = dragRef.current;
      dragRef.current = null;
      if (controlsRef.current) controlsRef.current.enabled = true;
      if (!drag) return;
      const moved = stateRef.current.objects.find((o) => o.id === drag.id);
      const before = drag.before.objects.find((o) => o.id === drag.id);
      if (moved && before && (moved.pos[0] !== before.pos[0] || moved.pos[2] !== before.pos[2])) {
        pushUndo(drag.before);
      }
    };

    el.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      el.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    // Rebind after a detach round-trip: the canvas element is recreated with the stage.
  }, [fatal, detached]);

  /*
   * Arming a property for keyframe recording — the diamond next to each parameter.
   *
   * Turning it ON stores the property's current value as a keyframe at the playhead, which is
   * the anchor every animation needs; without it the first edit would have nothing to
   * interpolate from. Turning it OFF deletes the whole track, matching how these editors
   * treat the switch as "this property is animated".
   */
  const keyframeSwitch = (kind, item, prop) => {
    const trackPath = trackKey(kind, item.id, prop.key);
    const track = (scene.tracks && scene.tracks[trackPath]) || [];
    const active = track.length > 0;
    const atKey = active && track.some((k) => Math.abs(k.t - time) < 1e-3);
    const label = `${prop.label}${active ? '（已开启关键帧记录）' : '（关闭中）'}`;

    return h(KeySwitch, {
      h,
      active,
      atKey,
      title: active
        ? atKey
          ? `${label} · 当前时刻已有关键帧，点击可移除整条轨道`
          : `${label} · 点此在当前时刻打关键帧，或直接改数值自动打点`
        : `${label} · 点击开启，立即在当前时刻打第一个关键帧`,
      onClick: () => {
        if (active) {
          edit((s) => {
            const next = { ...(s.tracks || {}) };
            delete next[trackPath];
            return { ...s, tracks: next };
          });
          setStatus({ text: `已关闭「${item.name}」的${prop.label}关键帧记录`, bad: false });
          return;
        }
        edit((s) => ({
          ...s,
          tracks: {
            ...(s.tracks || {}),
            [trackPath]: [{ t: time, v: prop.read(item), ease: 'easeInOut' }],
          },
        }));
        setStatus({ text: `已开启「${item.name}」的${prop.label}关键帧记录，改参数会自动打点`, bad: false });
      },
    });
  };

  const addAnimTrack = (kind, item, prop) => {
    const key = trackKey(kind, item.id, prop.key);
    if (scene.tracks && scene.tracks[key]) return;
    edit((s) => ({
      ...s,
      tracks: {
        ...(s.tracks || {}),
        [key]: [{ t: 0, v: prop.read(item), ease: 'easeInOut' }],
      },
    }));
    setStatus({ text: `已为「${item.name}」的${prop.label}添加轨道`, bad: false });
  };

  /*
   * Writing to an animated property.
   *
   * When a property has a track, the mesh is driven by the sampled value, so writing the
   * object's static field is discarded on the very next frame — the "drag snaps back" bug.
   * The write must land on the keyframe under the playhead instead: replace the key at that
   * time, or insert one, which is also what an editor does when you move an animated object.
   */
  /*
   * The single write path for every editable value.
   *
   * An armed property must record a keyframe at the playhead whenever its value changes —
   * that is the whole contract of the diamond switch, and it has to hold no matter which
   * control moved the value: a typed field, a gizmo drag, the toolbar, a track edit.
   * Centralising it here is what makes that true; scattering the rule across call sites is
   * how a property ends up changing a constant while its switch claims to be recording.
   */
  const writeAnimated = (state, kind, id, propKey, value, timeAt) => {
    const key = trackKey(kind, id, propKey);
    const track = state.tracks && state.tracks[key];
    if (!track || !track.length) return null;
    const next = upsertKeyframe(track, timeAt, value);
    return { ...state, tracks: { ...state.tracks, [key]: next } };
  };

  /** Properties that carry a value in the patch and can be keyframed. */
  const PATCHABLE = {
    object: ['pos', 'rot', 'scale', 'opacity', 'tone'],
    camera: ['pos', 'target', 'fov'],
    light: ['light'],
  };

  const patchEntity = (kind, id, patch) =>
    edit((s) => {
      const listKey = kind === 'object' ? 'objects' : kind === 'camera' ? 'cameras' : null;
      let next = s;
      if (kind === 'light') {
        next = { ...s, light: { ...s.light, ...patch } };
      } else {
        next = { ...s, [listKey]: s[listKey].map((item) => (item.id === id ? { ...item, ...patch } : item)) };
      }
      // An armed property records a keyframe here, so the change survives the next frame.
      for (const [propKey, value] of Object.entries(patch)) {
        if (!PATCHABLE[kind].includes(propKey)) continue;
        next = writeAnimated(next, kind, kind === 'light' ? 'light' : id, propKey, value, time) || next;
      }
      return next;
    });

  const patchObject = (id, patch) => patchEntity('object', id, patch);
  const patchCamera = (id, patch) => patchEntity('camera', id, patch);

  /*
   * Numbering follows the highest existing index so deleting a row cannot cause duplicates.
   * Cameras are lettered ("机位 A"), objects are numbered ("方块 3"), so both forms count.
   */
  const nextNumber = (list, prefix) =>
    list.reduce((max, item) => {
      const match = new RegExp(`^${prefix}\\s*([A-Za-z]|\\d+)$`).exec(String(item.name || ''));
      if (!match) return max;
      const token = match[1];
      const value = /^\d+$/.test(token) ? Number(token) : token.toUpperCase().charCodeAt(0) - 64;
      return Math.max(max, value);
    }, 0) + 1;

  const cameraName = (n) =>
    n <= 26 ? `机位 ${String.fromCharCode(64 + n)}` : `机位 ${n}`;

  /*
   * Finds a free spot near the current view target. Placing every new object at one fixed
   * offset stacks them on top of each other, which looks like the button did nothing.
   */
  const freeSpot = (existing) => {
    const target = controlsRef.current ? controlsRef.current.target : null;
    const baseX = target ? round(target.x) : 0;
    const baseZ = target ? round(target.z) : 0;
    const step = 1.4;
    const footprint = 1;
    const taken = (x, z) =>
      existing.some((o) => Math.abs(o.pos[0] - x) < footprint && Math.abs(o.pos[2] - z) < footprint);

    for (let ring = 1; ring <= 6; ring += 1) {
      for (const [dx, dz] of [
        [ring, 0],
        [0, ring],
        [-ring, 0],
        [0, -ring],
        [ring, ring],
        [-ring, ring],
        [ring, -ring],
        [-ring, -ring],
      ]) {
        const x = round(baseX + dx * step);
        const z = round(baseZ + dz * step);
        if (!taken(x, z)) return [x, 0, z];
      }
    }
    return [round(baseX + step * 7), 0, round(baseZ)];
  };

  const addObject = (kind) => {
    const n = nextNumber(scene.objects, kind === 'mannequin' ? '人形' : '方块');
    const spot = freeSpot(scene.objects);
    const item =
      kind === 'mannequin'
        ? {
            id: uid('man'),
            kind,
            name: `人形 ${n}`,
            pos: spot,
            rot: [0, 0, 0],
            scale: 1,
            tone: n % TONES.length,
            pose: 'stand',
          }
        : {
            id: uid('box'),
            kind,
            name: `方块 ${n}`,
            pos: spot,
            rot: [0, 0, 0],
            size: [1, 1, 1],
            tone: n % TONES.length,
          };
    edit((s) => ({ ...s, objects: [...s.objects, item] }));
    setSelected(item.id);
  };

  const addCamera = () => {
    const cam = freeCamRef.current;
    const n = nextNumber(scene.cameras, '机位');
    const item = {
      id: uid('cam'),
      name: cameraName(n),
      pos: cam ? [round(cam.position.x), round(cam.position.y), round(cam.position.z)] : [4, 2, 5],
      target: [round(controlsRef.current.target.x), round(controlsRef.current.target.y), round(controlsRef.current.target.z)],
      fov: Math.round(cam ? cam.fov : 40),
      aspect: 1.7778,
      near: 0.1,
      far: 200,
      keys: [],
    };
    edit((s) => ({ ...s, cameras: [...s.cameras, item], activeCamera: item.id }));
  };

  const resetScene = () => {
    const confirmed = window.confirm('重置会清空当前场景，并恢复默认的方块与人形。继续吗？');
    if (!confirmed) return;
    pushUndo(scene);
    setScene(seedScene());
    setSelected(null);
    setStatus({ text: '已重置为默认场景。', bad: false });
  };

  const removeCamera = (id) => {
    edit((s) => {
      const cameras = s.cameras.filter((c) => c.id !== id);
      return { ...s, cameras, activeCamera: cameras[0] ? cameras[0].id : null };
    });
  };

  /* camera keys: capture the current framing at a time, then export the path */
  const addKey = (id) => {
    const cam = freeCamRef.current;
    const framing = view === 'cam' && activeCamera ? activeCamera : null;
    const pos = framing ? framing.pos : [round(cam.position.x), round(cam.position.y), round(cam.position.z)];
    const target = framing
      ? framing.target
      : [round(controlsRef.current.target.x), round(controlsRef.current.target.y), round(controlsRef.current.target.z)];

    // Refuse a duplicate key: it would export a zero-length move that still reports success.
    const keys = (activeCamera && activeCamera.keys) || [];
    const last = keys[keys.length - 1];
    if (last && last.pos.every((v, i) => Math.abs(v - pos[i]) < 1e-3) && last.target.every((v, i) => Math.abs(v - target[i]) < 1e-3)) {
      setStatus({ text: '与上一帧完全相同，请先移动视角再记录。', bad: true });
      return;
    }

    /*
     * Compute the new count BEFORE the state update: a setState updater runs during render,
     * so a value assigned inside it is still stale when the status message is built.
     */
    const nextCount = keys.length + 1;
    edit((s) => ({
      ...s,
      cameras: s.cameras.map((c) => {
        if (c.id !== id) return c;
        const list = (c.keys || []).slice();
        const t = list.length ? round(list[list.length - 1].t + 1) : 0;
        list.push({ t, pos, target });
        return { ...c, keys: list };
      }),
    }));
    setStatus({ text: `已记录关键帧，当前共 ${nextCount} 帧`, bad: false });
  };

  const clearKeys = (id) => {
    edit((s) => ({ ...s, cameras: s.cameras.map((c) => (c.id === id ? { ...c, keys: [] } : c)) }));
    setStatus({ text: '已清空运镜关键帧', bad: false });
  };

  /*
   * Saving prefers the Host route, which writes straight into the workspace so the agent
   * can pick the files up. When that route is not mounted yet (the Host half of a freshly
   * installed bundle only loads on the next app start), fall back to handing the files to
   * the browser so an export is never silently lost.
   */
  async function saveFiles(name, files) {
    let hostError = '';
    try {
      const res = await fetch(SAVE_ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        // `subdir` is the user's chosen export folder; the host rejects anything escaping the workspace.
        body: JSON.stringify({ name, files, subdir: exportDir || undefined }),
      });
      const text = await res.text();
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
      if (res.ok && payload && !payload.error) {
        return { via: 'host', dir: payload.dir, count: (payload.files || []).length };
      }
      hostError = (payload && payload.error) || `HTTP ${res.status}`;
    } catch (error) {
      hostError = (error && error.message) || String(error);
    }
    downloadZip(name, files);
    return { via: 'download', hostError, count: files.length, zip: `${name}.zip` };
  }

  async function exportPasses() {
    const renderer = rendererRef.current;
    const sc = sceneRef.current;
    if (!activeCamera) {
      setStatus({ text: '当前没有可用的机位，无法导出。请先在左侧新建机位。', bad: true });
      return;
    }
    if (!renderer || !sc) {
      setStatus({ text: '三维视图尚未就绪，请稍后重试。', bad: true });
      return;
    }
    setBusy('export');
    setStatus({ text: '正在渲染参考通道…', bad: false });

    /*
     * Passes mutate the live scene's materials and background, which the animation loop is
     * rendering at the same time. Suspend the loop and always restore, so a failure cannot
     * leave the viewport stuck in a depth shader.
     */
    exportingRef.current = true;
    const savedOverride = sc.overrideMaterial;
    const savedBackground = sc.background;
    const swapped = [];
    let tmp = null;

    try {
      const longEdge = Number(resolution) || 1024;
      const width = round8(longEdge);
      const height = round8(width / (activeCamera.aspect || 1.7778));
      const cam = cameraObject({ ...sampledCamera(scene, activeCamera, time), aspect: width / height });

      tmp = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      tmp.setPixelRatio(1);
      tmp.setSize(width, height, false);

      const depthRange = depthWindow(sc, cam);
      sc.overrideMaterial = depthMaterial({ near: depthRange.near, far: depthRange.far });
      const depthCanvas = grab(tmp, sc, cam, width, height);

      sc.overrideMaterial = normalMaterial();
      const normalCanvas = grab(tmp, sc, cam, width, height);
      sc.overrideMaterial = null;

      const edgeCanvas = document.createElement('canvas');
      edgeCanvas.width = width;
      edgeCanvas.height = height;
      edgeCanvas
        .getContext('2d')
        .putImageData(cannyFrom(normalCanvas.getContext('2d').getImageData(0, 0, width, height), width, height), 0, 0);

      sc.traverse((o) => {
        if (!o.isMesh || !o.userData.ownerId) return;
        swapped.push([o, o.material]);
        o.material = segMaterialFor(Math.max(0, scene.objects.findIndex((s) => s.id === o.userData.ownerId)));
      });
      sc.background = new THREE.Color(0x000000);
      const segCanvas = grab(tmp, sc, cam, width, height);
      sc.background = savedBackground;
      for (const [o, m] of swapped) o.material = m;
      swapped.length = 0;

      const beautyCanvas = grab(tmp, sc, cam, width, height);

      /*
       * The segmentation pass is only useful if the caller knows which colour is which
       * object, so the palette ships beside it instead of being inferred from a hash.
       */
      const palette = scene.objects.map((object, index) => {
        const colour = segColor(index);
        return {
          id: object.id,
          name: object.name,
          kind: object.kind,
          rgb: colour,
          index,
        };
      });

      const cameraJson = {
        camera: {
          id: activeCamera.id,
          name: activeCamera.name,
          pos: activeCamera.pos,
          target: activeCamera.target,
          fov: activeCamera.fov,
          aspect: activeCamera.aspect,
          near: activeCamera.near,
          far: activeCamera.far,
        },
        resolution: { width, height },
        passes: ['depth', 'normal', 'canny', 'seg', 'beauty'],
        units: scene.units,
        generatedAt: new Date().toISOString(),
      };

      const saved = await saveFiles(`${slug(activeCamera.name)}-${stamp()}`, [
        { name: 'depth.png', dataUrl: depthCanvas.toDataURL('image/png') },
        { name: 'normal.png', dataUrl: normalCanvas.toDataURL('image/png') },
        { name: 'canny.png', dataUrl: edgeCanvas.toDataURL('image/png') },
        { name: 'seg.png', dataUrl: segCanvas.toDataURL('image/png') },
        { name: 'beauty.png', dataUrl: beautyCanvas.toDataURL('image/png') },
        { name: 'camera.json', text: JSON.stringify(cameraJson, null, 2) },
        { name: 'scene.json', text: JSON.stringify(scene, null, 2) },
        { name: 'seg-palette.json', text: JSON.stringify(palette, null, 2) },
      ]);

      // Show the passes immediately: the point of the tool is to look, adjust, re-export.
      setShots([
        { name: 'beauty', dataUrl: beautyCanvas.toDataURL('image/png') },
        { name: 'depth', dataUrl: depthCanvas.toDataURL('image/png') },
        { name: 'normal', dataUrl: normalCanvas.toDataURL('image/png') },
        { name: 'canny', dataUrl: edgeCanvas.toDataURL('image/png') },
        { name: 'seg', dataUrl: segCanvas.toDataURL('image/png') },
      ]);
      setLastDir(saved.via === 'host' ? saved.dir : `${saved.zip}（浏览器下载）`);
      setStatus({ text: describeSave(saved, `已导出 ${saved.count} 个文件`), bad: saved.via !== 'host' });
    } catch (error) {
      setStatus({ text: `导出失败：${(error && error.message) || error}`, bad: true });
    } finally {
      // Restore everything the passes touched, even on failure.
      sc.overrideMaterial = savedOverride;
      sc.background = savedBackground;
      for (const [o, m] of swapped) o.material = m;
      if (tmp) tmp.dispose();
      exportingRef.current = false;
      setBusy('');
      setProgress(null);
    }
  }

  async function exportPath() {
    if (!activeCamera) return;
    const keys = activeCamera.keys || [];
    if (keys.length < 2) {
      setStatus({ text: '至少需要 2 个关键帧才能导出运镜轨迹。', bad: true });
      return;
    }
    setBusy('path');
    try {
      const track = {
        camera: { id: activeCamera.id, name: activeCamera.name, fov: activeCamera.fov, aspect: activeCamera.aspect },
        units: scene.units,
        interpolation: 'linear',
        keys: keys.map((k) => ({ t: k.t, pos: k.pos, target: k.target })),
        durationSeconds: keys[keys.length - 1].t,
        generatedAt: new Date().toISOString(),
      };
      const saved = await saveFiles(`move-${slug(activeCamera.name)}-${stamp()}`, [
        { name: 'camera-path.json', text: JSON.stringify(track, null, 2) },
      ]);
      setStatus({ text: describeSave(saved, `已导出运镜轨迹（${keys.length} 帧）`), bad: saved.via !== 'host' });
    } catch (error) {
      setStatus({ text: `轨迹导出失败：${(error && error.message) || error}`, bad: true });
    } finally {
      setBusy('');
    }
  }

  async function exportStoryboard() {
    const renderer = rendererRef.current;
    const sc = sceneRef.current;
    if (!scene.cameras.length) {
      setStatus({ text: '还没有机位，无法导出分镜。', bad: true });
      return;
    }
    if (!renderer || !sc) {
      setStatus({ text: '三维视图尚未就绪，请稍后重试。', bad: true });
      return;
    }
    setBusy('board');
    setStatus({ text: '正在渲染分镜稿…', bad: false });
    exportingRef.current = true;
    try {
      const cw = 480;
      const pad = 12;
      const labelH = 20;
      const cells = [];
      for (const def of scene.cameras) {
        const ch = round8(cw / (def.aspect || 1.7778));
        const cam = cameraObject({ ...sampledCamera(scene, def, time), aspect: cw / ch });
        const tmp = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
        tmp.setPixelRatio(1);
        tmp.setSize(cw, ch, false);
        const canvas = grab(tmp, sc, cam, cw, ch);
        tmp.dispose();
        cells.push({ canvas, label: def.name, h: ch });
      }
      const cols = Math.min(3, cells.length);
      const rows = Math.ceil(cells.length / cols);
      const cellH = Math.max(...cells.map((c) => c.h));
      const sheet = document.createElement('canvas');
      sheet.width = cols * cw + pad * (cols + 1);
      sheet.height = rows * (cellH + labelH) + pad * (rows + 1);
      const g = sheet.getContext('2d');
      g.fillStyle = '#11181f';
      g.fillRect(0, 0, sheet.width, sheet.height);
      cells.forEach((cell, i) => {
        const x = pad + (i % cols) * (cw + pad);
        const y = pad + Math.floor(i / cols) * (cellH + labelH + pad);
        g.drawImage(cell.canvas, x, y);
        g.fillStyle = '#dbe4ee';
        g.font = '13px system-ui, sans-serif';
        g.fillText(cell.label, x + 2, y + cell.h + 15);
      });
      const saved = await saveFiles(`storyboard-${stamp()}`, [{ name: 'storyboard.png', dataUrl: sheet.toDataURL('image/png') }]);
      setStatus({ text: describeSave(saved, '已导出分镜稿'), bad: saved.via !== 'host' });
    } catch (error) {
      setStatus({ text: `分镜导出失败：${(error && error.message) || error}`, bad: true });
    } finally {
      exportingRef.current = false;
      setBusy('');
      setProgress(null);
    }
  }

  /*
   * Server-side assembly, asked once at mount.
   *
   * This is what makes the panel work for a *web* deployment: the Host runs in Node on the
   * server, so one ffmpeg there serves every browser. The browser's own WebCodecs capability is
   * irrelevant in that setup — but on a desktop install with no ffmpeg it is the only option.
   * Asking the server first means the choice reflects what is actually available.
   */
  const [serverEncode, setServerEncode] = React.useState(null);
  React.useEffect(() => {
    let alive = true;
    fetch(CAPABILITIES_ROUTE, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (!alive || !payload) return;
        setServerEncode({ canAssemble: !!payload.canAssemble, ffmpegPath: payload.ffmpegPath || null });
      })
      .catch(() => {
        // A missing route just means an older Host; fall back to client capabilities.
        if (alive) setServerEncode({ canAssemble: false, ffmpegPath: null });
      });
    return () => {
      alive = false;
    };
  }, []);

  /* Which export route the toolbar should offer, in preference order. */
  const videoRoute = serverEncode && serverEncode.canAssemble
    ? 'server'
    : encodable()
      ? 'webcodecs'
      : typeof window.MediaRecorder === 'function'
        ? 'preview'
        : 'none';

  /*
   * Render the timeline to a video file.
   *
   * Three routes, chosen by what can actually produce an exact file:
   *
   * - server: the Host runs ffmpeg. Works for a web deployment and for any browser, because the
   *   work happens where Node is. Frames are rendered here, posted as PNGs, assembled there.
   * - webcodecs: the Electron runtime has an encoder in the page. Frame-exact, no round trip.
   * - preview: a plain browser tab with neither. Clock-sampled, so labelled as a preview.
   *
   * `videoRoute` is computed from real capability probes, so the button never promises more
   * than the current environment can deliver.
   */
  async function exportVideo() {
    const renderer = rendererRef.current;
    const sc = sceneRef.current;
    if (!activeCamera) {
      setStatus({ text: '当前没有可用的机位，无法渲染视频。请先在左侧新建机位。', bad: true });
      return;
    }
    if (!renderer || !sc) {
      setStatus({ text: '三维视图尚未就绪，请稍后重试。', bad: true });
      return;
    }

    const fps = Math.max(1, Math.min(60, Math.round(scene.fps || 30)));
    const duration = Math.max(0.5, scene.duration || 5);
    const totalFrames = frameCount(duration, fps);
    const longEdge = Number(resolution) || 1024;
    const width = round8(longEdge);
    const height = round8(width / (activeCamera.aspect || 1.7778));

    /*
     * Prefer the server: it needs no particular browser and covers a web deployment. When it
     * cannot assemble (no ffmpeg), fall back to a capability the page itself has.
     */
    if (videoRoute === 'server') {
      await exportServerVideo({ sc, renderer, width, height, fps, duration, totalFrames });
      return;
    }

    /*
     * Prefer the frame-exact encoder. Only fall through to the recorder when this runtime has
     * no WebCodecs — a browser tab, where recording is the best available option.
     */
    if (encodable()) {
      const chosen = await pickEncoder({ width, height, fps, bitrate: 8_000_000 });
      if (chosen) {
        await exportEncodedVideo({ sc, renderer, width, height, fps, duration, totalFrames, chosen });
        return;
      }
    }

    if (typeof window.MediaRecorder !== 'function') {
      setStatus({ text: '当前运行环境既没有 WebCodecs 编码器，也不支持 MediaRecorder，无法导出视频。', bad: true });
      return;
    }

    const mime = pickVideoMime();
    if (!mime) {
      setStatus({ text: '当前浏览器没有可用的视频编码器。', bad: true });
      return;
    }

    setStatus({ text: '当前环境无 WebCodecs，改用实时采集预览（画质与时长不精确）…', bad: false });

    setBusy('video');
    exportingRef.current = true;
    const savedBackground = sc.background;
    let tmp = null;
    let frameEl = null;

    try {
      tmp = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      tmp.setPixelRatio(1);
      tmp.setSize(width, height, false);

      /*
       * Frames are composed on this canvas rather than reading the WebGL one, because
       * captureStream needs a stable surface and the canvas must outlive each individual
       * render call.
       *
       * It has to be attached to the document: a detached canvas produces a stream that emits
       * nothing, and MediaRecorder then writes a container with zero frames (a ~100-byte file
       * that looks like a successful recording). It is positioned off-screen so the throwaway
       * surface never shows.
       */
      const frame = document.createElement('canvas');
      frame.width = width;
      frame.height = height;
      frame.style.cssText = 'position:fixed;left:-10000px;top:0;pointer-events:none;';
      document.body.appendChild(frame);
      frameEl = frame;
      const ctx = frame.getContext('2d');

      const stream = frame.captureStream(fps);
      const chunks = [];
      const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size) chunks.push(event.data);
      };
      const stopped = new Promise((resolve) => {
        recorder.onstop = resolve;
      });
      recorder.start(100);

      for (let i = 0; i < totalFrames; i += 1) {
        // Sample at t=0 for the first frame and at the very end for the last, so the motion
        // spans the whole duration instead of stopping one frame short.
        const t = frameTime(i, fps, duration);

        // Objects and lights, then the camera, at this instant.
        applyAnimationAt(sc, scene, t);
        const def = sampledCamera(scene, activeCamera, t);
        const cam = cameraObject({ ...def, aspect: width / height });

        const shot = grab(tmp, sc, cam, width, height);
        ctx.drawImage(shot, 0, 0);

        /*
         * The recorder samples the stream on its own schedule, so each frame must occupy the
         * surface for its real duration or the file ends up empty.
         */
        // eslint-disable-next-line no-await-in-loop
        await paceFrame(fps);

        if (i % 5 === 0) {
          setStatus({ text: `正在渲染视频… ${i + 1}/${totalFrames} 帧`, bad: false });
          setProgress({ label: '渲染帧', done: i + 1, total: totalFrames });
        }
      }

      // Let the sampler pick up the final frame before closing the file.
      // eslint-disable-next-line no-await-in-loop
      await paceFrame(fps);

      /*
       * A very short clip can finish before the recorder has flushed anything, which produced
       * an empty file for sub-second sequences. Wait for the first chunk (bounded, so a
       * genuinely broken encoder still reports the error) before stopping.
       */
      const flushDeadline = Date.now() + 4000;
      while (chunks.length === 0 && Date.now() < flushDeadline) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      recorder.stop();
      await stopped;

      const blob = new Blob(chunks, { type: mime });
      if (!blob.size || blob.size < 1024) throw new Error('编码结果为空，浏览器可能拒绝了对该画布的录制');

      const extension = mime.includes('mp4') ? 'mp4' : 'webm';
      const dataUrl = await blobToDataUrl(blob);
      const meta = {
        camera: activeCamera.name,
        resolution: { width, height },
        fps,
        frames: totalFrames,
        duration,
        mimeType: mime,
        units: scene.units,
        generatedAt: new Date().toISOString(),
      };
      const saved = await saveFiles(`${slug(activeCamera.name)}-move-${stamp()}`, [
        { name: `preview.${extension}`, dataUrl },
        { name: 'render.json', text: JSON.stringify(meta, null, 2) },
        { name: 'scene.json', text: JSON.stringify(scene, null, 2) },
      ]);
      setLastDir(saved.via === 'host' ? saved.dir : `${saved.zip}（浏览器下载）`);
      setStatus({
        text: describeSave(saved, `已渲染 ${totalFrames} 帧视频（${fps}fps，${duration}s）`),
        bad: saved.via !== 'host',
      });
    } catch (error) {
      setStatus({ text: `视频渲染失败：${(error && error.message) || error}`, bad: true });
    } finally {
      sc.background = savedBackground;
      if (tmp) tmp.dispose();
      // The off-screen surface is scratch space; leaving it behind would accumulate one per render.
      if (frameEl && frameEl.parentNode) frameEl.parentNode.removeChild(frameEl);
      exportingRef.current = false;
      setBusy('');
      setProgress(null);
    }
  }

  /*
   * Deterministic frame-sequence render.
   *
   * This is the honest counterpart to the preview recorder. Every frame is rendered
   * individually at an exact time computed from the frame index, so the output is frame-exact
   * and repeatable: no frames are dropped, none are duplicated, and the timing cannot drift.
   *
   * A PNG sequence is what professional pipelines exchange, precisely because encoding is a
   * separate step with its own settings. The browser cannot encode AVC here — WebCodecs is not
   * available in this runtime and MediaRecorder is clock-sampled, not frame-driven — so writing
   * numbered stills and letting an external encoder assemble them is the accurate route rather
   * than an approximation. `sequence.json` records everything an assembler needs.
   */
  async function exportSequence() {
    const renderer = rendererRef.current;
    const sc = sceneRef.current;
    if (!activeCamera) {
      setStatus({ text: '当前没有可用的机位，无法渲染序列。请先在左侧新建机位。', bad: true });
      return;
    }
    if (!renderer || !sc) {
      setStatus({ text: '三维视图尚未就绪，请稍后重试。', bad: true });
      return;
    }

    const fps = Math.max(1, Math.min(60, Math.round(scene.fps || 30)));
    const duration = Math.max(0.1, scene.duration || 5);
    // One frame per 1/fps of timeline; the last frame lands on the final instant.
    const totalFrames = frameCount(duration, fps);
    const longEdge = Number(resolution) || 1024;
    const width = round8(longEdge);
    const height = round8(width / (activeCamera.aspect || 1.7778));

    /*
     * A sequence is many files, and the save route has a total byte ceiling. Refuse up front
     * with an actionable message instead of failing halfway through a long render.
     */
    const estimated = (totalFrames * width * height * 0.45) / 1024 / 1024;
    if (estimated > 55) {
      setStatus({
        text: `序列约 ${totalFrames} 帧、预估 ${Math.round(estimated)}MB，超出单次保存上限。请降低「长边」或缩短时长。`,
        bad: true,
      });
      return;
    }

    setBusy('sequence');
    exportingRef.current = true;
    const savedBackground = sc.background;
    let tmp = null;

    try {
      tmp = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      tmp.setPixelRatio(1);
      tmp.setSize(width, height, false);

      const pad = String(totalFrames - 1).length;
      const files = [];
      const frames = [];

      for (let i = 0; i < totalFrames; i += 1) {
        const t = frameTime(i, fps, duration);
        applyAnimationAt(sc, scene, t);
        const def = sampledCamera(scene, activeCamera, t);
        const cam = cameraObject({ ...def, aspect: width / height });
        const canvas = grab(tmp, sc, cam, width, height);

        const name = `frame.${String(i).padStart(Math.max(4, pad), '0')}.png`;
        files.push({ name, dataUrl: canvas.toDataURL('image/png') });
        frames.push({ index: i, name, time: Number(t.toFixed(6)) });

        // Yield so the panel keeps painting during a long render.
        if (i % 3 === 0) {
          setStatus({ text: `正在渲染序列… ${i + 1}/${totalFrames} 帧`, bad: false });
          setProgress({ label: '渲染序列', done: i + 1, total: totalFrames });
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }

      const manifest = {
        camera: activeCamera.name,
        resolution: { width, height },
        fps,
        frames: totalFrames,
        duration,
        units: scene.units,
        firstFrameTime: 0,
        /*
         * The time of the last rendered frame, not the timeline duration: at index/fps they
         * differ whenever the duration is not a whole number of frames, and the manifest must
         * describe the files it lists.
         */
        lastFrameTime: Number(frameTime(totalFrames - 1, fps, duration).toFixed(6)),
        /*
         * Stated explicitly because the two are easy to confuse: these stills carry no
         * timeline, so the fps in this file is the only thing that defines playback speed.
         */
        assemble: `ffmpeg -framerate ${fps} -i frame.%0${Math.max(4, pad)}d.png -c:v libx264 -pix_fmt yuv420p out.mp4`,
        generatedAt: new Date().toISOString(),
        frameList: frames,
      };
      files.push({ name: 'sequence.json', text: JSON.stringify(manifest, null, 2) });
      files.push({ name: 'scene.json', text: JSON.stringify(scene, null, 2) });

      const saved = await saveFiles(`${slug(activeCamera.name)}-seq-${stamp()}`, files);
      setLastDir(saved.via === 'host' ? saved.dir : `${saved.zip}（浏览器下载）`);
      setStatus({
        text: describeSave(saved, `已渲染 ${totalFrames} 帧序列（${fps}fps，${width}×${height}）`),
        bad: saved.via !== 'host',
      });
    } catch (error) {
      setStatus({ text: `序列渲染失败：${(error && error.message) || error}`, bad: true });
    } finally {
      sc.background = savedBackground;
      if (tmp) tmp.dispose();
      exportingRef.current = false;
      setBusy('');
      setProgress(null);
    }
  }

  /*
   * The frame-exact encoder path.
   *
   * Every frame is rendered at a time derived from its index, encoded with that exact timestamp,
   * and muxed. Nothing is sampled by a clock, so the file is deterministic and its duration is
   * the timeline duration by construction.
   */
  async function exportEncodedVideo({ sc, renderer, width, height, fps, duration, totalFrames, chosen }) {
    setBusy('video');
    exportingRef.current = true;
    const savedBackground = sc.background;
    let tmp = null;

    try {
      tmp = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      tmp.setPixelRatio(1);
      tmp.setSize(width, height, false);

      // One reusable surface: every encoded frame is drawn here, then handed to the encoder.
      const surface = document.createElement('canvas');
      surface.width = width;
      surface.height = height;
      const ctx = surface.getContext('2d');

      const frames = {
        *[Symbol.iterator]() {
          for (let i = 0; i < totalFrames; i += 1) {
            const t = frameTime(i, fps, duration);
            applyAnimationAt(sc, scene, t);
            const def = sampledCamera(scene, activeCamera, t);
            const cam = cameraObject({ ...def, aspect: width / height });

            const shot = grab(tmp, sc, cam, width, height);
            ctx.drawImage(shot, 0, 0);
            yield { canvas: surface, time: t };
          }
        },
      };

      const buffer = await encodeMp4({
        muxerCtor: Muxer,
        targetCtor: ArrayBufferTarget,
        config: { ...chosen.config, avc: chosen.avc },
        fps,
        frames,
        bitrate: 8_000_000,
        onProgress: (done) => {
          setProgress({ label: '编码', done, total: totalFrames });
          if (done % 5 === 0) setStatus({ text: `正在编码视频… ${done}/${totalFrames} 帧`, bad: false });
        },
      });

      const blob = new Blob([buffer], { type: 'video/mp4' });
      const meta = {
        camera: activeCamera.name,
        resolution: { width, height },
        fps,
        frames: totalFrames,
        duration,
        codec: chosen.config.codec,
        codecLabel: chosen.label,
        exact: true,
        units: scene.units,
        generatedAt: new Date().toISOString(),
      };
      const saved = await saveFiles(`${slug(activeCamera.name)}-move-${stamp()}`, [
        { name: 'clip.mp4', dataUrl: await blobToDataUrl(blob) },
        { name: 'render.json', text: JSON.stringify(meta, null, 2) },
        { name: 'scene.json', text: JSON.stringify(scene, null, 2) },
      ]);
      setLastDir(saved.via === 'host' ? saved.dir : `${saved.zip}（浏览器下载）`);
      setStatus({
        text: describeSave(saved, `已编码 ${totalFrames} 帧 ${chosen.label}（${fps}fps，${width}×${height}）`),
        bad: saved.via !== 'host',
      });
    } catch (error) {
      setStatus({ text: `视频编码失败：${(error && error.message) || error}`, bad: true });
    } finally {
      sc.background = savedBackground;
      if (tmp) tmp.dispose();
      exportingRef.current = false;
      setBusy('');
      setProgress(null);
    }
  }

  /*
   * Server-assembled video.
   *
   * Frames are rendered here — WebGL only exists in the page — and posted as PNGs; ffmpeg runs
   * on the Host and returns the finished MP4. This is the route that works for a web deployment,
   * where the browser may have no encoder at all.
   */
  async function exportServerVideo({ sc, renderer, width, height, fps, duration, totalFrames }) {
    setBusy('video');
    exportingRef.current = true;
    const savedBackground = sc.background;
    let tmp = null;

    try {
      tmp = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      tmp.setPixelRatio(1);
      tmp.setSize(width, height, false);

      const frames = [];
      for (let i = 0; i < totalFrames; i += 1) {
        const t = frameTime(i, fps, duration);
        applyAnimationAt(sc, scene, t);
        const def = sampledCamera(scene, activeCamera, t);
        const cam = cameraObject({ ...def, aspect: width / height });
        const canvas = grab(tmp, sc, cam, width, height);
        frames.push(canvas.toDataURL('image/png'));

        if (i % 5 === 0) {
          setStatus({ text: `正在渲染帧… ${i + 1}/${totalFrames}`, bad: false });
          setProgress({ label: '渲染帧', done: i + 1, total: totalFrames });
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }

      setStatus({ text: `正在服务端合成 ${totalFrames} 帧…`, bad: false });
      // Assembly is one blocking call, so the bar shows the frames already rendered.
      setProgress({ label: '服务端合成', done: totalFrames, total: totalFrames });
      const res = await fetch(ASSEMBLE_ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `${slug(activeCamera.name)}-move-${stamp()}`,
          fps,
          frames,
          subdir: exportDir || undefined,
          meta: { camera: activeCamera.name, width, height, duration },
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || payload.error) throw new Error(payload.error || `HTTP ${res.status}`);

      setLastDir(payload.dir);
      setStatus({
        text: `已在服务端合成 ${payload.frames} 帧（${payload.encoder}，${fps}fps）→ ${payload.dir}`,
        bad: false,
      });
    } catch (error) {
      setStatus({ text: `视频合成失败：${(error && error.message) || error}`, bad: true });
    } finally {
      sc.background = savedBackground;
      if (tmp) tmp.dispose();
      exportingRef.current = false;
      setBusy('');
      setProgress(null);
    }
  }

  async function saveScene() {
    setBusy('save');
    try {
      const saved = await saveFiles(`scene-${stamp()}`, [{ name: 'scene.json', text: JSON.stringify(scene, null, 2) }]);
      setStatus({ text: describeSave(saved, '场景已保存'), bad: saved.via !== 'host' });
    } catch (error) {
      setStatus({ text: `保存失败：${(error && error.message) || error}`, bad: true });
    } finally {
      setBusy('');
    }
  }

  /*
   * The inspector shows the pose at the playhead, not the stored static values: otherwise an
   * animated object would display values that disagree with what the viewport is drawing.
   * Edits are routed back onto the track by patchObject, so the two stay in sync.
   */
  const selectedObject = scene.objects.find((o) => o.id === selected) || null;
  const sel = selectedObject
    ? (() => {
        const sampled = sampleObjectTracks(scene, 'object', selectedObject.id, time);
        return Object.keys(sampled).length ? { ...selectedObject, ...sampled } : selectedObject;
      })()
    : null;

  /*
   * Parameter rows carry their keyframe switch on the right, the way JianYing and Premiere
   * put the diamond beside each property. `anim` is optional so non-animatable rows (size,
   * aspect ratio) simply render without one.
   */
  /* Look up an animatable property by key, so rows can pass it to the switch helper. */
  const animFor = (kind, item, propKey) => {
    const prop = (ANIMATABLE[kind] || []).find((p) => p.key === propKey);
    if (!prop) return null;
    const trackPath = trackKey(kind, item.id, prop.key);
    const track = (scene.tracks && scene.tracks[trackPath]) || [];
    return {
      active: track.length > 0,
      node: keyframeSwitch(kind, item, prop),
    };
  };

  const numField = (label, value, onChange, step, anim) =>
    h(
      'div',
      { className: `field${anim && anim.active ? ' animated' : ''}`, key: label },
      h('label', null, label),
      h(NumberInput, { value: Number.isFinite(value) ? value : 0, step: step || 0.1, onCommit: onChange }),
      anim ? anim.node : null,
    );

  /*
   * Blender stacks transform axes as one row per axis: a bold label on the first row, the axis
   * letter alone beneath it, and the value right-aligned with its unit. Three boxes squeezed
   * onto one line stretches each to an unreadable width, so the stack is the honest layout.
   *
   * The keyframe switch sits on the first row of the group, matching how these editors show
   * one switch per property rather than one per axis.
   */
  const tripleField = (label, arr, onChange, step, anim) =>
    h(
      'div',
      { className: `vec-field${anim && anim.active ? ' animated' : ''}`, key: label },
      ['X', 'Y', 'Z'].map((axis, i) =>
        h(
          'div',
          { className: 'vec-row', key: axis },
          h(
            'label',
            { className: `vec-axis ax-${axis.toLowerCase()}` },
            // Blender shows the group label on the first row and only axes below it.
            i === 0 ? h('b', null, label) : h('i', null, axis),
          ),
          h(NumberInput, {
            axis,
            step: step || 0.1,
            value: arr[i],
            onCommit: (next) => {
              const copy = arr.slice();
              copy[i] = next;
              onChange(copy);
            },
          }),
          i === 0 && anim ? anim.node : null,
        ),
      ),
    );

  const keyCount = (activeCamera && activeCamera.keys ? activeCamera.keys.length : 0) || 0;
  /*
   * In free view the user has framed something the active camera does not describe, so an
   * export must not silently render the stale camera. Both flags below drive an explicit
   * notice and a one-click "use this framing".
   */
  const freeFraming = viewerReady && view === 'free' && !!activeCamera;

  const adoptFreeView = () => {    if (!activeCamera || !freeCamRef.current || !controlsRef.current) return;
    patchCamera(activeCamera.id, {
      pos: [
        round(freeCamRef.current.position.x),
        round(freeCamRef.current.position.y),
        round(freeCamRef.current.position.z),
      ],
      target: [
        round(controlsRef.current.target.x),
        round(controlsRef.current.target.y),
        round(controlsRef.current.target.z),
      ],
    });
    setStatus({ text: `已用当前视角更新「${activeCamera.name}」。`, bad: false });
  };

  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(lastDir);
      setStatus({ text: '路径已复制。', bad: false });
    } catch {
      setStatus({ text: `复制失败，路径：${lastDir}`, bad: true });
    }
  };

  /* Framebox must honour BOTH limits or a 9:16 frame is squashed into a landscape box. */
  const frameAspect = activeCamera ? activeCamera.aspect : 1.7778;
  /*
   * The guide must sit exactly on the letterboxed render, so it is sized from the same
   * rectangle the render loop computes rather than from an arbitrary percentage.
   */
  const [viewportSize, setViewportSize] = React.useState({ w: 0, h: 0 });
  React.useEffect(() => {
    const host = boxRef.current;
    if (!host) return undefined;
    const measure = () => {
      const rect = host.getBoundingClientRect();
      setViewportSize({ w: Math.floor(rect.width), h: Math.floor(rect.height) });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(host);
    return () => ro.disconnect();
    // Re-measure whenever the stage returns from a detach round-trip.
  }, [fatal, detached]);

  const shotRect = (() => {
    const { w, h } = viewportSize;
    return fitShot(w, h, frameAspect);
  })();

  return h(
    'div',
    { className: 'd3d' },
    h('style', null, CSS),
    preview &&
      h(
        'div',
        { className: 'lightbox', onClick: () => setPreview(null) },
        h('img', { src: preview.dataUrl, alt: preview.name }),
      ),

    /* ---------- top bar ---------- */
    h(
      'div',
      { className: 'topbar' },
      h('div', { className: 'brand' }, h(CubeGlyph, { size: 16 }), h('span', null, '导演台')),
      h(
        'div',
        { className: 'group' },
        h(
          'button',
          { className: view === 'free' ? 'on' : '', onClick: () => setView('free'), title: '自由视角', 'aria-label': '自由视角' },
          h(Icon, { name: 'free' }),
        ),
        h(
          'button',
          { className: view === 'cam' ? 'on' : '', onClick: () => setView('cam'), title: '机位视角', 'aria-label': '机位视角' },
          h(Icon, { name: 'camera' }),
        ),
      ),
      h(
        'div',
        { className: 'group' },
        ...GIZMO_MODES.map(([mode, text]) =>
          h(
            'button',
            {
              key: mode,
              className: gizmoMode === mode ? 'on' : '',
              disabled: !selected || view !== 'free',
              onClick: () => setGizmoMode(mode),
              title: `${text}（选中物体后可用）`,
              'aria-label': text,
            },
            h(Icon, { name: mode === 'translate' ? 'move' : mode === 'rotate' ? 'rotate' : 'scale' }),
          ),
        ),
      ),
      h(
        'div',
        { className: 'group' },
        h(
          'button',
          {
            className: showFrame && view === 'cam' ? 'on' : '',
            disabled: view !== 'cam',
            title: view === 'cam' ? '三分构图参考线' : '三分线属于机位取景，切到「机位」后可用',
            onClick: () => setShowFrame((v) => !v),
            'aria-label': '三分线',
          },
          h(Icon, { name: 'thirds' }),
        ),
        h(
          'button',
          { className: showTimeline ? 'on' : '', onClick: () => setShowTimeline((v) => !v), title: '时间轴', 'aria-label': '时间轴' },
          h(Icon, { name: 'timeline' }),
        ),
        h(
          'button',
          { className: showLeft ? 'on' : '', onClick: () => setShowLeft((v) => !v), title: '项目树', 'aria-label': '项目树' },
          h(Icon, { name: 'panel' }),
        ),
      ),
      h('span', { className: 'spacer' }),
      /* Progress bar: only present while an export is running. */
      progress &&
        h(
          'div',
          { className: 'progress', title: `${progress.label} ${progress.done}/${progress.total}` },
          h('i', { style: { width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%` } }),
          h('em', null, `${progress.done}/${progress.total}`),
        ),
      h(
        'div',
        { className: 'group' },
        h('button', { onClick: undo, disabled: !!busy, title: '撤销（Ctrl+Z）', 'aria-label': '撤销' }, h(Icon, { name: 'undo' })),
        h('button', { onClick: resetScene, disabled: !!busy, title: '重置场景', 'aria-label': '重置' }, h(Icon, { name: 'reset' })),
      ),
      h(
        'div',
        { className: 'group' },
        h('button', { onClick: saveScene, disabled: !!busy, title: '保存场景', 'aria-label': '保存场景' }, h(Icon, { name: 'save' })),
        h('button', { onClick: exportStoryboard, disabled: !!busy, title: '导出分镜稿', 'aria-label': '导出分镜稿' }, h(Icon, { name: 'board' })),
        h(
          'button',
          {
            onClick: exportVideo,
            disabled: !!busy || videoRoute === 'none',
            title:
              videoRoute === 'server'
                ? '服务端用 ffmpeg 逐帧合成 MP4（帧精确，任何浏览器都可用）'
                : videoRoute === 'webcodecs'
                  ? '在页面内用 WebCodecs 逐帧精确编码 MP4'
                  : videoRoute === 'preview'
                    ? '本环境无精确编码器，将实时采集为预览视频（帧率与时长不精确）'
                    : '本环境没有可用的视频编码方式，请改用「PNG 序列」',
            'aria-label': '导出视频',
          },
          h(Icon, { name: 'video' }),
        ),
        h(
          'button',
          { onClick: exportSequence, disabled: !!busy, title: '逐帧精确渲染 PNG 序列，供外部编码成片', 'aria-label': '导出 PNG 序列' },
          h(Icon, { name: 'frames' }),
        ),
        h(
          'button',
          { className: 'primary', onClick: exportPasses, disabled: !!busy, title: '导出参考图（depth / normal / canny / seg / beauty）', 'aria-label': '导出参考图' },
          h(Icon, { name: 'image' }),
        ),
        h(
          'button',
          {
            className: detached ? 'on' : '',
            disabled: detachBusy,
            title: detached ? '聚焦已打开的独立窗口' : '在独立窗口中打开',
            'aria-label': '独立窗口',
            onClick: () => (detached ? openDetached() : openDetached()),
          },
          h(Icon, { name: 'window' }),
        ),
      ),
    ),

    /*
     * While detached, the editor itself is not rendered at all. Hiding it behind a mask would
     * leave a live canvas and timeline one stray event away from reacting; not mounting it
     * removes that possibility entirely.
     */
    !detached &&
      h(
        'div',
        { className: 'body' },
      showLeft &&
        h(
          'div',
          { className: 'col-left', style: { width: layout.left } },
        h(
          'div',
          { className: 'panel-head' },
          h('span', null, '项目'),
          h('span', null, String(scene.objects.length + scene.cameras.length)),
        ),
        h(
          'div',
          { className: 'tree' },
          h('div', { className: 'tree-title' }, '物体'),
          scene.objects.map((o) =>
            h(
              'div',
              { key: o.id, className: `rowitem${o.id === selected ? ' on' : ''}`, onClick: () => setSelected(o.id) },
              h('i', { className: 'dot' }),
              renaming === o.id
                ? h(NumberInputRename, {
                    initial: o.name,
                    onDone: (name) => {
                      setRenaming(null);
                      if (name && name !== o.name) patchObject(o.id, { name });
                    },
                  })
                : h('span', { onDoubleClick: () => setRenaming(o.id), title: '双击重命名' }, o.name),
              h('em', null, o.kind === 'mannequin' ? '人形' : '方块'),
            ),
          ),
          h('div', { className: 'tree-title', style: { marginTop: 6 } }, '机位'),
          scene.cameras.map((c) =>
            h(
              'div',
              {
                key: c.id,
                className: `rowitem${c.id === scene.activeCamera ? ' on' : ''}`,
                onClick: () => setScene((s) => ({ ...s, activeCamera: c.id })),
              },
              h('i', { className: 'dot' }),
              h('span', null, c.name),
              h('em', null, `${Math.round(c.fov)}°`),
            ),
          ),
          h('p', { className: 'note', style: { padding: '4px 10px 0' } }, '双击名称可重命名；拖拽物体移动，Shift 吸附 0.25m。'),
          /*
           * Export destination. Kept beside the project tree rather than in the toolbar: it is
           * a project-level setting, and it stays put while the toolbar changes with context.
           * Empty means the default `.dsh-3d-shots` folder.
           */
          h(
            'div',
            { className: 'exportdir' },
            h('label', { title: '相对工作区的子目录，留空则使用 .dsh-3d-shots' }, '导出到'),
            h('input', {
              value: exportDir,
              placeholder: '.dsh-3d-shots',
              spellCheck: false,
              onChange: (e) => setExportDir(e.target.value),
              title: '相对工作区的路径，例如 renders 或 renders/cam-a',
            }),
          ),
        ),
        h(
          'div',
          { className: 'rail-foot' },
          h('button', { onClick: () => addObject('box') }, '+ 方块'),
          h('button', { onClick: () => addObject('mannequin') }, '+ 人形'),
          h('button', { onClick: addCamera }, '+ 机位'),
        ),
      ),
      /* Left column edge; only drawn when the rail is visible. */
      showLeft &&
        h(Splitter, {
        h,
        React,
        axis: 'x',
        value: layout.left,
        min: 150,
        max: 520,
        onResize: resizePart('left'),
      }),

      h(
        'div',
        { className: 'col-center' },
        h(
          'div',
          { className: 'monitor' },
          h('div', { className: 'stagebox', ref: boxRef }),

          /* Floating viewfinder furniture: overlays instead of a separate control bar. */
          h(
            'div',
            { className: 'vf-top' },
            h(
              'span',
              { className: 'vf-chip' },
              h(Icon, { name: view === 'cam' ? 'camera' : 'free', size: 13 }),
              h('span', null, view === 'cam' ? activeCamera ? activeCamera.name : '机位' : '自由视角'),
            ),
            h(
              'span',
              { className: 'vf-chip' },
              h('label', null, '长边'),
              h(
                'select',
                { value: String(resolution), onChange: (e) => setResolution(Number(e.target.value)) },
                [512, 768, 1024, 1536].map((n) => h('option', { key: n, value: String(n) }, String(n))),
              ),
            ),
            activeCamera &&
              h(
                'span',
                { className: 'vf-chip dim' },
                `${Math.round(activeCamera.fov)}° · ${activeCamera.aspect.toFixed(2)}:1`,
              ),
          ),

          showFrame &&
            view === 'cam' &&
            shotRect &&
            !fatal &&
            h(
              'div',
              { className: 'framebox', style: { width: shotRect.width, height: shotRect.height } },
              h('div', { style: { position: 'absolute', inset: 0, border: '1px solid rgba(255,255,255,.30)' } }),
              h('div', { style: { position: 'absolute', left: '33.33%', top: 0, width: 1, height: '100%', background: 'rgba(255,255,255,.22)' } }),
              h('div', { style: { position: 'absolute', left: '66.66%', top: 0, width: 1, height: '100%', background: 'rgba(255,255,255,.22)' } }),
              h('div', { style: { position: 'absolute', top: '33.33%', left: 0, height: 1, width: '100%', background: 'rgba(255,255,255,.22)' } }),
              h('div', { style: { position: 'absolute', top: '66.66%', left: 0, height: 1, width: '100%', background: 'rgba(255,255,255,.22)' } }),
            ),
          freeFraming &&
            !fatal &&
            h(
              'div',
              { className: 'adoptbar' },
              h('span', null, '导出使用', h('strong', null, `「${activeCamera.name}」`), '，不是当前视角'),
              h('button', { className: 'tiny', onClick: adoptFreeView }, '用当前视角更新'),
            ),
          h(
            'div',
            { className: 'vf-hint' },
            fatal || (view === 'cam' ? '机位视角 · 与导出画面一致' : '左键旋转 · 滚轮缩放 · 右键平移'),
          ),
          /* Status floats on the viewfinder so it is never scrolled away or pushed off-screen. */
          h(
            'div',
            { className: `vf-status statusbar${status.bad ? ' bad' : ''}`, title: status.text || '就绪' },
            status.text || '就绪',
          ),
        ),
        shots.length > 0 &&
          h(
            'div',
            { className: 'shots' },
            shots.map((shot) =>
              h(
                'figure',
                { key: shot.name, onClick: () => setPreview(shot) },
                h('img', { src: shot.dataUrl, alt: shot.name }),
                h('figcaption', null, shot.name),
              ),
            ),
            h(
              'div',
              { className: 'shotpath' },
              h('code', null, lastDir || ''),
              lastDir && h('button', { className: 'tiny', onClick: copyPath }, '复制路径'),
            ),
          ),
      ),

      /* Right column edge: dragging left widens the inspector. */
      h(Splitter, {
        h,
        React,
        axis: 'x',
        invert: true,
        value: layout.right,
        min: 190,
        max: 560,
        onResize: resizePart('right'),
      }),

      h(
        'div',
        { className: 'col-right insp', style: { width: layout.right } },
        sel
          ? h(
              'section',
              null,
              h(
                'h3',
                { title: '双击重命名', onDoubleClick: () => setRenaming(`h-${sel.id}`) },
                renaming === `h-${sel.id}`
                  ? h(NumberInputRename, {
                      initial: sel.name,
                      onDone: (name) => {
                        setRenaming(null);
                        if (name && name !== sel.name) patchObject(sel.id, { name });
                      },
                    })
                  : sel.name,
              ),
              /* Tabs group the parameters by what they do, so the panel is not one long list. */
              h(
                'div',
                { className: 'tabs' },
                h('button', { className: inspectorTab === 'transform' ? 'on' : '', onClick: () => setInspectorTab('transform') }, '变换'),
                h('button', { className: inspectorTab === 'appearance' ? 'on' : '', onClick: () => setInspectorTab('appearance') }, '外观'),
              ),
              inspectorTab === 'transform' &&
                h(React.Fragment, null,
                  tripleField('位置', sel.pos, (v) => patchObject(sel.id, { pos: v }), undefined, animFor('object', sel, 'pos')),
                  tripleField('旋转°', sel.rot, (v) => patchObject(sel.id, { rot: v }), 15, animFor('object', sel, 'rot')),
                  sel.kind === 'mannequin'
                    ? numField('缩放', objectScale(sel)[0], (v) => {
                        const s = Math.max(0.05, v);
                        patchObject(sel.id, { scale: [s, s, s] });
                      }, 0.05, animFor('object', sel, 'scale'))
                    : tripleField('缩放', objectScale(sel), (v) => patchObject(sel.id, { scale: v }), 0.05, animFor('object', sel, 'scale')),
                  sel.kind === 'box' ? tripleField('尺寸', sel.size, (v) => patchObject(sel.id, { size: v })) : null,
                  sel.kind === 'mannequin' &&
                    h(
                      'div',
                      { className: 'field' },
                      h('label', null, '姿态'),
                      h(
                        'select',
                        { value: sel.pose || 'stand', onChange: (e) => patchObject(sel.id, { pose: e.target.value }) },
                        POSES.map(([value, text]) => h('option', { key: value, value }, text)),
                      ),
                    ),
                ),
              inspectorTab === 'appearance' &&
                h(React.Fragment, null,
                  numField('透明度', sel.opacity ?? 1, (v) => patchObject(sel.id, { opacity: Math.max(0, Math.min(1, v)) }), 0.05, animFor('object', sel, 'opacity')),
                  h(
                    'div',
                    { className: 'field' },
                    h('label', null, '颜色'),
                    h('input', {
                      type: 'color',
                      className: 'swatch',
                      value: sel.color || `#${new THREE.Color(TONES[(sel.tone || 0) % TONES.length]).getHexString()}`,
                      onChange: (e) => patchObject(sel.id, { color: e.target.value }),
                      title: '自定义物体颜色',
                    }),
                    sel.color
                      ? h('button', { className: 'tiny', onClick: () => patchObject(sel.id, { color: null }), title: '恢复默认' }, '默认')
                      : h('span', { className: 'hintline' }, '默认'),
                  ),
                  h(
                    'div',
                    { className: 'field' },
                    h('label', null, '材质'),
                    h(
                      'select',
                      { value: sel.material || 'matte', onChange: (e) => patchObject(sel.id, { material: e.target.value }) },
                      MATERIAL_KINDS.map(([value, text]) => h('option', { key: value, value }, text)),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'addrow' },
                    h(
                      'button',
                      {
                        className: 'tiny',
                        onClick: () => {
                          edit((s) => ({ ...s, objects: s.objects.filter((o) => o.id !== sel.id) }));
                          setSelected(null);
                        },
                      },
                      '删除对象',
                    ),
                  ),
                ),
              /*
               * No separate "tracks" block: the diamond beside each parameter above already
               * arms and disarms that property, which is how JianYing presents it. A second
               * set of buttons for the same thing was redundant and let the two disagree.
               */
            )          : h('div', { className: 'empty' }, '在画布或左侧列表中选择一个对象。'),
        activeCamera &&
          h(
            'section',
            null,
            h(
              'h3',
              { title: '双击重命名', onDoubleClick: () => setRenaming(`h-cam-${activeCamera.id}`) },
              renaming === `h-cam-${activeCamera.id}`
                ? h(NumberInputRename, {
                    initial: activeCamera.name,
                    onDone: (name) => {
                      setRenaming(null);
                      if (name && name !== activeCamera.name) patchCamera(activeCamera.id, { name });
                    },
                  })
                : '机位 · ' + activeCamera.name,
            ),
            numField('视场角', activeCamera.fov, (v) => patchCamera(activeCamera.id, { fov: Math.min(120, Math.max(8, v)) }), 1, animFor('camera', activeCamera, 'fov')),
            h(
              'div',
              { className: 'field' },
              h('label', null, '画幅'),
              h(
                'select',
                { value: String(activeCamera.aspect), onChange: (e) => patchCamera(activeCamera.id, { aspect: Number(e.target.value) }) },
                ASPECTS.map(([n, v]) => h('option', { key: n, value: String(v) }, n)),
              ),
            ),
            tripleField('位置', activeCamera.pos, (v) => patchCamera(activeCamera.id, { pos: v }), undefined, animFor('camera', activeCamera, 'pos')),
            tripleField('朝向点', activeCamera.target, (v) => patchCamera(activeCamera.id, { target: v }), undefined, animFor('camera', activeCamera, 'target')),
            h(
              'div',
              { className: 'addrow' },
              h(
                'button',
                {
                  className: 'tiny',
                  onClick: () =>
                    patchCamera(activeCamera.id, {
                      pos: [round(freeCamRef.current.position.x), round(freeCamRef.current.position.y), round(freeCamRef.current.position.z)],
                      target: [round(controlsRef.current.target.x), round(controlsRef.current.target.y), round(controlsRef.current.target.z)],
                    }),
                },
                '用当前视角',
              ),
              scene.cameras.length > 1 &&
                h('button', { className: 'tiny', onClick: () => removeCamera(activeCamera.id) }, '删除机位'),
            ),
            h(
              'div',
              { className: 'addrow', style: { marginTop: 10 } },
              h('button', { className: 'tiny', onClick: () => addKey(activeCamera.id) }, '记录关键帧'),
              h('button', { className: 'tiny', onClick: exportPath, disabled: !!busy }, '导出运镜轨迹'),
              keyCount > 0 && h('button', { className: 'tiny', onClick: () => clearKeys(activeCamera.id) }, '清空'),
            ),
            h(
              'p',
              { className: 'note' },
              `运镜关键帧 ${keyCount} 个` + (keyCount >= 2 ? '，可导出轨迹。' : '；至少 2 帧可导出。'),
            ),
          ),
        h(
          'section',
          null,
          h('h3', null, '灯光'),
          numField('方位角', scene.light.azimuth, (v) => edit((s) => ({ ...s, light: { ...s.light, azimuth: v } })), 5),
          numField('高度角', scene.light.elevation, (v) => edit((s) => ({ ...s, light: { ...s.light, elevation: v } })), 5),
          numField('强度', scene.light.intensity, (v) => edit((s) => ({ ...s, light: { ...s.light, intensity: v } })), 0.1),
        ),
      ),
    ),

    /* ---------- timeline spans the full width beneath the body ---------- */
    !detached &&
      showTimeline &&
      h(Splitter, {
        h,
        React,
        axis: 'y',
        invert: true,
        value: layout.timeline,
        min: 120,
        max: Math.max(200, layoutHeight * 0.62),
        onResize: resizePart('timeline'),
      }),
    !detached &&
      showTimeline &&
      h(Timeline, {
        h,
        React,
        scene,
        time,
        setTime,
        playing,
        setPlaying,
        onChange: setScene,
        animatable: { props: ANIMATABLE, targets: ANIM_TARGETS },
        height: layout.timeline,
      }),

    /*
     * Detached lock screen.
     *
     * While the real editor lives in its own window, this panel must not accept input at all.
     * A notice rendered above the interface left the canvas, gizmo and timeline live behind it,
     * so a click that looked like it landed on the notice still rotated the camera. This is a
     * full-cover overlay that swallows every pointer and keyboard event, and the working UI is
     * not rendered behind it in the first place.
     */
    detached &&
      h(
        'div',
        {
          className: 'detach-mask',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '3D 导演台已在独立窗口中打开',
          // Belt and braces: pointer events are blocked by CSS, but a stray event that reaches
          // the mask must not fall through to the panel either.
          onPointerDown: (e) => e.stopPropagation(),
          onClick: (e) => e.stopPropagation(),
          onWheel: (e) => e.stopPropagation(),
          onKeyDown: (e) => e.stopPropagation(),
        },
        h(
          'div',
          { className: 'detach-card' },
          h('div', { className: 'detach-badge' }, h(CubeGlyph, { size: 22 })),
          h('strong', null, '3D 导演台已在独立窗口中打开'),
          h(
            'p',
            null,
            '主界面已锁定，避免两个窗口同时编辑同一场景。请在独立窗口里继续操作；点左侧栏图标会把它带到前台，关闭它即可回到这里。',
          ),
          h(
            'div',
            { className: 'detach-actions' },
            h('button', { className: 'primary', onClick: openDetached, disabled: detachBusy }, '切到独立窗口'),
            h('button', { onClick: closeDetached, disabled: detachBusy }, '关闭并收回'),
          ),
        ),
      ),
  );
}

function slug(text) {
  return (
    String(text)
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
      .replace(/^-|-$/g, '') || 'shot'
  );
}

/* Browser fallback: hand the whole export over as one archive. */
function downloadZip(name, files) {
  const blob = buildZip(files);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${name}.zip`;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
    link.remove();
  }, 4000);
  return files.length;
}

function describeSave(saved, subject) {
  if (saved.via === 'host') return `${subject} → ${saved.dir}`;
  return `${subject}：已下载为 ${saved.zip}（工作区写入未启用：${saved.hostError}）。重启应用后可直接写入工作区。`;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/* ---------------- locale ---------------- */

const zh = {
  meta: {
    title: '3D 导演台',
    description:
      '灰盒三维导演台：在画布上摆位构图、设置多个机位，一键导出 AI 参考图（深度 / 法线 / 边缘 / 物体分割）、相机参数、运镜轨迹与分镜稿。从左侧栏的「3D 导演台」图标进入，导出文件保存在工作区的 .dsh-3d-shots 目录。',
  },
  title: '3D 导演台',
};

const en = {
  meta: {
    title: '3D director console',
    description:
      'A greybox 3D staging console: block out a shot, set up several cameras, and export AI reference passes (depth, normal, edges, object segmentation) together with camera parameters, camera moves, and storyboard sheets. Open it from the "3D director" icon in the left sidebar; exports are written to the .dsh-3d-shots folder in the workspace.',
  },
  title: '3D director',
};

window.__ModuleLoader__.load({
  id: ID,
  factory(require) {
    React = require('react');

    function Icon(props) {
      const size = (props && props.size) || 20;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          'aria-hidden': true,
        },
        h('path', { d: 'M3 8.5 12 3.5l9 5v7l-9 5-9-5z', strokeLinejoin: 'round' }),
        h('path', { d: 'M3 8.5 12 13.5l9-5M12 13.5v7', strokeLinejoin: 'round' }),
        h('circle', { cx: 17.6, cy: 15.6, r: 2.6 }),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('dsh-3d-director', 'zh', zh));
        ctx.effect(() => ctx.locale.register('dsh-3d-director', 'zh-CN', zh));
        ctx.effect(() => ctx.locale.register('dsh-3d-director', 'en', en));
        const translate = ctx.locale.bind('dsh-3d-director');
        const label = () => String(translate('title'));

        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'dsh-3d-director', order: 25, label }, Icon),
        );
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'dsh-3d-director' }, Director));
      },
    };
  },
});
