'use strict';
/**
 * Preload for the detached window: a deliberately tiny bridge.
 *
 * The page needs three facts it cannot work out itself — which DSH server to talk to, the
 * window bounds, and a way to ask for focus. Everything else, including all file saving, goes
 * through the same HTTP routes the in-panel version already uses.
 */
const { contextBridge, ipcRenderer } = require('electron');

const boot = (() => {
  try {
    return JSON.parse(process.env.D3D_BOOT || '{}');
  } catch {
    return {};
  }
})();

contextBridge.exposeInMainWorld('d3dPopout', {
  boot,
  getBounds: () => ipcRenderer.invoke('d3d:bounds'),
  focus: () => ipcRenderer.invoke('d3d:focus'),
});
