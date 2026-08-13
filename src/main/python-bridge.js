/**
 * python-bridge.js
 *
 * Spawns the Python backend as a child process of Electron, learns which
 * port it bound to (by reading the first line of stdout), and writes that
 * port to `userData/python-port.json` so the http-client (and anything
 * else) can read it without depending on the bridge's in-memory state.
 *
 * The Python process is started with `detached: false, unref()` so:
 *   - A crash in Python does NOT take Electron down. The bridge just
 *     emits an error and the rest of the app keeps working.
 *   - The Python process does NOT block Electron from exiting. When
 *     Electron quits, Node's exit handler kills the child (or lets it
 *     die, depending on platform quirks).
 *
 * Why spawn instead of requiring a separate `npm run python` step?
 *   - "npm start" should be enough. v1's "no extra steps to launch" rule.
 *   - Keeps the port file authoritative: there is exactly one Python
 *     process per Electron process, and the file is always in sync.
 *
 * Why write the port to disk and not just hold it in module state?
 *   - The port is the only piece of state other modules need.
 *   - On disk makes it inspectable (`cat python-port.json`) and survives
 *     a refactor that adds a second consumer (e.g. a CLI tool that wants
 *     to hit /state without going through Electron).
 *   - If we ever want to run the Python backend standalone (for tests),
 *     the port file is the contract: read it, hit http://127.0.0.1:PORT/.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const PORT_LINE_PREFIX = 'HUNTER_PORT=';
const PORT_FILE_NAME = 'python-port.json';
// How long to wait for Python to print HUNTER_PORT= before declaring the
// handshake failed. 5s is generous: on a warm M-series Mac the child is
// up and importing Flask in well under a second.
const HANDSHAKE_TIMEOUT_MS = 5000;

class PythonBridge {
  /**
   * @param {object} ctx
   * @param {string} ctx.pythonPath  absolute path to the Python interpreter
   *                                 (e.g. '/usr/bin/python3')
   * @param {string} ctx.mainPath    absolute path to python/main.py
   * @param {string} ctx.userDataDir absolute path to Electron's userData
   *                                 dir; the port file is written here
   * @param {(event: {type: 'start'|'ready'|'error'|'exit', detail?: any}) => void} [ctx.onEvent]
   *                                 optional observer hook used in tests
   *                                 and for future logging
   */
  constructor({ pythonPath, mainPath, userDataDir, onEvent }) {
    this.pythonPath = pythonPath;
    this.mainPath = mainPath;
    this.userDataDir = userDataDir;
    this.onEvent = onEvent || (() => {});

    this.child = null;
    this.port = null;
    this._handshakeTimer = null;
    this._stdoutBuf = '';
    this._stderrBuf = '';
    this._stopped = false;
  }

  /**
   * Start the child. Resolves with the port once the handshake line is
   * read. Rejects on handshake timeout, spawn error, or Python exit
   * before handshake.
   *
   * Idempotent: calling start() twice is a no-op (returns the existing
   * port) so callers don't need to track "did I start it?".
   */
  start() {
    if (this.port) return Promise.resolve(this.port);
    if (this.child) return this._readyPromise;

    this._stopped = false;
    this._stdoutBuf = '';
    this._stderrBuf = '';

    const args = [this.mainPath];
    // Inherit the parent's env so PATH / HOME / etc. are normal. We add
    // a HUNTER_LOG_LEVEL default to keep startup logs visible without
    // requiring the user to set anything.
    const env = { ...process.env, HUNTER_LOG_LEVEL: process.env.HUNTER_LOG_LEVEL || 'INFO' };

    this.onEvent({ type: 'start' });

    try {
      this.child = spawn(this.pythonPath, args, {
        cwd: path.dirname(this.mainPath),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // unref() lets Node exit even if the child is still running.
        // We pair this with an explicit kill in stop() to be sure the
        // child dies when Electron quits cleanly.
        detached: false,
      });
    } catch (err) {
      this.onEvent({ type: 'error', detail: err });
      return Promise.reject(err);
    }

    // We need to call unref() AFTER spawn returns, not in the options.
    // The options field exists but is documented as "Windows-only" for
    // stdio; for the process itself, unref() is the right call.
    if (typeof this.child.unref === 'function') {
      this.child.unref();
    }

    this._readyPromise = new Promise((resolve, reject) => {
      this._handshakeTimer = setTimeout(() => {
        this.onEvent({ type: 'error', detail: new Error('handshake timeout') });
        this._killChild();
        reject(new Error(`python handshake timed out after ${HANDSHAKE_TIMEOUT_MS}ms`));
      }, HANDSHAKE_TIMEOUT_MS);

      // _onStdout is a stateful function: it's the handshake parser
      // until the port line is consumed, then it becomes a passthrough
      // that drains the buffer (so we don't leak it) without re-parsing.
      // We achieve this by replacing the function on `this` after the
      // handshake completes — the data listener keeps firing on the
      // original reference, which then no-ops.
      const handleStdout = (chunk) => this._onStdout(chunk, resolve, reject);
      this._passthroughStdout = (chunk) => { void chunk; };
      this.child.stdout.on('data', handleStdout);
      this.child.stderr.on('data', (chunk) => this._onStderr(chunk));

      this.child.on('error', (err) => {
        this.onEvent({ type: 'error', detail: err });
        clearTimeout(this._handshakeTimer);
        reject(err);
      });

      this.child.on('exit', (code, signal) => {
        this.onEvent({ type: 'exit', detail: { code, signal } });
        clearTimeout(this._handshakeTimer);
        if (this.port === null) {
          // Exited before handshake — almost certainly an immediate
          // crash (e.g. ModuleNotFoundError). Reject so the caller
          // can show a useful error.
          reject(new Error(`python exited before handshake (code=${code}, signal=${signal})`));
        }
        this.child = null;
      });
    });

    return this._readyPromise;
  }

  /**
   * Buffer stdout until we see the HUNTER_PORT= line. We deliberately
   * parse a full line (newline-terminated) before declaring ready so
   * a Python module that prints something at import time (e.g. a
   * deprecation warning) doesn't trip the parser.
   *
   * After the handshake, this function is REPLACED on the instance
   * with a no-op (see start() / _onStdoutDone). The data listener
   * still fires, but the no-op drains the chunk without re-parsing.
   * This is important because Flask's app.run() writes its banner
   * ("* Serving Flask app 'main'") to stdout AFTER our HUNTER_PORT
   * line, and we must not treat that as a fresh handshake attempt.
   */
  _onStdout(chunk, resolve, reject) {
    this._stdoutBuf += chunk.toString('utf8');
    let nl = this._stdoutBuf.indexOf('\n');
    if (nl === -1) return; // not a full line yet

    // Drain any additional lines that arrived in the same chunk. After
    // handshake we ignore them, but we still slice the buffer to keep
    // it from growing unbounded.
    while (nl !== -1) {
      const line = this._stdoutBuf.slice(0, nl).trim();
      this._stdoutBuf = this._stdoutBuf.slice(nl + 1);

      if (this.port === null) {
        // Still handshaking — parse the first complete line.
        if (!line.startsWith(PORT_LINE_PREFIX)) {
          clearTimeout(this._handshakeTimer);
          this._killChild();
          const err = new Error(`python handshake failed: unexpected first line "${line}"`);
          this.onEvent({ type: 'error', detail: err });
          reject(err);
          return;
        }

        const portStr = line.slice(PORT_LINE_PREFIX.length);
        const port = Number.parseInt(portStr, 10);
        if (!Number.isInteger(port) || port <= 0 || port > 65535) {
          clearTimeout(this._handshakeTimer);
          this._killChild();
          const err = new Error(`python handshake failed: invalid port "${portStr}"`);
          this.onEvent({ type: 'error', detail: err });
          reject(err);
          return;
        }

        this.port = port;
        clearTimeout(this._handshakeTimer);
        this._writePortFile(port);
        this.onEvent({ type: 'ready', detail: { port } });
        resolve(port);
        // Swap to passthrough so subsequent chunks are drained quietly.
        this._onStdout = this._passthroughStdout;
        // Continue draining the rest of the chunk in case there are
        // more lines buffered after the HUNTER_PORT= line.
      }
      // Already past handshake — ignore line contents.
      nl = this._stdoutBuf.indexOf('\n');
    }
  }

  _onStderr(chunk) {
    // Append to a buffer; we don't need to do anything with it on the
    // happy path, but it should be visible in Electron's console when
    // debugging. We prefix so it doesn't get confused with main-process
    // logs.
    this._stderrBuf += chunk.toString('utf8');
    // Flush on newlines to keep the line boundaries meaningful.
    let nl;
    while ((nl = this._stderrBuf.indexOf('\n')) !== -1) {
      const line = this._stderrBuf.slice(0, nl);
      this._stderrBuf = this._stderrBuf.slice(nl + 1);
      if (line) console.log(`[python] ${line}`);
    }
  }

  _writePortFile(port) {
    const file = path.join(this.userDataDir, PORT_FILE_NAME);
    // Atomic-ish: write to .tmp then rename. The rename is atomic on
    // macOS APFS, so a reader either sees the old file or the new one,
    // never a half-written one.
    const tmp = `${file}.tmp`;
    try {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ port, writtenAt: new Date().toISOString() }, null, 2));
      fs.renameSync(tmp, file);
    } catch (err) {
      // Not fatal: the bridge still knows the port, and http-client
      // can read it from the bridge directly. We just lose the
      // "inspectable on disk" property. Log and move on.
      console.warn('[python-bridge] failed to write port file:', err.message);
    }
  }

  _killChild() {
    if (!this.child) return;
    try {
      // SIGTERM first; the Flask dev server responds to it cleanly.
      // We don't escalate to SIGKILL on purpose: if the child is
      // genuinely stuck, we'd rather leave it orphaned than risk
      // killing the wrong process (PID reuse, etc.).
      this.child.kill('SIGTERM');
    } catch (err) {
      console.warn('[python-bridge] kill failed:', err.message);
    }
  }

  /**
   * Stop the child gracefully. Safe to call multiple times; safe to
   * call before start() has resolved (the start promise will reject).
   */
  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._killChild();
    // Give the child a moment to exit cleanly. If it doesn't, the OS
    // will reap it when Electron exits anyway.
    if (this.child) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 500);
        this.child.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
    this.child = null;
    this.port = null;
  }
}

/**
 * Resolve the absolute path to the system python3, falling back to
 * `python` if python3 isn't on PATH (e.g. a custom install).
 */
function resolvePythonPath() {
  // Use the user's explicit override if set.
  if (process.env.HUNTER_PYTHON && fs.existsSync(process.env.HUNTER_PYTHON)) {
    return process.env.HUNTER_PYTHON;
  }
  // Search a few well-known locations before giving up.
  const candidates = process.platform === 'darwin'
    ? ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']
    : ['/usr/bin/python3'];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  // Last resort: rely on PATH resolution.
  return 'python3';
}

module.exports = { PythonBridge, resolvePythonPath };

// Touch app so linting tools don't flag the unused import on non-Electron
// consumers (e.g. a future standalone test that stubs electron).
void app;
