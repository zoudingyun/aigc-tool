import { promises as fsp, existsSync } from 'node:fs';
import { join, resolve as resolvePath, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/*
 * `connection` is the only hard dependency: the export route cannot exist without it.
 * The working directory and the tool registry are read through optional access, so this
 * Host half still activates in a profile that does not mount them.
 */
export const inject = ['connection'];

const SHOTS_DIR = '.dsh-3d-shots';
const SCENE_FILE = 'scene.json';
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

function safeSegment(value, fallback) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return fallback;
  const cleaned = text
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/^\.+/, '')
    .slice(0, 64)
    .trim();
  return cleaned || fallback;
}

function decodeDataUrl(dataUrl) {
  /*
   * A Blob whose type includes a codec reports `data:video/mp4;codecs=avc1;base64,…`, so the
   * parameters between the media type and `;base64` have to be tolerated. Requiring `;base64`
   * right after the type rejected every video file.
   *
   * The payload stays restricted to the base64 alphabet: Node's decoder silently yields an
   * empty buffer for garbage instead of throwing, so a permissive pattern would accept
   * `base64,!!!!` and write an empty file rather than reporting the error.
   */
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl));
  if (!match) throw new Error('unsupported data URL');
  return { mediaType: match[1].toLowerCase(), bytes: Buffer.from(match[2], 'base64') };
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

async function readBody(request, limit) {
  const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (type !== 'application/json') throw Object.assign(new Error('请求必须使用 JSON。'), { status: 415 });
  const text = await request.text();
  if (text.length > limit) throw Object.assign(new Error('请求体过大。'), { status: 413 });
  return JSON.parse(text);
}

/** Write text and data-URL files under `<workspace>/.dsh-3d-shots/<name>/`. */
async function writeShots(root, name, files) {
  const base = join(root, SHOTS_DIR);
  const dir = resolvePath(join(base, safeSegment(name, 'shot')));
  if (dir !== base && !dir.startsWith(base + sep)) throw new Error('目标目录越界。');

  await fsp.mkdir(dir, { recursive: true });

  const written = [];
  let total = 0;
  for (const file of files) {
    const fileName = safeSegment(file && file.name, '');
    if (!fileName) throw new Error('文件名无效。');
    const target = resolvePath(join(dir, fileName));
    if (!target.startsWith(dir + sep)) throw new Error('文件名越界。');

    if (typeof file.text === 'string') {
      const bytes = Buffer.byteLength(file.text, 'utf8');
      total += bytes;
      if (total > MAX_TOTAL_BYTES) throw new Error('导出体积超出上限。');
      await fsp.writeFile(target, file.text, 'utf8');
      written.push({ name: fileName, bytes });
      continue;
    }

    const decoded = decodeDataUrl(file.dataUrl);
    total += decoded.bytes.length;
    if (total > MAX_TOTAL_BYTES) throw new Error('导出体积超出上限。');
    await fsp.writeFile(target, decoded.bytes);
    written.push({ name: fileName, bytes: decoded.bytes.length });
  }

  return { dir: join(SHOTS_DIR, safeSegment(name, 'shot')), absoluteDir: dir, files: written };
}

/**
 * Locate an Electron executable that can open a real OS window.
 *
 * DSH exposes no "open a window" API, so — exactly like `dsh-pet` does — this plugin launches
 * a small Electron app of its own. `DSH_NODE_EXECUTABLE` is the DSH binary and must not be
 * used: running it here would start a second Harness, not a window.
 */
function findElectron() {
  const candidates = [];
  if (process.env.D3D_ELECTRON_PATH) candidates.push(process.env.D3D_ELECTRON_PATH);

  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (home) {
    // dsh-pet downloads Electron into this shared cache, so reuse it when present.
    candidates.push(join(home, '.dsh', 'electron', 'electron.exe'));
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, 'electron', 'electron.exe'));
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

const packageRoot = resolvePath(fileURLToPath(new URL('.', import.meta.url)));

export async function apply(ctx) {
  /*
   * `workingDirectory.defaultDirectory` is the profile directory, not the folder the user
   * opened, so exports would land in the profile. Prefer, in order: the exact directory of
   * the agent making the call, then the most recently used workspace.
   */
  const resolveRoot = () => {
    try {
      const agents = ctx.get ? ctx.get('agents') : undefined;
      const workingDirectory = ctx.get ? ctx.get('workingDirectory') : undefined;
      const agent = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined;
      if (agent && workingDirectory && typeof workingDirectory.get === 'function') {
        const dir = workingDirectory.get(agent.session ?? agent);
        if (dir) return resolvePath(dir);
      }
    } catch {
      /* not every call arrives from an agent */
    }

    try {
      const registry = ctx.get ? ctx.get('workspaceRegistry') : undefined;
      const spaces = registry && typeof registry.list === 'function' ? registry.list() : [];
      const usable = spaces.filter((space) => space && typeof space.path === 'string' && space.path);
      if (usable.length) {
        return resolvePath(usable[0].path);
      }
    } catch {
      /* registry unavailable in this profile */
    }

    const wd = ctx.get ? ctx.get('workingDirectory') : undefined;
    const dir = wd && typeof wd.defaultDirectory === 'string' ? wd.defaultDirectory : '';
    return dir ? resolvePath(dir) : undefined;
  };

  ctx.effect(() =>
    ctx.connection.fetch.register({
      path: '/api/3d-director/save',
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        try {
          const root = resolveRoot();
          if (!root) return json({ error: '当前 profile 未挂载工作目录服务，无法定位导出位置。' }, 503);

          const body = await readBody(request, MAX_TOTAL_BYTES);
          const files = Array.isArray(body && body.files) ? body.files : [];
          if (!files.length) return json({ error: '没有要保存的文件。' }, 400);

          const result = await writeShots(root, body.name, files);
          return json({ ok: true, ...result });
        } catch (error) {
          return json({ error: String((error && error.message) || error), status: error.status }, error.status || 400);
        }
      },
    }),
  );

  /*
   * The same write path, exposed to the agent. Besides letting the model inspect its own
   * exports, this is what makes the export verifiable without a human in the loop: the
   * route sits behind browser authentication, a tool call does not.
   */
  /*
   * Detached window control.
   *
   * One child process at a time; a second request focuses the window that is already open
   * rather than stacking duplicates. The child is owned by this plugin's effect, so unloading
   * the plugin closes the window instead of leaving an orphan process behind.
   */
  let child = null;
  let lastBounds = null;
  let lastError = null;
  // True only once the child reports that a window is actually on screen.
  let windowReady = false;

  const stopChild = async () => {
    const running = child;
    child = null;
    if (!running) return;
    try {
      running.stdin?.end();
      running.kill();
    } catch {
      /* already gone */
    }
  };

  ctx.effect(() => () => {
    stopChild();
  });

  const launchDetached = (bootInfo) => {
    const electron = findElectron();
    if (!electron) {
      return {
        ok: false,
        error:
          '未找到可用的 Electron。设置环境变量 D3D_ELECTRON_PATH 指向 electron.exe 后重启，或先启用 dsh-pet（它会下载一份 Electron 到 ~/.dsh/electron）。',
      };
    }

    const appDir = join(packageRoot, 'popout');
    // Electron will not treat a directory as an app without a manifest that names its entry.
    for (const [file, why] of [
      ['package.json', 'Electron 需要它才知道入口文件'],
      ['main.js', '窗口主进程脚本'],
      ['index.html', '面板页面'],
    ]) {
      if (!existsSync(join(appDir, file))) {
        return { ok: false, error: `弹窗资源缺失：popout/${file} 不存在（${why}）。` };
      }
    }

    const env = { ...process.env, D3D_BOOT: JSON.stringify(bootInfo || {}) };
    // ELECTRON_RUN_AS_NODE would make the child a Node script host instead of a window app.
    delete env.ELECTRON_RUN_AS_NODE;

    const spawned = spawn(electron, [appDir], {
      cwd: appDir,
      env,
      // A piped stdin carries the "focus" command; stdout reports bounds and readiness back.
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: false,
    });
    child = spawned;

    spawned.stdout?.setEncoding('utf8');
    spawned.stdout?.on('data', (chunk) => {
      const text = String(chunk);
      const visible = /WINDOW_VISIBLE (\{[^}]*\})/.exec(text);
      if (visible) {
        try {
          lastBounds = JSON.parse(visible[1]);
        } catch {
          /* ignore a malformed report */
        }
        windowReady = true;
      }
      const failed = /PAGE_FAILED (\d+) ([^]*?) (\S+)/.exec(text);
      if (failed) lastError = `页面加载失败（${failed[1]}）：${failed[2]}`;
      const match = /BOUNDS (\{[^}]*\})/.exec(text);
      if (match) {
        try {
          lastBounds = JSON.parse(match[1]);
        } catch {
          /* ignore a malformed report */
        }
      }
    });
    spawned.stderr?.setEncoding('utf8');
    spawned.stderr?.on('data', (chunk) => {
      // Electron prints noisy GL warnings; only this app's own FATAL marker is recorded.
      const text = String(chunk);
      if (text.startsWith('FATAL')) lastError = text.trim();
    });
    spawned.on('exit', () => {
      if (child === spawned) child = null;
      windowReady = false;
    });
    spawned.on('error', () => {
      if (child === spawned) child = null;
    });

    return { ok: true, electron };
  };

  ctx.effect(() =>
    ctx.connection.fetch.register({
      path: '/api/3d-director/popout',
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        try {
          const body = await readBody(request, 256 * 1024);
          const action = String((body && body.action) || '').trim();

          if (action === 'open') {
            if (child) {
              // Already detached: raise it instead of opening a second window.
              child.stdin?.write('focus\n');
              return json({ ok: true, already: true, focused: true, visible: windowReady });
            }
            const result = launchDetached(body.boot || {});
            if (!result.ok) return json(result, 503);

            /*
             * Report only after the window has actually appeared. Returning success the moment
             * the process spawned hid a real failure once: a missing manifest made Electron
             * exit before drawing anything, and the panel still said it had opened.
             */
            const deadline = Date.now() + 12000;
            while (!windowReady && child && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 150));
            }
            if (!windowReady) {
              const reason = lastError || '独立窗口未能在 12 秒内显示';
              await stopChild();
              return json({ ok: false, error: reason }, 503);
            }
            return json({ ok: true, already: false, visible: true });
          }

          if (action === 'close') {
            await stopChild();
            return json({ ok: true });
          }

          if (action === 'status') {
            return json({ ok: true, open: !!child, visible: windowReady, bounds: lastBounds, error: lastError });
          }

          return json({ error: '不支持的操作。' }, 400);
        } catch (error) {
          return json({ error: String((error && error.message) || error) }, error.status || 400);
        }
      },
    }),
  );

  ctx.effect(() => {
    const tools = ctx.get ? ctx.get('tools') : undefined;    if (!tools || typeof tools.register !== 'function') return () => {};

    return tools.register({
      name: 'director_save_shots',
      description:
        'Save 3D director export files (render passes, camera.json, scene.json) into the workspace under .dsh-3d-shots/<name>/. Use it to place files the director console produced, or to verify the export route works. Does not render anything.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Sub-directory name for this export, e.g. "cam-a-20261130-101500".' },
          files: {
            type: 'array',
            description: 'Files to write. Provide either `text` or `dataUrl` for each entry.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                text: { type: 'string' },
                dataUrl: { type: 'string' },
              },
              required: ['name'],
              additionalProperties: false,
            },
          },
        },
        required: ['name', 'files'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        const root = resolveRoot();
        if (!root) throw new Error('当前 profile 未挂载工作目录服务，无法定位导出位置。');
        const files = Array.isArray(args && args.files) ? args.files : [];
        if (!files.length) throw new Error('没有要保存的文件。');
        const result = await writeShots(root, args.name, files);
        return { ok: true, ...result };
      },
    });
  });
}
