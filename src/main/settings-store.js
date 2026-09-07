/**
 * settings-store.js
 *
 * Reads and writes the user's settings.json file. The file lives in Electron's
 * per-user "userData" directory:
 *   macOS:   ~/Library/Application Support/hunter-system/settings.json
 *   Linux:   ~/.config/hunter-system/settings.json
 *   Windows: %APPDATA%/hunter-system/settings.json
 *
 * Why a wrapper? We want one place that knows:
 *   - the default values,
 *   - how to merge partial updates,
 *   - how to do atomic writes (so a crash mid-write doesn't corrupt the file).
 *
 * Version 1 only stores window position and opacity. v3+ will add XP, levels,
 * quests, etc. The shape of DEFAULT_SETTINGS will grow then; nothing else has
 * to change.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

/**
 * The full set of settings this app knows about, with sensible defaults.
 *
 * If you add a new setting: add it here. The store will fill in any missing
 * keys on read, so an old settings.json from v0.1 will still work with v0.2.
 */
const DEFAULT_SETTINGS = {
  version: 1,
  window: {
    x: null,           // null = let the store pick a default at apply time
    y: null,
    opacity: 1.0,      // 0.0 to 1.0
  },
  // v2 monitoring knobs (added in M2.4). pollIntervalMs is consumed by the
  // renderer in pet.js; main never reads it directly. Range 1000-30000ms.
  // Thresholds are listed here too even though main has its own copy in
  // detector-lists.js — both must agree, see detector-lists.js header.
  //
  // codingBundleIds and distractorBundleIds (M2.4c) are user-added bundle
  // IDs that union with the defaults in detector-lists.js. Add-only: users
  // cannot delete entries from the default lists (see detector-lists.js
  // for why). Empty arrays mean "use only the defaults".
  monitoring: {
    pollIntervalMs: 5000,
    codingBundleIds: [],
    distractorBundleIds: [],
  },
  // Future: xp, level, rank, quests, etc. live here in v3.
  //
  // v4 focus timer knobs. The pet renderer's #timer-setup panel
  // highlights the chip that matches defaultMinutes; grantXp=false
  // makes the user get the celebration but skip the +25 XP grant
  // (some users may want pure-pomodoro without the gamification
  // side). Both default-on; v1 users see no change unless they
  // tweak.
  timer: {
    defaultMinutes: 25, // matches the 25m Pomodoro chip; user can change
    grantXp: true,      // false = no XP, still plays the celebration
  },
};

/**
 * Merge a partial update into a full settings object. Top-level keys are
 * merged, nested objects (like `window`) are merged one level deep.
 */
function mergeSettings(base, patch) {
  const out = { ...base };
  for (const key of Object.keys(patch || {})) {
    const baseVal = base[key];
    const patchVal = patch[key];
    if (
      baseVal && typeof baseVal === 'object' && !Array.isArray(baseVal) &&
      patchVal && typeof patchVal === 'object' && !Array.isArray(patchVal)
    ) {
      out[key] = { ...baseVal, ...patchVal };
    } else {
      out[key] = patchVal;
    }
  }
  return out;
}

class SettingsStore {
  /**
   * @param {string} filePath  absolute path to settings.json
   */
  constructor(filePath) {
    this.filePath = filePath;
  }

  /** Read the settings from disk, returning defaults if anything goes wrong. */
  read() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      // Merge with defaults so old files still work after we add new keys.
      return mergeSettings(DEFAULT_SETTINGS, parsed);
    } catch (err) {
      // ENOENT = file doesn't exist yet (first run). Anything else: log + default.
      if (err.code !== 'ENOENT') {
        console.warn('[settings-store] failed to read, using defaults:', err.message);
      }
      return { ...DEFAULT_SETTINGS };
    }
  }

  /**
   * Replace the entire settings file. Use `update()` for partial writes.
   * Atomic write: write to a temp file in the same directory, then rename.
   * Rename within a single filesystem is atomic on macOS/Linux, so a crash
   * during write can never leave a half-written settings.json.
   */
  write(settings) {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });

    const tmpPath = path.join(
      dir,
      `.settings.${process.pid}.${Date.now()}.tmp`
    );
    const json = JSON.stringify(settings, null, 2);

    fs.writeFileSync(tmpPath, json, 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  /** Read-modify-write convenience: merge a patch and persist. */
  update(patch) {
    const current = this.read();
    const next = mergeSettings(current, patch);
    this.write(next);
    return next;
  }
}

module.exports = { SettingsStore, DEFAULT_SETTINGS, mergeSettings };
