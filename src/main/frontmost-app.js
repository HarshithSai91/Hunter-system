/**
 * frontmost-app.js
 *
 * Query the user's actual frontmost app from the Electron main process.
 *
 * Why this exists: the Electron-spawned Python backend's NSWorkspace
 * sometimes returns a stale value because of how macOS attributes focus
 * to a child of a screen-saver-level window. The pet's alwaysOnTop window
 * is at level 'screen-saver', and its child Python process inherits
 * that focus attribution. As a result, NSWorkspace.frontmostApplication()
 * inside the Python child returns the app that was frontmost when Python
 * started up, not the app the user has actually switched to.
 *
 * The fix is to query NSWorkspace from the Electron main process, which
 * runs as a regular user app and tracks live focus correctly. We use
 * `osascript` because:
 *   1. It's a system tool already present on macOS — no new dep.
 *   2. It runs as a separate process and gets an uncorrupted view of
 *      the current frontmost app.
 *   3. `System Events` has the right TCC permissions by default.
 *
 * Tradeoff: osascript takes ~50-100ms per call. We're on a 5s polling
 * cadence, so this is well within budget.
 *
 * M2.4c fix: previously we queried `name` and then mapped friendly name
 * to bundle ID via a hardcoded NAME_TO_BUNDLE_ID table. That table only
 * covered ~20 apps — any app not in it (Notes, Calendar, TextEdit, VLC,
 * user-installed apps) came back with `bundleId: null`, which meant
 * per-app overrides (and even the defaults!) never matched for those
 * apps.
 *
 * Now we query BOTH `bundle identifier` AND `name` from System Events in
 * a single osascript call. System Events returns the canonical bundle ID
 * directly (e.g. "com.apple.Notes" — no guessing). We still keep the
 * friendly name for logging and as a fallback if the bundle ID query
 * fails for any reason.
 */

const { execFile } = require('child_process');

/**
 * Single osascript call that returns two tab-separated values:
 *   <bundle identifier>\t<name>
 *
 * Example output:
 *   "com.apple.Terminal\tTerminal"
 *
 * We do this in one call (not two) because each osascript invocation is
 * ~50-100ms; one call gives us both fields. Tab as separator is safe —
 * bundle IDs and friendly names don't contain tabs.
 */
const SCRIPT = [
  'tell application "System Events"',
  '  set proc to first application process whose frontmost is true',
  '  return (bundle identifier of proc) & tab & (name of proc)',
  'end tell',
].join('\n');

/**
 * Query the frontmost app via osascript. Returns { bundleId, name }.
 * Both fields are null if the query fails or the system returns nothing.
 *
 * If the frontmost app is the pet itself (Electron), returns null/null —
 * same treatment as a locked screen. Without this filter, the renderer
 * would see the pet as the user's frontmost app whenever the pet is on
 * top, causing it to render idle even when the user is actually in
 * Chrome/VSCode.
 *
 * Never throws — failures degrade to { bundleId: null, name: null }, the
 * same shape as a locked screen or no GUI session.
 *
 * @returns {Promise<{bundleId: string|null, name: string|null}>}
 */
function getFrontmostApp() {
  return new Promise((resolve) => {
    execFile('osascript', ['-e', SCRIPT], { timeout: 1500 }, (err, stdout) => {
      if (err) {
        // osascript failed — locked screen, no GUI session, timeout, etc.
        resolve({ bundleId: null, name: null });
        return;
      }
      const raw = stdout.trim();
      if (!raw) {
        resolve({ bundleId: null, name: null });
        return;
      }
      // Split on tab. Bundle IDs can be empty for very rare apps; treat
      // empty as null so downstream `bundleId && ...` checks are honest.
      const tabIdx = raw.indexOf('\t');
      let bundleId;
      let name;
      if (tabIdx === -1) {
        // Single field returned (shouldn't happen, but defensive). Treat
        // the whole thing as a name, leave bundleId null.
        name = raw;
        bundleId = null;
      } else {
        bundleId = raw.slice(0, tabIdx) || null;
        name = raw.slice(tabIdx + 1) || null;
      }
      // Filter self: System Events reports "Electron" for the pet, and
      // its bundle ID is something like "com.github.Electron". Same
      // _SELF_BUNDLE_IDS concept as python/monitor.py.
      if (name === 'Electron' || bundleId === 'com.github.Electron') {
        resolve({ bundleId: null, name: null });
        return;
      }
      resolve({ bundleId, name });
    });
  });
}

module.exports = { getFrontmostApp };