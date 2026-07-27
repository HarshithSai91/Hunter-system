/**
 * http-client.js
 *
 * Tiny fetch wrapper for talking to the Python backend on
 * 127.0.0.1:<port>. Responsibilities:
 *   - Read the port from the userData/python-port.json file written by
 *     python-bridge.js (or accept an explicit baseUrl to skip the read).
 *   - Apply a per-request timeout. The local Flask server should respond
 *     in microseconds, but a hung process shouldn't freeze Electron.
 *   - Retry once on transient errors (ECONNRESET, ECONNREFUSED, fetch
 *     errors during the brief window the bridge is restarting).
 *   - Surface non-2xx responses as HttpError with the status + body so
 *     callers can do useful things (e.g. show "AI offline" in v6).
 *
 * This is NOT a general-purpose HTTP client. It only knows about
 * 127.0.0.1, JSON requests, and short timeouts. If we ever need to hit
 * the network (v8's weather API), this gets a sibling module — we don't
 * generalize this one.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_TIMEOUT_MS = 2000;
const RETRY_DELAY_MS = 200;

class HttpError extends Error {
  constructor(status, body, url) {
    super(`http ${status} from ${url}: ${typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body).slice(0, 200)}`);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

class TimeoutError extends Error {
  constructor(url, ms) {
    super(`http timeout after ${ms}ms for ${url}`);
    this.name = 'TimeoutError';
    this.url = url;
    this.ms = ms;
  }
}

class HttpClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.baseUrl]  e.g. "http://127.0.0.1:54321". If
   *                                 omitted, the port is read from the
   *                                 port file on every call (so a
   *                                 restart of the bridge is picked up
   *                                 without recreating the client).
   * @param {string} [opts.portFile] absolute path to python-port.json
   * @param {number} [opts.timeoutMs]
   * @param {number} [opts.retries]  number of retries on transient errors
   *                                 (default 1, so 2 attempts total)
   */
  constructor({ baseUrl, portFile, timeoutMs = DEFAULT_TIMEOUT_MS, retries = 1 } = {}) {
    this.explicitBaseUrl = baseUrl;
    this.portFile = portFile;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
  }

  /**
   * @returns {string} e.g. "http://127.0.0.1:54321"
   */
  _resolveBaseUrl() {
    if (this.explicitBaseUrl) return this.explicitBaseUrl;
    if (!this.portFile) {
      throw new Error('HttpClient: no baseUrl or portFile configured');
    }
    const raw = fs.readFileSync(this.portFile, 'utf8');
    const { port } = JSON.parse(raw);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`HttpClient: invalid port in ${this.portFile}: ${port}`);
    }
    return `http://127.0.0.1:${port}`;
  }

  /**
   * GET a JSON resource. Throws HttpError on non-2xx, TimeoutError on
   * timeout, Error on connection refused / parse failure. Retries up to
   * `retries` times on transient errors (TimeoutError, ECONNRESET,
   * ECONNREFUSED).
   */
  async getJson(suffix, { timeoutMs } = {}) {
    return this._withRetry('GET', suffix, undefined, timeoutMs);
  }

  /**
   * POST a JSON body. Same error model as getJson.
   */
  async postJson(suffix, body, { timeoutMs } = {}) {
    return this._withRetry('POST', suffix, body, timeoutMs);
  }

  async _withRetry(method, suffix, body, perCallTimeoutMs) {
    const effectiveTimeout = perCallTimeoutMs ?? this.timeoutMs;
    let lastErr;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        return await this._doRequest(method, suffix, body, effectiveTimeout);
      } catch (err) {
        lastErr = err;
        // Only retry on transient errors. HttpError is NOT transient —
        // a 4xx/5xx from Python means our request was bad; retrying
        // won't help.
        if (err instanceof HttpError) throw err;
        if (attempt < this.retries) {
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
          continue;
        }
      }
    }
    throw lastErr;
  }

  async _doRequest(method, suffix, body, timeoutMs) {
    const baseUrl = this._resolveBaseUrl();
    // Tolerate a leading slash in the suffix so callers can write
    // "/health" or "health" interchangeably.
    const url = `${baseUrl}${suffix.startsWith('/') ? '' : '/'}${suffix}`;

    // AbortController-based timeout. The native AbortSignal.timeout()
    // is available in Node 17.3+ which Electron 32 ships, but we use
    // the manual form so the same code runs under tests on older Node.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res;
    try {
      res = await fetch(url, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      // fetch's AbortError has a different name depending on Node
      // version; we surface it as our TimeoutError for callers.
      if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
        throw new TimeoutError(url, timeoutMs);
      }
      // Connection refused / reset / etc. — surface the original so
      // the retry loop can decide.
      throw err;
    } finally {
      clearTimeout(timer);
    }

    // Parse the body. We always read as text first so a non-JSON
    // response (e.g. an HTML error page from a debug middleware) is
    // preserved in the HttpError.
    const text = await res.text();
    let parsed;
    try {
      parsed = text.length === 0 ? null : JSON.parse(text);
    } catch (_) {
      // Not JSON. Pass it through as a string.
      parsed = text;
    }

    if (!res.ok) {
      throw new HttpError(res.status, parsed, url);
    }
    return parsed;
  }
}

module.exports = { HttpClient, HttpError, TimeoutError };
