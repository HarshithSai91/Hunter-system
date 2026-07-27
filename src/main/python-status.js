/**
 * python-status.js
 *
 * Singleton wrapper around the HttpClient for the Python backend. The
 * PythonBridge (python-bridge.js) handles the lifecycle of the child
 * process; this module is purely a "give me a way to talk to it" facade.
 *
 * Lifecycle:
 *   - The HttpClient is NOT constructed at app startup. The Python child
 *     takes ~200ms-2s to boot (Flask imports, port bind). Constructing
 *     a client with no port is meaningless.
 *   - The PythonBridge emits a 'ready' event with the port once the
 *     handshake completes. main.js calls init({port, portFile}) at that
 *     point.
 *   - Until init() has been called, getClient() throws. M2.2/M2.3 callers
 *     that need a client must wait for 'ready' (e.g. by listening to
 *     pythonBridge.onEvent) before calling.
 *
 * Why not just construct the HttpClient in main.js with the port?
 *   - Keeps main.js thin. The "what to do once python is up" logic lives
 *     here, not scattered across main.js.
 *   - Makes the singleton boundary explicit. There's exactly one client
 *     for the app's lifetime; this module enforces that.
 *   - Easier to test: python-status is a pure module with no Electron
 *     dependency (only fs + the HttpClient class), so a future unit test
 *     can stub the bridge and verify init/getClient behavior.
 *
 * Why not expose the HttpClient from python-bridge.js directly?
 *   - Separation of concerns. The bridge is "spawn a child + handshake."
 *     Status is "talk to the child." Mixing them couples the spawn
 *     lifecycle to the HTTP lifecycle, which we'll want to keep
 *     independent (e.g. M2.3's polling needs the client, not the bridge).
 *
 * Degraded mode:
 *   - If the bridge never reaches 'ready' (spawn error, ModuleNotFoundError,
 *     etc.), init() is never called. getClient() will throw. M2.2/M2.3
 *     are responsible for handling this; M2.1 doesn't render any UI for
 *     the degraded case.
 *   - If the bridge starts but later exits (crash, OOM), the client may
 *     still exist but calls will throw TimeoutError or connection-refused.
 *     isReady() will return true (init was called); the actual call is
 *     what surfaces the failure. Callers that care about post-startup
 *     liveness can call isAlive() (a cheap /health probe) before use.
 */

const { HttpClient } = require('./http-client.js');

class PythonNotReadyError extends Error {
  constructor() {
    super('python backend not ready: bridge never reached "ready" state');
    this.name = 'PythonNotReadyError';
  }
}

class PythonStatus {
  /**
   * Default-construct. The module-level singleton starts in the "not
   * ready" state. Call init() once the bridge fires 'ready'.
   */
  constructor() {
    this._client = null;
    this._port = null;
    this._portFile = null;
  }

  /**
   * Called by main.js when the PythonBridge emits 'ready'. Constructs
   * the HttpClient pointed at the chosen port. Idempotent: a second
   * call with the same port is a no-op; a call with a different port
   * replaces the client (shouldn't happen in practice — would mean the
   * bridge restarted).
   *
   * @param {object} ctx
   * @param {number} ctx.port     the port the python child bound to
   * @param {string} ctx.portFile absolute path to the python-port.json file
   */
  init({ port, portFile }) {
    if (this._client && this._port === port) return;
    this._port = port;
    this._portFile = portFile;
    this._client = new HttpClient({ portFile });
  }

  /**
   * @returns {HttpClient}
   * @throws {PythonNotReadyError} if init() has not been called yet.
   *         Callers MUST handle this — M2.2/M2.3 will listen for the
   *         bridge 'ready' event before calling getClient().
   */
  getClient() {
    if (!this._client) {
      throw new PythonNotReadyError();
    }
    return this._client;
  }

  /**
   * Cheap liveness check. Returns true if init() has been called.
   * Does NOT actively probe the python child (use getClient().getJson('/health')
   * for that). This is purely "has the bridge ever reported ready."
   *
   * @returns {boolean}
   */
  isReady() {
    return this._client !== null;
  }

  /**
   * @returns {number | null} the port the python child bound to, or null
   *                          if the bridge has not reached 'ready' yet.
   */
  getPort() {
    return this._port;
  }
}

// Module-level singleton. main.js imports this and calls .init() on the
// bridge 'ready' event. The HttpClient is NOT constructed at module-load
// time — we don't pay the cost until the bridge is actually up.
const instance = new PythonStatus();

module.exports = { pythonStatus: instance, PythonStatus, PythonNotReadyError };
