/**
 * offline-detector.js
 *
 * Classifies errors thrown by the STATE_GET IPC handler into a stable
 * "reason" string for the renderer. We don't ship the raw error to the
 * renderer because:
 *   1. Error names/classes are an implementation detail of python-status
 *      and http-client — coupling the renderer to them means a refactor
 *      in main breaks the renderer's error handling.
 *   2. Strings are easier to log, test, and extend than Error instances.
 *
 * Recognized reasons:
 *   - 'python-not-ready'   — pythonStatus.getClient() threw PythonNotReadyError.
 *                           Common in the first ~200ms-2s after app start
 *                           while Flask is cold-starting. Also happens if
 *                           the python child never reached 'ready' (e.g.
 *                           python binary missing) — degraded mode.
 *   - 'python-timeout'     — HttpClient threw TimeoutError. The python
 *                           process is alive but not responding.
 *   - 'http-error'         — HttpClient threw HttpError. The python
 *                           process returned a non-2xx status (rare;
 *                           Flask /state is a 200-or-fail route).
 *   - 'connection-lost'    — HttpClient threw a generic fetch error
 *                           (ECONNREFUSED, ECONNRESET, etc.). The python
 *                           process has died or is being restarted.
 *   - 'unknown'            — anything else. Treated as offline by the
 *                           renderer; logged with the original error in
 *                           main for debugging.
 *
 * Why these names? They're stable, descriptive, and don't leak the
 * internal class hierarchy. Adding a new error type in main requires
 * a corresponding branch here — but that's a tiny change and keeps
 * the renderer's switch statement honest.
 */

/**
 * @param {Error} err
 * @returns {'python-not-ready' | 'python-timeout' | 'http-error' | 'connection-lost' | 'unknown'}
 */
function classifyError(err) {
  if (!err) return 'unknown';
  // PythonNotReadyError — python never reached 'ready'. From python-status.js.
  if (err.name === 'PythonNotReadyError') return 'python-not-ready';
  // TimeoutError — defined in http-client.js. python is alive but slow.
  if (err.name === 'TimeoutError') return 'python-timeout';
  // HttpError — defined in http-client.js. python returned a non-2xx.
  if (err.name === 'HttpError') return 'http-error';
  // Everything else from fetch surfaces as a generic Error with err.code
  // set. Common codes: ECONNREFUSED (python died), ECONNRESET (mid-request
  // python crashed), ENOTFOUND (port file stale + bad luck).
  if (err && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET' || err.code === 'ENOTFOUND')) {
    return 'connection-lost';
  }
  return 'unknown';
}

module.exports = { classifyError };
