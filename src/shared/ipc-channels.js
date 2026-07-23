/**
 * IPC channel name constants.
 *
 * Both the main process (which registers handlers) and the renderer (which
 * calls them via the preload bridge) import from this file. Defining channel
 * names in one place means a typo can't silently break communication.
 *
 * Naming convention: <domain>:<action> — e.g. "settings:get".
 */

const IPC = {
  // Settings (read/write the JSON file in userData)
  SETTINGS_GET:    'settings:get',    // renderer asks for current settings
  SETTINGS_UPDATE: 'settings:update', // renderer pushes a partial update

  // Window control
  WINDOW_MOVE:      'window:move',       // renderer absolute move (x, y)
  WINDOW_MOVE_BY:   'window:move-by',    // renderer relative drag (dx, dy)
  WINDOW_HIDE:      'window:hide',       // context menu -> Hide
  WINDOW_SHOW:      'window:show',       // tray or context menu -> Show
  WINDOW_RESET_POS: 'window:reset-pos',  // settings -> Reset Position
  WINDOW_QUIT:      'window:quit',       // context menu -> Quit
  WINDOW_OPEN_SETTINGS: 'window:open-settings',

  // Expression / animation (renderer-internal for v1, but the channel exists
  // so main can request a state change later without refactoring)
  EXPRESSION_SET:   'expression:set',

  // Asset bundle: renderer asks main for the set of expressions + their
  // base64 frames. We ship these over IPC rather than reading the assets
  // dir from preload because Electron's sandboxed renderer cannot require
  // 'fs'/'path'. Main has full Node access and does the read.
  EXPRESSIONS_GET:  'expressions:get',
};

module.exports = IPC;
