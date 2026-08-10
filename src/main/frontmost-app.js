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
 * Bundle ID is extracted by mapping the app name. We keep a small lookup
 * table for the common cases (Chrome, VS Code, etc.) and fall back to
 * a normalized name when the lookup misses.
 */

const { execFile } = require('child_process');

const SCRIPT = 'tell application "System Events" to get name of first application process whose frontmost is true';

// Map of display name -> bundle ID for the apps we care about.
// macOS apps don't always expose bundle ID through System Events, so we
// translate the friendly name. Apps not in this table fall back to using
// the lowercased name as the bundle ID, which is what `pgrep`-based
// detectors do too.
const NAME_TO_BUNDLE_ID = {
  'Google Chrome': 'com.google.Chrome',
  'Safari': 'com.apple.Safari',
  'Arc': 'company.thebrowser.Browser',
  'Brave Browser': 'com.brave.Browser',
  'Firefox': 'org.mozilla.firefox',
  'Opera': 'com.opera.Opera',
  'Microsoft Edge': 'com.microsoft.edgemac',
  'Visual Studio Code': 'com.microsoft.VSCode',
  'Code': 'com.microsoft.VSCode',           // Sometimes System Events returns "Code"
  'Cursor': 'com.cursor.Cursor',
  'Terminal': 'com.apple.Terminal',
  'iTerm2': 'com.googlecode.iterm2',
  'Discord': 'com.hnc.Discord',
  'Slack': 'com.tinyspeck.chatlyio',
  'Spotify': 'com.spotify.client',
  'Music': 'com.apple.Music',
  'IntelliJ IDEA': 'com.jetbrains.intellij',
  'PyCharm': 'com.jetbrains.pycharm',
  'WebStorm': 'com.jetbrains.WebStorm',
  'Sublime Text': 'com.sublimetext.4',
  'MacVim': 'org.vim.MacVim',
};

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
      const name = stdout.trim();
      if (!name) {
        resolve({ bundleId: null, name: null });
        return;
      }
      // Filter self: System Events reports "Electron" for the pet. Same
      // _SELF_BUNDLE_IDS concept as python/monitor.py.
      if (name === 'Electron') {
        resolve({ bundleId: null, name: null });
        return;
      }
      const bundleId = NAME_TO_BUNDLE_ID[name] || null;
      resolve({ bundleId, name });
    });
  });
}

module.exports = { getFrontmostApp };