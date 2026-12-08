/**
 * Timeline view for the scene. Renders per-object property tracks, the playhead, and the
 * transport. All animation state lives in `scene.tracks`, keyed `<kind>/<id>/<prop>`, so the
 * whole animation survives a reload with the rest of the scene.
 */
import { EASE_PRESETS, upsertKeyframe, removeKeyframe } from './anim.js';

const ROW_H = 22;
const LABEL_W = 176;
const HEAD_H = 26;

const fmt = (v) => (Math.abs(v - Math.round(v)) < 1e-6 ? String(Math.round(v)) : v.toFixed(2));

/*
 * Timecode the way an editor shows it: hours:minutes:seconds:frames, not raw seconds.
 * Premiere and After Effects both use HH:MM:SS:FF, so a number like 00:00:02:15 reads
 * instantly to anyone who has cut video.
 */
export function timecode(seconds, fps = 30) {
  const safe = Math.max(0, Number(seconds) || 0);
  const total = Math.round(safe * fps);
  const f = total % fps;
  const s = Math.floor(total / fps) % 60;
  const m = Math.floor(total / (fps * 60)) % 60;
  const hh = Math.floor(total / (fps * 3600));
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(hh)}:${p(m)}:${p(s)}:${p(f)}`;
}

/** Short ruler label: drop the hour field until the sequence is actually an hour long. */
function rulerLabel(seconds, fps, showHours) {
  const tc = timecode(seconds, fps);
  return showHours ? tc : tc.slice(3);
}

export function trackKey(kind, id, prop) {
  return `${kind}/${id}/${prop}`;
}

export function Timeline({ h, React, scene, time, setTime, playing, setPlaying, onChange, animatable, height }) {
  const [selected, setSelected] = React.useState(null);
  const [easeMenu, setEaseMenu] = React.useState(null);
  const [collapsed, setCollapsed] = React.useState(false);
  const listRef = React.useRef(null);

  const duration = scene.duration || 5;
  const fps = scene.fps || 30;
  const tracks = scene.tracks || {};

  // Rows are grouped per target, then per property, so the shape mirrors the scene.
  const groups = [];
  for (const [kind, meta] of Object.entries(animatable.targets)) {
    for (const item of meta.list(scene)) {
      const props = animatable.props[kind];
      const rows = props
        .map((prop) => ({ prop, key: trackKey(kind, item.id, prop.key), frames: tracks[trackKey(kind, item.id, prop.key)] || [] }))
        .filter((row) => row.frames.length > 0);
      if (rows.length) groups.push({ kind, item, rows, label: meta.label });
    }
  }

  const setTrack = (key, frames) => {
    const next = { ...tracks };
    if (!frames.length) delete next[key];
    else next[key] = frames;
    onChange({ ...scene, tracks: next });
  };

  const addKeyAtPlayhead = (kind, item, prop, key) => {
    const frames = tracks[key] || [];
    const value = prop.read(item);
    setTrack(key, upsertKeyframe(frames, time, value, 'easeInOut'));
  };

  const removeKey = (key, t) => setTrack(key, removeKeyframe(tracks[key], t));

  const setEase = (key, t, ease) => {
    setTrack(
      key,
      (tracks[key] || []).map((k) => (Math.abs(k.t - t) < 1e-4 ? { ...k, ease } : k)),
    );
    setEaseMenu(null);
  };

  /*
   * Ruler marks. Editors label the ruler in timecode and add a tick on every second, with a
   * taller mark on the labels, so the eye can count seconds without reading numbers.
   */
  const labelStep = duration <= 6 ? 0.5 : duration <= 20 ? 1 : 5;
  const showHours = duration >= 3600;
  const rulerTicks = [];
  for (let t = 0; t <= duration + 1e-6; t += labelStep) {
    rulerTicks.push({ t: Number(t.toFixed(4)), labeled: true });
  }
  const secondStep = duration <= 30 ? 1 : duration <= 120 ? 5 : 30;
  for (let t = 0; t <= duration + 1e-6; t += secondStep) {
    const rounded = Number(t.toFixed(4));
    if (!rulerTicks.some((tick) => Math.abs(tick.t - rounded) < 1e-4)) {
      rulerTicks.push({ t: rounded, labeled: false });
    }
  }
  rulerTicks.sort((a, b) => a.t - b.t);

  /*
   * Scrubbing.
   *
   * The lane area is its own column — the track labels sit in a sibling element — so the
   * time is the pointer's position inside that column. An earlier version also subtracted
   * the label width, which put every computed time far to the left of the cursor and made
   * dragging look broken.
   *
   * The 8px horizontal padding of the ruler and lanes is the same everywhere, so the ruler is
   * used as the reference box for both and the percentages line up with the ticks and keys.
   */
  const seekFrom = (event) => {
    const ruler = listRef.current && listRef.current.querySelector('.tl-ruler');
    if (!ruler) return;
    const rect = ruler.getBoundingClientRect();
    const pad = 8;
    const usable = Math.max(1, rect.width - pad * 2);
    const x = Math.min(Math.max(event.clientX - rect.left - pad, 0), usable);
    setTime(Math.max(0, Math.min(duration, (x / usable) * duration)));
  };

  const beginScrub = (event) => {
    if (event.button !== 0) return;
    // A keyframe or a menu owns its own pointer gestures.
    if (event.target.closest('.tl-key')) return;
    event.preventDefault();
    seekFrom(event);
    const move = (e) => seekFrom(e);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return h(
    'div',
    { className: 'tl', style: Number.isFinite(height) ? { height, maxHeight: 'none', flex: '0 0 auto' } : undefined },
    h(
      'div',
      { className: 'tl-head' },
      h(
        'div',
        { className: 'tl-transport' },
        h('button', { onClick: () => setPlaying(!playing), title: playing ? '暂停' : '播放' }, playing ? '暂停' : '播放'),
        h('button', { onClick: () => { setPlaying(false); setTime(0); }, title: '回到起点' }, '⏮'),
        h(
          'span',
          { className: 'tl-clock', title: '时:分:秒:帧' },
          timecode(time, fps),
          h('em', null, '/ ' + timecode(duration, fps)),
        ),
        h(
          'label',
          { className: 'tl-field' },
          '时长',
          h('input', {
            type: 'number',
            min: 0.5,
            step: 0.5,
            value: duration,
            onChange: (e) => {
              const next = Math.max(0.5, Number(e.target.value) || 1);
              onChange({ ...scene, duration: next });
              setTime(Math.min(time, next));
            },
          }),
        ),
      ),
      h('span', { style: { flex: 1 } }),
      h(
        'button',
        {
          onClick: () => addKeyAtPlayhead(selected.kind, selected.item, selected.prop, selected.key),
          disabled: !selected,
          title: selected ? '在播放头位置为所选属性插入关键帧' : '先在下方选中一条属性',
        },
        '插入关键帧',
      ),
      h('button', { className: 'tiny', onClick: () => setCollapsed(!collapsed), title: collapsed ? '展开时间轴' : '收起时间轴' }, collapsed ? '展开' : '收起'),
    ),
    h(
      'div',
      { className: 'tl-body' },
      h(
        'div',
        { className: 'tl-labels' },
        h('div', { className: 'tl-label-head' }, '轨道'),
        groups.length === 0 &&
          h(
            'div',
            { className: 'tl-empty' },
            h('strong', null, '还没有关键帧'),
            h('span', null, '选中一个对象，点参数右侧的 ◆ 开始记录动画'),
          ),
        groups.map((group) =>
          h(
            'div',
            { className: 'tl-group', key: `${group.kind}-${group.item.id}` },
            h(
              'div',
              { className: 'tl-groupname' },
              h('span', null, group.item.name || group.item.id),
              h('em', null, group.label),
            ),
            group.rows.map((row) =>
              h(
                'div',
                {
                  key: row.key,
                  className: `tl-rowlabel${selected && selected.key === row.key ? ' on' : ''}`,
                  onClick: () => setSelected({ kind: group.kind, item: group.item, prop: row.prop, key: row.key }),
                  title: `${row.prop.label} · ${row.frames.length} 个关键帧`,
                },
                h('i', { className: `rowbar ${row.prop.key}` }),
                h('span', { className: 'rn' }, row.prop.label),
                h('em', null, `${row.frames.length}`),
              ),
            ),
          ),
        ),
      ),
      h(
        'div',
        { className: 'tl-lanes', ref: listRef, onPointerDown: beginScrub },
        h(
          'div',
          { className: 'tl-ruler' },
          rulerTicks.map((tick) =>
            h(
              'span',
              {
                key: tick.t,
                className: `tl-tick${tick.labeled ? ' major' : ''}`,
                style: { left: `${(tick.t / duration) * 100}%` },
              },
              tick.labeled ? h('em', null, rulerLabel(tick.t, fps, showHours)) : null,
            ),
          ),
        ),
        groups.map((group) =>
          h(
            'div',
            { className: 'tl-group', key: `${group.kind}-${group.item.id}` },
            h('div', { className: 'tl-groupname' }, ''),
            group.rows.map((row) =>
              h(
                'div',
                {
                  key: row.key,
                  className: `tl-lane${selected && selected.key === row.key ? ' on' : ''}`,
                  onDoubleClick: (event) => {
                    const track = event.currentTarget.querySelector('.tl-track') || event.currentTarget;
                    const rect = track.getBoundingClientRect();
                    const x = event.clientX - rect.left;
                    const t = Math.min(duration, Math.max(0, (x / rect.width) * duration));
                    const value = row.prop.read(group.item);
                    setTrack(row.key, upsertKeyframe(tracks[row.key] || [], t, value, 'easeInOut'));
                  },
                  title: '双击空白处可在该时刻插入关键帧',
                },
                /*
                 * Keys live in an inner track so a percentage resolves against the drawing
                 * area, not the lane's padding: at 0% a key would otherwise slide under the
                 * sticky label column and become unclickable.
                 */
                h(
                  'div',
                  { className: 'tl-track' },
                  row.frames.map((kf) =>
                    h(
                      'span',
                      {
                        key: kf.t,
                        className: `tl-key${selected && selected.key === row.key ? ' sel' : ''}`,
                        style: { left: `${(kf.t / duration) * 100}%` },
                        title: `${kf.t.toFixed(2)}s · ${kf.ease || 'linear'}`,
                        onClick: (event) => {
                          event.stopPropagation();
                          setSelected({ kind: group.kind, item: group.item, prop: row.prop, key: row.key });
                          setEaseMenu({ key: row.key, t: kf.t, x: event.clientX, y: event.clientY });
                        },
                        onDoubleClick: (event) => {
                          event.stopPropagation();
                          removeKey(row.key, kf.t);
                        },
                      },
                      h('i', { style: { background: easeColor(kf.ease) } }),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
        /*
         * The playhead runs the full height across every track, the way an editor's transport
         * line does. It lives in an inset overlay so a percentage equals the same span the
         * ruler ticks and keyframes use.
         */
        h(
          'div',
          { className: 'tl-playlayer' },
          /*
           * The transport line is a solid 2px bar with a numbered head, matching how Premiere
           * and After Effects draw their current-time indicator: unmistakable against the
           * keyframe marks, and readable while scrubbing.
           */
          h(
            'div',
            { className: 'tl-playhead', style: { left: `${(time / duration) * 100}%` } },
            h(
              'b',
              {
                // Keep the timecode label inside the lane column at both ends.
                className: time / duration < 0.06 ? 'at-start' : time / duration > 0.94 ? 'at-end' : '',
              },
              timecode(time, fps),
            ),
          ),
        ),
      ),
    ),
    easeMenu &&
      h(
        'div',
        {
          className: 'tl-menu',
          style: { left: Math.min(easeMenu.x, window.innerWidth - 170), top: Math.min(easeMenu.y + 8, window.innerHeight - 190) },
        },
        EASE_PRESETS.map(([name, label]) =>
          h(
            'button',
            {
              key: name,
              onClick: () => setEase(easeMenu.key, easeMenu.t, name),
            },
            label,
          ),
        ),
        h('button', { className: 'danger', onClick: () => { removeKey(easeMenu.key, easeMenu.t); setEaseMenu(null); } }, '删除关键帧'),
      ),
  );
}

function easeColor(name) {
  if (name === 'easeIn') return '#3b82f6';
  if (name === 'easeOut') return '#16a34a';
  if (name === 'easeInOut') return '#f0a83a';
  return '#9fb0c2';
}
