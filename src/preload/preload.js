/**
 * preload.js
 *
 * Runs in a privileged context before the pet.html loads. It exposes a
 * minimal, typed API to the renderer via contextBridge. The renderer can
 * only do what we explicitly expose here — nothing more.
 *
 * Think of this as the public surface of the main process. If a function
 * isn't on `window.hunter`, the renderer can't call it.
 *
 * The renderer never has access to `require`, `process`, `fs`, `ipcRenderer`,
 * or any Node API. The bridge is the only door in.
 *
 * One thing preload *does* do that the renderer can't: read the assets
 * directory and bake a list of available expressions + frame filenames into
 * the bridge. This is because the sandboxed renderer cannot fetch() file://
 * URLs. Doing it here keeps the renderer simple and the data live (you can
 * drop new PNGs in assets/expressions/ and the renderer will see them after
 * a restart — no rebuild).
 */

const fs = require('fs');
const path = require('path');
const { contextBridge, ipcRenderer } = require('electron');
const IPC = require('../shared/ipc-channels.js');

/**
 * Walk the assets/expressions/ directory and produce a manifest of
 * expressions the renderer can show.
 *
 * For each subfolder:
 *   - read manifest.json (or use defaults)
 *   - list frame_*.png files
 *   - produce { name, label, frameDurationMs, loop, frames: [base64 data URIs] }
 *
 * The frames are returned as base64 data URIs so the renderer can stick
 * them straight into <img src="..."> without any fetch(). The trade-off
 * is memory: all frames live in JS as base64 strings. For a v1 pet
 * (~6 expressions × ~4 frames × ~200KB) this is well under 5MB.
 */
function loadExpressions() {
  const expressionsDir = path.join(__dirname, '..', '..', 'assets', 'expressions');
  const out = {};

  let entries;
  try {
    entries = fs.readdirSync(expressionsDir, { withFileTypes: true });
  } catch (e) {
    console.warn('[preload] could not read assets/expressions:', e.message);
    return out;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const dir = path.join(expressionsDir, name);

    // Read manifest
    let manifest = {
      name,
      label: name,
      frameDurationMs: 200,
      loop: true,
      frames: null, // null -> use default frame_001..frame_010 list
    };
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      manifest = { ...manifest, ...m, name }; // folder name wins
    } catch (_) {
      // No manifest or invalid JSON: use defaults.
    }

    // Resolve frame filenames
    let frameFiles = manifest.frames;
    if (!frameFiles || frameFiles.length === 0) {
      // Default: look for frame_001.png up to frame_010.png
      frameFiles = [];
      for (let i = 1; i <= 10; i++) {
        const fname = `frame_${String(i).padStart(3, '0')}.png`;
        if (fs.existsSync(path.join(dir, fname))) frameFiles.push(fname);
        else if (frameFiles.length > 0) break; // stop at first gap after at least one frame
      }
      if (frameFiles.length === 0) continue; // no frames, skip this expression
    }

    // Load each frame as a base64 data URI
    const frames = frameFiles.map((fname) => {
      const full = path.join(dir, fname);
      try {
        const buf = fs.readFileSync(full);
        return `data:image/png;base64,${buf.toString('base64')}`;
      } catch (e) {
        console.warn(`[preload] failed to read ${full}:`, e.message);
        return null;
      }
    }).filter(Boolean);

    if (frames.length === 0) continue;
    out[name] = {
      label: manifest.label,
      frameDurationMs: manifest.frameDurationMs,
      loop: manifest.loop,
      frames,
    };
  }

  return out;
}

// Load expressions once at preload time. This is the snapshot the renderer
// will see for the lifetime of the window.
const EXPRESSIONS = loadExpressions();

contextBridge.exposeInMainWorld('hunter', {
  // --- assets / expressions --------------------------------------------
  expressions: EXPRESSIONS,

  // --- settings ----------------------------------------------------------
  settings: {
    /** Returns the full settings object. */
    get: () => ipcRenderer.invoke(IPC.SETTINGS_GET),

    /**
     * Patch and persist settings. Only the keys you pass are updated;
     * others are preserved. Returns the new full settings object.
     * @param {object} patch
     */
    update: (patch) => ipcRenderer.invoke(IPC.SETTINGS_UPDATE, patch),
  },

  // --- window control ----------------------------------------------------
  window: {
    /** Move the pet window to absolute (x, y) in screen coordinates. */
    moveTo: (x, y) => ipcRenderer.send(IPC.WINDOW_MOVE, x, y),

    /**
     * Move the pet window by a relative (dx, dy) delta. Used during dragging
     * — the renderer doesn't need to know the window's current position.
     */
    moveBy: (dx, dy) => ipcRenderer.send(IPC.WINDOW_MOVE_BY, dx, dy),

    hide:        () => ipcRenderer.send(IPC.WINDOW_HIDE),
    show:        () => ipcRenderer.send(IPC.WINDOW_SHOW),
    resetPos:    () => ipcRenderer.send(IPC.WINDOW_RESET_POS),
    openSettings: () => ipcRenderer.send(IPC.WINDOW_OPEN_SETTINGS),
    quit:        () => ipcRenderer.send(IPC.WINDOW_QUIT),

    /**
     * Subscribe to a request from the main process to change the pet's
     * expression. v1 has nothing that fires this, but v2+ (when monitoring
     * detects distractions) will.
     *
     * Returns an unsubscribe function.
     */
    onExpressionRequest: (cb) => {
      const listener = (_event, expression) => cb(expression);
      ipcRenderer.on(IPC.EXPRESSION_SET, listener);
      return () => ipcRenderer.removeListener(IPC.EXPRESSION_SET, listener);
    },
  },

  // --- version (handy for debugging, used in dev tools only) -----------
  env: {
    platform: process.platform,
    versions: {
      electron: process.versions.electron,
      chrome:   process.versions.chrome,
      node:     process.versions.node,
    },
  },
});
