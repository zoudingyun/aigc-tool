'use strict';
/**
 * The detached window's own Electron main process.
 *
 * This is the same technique `dsh-pet` uses: the plugin cannot ask DSH to open an OS window, so
 * it launches a small Electron app of its own. The window loads a page that pulls the built
 * director panel straight out of this package — one bundle, one implementation, so the popout
 * can never drift from the in-panel version.
 *
 * Communication is one-way over HTTP to the host plugin (resize/report) and the window is
 * closed by its user, which the host notices through the child process exit.
 */
const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow, ipcMain, shell, nativeTheme } = require('electron');

/*
 * A private userData directory, keyed to this installation.
 *
 * Electron keys its single-instance lock on userData. Sharing the default directory with any
 * other Electron app (dsh-pet keeps one too) made requestSingleInstanceLock() fail, so this
 * window silently quit before appearing. Keying the directory to the app path also keeps two
 * checkouts of this plugin from locking each other out.
 */
const APP_ID = require('node:crypto').createHash('sha1').update(__dirname).digest('hex').slice(0, 8);
app.setPath(
  'userData',
  path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), `d3d-director-popout-${APP_ID}`),
);

// Electron refuses to start from within its own resources dir; the app dir is enough.
const ROOT = path.join(__dirname, '..', '..');
const PANEL = path.join(__dirname, 'index.html');

/** Only one detached window per app instance. */
let win = null;

function createWindow() {
  const bounds = readBounds();
  win = new BrowserWindow({
    ...bounds,
    minWidth: 640,
    minHeight: 420,
    title: '3D 导演台',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#3d3d3d' : '#dbdbdb',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      // The page is local, but it talks to the DSH server over HTTP for saving, so a context
      // that can fetch is required; node integration stays off.
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  win.loadFile(PANEL);
  win.once('ready-to-show', () => {
    win.show();
    /*
     * The host watches stdout for these two markers. `WINDOW_VISIBLE` is the honest signal that
     * a window actually appeared — a child process that starts but never shows anything is
     * exactly the failure a process-level check cannot see.
     */
    process.stdout.write(`WINDOW_VISIBLE ${JSON.stringify(win.getBounds())}\n`);
  });
  // A page that fails to load leaves an empty window; report it rather than hanging.
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    process.stdout.write(`PAGE_FAILED ${code} ${description} ${url}\n`);
  });
  win.on('closed', () => {
    win = null;
    app.quit();
  });

  // Keep external links in the user's browser rather than inside the panel.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('resize', reportBounds);
  win.on('move', reportBounds);
  return win;
}

function readBounds() {
  const raw = process.env.D3D_BOUNDS;
  if (raw) {
    try {
      const p = JSON.parse(raw);
      if ([p.x, p.y, p.width, p.height].every(Number.isFinite)) {
        return { x: Math.round(p.x), y: Math.round(p.y), width: Math.round(p.width), height: Math.round(p.height) };
      }
    } catch {
      /* fall through to defaults */
    }
  }
  return { width: 1120, height: 800 };
}

let reportTimer = null;
function reportBounds() {
  if (!win || win.isDestroyed()) return;
  clearTimeout(reportTimer);
  // Debounced: a drag fires continuously and the host only needs the settled rectangle.
  reportTimer = setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    const b = win.getBounds();
    process.stdout.write(`BOUNDS ${JSON.stringify(b)}\n`);
  }, 250);
}

ipcMain.handle('d3d:bounds', () => (win && !win.isDestroyed() ? win.getBounds() : null));
ipcMain.handle('d3d:focus', () => {
  if (!win || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return true;
});

/*
 * The host can ask this window to come forward — that is how clicking the sidebar icon while
 * detached focuses the popout instead of opening a second copy. The command arrives on stdin
 * because it needs no reply.
 */
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (String(chunk).includes('focus') && win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

// A second launch (the user pressing the button again) focuses the live window instead of
// starting another app process.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.whenReady().then(() => {
    createWindow();
    process.stdout.write('READY\n');
  });
  app.on('window-all-closed', () => app.quit());
}

process.on('uncaughtException', (error) => {
  process.stderr.write(`FATAL ${error && error.message}\n`);
  app.quit();
});
