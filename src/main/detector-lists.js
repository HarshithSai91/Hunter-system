/**
 * detector-lists.js
 *
 * Bundle-ID lists for the productivity heuristic. Mirrors the lists in
 * python/monitor.py — both must agree on what's "coding" vs "distracted"
 * or the renderer would see inconsistent state.
 *
 * Why a JS copy? The Electron main process needs the same lists to
 * override the frontmostApp field in /state (see ipc.js STATE_GET).
 * The Electron-spawned python child's NSWorkspace sometimes returns a
 * stale value because of how the macOS window server attributes focus
 * to a child of a screen-saver-level window. Querying NSWorkspace from
 * the main process via osascript always returns the live value.
 *
 * Keep in sync with python/monitor.py when adding/removing bundle IDs.
 */

const CODING_BUNDLE_IDS = new Set([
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

const DISTRACTOR_BUNDLE_IDS = new Set([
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

module.exports = {
  CODING_BUNDLE_IDS,
  DISTRACTOR_BUNDLE_IDS,
  CODING_IDLE_THRESHOLD_SECONDS,
  DISTRACTOR_IDLE_THRESHOLD_SECONDS,
};