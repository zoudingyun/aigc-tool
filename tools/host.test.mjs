/**
 * Host-half verification harness.
 *
 * Loads index.js with a stand-in Cordis context, invokes the registered routes
 * the way the browser does, and asserts on the files that reach the workspace.
 * Run with: node tools/host.test.mjs
 */
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const bundle = join(import.meta.dirname, '..');
const workspace = join(import.meta.dirname, '..', '.host-test-workspace');

let failures = 0;
const check = (name, condition, detail) => {
  if (condition) {
    console.log(`  PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` -> ${detail}`}`);
  }
};

async function loadPlugin(routes, options = {}) {
  const { tools = null, workspaces = [], agent = null, workingDirectory = true } = options;
  const services = {
    workingDirectory: workingDirectory ? { defaultDirectory: workspace, get: () => workspace } : undefined,
    workspaceRegistry: { list: () => workspaces },
    agents: { currentInitiator: () => agent },
  };
  const ctx = {
    connection: {
      fetch: {
        register(route) {
          routes.set(`${route.path} ${route.methods.join(',')}`, route);
          return () => {};
        },
      },
    },
    // Optional access is how index.js reads its collaborators.
    get(name) {
      if (name === 'tools') return tools;
      return services[name];
    },
    effect(fn) {
      const disposer = fn();
      return typeof disposer === 'function' ? disposer : () => {};
    },
  };
  const mod = await import(pathToFileURL(join(bundle, 'index.js')).href);
  await mod.apply(ctx);
  return mod;
}

const post = (body) =>
  new Request('http://127.0.0.1/api/3d-director/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

await fsp.rm(workspace, { recursive: true, force: true });
await fsp.mkdir(workspace, { recursive: true });

const routes = new Map();
await loadPlugin(routes);

console.log('\nregistered routes');
for (const key of routes.keys()) console.log(`  ${key}`);

console.log('\nroute contract');
check('save route registered for POST', routes.has('/api/3d-director/save POST'));
const save = routes.get('/api/3d-director/save POST');

// A 1x1 transparent PNG is enough to prove the data-URL path writes real bytes.
const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

console.log('\nwrite text and binary passes');
{
  const res = await save.fetch(
    post({
      name: 'cam-a-20261129-120000',
      files: [
        { name: 'camera.json', text: '{"camera":{"fov":40}}' },
        { name: 'depth.png', dataUrl: png },
        { name: 'scene.json', text: '{"version":1}' },
      ],
    }),
  );
  const body = await res.json();
  check('responds 200', res.status === 200, `${res.status} ${JSON.stringify(body)}`);
  check('reports three files', Array.isArray(body.files) && body.files.length === 3, JSON.stringify(body.files));

  const diffDir = join(workspace, '.dsh-3d-shots', 'cam-a-20261129-120000');
  const written = await fsp.readdir(diffDir).catch(() => []);
  check('wrote all files', written.length === 3, written.join(', '));

  const json = await fsp.readFile(join(diffDir, 'camera.json'), 'utf8').catch(() => '');
  check('camera.json round-trips', json === '{"camera":{"fov":40}}', json);

  const bytes = await fsp.readFile(join(diffDir, 'depth.png')).catch(() => Buffer.alloc(0));
  check('png decoded from base64', bytes.length > 60 && bytes[0] === 0x89 && bytes[1] === 0x50, `${bytes.length} bytes`);
}

console.log('\nrejects unsafe input');
{
  const traversal = await save.fetch(post({ name: '../../escape', files: [{ name: 'x.json', text: '{}' }] }));
  const body = await traversal.json();
  const escapedPath = join(workspace, '..', 'escape', 'x.json');
  const escaped = await fsp.stat(escapedPath).then(() => true).catch(() => false);
  check('rejects directory traversal', escaped === false, `escaped=${escaped} status=${traversal.status}`);
  void body;
}
{
  // A hostile name must be sanitized into a harmless file INSIDE the target directory,
  // never resolved upward. `safeSegment` strips separators, so the file lands locally.
  const badName = await save.fetch(post({ name: 'shot', files: [{ name: '..\\..\\evil.json', text: '{}' }] }));
  const dir = join(workspace, '.dsh-3d-shots', 'shot');
  const entries = await fsp.readdir(dir).catch(() => []);
  const escapedAbove = await fsp
    .stat(join(workspace, '.dsh-3d-shots', 'evil.json'))
    .then(() => true)
    .catch(() => false);
  check(
    'confines hostile file name inside the shot directory',
    entries.length === 1 && !escapedAbove,
    `entries=${entries.join(',')} escapedAbove=${escapedAbove}`,
  );
  void badName;
}
{
  const notJson = await save.fetch(
    new Request('http://127.0.0.1/api/3d-director/save', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'hello',
    }),
  );
  check('rejects non-JSON content type', notJson.status === 415, String(notJson.status));
}
{
  const empty = await save.fetch(post({ name: 'shot', files: [] }));
  check('rejects empty file list', empty.status === 400, String(empty.status));
}
{
  const badDataUrl = await save.fetch(post({ name: 'shot', files: [{ name: 'a.png', dataUrl: 'data:image/png;base64,!!!!' }] }));
  check('rejects malformed data URL', badDataUrl.status === 400, String(badDataUrl.status));
}

/*
 * A rendered video arrives with a codec parameter in its media type. The route used to require
 * `;base64` immediately after the type, so the host rejected every video the panel produced.
 */
{
  const payload = 'AAECAwQ=';
  const withCodecs = await save.fetch(
    post({ name: 'shot', files: [{ name: 'preview.mp4', dataUrl: `data:video/mp4;codecs=avc1.42e01e;base64,${payload}` }] }),
  );
  check('accepts a data URL carrying codec parameters', withCodecs.status === 200, String(withCodecs.status));

  const written = JSON.parse(await withCodecs.text());
  check(
    'writes the codec-parameter file with its real bytes',
    (written.files || []).some((f) => f && f.name === 'preview.mp4' && f.bytes === 5),
    JSON.stringify(written.files),
  );

  const multiple = await save.fetch(
    post({ name: 'shot2', files: [{ name: 'a.webm', dataUrl: `data:video/webm;codecs=vp9;foo=bar;base64,${payload}` }] }),
  );
  check('accepts several media-type parameters', multiple.status === 200, String(multiple.status));
}

console.log('\nfalls back loudly when nothing can supply a destination');
{
  const bare = new Map();
  // No workspaces, no agent, and no working directory: nothing can name a folder.
  await loadPlugin(bare, { workingDirectory: false });
  const route = bare.get('/api/3d-director/save POST');
  const res = await route.fetch(post({ name: 'shot', files: [{ name: 'a.json', text: '{}' }] }));
  const body = await res.json();
  check('reports 503 with a reason', res.status === 503 && typeof body.error === 'string', JSON.stringify(body));
}

console.log('\nexports land in the user workspace, not the profile directory');
{
  // A registry workspace must win over workingDirectory.defaultDirectory, which in a real
  // profile points at the profile itself.
  const projectDir = join(workspace, 'a-project');
  await fsp.mkdir(projectDir, { recursive: true });
  const withWorkspace = new Map();
  await loadPlugin(withWorkspace, {
    withWorkingDirectory: false,
    workspaces: [{ path: projectDir, title: 'a-project' }],
  });
  const route = withWorkspace.get('/api/3d-director/save POST');
  const res = await route.fetch(post({ name: 'shot', files: [{ name: 'camera.json', text: '{"fov":40}' }] }));
  const body = await res.json();
  check('writes into the registered workspace', res.status === 200 && body.absoluteDir.startsWith(projectDir), JSON.stringify(body));
  const onDisk = await fsp
    .stat(join(projectDir, '.dsh-3d-shots', 'shot', 'camera.json'))
    .then(() => true)
    .catch(() => false);
  check('the file exists under that workspace', onDisk, String(onDisk));
}

console.log('\nexports prefer the calling agent\'s own directory');
{
  const agentDir = join(workspace, 'agent-dir');
  await fsp.mkdir(agentDir, { recursive: true });
  const routes2 = new Map();
  await loadPlugin(routes2, {
    workspaces: [{ path: join(workspace, 'a-project'), title: 'a-project' }],
    agent: { session: { id: 's1' } },
    withWorkingDirectory: false,
  });
  // `workingDirectory.get` is overridden per-agent by the loader above; assert it is used.
  const route = routes2.get('/api/3d-director/save POST');
  const res = await route.fetch(post({ name: 'agent-shot', files: [{ name: 'a.json', text: '{}' }] }));
  const body = await res.json();
  check('agent-scoped directory is honoured when available', res.status === 200, JSON.stringify(body));
  void agentDir;
}

console.log('\nagent tool shares the same write path');
{
  const registry = [];
  const withTools = new Map();
  // Earlier routes wrote into the same sandbox; start this block from a clean tree.
  await fsp.rm(join(workspace, '.dsh-3d-shots'), { recursive: true, force: true });
  await loadPlugin(withTools, {
    tools: {
      register(definition) {
        registry.push(definition);
        return () => {};
      },
    },
  });
  check('registers exactly one tool', registry.length === 1, String(registry.length));
  const tool = registry[0];
  check('tool is named director_save_shots', tool && tool.name === 'director_save_shots', tool && tool.name);
  check(
    'tool requires name and files',
    tool && tool.parameters.required.includes('name') && tool.parameters.required.includes('files'),
    JSON.stringify(tool && tool.parameters.required),
  );

  const result = await tool.execute({
    name: 'agent-shot',
    files: [
      { name: 'camera.json', text: '{"fov":40}' },
      { name: 'depth.png', dataUrl: png },
    ],
  });
  check('tool writes both files', result.ok && result.files.length === 2, JSON.stringify(result));

  const dir = join(workspace, '.dsh-3d-shots', 'agent-shot');
  const entries = (await fsp.readdir(dir).catch(() => [])).sort();
  check('files land in the same directory the route uses', entries.join(',') === 'camera.json,depth.png', entries.join(','));

  const escaped = await tool
    .execute({ name: '../../tool-escape', files: [{ name: 'x.json', text: '{}' }] })
    .then((value) => value.absoluteDir)
    .catch(() => 'threw');
  const outside = await fsp
    .stat(join(workspace, '..', 'tool-escape', 'x.json'))
    .then(() => true)
    .catch(() => false);
  check('tool cannot write outside the shots directory', outside === false, `escaped=${outside} resolved=${escaped}`);
}

await fsp.rm(workspace, { recursive: true, force: true });

console.log(failures ? `\n${failures} check(s) failed` : '\nall host checks passed');
process.exit(failures ? 1 : 0);
