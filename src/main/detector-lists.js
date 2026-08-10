/**
 * detector-lists.js
 *
 * Bundle-ID lists for the productivity heuristic. The defaults below
 * are mirrored in python/monitor.py — both must agree on what's
 * "coding" vs "distracted" or the renderer would see inconsistent state.
 *
 * Why this lives in main: the Electron main process computes isCoding /
 * isDistracted in the STATE_GET handler (M2.3b moved that decision out
 * of python because the Electron-spawned python child's NSWorkspace
 * sometimes returns stale values). The main process runs as a regular
 * user app and tracks live focus correctly.
 *
 * Why a JS copy? The Electron-spawned python child's NSWorkspace
 * sometimes returns a stale value because of how the macOS window server
 * attributes focus to a child of a screen-saver-level window. Querying
 * NSWorkspace from the main process via osascript always returns the
 * live value.
 *
 * Why the defaults are FROZEN (Object.freeze) and exported as Sets:
 * the user CANNOT remove default entries via settings — only add to them.
 * See the M2.4c plan rationale: "easy to keep 'common apps' working out
 * of the box; user can add to but not accidentally delete."
 *
 * Keep the defaults in sync with python/monitor.py when adding/removing
 * bundle IDs. python doesn't actually USE these lists anymore (main
 * decides isCoding/isDistracted), but python still imports them and
 * asserts they match at startup. If you change one, change both.
 */

const DEFAULT_CODING_BUNDLE_IDS = Object.freeze([
  // VS Code family
  'com.microsoft.VSCode',
  'com.microsoft.VSCodeInsiders',
  // Cursor
  'com.cursor.Cursor',
  // Terminal emulators
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  // JetBrains IDEs
  'com.jetbrains.intellij',
  'com.jetbrains.intellij.ce',
  'com.jetbrains.WebStorm',
  'com.jetbrains.pycharm',
  'com.jetbrains.pycharm.ce',
  'com.jetbrains.CLion',
  'com.jetbrains.goland',
  'com.jetbrains.rubymine',
  'com.jetbrains.rider',
  // Sublime
  'com.sublimetext.4',
  'com.sublimetext.3',
  // Vim GUIs
  'org.vim.MacVim',
  'com.qvacua.VimR',
  'com.github.neovide',
]);

const DEFAULT_DISTRACTOR_BUNDLE_IDS = Object.freeze([
  // Browsers
  'com.google.Chrome',
  'com.apple.Safari',
  'company.thebrowser.Browser',   // Arc
  'com.brave.Browser',
  'org.mozilla.firefox',
  'com.opera.Opera',
  'com.microsoft.edgemac',
  // Chat / social
  'com.hnc.Discord',
  'com.tinyspeck.chatlyio',       // Slack
  // Twitter / X
  'com.twitter.twitter-mac',
  'com.atebits.Tweetie2',
  'com.tapbots.TweetbotMac',
  // Music / video
  'com.spotify.client',
  'com.apple.Music',
  // Reddit
  'com.reddit.reddit',
]);

// Thresholds in seconds, matching python/monitor.py.
const CODING_IDLE_THRESHOLD_SECONDS = 60.0;
const DISTRACTOR_IDLE_THRESHOLD_SECONDS = 30.0;

/**
 * Build the active coding bundle ID set: defaults ∪ user additions.
 * Returns a fresh Set on every call (cheap; ~30 elements) so callers
 * don't accidentally share mutable state across polls.
 *
 * @param {object} [settings]  full settings object (from settingsStore.read()).
 *                             Optional — when omitted, only defaults are used
 *                             (useful for tests).
 * @returns {Set<string>}
 */
function getCodingIds(settings) {
  const userIds = settings?.monitoring?.codingBundleIds;
  if (!Array.isArray(userIds) || userIds.length === 0) {
    return new Set(DEFAULT_CODING_BUNDLE_IDS);
  }
  return new Set([...DEFAULT_CODING_BUNDLE_IDS, ...userIds]);
}

/**
 * Build the active distractor bundle ID set: defaults ∪ user additions.
 * See getCodingIds for behavior.
 *
 * Note: a single bundle ID can appear in BOTH sets. The user-added
 * additions are intentional — they're the user's call. If the user adds
 * the same app to both lists, behavior is undefined (whichever check
 * runs last wins in the STATE_GET handler). Documented as a known
 * limitation; users can avoid it by not double-adding.
 *
 * @param {object} [settings]
 * @returns {Set<string>}
 */
function getDistractorIds(settings) {
  const userIds = settings?.monitoring?.distractorBundleIds;
  if (!Array.isArray(userIds) || userIds.length === 0) {
    return new Set(DEFAULT_DISTRACTOR_BUNDLE_IDS);
  }
  return new Set([...DEFAULT_DISTRACTOR_BUNDLE_IDS, ...userIds]);
}

module.exports = {
  // Functions — used by ipc.js STATE_GET handler.
  getCodingIds,
  getDistractorIds,
  // Thresholds — still exported as constants. main reads them in
  // STATE_GET; they're not user-configurable in M2.4c.
  CODING_IDLE_THRESHOLD_SECONDS,
  DISTRACTOR_IDLE_THRESHOLD_SECONDS,
  // Defaults exposed for tests / future "restore defaults" UI.
  DEFAULT_CODING_BUNDLE_IDS,
  DEFAULT_DISTRACTOR_BUNDLE_IDS,
};