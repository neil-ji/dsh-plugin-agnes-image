/**
 * Transport for the Agnes API.
 *
 * `fetch` reaches the internet directly, which is wrong on a machine that
 * only gets out through a local proxy: `apihub.agnes-ai.com` is unreachable
 * from a plain `fetch()` here while `curl -x` succeeds, and the tool fails
 * with `Could not reach the Agnes API: fetch failed`. Node has no runtime
 * way to give `fetch` a proxy (its `NODE_USE_ENV_PROXY` switch is read at
 * process start), and this plugin ships without dependencies, so the proxied
 * path is built from `node:http` / `node:https` / `node:tls` instead of
 * `undici`'s `ProxyAgent`.
 *
 * The transport is chosen per request:
 *   1. `HTTPS_PROXY` (or `https_proxy`, then `ALL_PROXY`) when it names an
 *      http(s) CONNECT proxy;
 *   2. the macOS system proxy from `scutil --proxy`, so the desktop app works
 *      without being launched from a shell that exports the variables;
 *   3. plain `fetch` when there is no proxy, or when `NO_PROXY` matches.
 *
 * Set `AGNES_NO_PROXY=1` to keep it on plain `fetch` even with a proxy set.
 */

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

/** Redirects followed before the transport gives up. */
const MAX_REDIRECTS = 5;

/** Deadline for the proxy CONNECT handshake itself. */
const CONNECT_TIMEOUT_MS = 20_000;

/** Deadline for `scutil --proxy`, which normally answers in a few ms. */
const SYSTEM_PROXY_TIMEOUT_MS = 3_000;

/**
 * Parse one proxy URL into what the tunnel needs.
 * @param {string} value - a proxy URL or `host:port`.
 * @returns {{ host: string, port: number, auth?: string, url: string } | undefined}
 *   the proxy, or undefined when the value is empty.
 * @throws {Error} when the scheme is not an http(s) CONNECT proxy.
 */
export function parseProxyUrl(value) {
  const text = String(value ?? '').trim();
  if (text === '') return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`"${text}" is not a usable proxy URL`);
  }
  const protocol = url.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(
      `the proxy "${text}" uses ${protocol.slice(0, -1)}, but only http:// and https:// CONNECT proxies are supported. `
      + 'Point HTTPS_PROXY at an HTTP proxy port (for example sing-box or Clash expose one), or set AGNES_NO_PROXY=1.',
    );
  }
  const port = url.port === '' ? (protocol === 'https:' ? 443 : 80) : Number(url.port);
  const auth = url.username === ''
    ? undefined
    : `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port,
    ...(auth === undefined ? {} : { auth }),
    url: `${protocol}//${url.hostname}${url.port === '' ? '' : `:${url.port}`}`,
  };
}

/**
 * Decide whether a host bypasses the proxy.
 * @param {string} host - target hostname.
 * @param {string} noProxy - the NO_PROXY value.
 * @returns {boolean} true when the host must be fetched directly.
 */
export function matchesNoProxy(host, noProxy) {
  const target = host.toLowerCase();
  for (const raw of String(noProxy ?? '').split(',')) {
    const entry = raw.trim().toLowerCase();
    if (entry === '') continue;
    if (entry === '*') return true;
    const bare = entry.replace(/^\./, '').replace(/:\d+$/, '');
    if (target === bare || target.endsWith(`.${bare}`)) return true;
  }
  return false;
}

/**
 * Read the macOS system proxy settings.
 * @returns {{ host: string, port: number, url: string } | undefined} the proxy, when enabled.
 */
export function readSystemProxy() {
  if (process.platform !== 'darwin') return undefined;
  let output = '';
  try {
    output = execFileSync('scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: SYSTEM_PROXY_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
  const read = (key) => {
    const match = output.match(new RegExp(`\\b${key}\\s*:\\s*(\\S+)`));
    return match === null ? undefined : match[1];
  };
  // HTTPS traffic is what this plugin sends, so prefer the HTTPS entry; the
  // HTTP entry is the usual fallback when only it is configured.
  const candidates = [
    { enabled: read('HTTPSEnable'), host: read('HTTPSProxy'), port: read('HTTPSPort') },
    { enabled: read('HTTPEnable'), host: read('HTTPProxy'), port: read('HTTPPort') },
  ];
  for (const candidate of candidates) {
    if (candidate.enabled !== '1' || candidate.host === undefined || candidate.port === undefined) continue;
    const port = Number(candidate.port);
    if (!Number.isInteger(port) || port <= 0) continue;
    return { host: candidate.host, port, url: `http://${candidate.host}:${port}` };
  }
  return undefined;
}

/** How long a proxy decision is reused before the system settings are read again. */
const PROXY_CACHE_MS = 30_000;

/**
 * The last proxy decision and when it was taken. Short-lived on purpose: the
 * desktop app outlives a proxy toggle, so a decision cached for the process
 * lifetime would keep dialling a proxy the operator just turned off.
 * @type {{ value: { host: string, port: number, auth?: string, url: string } | undefined, at: number } | undefined}
 */
let cachedProxy;

/**
 * Resolve the proxy for one target URL.
 * @param {string} target - the URL about to be fetched.
 * @param {{ env?: NodeJS.ProcessEnv, systemProxy?: () => ({ host: string, port: number } | undefined) }} [options]
 *   - environment and the system-proxy reader, both injectable for tests.
 * @returns {{ host: string, port: number, auth?: string, url: string } | undefined} the proxy to use.
 */
export function resolveProxyFor(target, options = {}) {
  const env = options.env ?? process.env;
  const now = Date.now();
  if (cachedProxy === undefined || now - cachedProxy.at > PROXY_CACHE_MS) {
    cachedProxy = { value: detectProxy(env, options.systemProxy ?? readSystemProxy), at: now };
  }
  const proxy = cachedProxy.value;
  if (proxy === undefined) return undefined;
  let host;
  try {
    host = new URL(target).hostname;
  } catch {
    return undefined;
  }
  if (matchesNoProxy(host, env.NO_PROXY ?? env.no_proxy)) return undefined;
  return proxy;
}

/**
 * Compute the proxy decision once.
 * @param {NodeJS.ProcessEnv} env - the environment.
 * @param {() => ({ host: string, port: number } | undefined)} systemProxy - system reader.
 * @returns {{ host: string, port: number, auth?: string, url: string } | undefined} the proxy.
 */
function detectProxy(env, systemProxy) {
  if (env.AGNES_NO_PROXY === '1' || env.AGNES_NO_PROXY === 'true') return undefined;
  const explicit = env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy;
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    return parseProxyUrl(explicit);
  }
  // `HTTP_PROXY` is deliberately not read for the explicit step: in a shell it
  // is frequently set for plain-http tooling and would silently reroute the
  // API call. The macOS system entry below covers the desktop case instead.
  const system = systemProxy();
  if (system === undefined) return undefined;
  return { host: system.host, port: system.port, url: `http://${system.host}:${system.port}` };
}

/**
 * Reset the cached proxy decision; tests and long-lived processes use it.
 * @returns {void}
 */
export function resetProxyCache() {
  cachedProxy = undefined;
}

/**
 * Open a CONNECT tunnel through the proxy.
 * @param {{ host: string, port: number, auth?: string }} proxy - the proxy.
 * @param {string} host - target hostname.
 * @param {number} port - target port.
 * @param {AbortSignal | undefined} signal - caller cancellation.
 * @returns {Promise<import('node:net').Socket>} a socket already connected to the target.
 */
function openTunnel(proxy, host, port, signal) {
  return new Promise((resolve, reject) => {
    const authority = `${host}:${port}`;
    const headers = { host: authority };
    if (proxy.auth !== undefined) {
      headers['proxy-authorization'] = `Basic ${Buffer.from(proxy.auth).toString('base64')}`;
    }
    const request = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      headers,
      timeout: CONNECT_TIMEOUT_MS,
    });
    const fail = (error) => {
      request.destroy();
      reject(new Error(`the proxy ${proxy.host}:${proxy.port} could not tunnel to ${authority} (${error.message})`));
    };
    request.once('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`the proxy ${proxy.host}:${proxy.port} refused CONNECT ${authority} (HTTP ${response.statusCode})`));
        return;
      }
      signal?.addEventListener('abort', () => socket.destroy(), { once: true });
      resolve(socket);
    });
    request.once('timeout', () => fail(new Error('CONNECT timed out')));
    request.on('error', fail);
    request.end();
  });
}

/**
 * Wrap a connected socket in TLS for an https target.
 * @param {import('node:net').Socket} socket - the tunnel socket.
 * @param {string} host - the hostname to verify.
 * @returns {Promise<import('node:tls').TLSSocket>} the ready TLS socket.
 */
function startTls(socket, host) {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] });
    const fail = (error) => {
      secure.destroy();
      reject(new Error(`TLS handshake with ${host} failed (${error.message})`));
    };
    secure.once('secureConnect', () => resolve(secure));
    secure.once('error', fail);
  });
}

/**
 * One HTTP exchange over an already connected socket.
 * @param {{
 *   url: URL,
 *   method: string,
 *   headers: Record<string, string>,
 *   body: Buffer | undefined,
 *   socket: import('node:net').Socket,
 *   signal: AbortSignal | undefined,
 * }} input - the request.
 * @returns {Promise<{ status: number, statusText: string, headers: import('node:http').IncomingHttpHeaders, raw: Buffer }>}
 *   status, headers and the decoded body.
 */
function exchange({ url, method, headers, body, socket, signal }) {
  return new Promise((resolve, reject) => {
    // Destroying a request that is mid-flight makes Node emit a second
    // `socket hang up` on a later tick. Once the promise has settled those
    // events belong to nobody, so they are swallowed here instead of reaching
    // `uncaughtException` in the host process.
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      outcome();
    };
    const request = http.request({
      createConnection: () => socket,
      host: url.hostname,
      port: url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method,
      headers: {
        ...headers,
        host: url.host,
        'accept-encoding': 'identity',
        connection: 'close',
        ...(body === undefined ? {} : { 'content-length': String(body.byteLength) }),
      },
    });
    const onAbort = () => {
      request.destroy();
      socket.destroy();
      finish(() => reject(abortError(signal?.reason)));
    };
    // The error listener goes on before anything can fail: destroying the
    // request makes Node emit `socket hang up` on a later tick, and an
    // unhandled `error` there would reach the host process.
    request.on('error', (error) => {
      finish(() => reject(new Error(`the request to ${url.host} failed (${error.message})`)));
    });
    request.once('response', (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', (error) => {
        finish(() => reject(new Error(`reading the response from ${url.host} failed (${error.message})`)));
      });
      response.once('end', () => {
        let result;
        try {
          result = {
            status: response.statusCode ?? 0,
            statusText: response.statusMessage ?? '',
            headers: response.headers,
            raw: decodeBody(Buffer.concat(chunks), response.headers['content-encoding']),
          };
        } catch (error) {
          finish(() => reject(error));
          return;
        }
        finish(() => resolve(result));
      });
    });
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    request.end(body);
  });
}

/**
 * Undo `content-encoding` when the server applied one anyway.
 * @param {Buffer} raw - bytes as received.
 * @param {string | undefined} encoding - the `content-encoding` header.
 * @returns {Buffer} decoded bytes.
 */
function decodeBody(raw, encoding) {
  const kind = String(encoding ?? '').toLowerCase().trim();
  if (kind === '' || kind === 'identity') return raw;
  if (kind === 'gzip' || kind === 'x-gzip') return zlib.gunzipSync(raw);
  if (kind === 'deflate') return zlib.inflateSync(raw);
  if (kind === 'br') return zlib.brotliDecompressSync(raw);
  throw new Error(`the server answered with an unsupported content-encoding "${kind}"`);
}

/**
 * Build the error a caller sees when the deadline or the operator cancels.
 * @param {unknown} reason - the abort reason, usually an Error.
 * @returns {Error} an error carrying the reason.
 */
function abortError(reason) {
  if (reason instanceof Error) return reason;
  const error = new Error('The request was aborted.');
  error.name = 'AbortError';
  return error;
}

/**
 * A `Response`-shaped view of one proxied exchange.
 * Only what the Agnes clients read is implemented: `ok`, `status`,
 * `statusText`, `headers.get`, `text`, `json`, `arrayBuffer`.
 */
class ProxyResponse {
  /**
   * @param {{ status: number, statusText: string, headers: import('node:http').IncomingHttpHeaders, raw: Buffer, url: string }} input
   *   - the completed exchange.
   */
  constructor({ status, statusText, headers, raw, url }) {
    this.status = status;
    this.statusText = statusText;
    this.ok = status >= 200 && status < 300;
    this.url = url;
    this.redirected = false;
    this.raw = raw;
    this.headers = {
      /** @param {string} name - header name. @returns {string | null} its value. */
      get: (name) => {
        const value = headers[String(name).toLowerCase()];
        if (value === undefined) return null;
        return Array.isArray(value) ? value.join(', ') : String(value);
      },
      /** @param {string} name - header name. @returns {boolean} whether it is present. */
      has: (name) => headers[String(name).toLowerCase()] !== undefined,
    };
  }

  /** @returns {Promise<string>} the body as UTF-8 text. */
  async text() {
    return this.raw.toString('utf8');
  }

  /** @returns {Promise<unknown>} the body parsed as JSON. */
  async json() {
    return JSON.parse(this.raw.toString('utf8'));
  }

  /** @returns {Promise<ArrayBuffer>} the body as bytes. */
  async arrayBuffer() {
    const copy = new Uint8Array(this.raw.byteLength);
    copy.set(this.raw);
    return copy.buffer;
  }
}

/**
 * Run one request through the proxy, following redirects.
 * @param {string} target - the URL.
 * @param {RequestInit} init - fetch options.
 * @param {{ host: string, port: number, auth?: string, url: string }} proxy - the proxy.
 * @returns {Promise<ProxyResponse>} the final response.
 */
async function fetchViaProxy(target, init, proxy) {
  const method = String(init.method ?? 'GET').toUpperCase();
  const headers = normalizeHeaders(init.headers);
  let body = normalizeBody(init.body);
  const signal = init.signal ?? undefined;
  let current = new URL(target);
  let redirected = false;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (current.protocol !== 'https:' && current.protocol !== 'http:') {
      throw new Error(`unsupported URL scheme ${current.protocol}`);
    }
    const port = current.port === '' ? (current.protocol === 'https:' ? 443 : 80) : Number(current.port);
    const socket = await openTunnel(proxy, current.hostname, port, signal);
    const ready = current.protocol === 'https:' ? await startTls(socket, current.hostname) : socket;
    const result = await exchange({ url: current, method, headers, body, socket: ready, signal });

    const location = result.headers.location;
    if (result.status < 300 || result.status >= 400 || location === undefined) {
      const response = new ProxyResponse({ ...result, url: current.toString() });
      response.redirected = redirected;
      return response;
    }

    const next = new URL(location, current);
    // fetch semantics: 303 always degrades to GET, and 301/302 do the same for
    // a POST body. 307/308 keep both.
    if (result.status === 303 || ((result.status === 301 || result.status === 302) && method === 'POST')) {
      body = undefined;
      delete headers['content-type'];
      headers.accept = headers.accept ?? '*/*';
    }
    current = next;
    redirected = true;
  }
  throw new Error(`${target} redirected more than ${MAX_REDIRECTS} times`);
}

/**
 * Accept both a plain object and a `Headers` instance.
 * @param {RequestInit['headers']} headers - caller headers.
 * @returns {Record<string, string>} lowercase-friendly header map.
 */
function normalizeHeaders(headers) {
  if (headers === undefined || headers === null) return {};
  if (typeof headers.entries === 'function' && typeof headers.get === 'function') {
    return Object.fromEntries(headers.entries());
  }
  return { ...headers };
}

/**
 * Normalize the request body to bytes.
 * @param {RequestInit['body']} body - caller body.
 * @returns {Buffer | undefined} bytes, or undefined.
 */
function normalizeBody(body) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body));
  throw new Error('the proxied transport only accepts string, Buffer, Uint8Array or ArrayBuffer bodies');
}

/**
 * `fetch` that goes through the configured proxy when there is one.
 *
 * Drop-in for the call sites in `agnes-api.js` and `agnes-video-api.js`: the
 * response exposes `ok`, `status`, `headers.get`, `text`, `json` and
 * `arrayBuffer`, which is everything they read.
 * @param {string} target - the URL.
 * @param {RequestInit} [init] - fetch options.
 * @param {{ env?: NodeJS.ProcessEnv, systemProxy?: () => ({ host: string, port: number } | undefined) }} [options]
 *   - detection overrides, used by the tests.
 * @returns {Promise<Response | ProxyResponse>} the response.
 */
export async function agnesFetch(target, init = {}, options = {}) {
  const proxy = resolveProxyFor(target, options);
  if (proxy === undefined) return globalThis.fetch(target, init);
  return fetchViaProxy(target, init, proxy);
}
