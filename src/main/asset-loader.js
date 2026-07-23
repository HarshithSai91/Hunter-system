/**
 * asset-loader.js
 *
 * Reads the assets/expressions/ directory from disk and builds a
 * serializable bundle of expressions for the renderer. Each frame is
 * base64-encoded so it can cross the IPC boundary as a plain string.
 *
 * Why this lives in main, not preload:
 *   The preload script runs in a sandboxed renderer context. In sandbox
 *   mode (which we want for security), preload can only require a tiny
 *   allow-list of modules: `electron`, `events`, `timers`, `url`. It
 *   CANNOT require `fs` or `path`. So the directory walk has to happen
 *   in main, which has full Node access.
 *
 * The bundle is loaded once at app startup and cached in memory. The
 * renderer fetches it over IPC on first load.
 */

const fs = require('fs');
const path = require('path');

/**
 * Default frame manifest if an expression folder has no manifest.json.
 * These defaults match the schema documented in
 * assets/expressions/manifest.schema.md.
 */
const DEFAULT_MANIFEST = {
  label: null,           // null -> use folder name
  frameDurationMs: 200,
  loop: true,
  frames: null,          // null -> look for frame_001.png .. frame_010.png
};

/**
 * Load one expression folder.
 * @param {string} dir  absolute path to the expression folder
 * @param {string} name  folder name (used as expression id and fallback label)
 * @returns {object|null}  the expression object, or null if no frames found
 */
function loadOne(dir, name) {
  // Merge manifest over defaults, with `name` winning (folder name is canonical)
  let manifest = { ...DEFAULT_MANIFEST };
  try {
    const raw = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    const parsed = JSON.parse(raw);
    manifest = { ...manifest, ...parsed };
  } catch (_) {
    // No manifest or invalid JSON — fall back to defaults silently.
  }

  // Resolve frame filenames. If manifest.frames is empty/missing, look
  // for frame_001.png up to frame_010.png, stopping at the first gap
  // after at least one frame has been found.
  let frameFiles = manifest.frames;
  if (!frameFiles || frameFiles.length === 0) {
    frameFiles = [];
    for (let i = 1; i <= 10; i++) {
      const fname = `frame_${String(i).padStart(3, '0')}.png`;
      if (fs.existsSync(path.join(dir, fname))) {
        frameFiles.push(fname);
      } else if (frameFiles.length > 0) {
        break;
      }
    }
  }
  if (frameFiles.length === 0) return null;

  // Read each frame, base64-encode it. If any one frame is unreadable
  // we drop that frame but keep the expression if at least one survives.
  const frames = frameFiles.map((fname) => {
    const full = path.join(dir, fname);
    try {
      const buf = fs.readFileSync(full);
      return `data:image/png;base64,${buf.toString('base64')}`;
    } catch (e) {
      console.warn(`[asset-loader] failed to read ${full}:`, e.message);
      return null;
    }
  }).filter(Boolean);

  if (frames.length === 0) return null;

  return {
    label: manifest.label || name,
    frameDurationMs: manifest.frameDurationMs,
    loop: manifest.loop,
    frames,
  };
}

/**
 * Walk assets/expressions/ and return a { name: expression } map.
 * Folder names that produce no usable expression are silently skipped.
 *
 * @param {string} assetsRoot  absolute path to the assets/expressions folder
 * @returns {object}
 */
function loadAllExpressions(assetsRoot) {
  const out = {};
  let entries;
  try {
    entries = fs.readdirSync(assetsRoot, { withFileTypes: true });
  } catch (e) {
    console.warn('[asset-loader] could not read assets directory:', e.message);
    return out;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const expr = loadOne(path.join(assetsRoot, name), name);
    if (expr) out[name] = expr;
  }
  return out;
}

module.exports = { loadAllExpressions };
