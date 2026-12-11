/**
 * The proxied transport: proxy discovery, the CONNECT tunnel, and the response
 * shape the Agnes clients read.
 */

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { gzipSync } from 'node:zlib';

import {
  agnesFetch,
  matchesNoProxy,
  parseProxyUrl,
  resetProxyCache,
  resolveProxyFor,
} from '../lib/agnes-http.js';
import { makePng, startConnectProxy, startMockServer } from './helpers.mjs';

const PNG = makePng(4, 3);

describe('parseProxyUrl', () => {
  test('accepts a bare host:port', () => {
    const proxy = parseProxyUrl('127.0.0.1:7897');
    assert.equal(proxy.host, '127.0.0.1');
    assert.equal(proxy.port, 7897);
    assert.equal(proxy.auth, undefined);
  });

  test('reads credentials and the default port', () => {
    const proxy = parseProxyUrl('http://user:pass@proxy.internal');
    assert.equal(proxy.host, 'proxy.internal');
    assert.equal(proxy.port, 80);
    assert.equal(proxy.auth, 'user:pass');
  });

  test('treats an empty value as no proxy', () => {
    assert.equal(parseProxyUrl(''), undefined);
    assert.equal(parseProxyUrl('   '), undefined);
    assert.equal(parseProxyUrl(undefined), undefined);
  });

  test('rejects SOCKS with an actionable message', () => {
    assert.throws(
      () => parseProxyUrl('socks5://127.0.0.1:7897'),
      /only http:\/\/ and https:\/\/ CONNECT proxies are supported/,
    );
  });
});

describe('matchesNoProxy', () => {
  test('matches the host, a subdomain, a leading dot and a port suffix', () => {
    assert.equal(matchesNoProxy('apihub.agnes-ai.com', 'agnes-ai.com'), true);
    assert.equal(matchesNoProxy('apihub.agnes-ai.com', '.agnes-ai.com'), true);
    assert.equal(matchesNoProxy('apihub.agnes-ai.com', 'example.com, agnes-ai.com:443'), true);
    assert.equal(matchesNoProxy('apihub.agnes-ai.com', '*'), true);
  });

  test('does not match a lookalike host', () => {
    assert.equal(matchesNoProxy('notagnes-ai.com', 'agnes-ai.com'), false);
    assert.equal(matchesNoProxy('apihub.agnes-ai.com', ''), false);
  });
});

describe('resolveProxyFor', () => {
  beforeEach(() => resetProxyCache());

  test('prefers HTTPS_PROXY over the system proxy', () => {
    const proxy = resolveProxyFor('https://apihub.agnes-ai.com/v1/images/generations', {
      env: { HTTPS_PROXY: 'http://127.0.0.1:7897' },
      systemProxy: () => ({ host: '10.0.0.1', port: 3128 }),
    });
    assert.equal(proxy.host, '127.0.0.1');
    assert.equal(proxy.port, 7897);
  });

  test('falls back to the macOS system proxy when no variable is set', () => {
    const proxy = resolveProxyFor('https://apihub.agnes-ai.com/v1/images/generations', {
      env: {},
      systemProxy: () => ({ host: '127.0.0.1', port: 7897 }),
    });
    assert.equal(proxy.host, '127.0.0.1');
    assert.equal(proxy.port, 7897);
  });

  test('honours NO_PROXY and AGNES_NO_PROXY', () => {
    const target = 'https://apihub.agnes-ai.com/v1/images/generations';
    assert.equal(resolveProxyFor(target, {
      env: { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'agnes-ai.com' },
      systemProxy: () => undefined,
    }), undefined);

    resetProxyCache();
    assert.equal(resolveProxyFor(target, {
      env: { HTTPS_PROXY: 'http://127.0.0.1:7897', AGNES_NO_PROXY: '1' },
      systemProxy: () => undefined,
    }), undefined);
  });

  test('stays direct when nothing is configured', () => {
    assert.equal(resolveProxyFor('https://apihub.agnes-ai.com/', {
      env: {},
      systemProxy: () => undefined,
    }), undefined);
  });
});

describe('agnesFetch through a CONNECT proxy', () => {
  let origin;
  let proxy;

  before(async () => {
    origin = await startMockServer((request, response, body) => {
      if (request.url === '/json') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ url: `${origin.origin}/image.png` }] }));
        return;
      }
      if (request.url === '/image.png') {
        response.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.byteLength) });
        response.end(PNG);
        return;
      }
      if (request.url === '/echo') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ method: request.method, body, authorization: request.headers.authorization }));
        return;
      }
      if (request.url === '/gzip') {
        response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        response.end(gzipSync(Buffer.from('{"ok":true}')));
        return;
      }
      if (request.url === '/redirect') {
        response.writeHead(302, { location: '/json' });
        response.end();
        return;
      }
      response.writeHead(404);
      response.end();
    });
    proxy = await startConnectProxy();
  });

  after(async () => {
    await proxy?.close();
    await origin?.close();
  });

  beforeEach(() => {
    resetProxyCache();
    proxy.tunnels.length = 0;
  });

  const options = () => ({ env: { HTTPS_PROXY: proxy.origin }, systemProxy: () => undefined });

  test('sends the request through the tunnel and parses JSON', async () => {
    const response = await agnesFetch(`${origin.origin}/json`, {}, options());
    assert.equal(response.ok, true);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(proxy.tunnels.length, 1, 'exactly one tunnel per request');
    assert.match(proxy.tunnels[0], /^127\.0\.0\.1:\d+$/);
    const payload = await response.json();
    assert.equal(payload.data[0].url.endsWith('/image.png'), true);
  });

  test('downloads binary bytes without corrupting them', async () => {
    const response = await agnesFetch(`${origin.origin}/image.png`, { method: 'GET', headers: { accept: 'image/*' } }, options());
    assert.equal(response.headers.get('content-length'), String(PNG.byteLength));
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.byteLength, PNG.byteLength);
    assert.equal(bytes.subarray(1, 4).toString('ascii'), 'PNG');
  });

  test('carries the POST body and the authorization header', async () => {
    const body = JSON.stringify({ model: 'agnes-image-2.5-flash', prompt: 'a red apple' });
    const response = await agnesFetch(`${origin.origin}/echo`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' },
      body,
    }, options());
    const echo = await response.json();
    assert.equal(echo.method, 'POST');
    assert.equal(echo.body, body);
    assert.equal(echo.authorization, 'Bearer test-key');
  });

  test('decodes a gzip response even though identity was requested', async () => {
    const response = await agnesFetch(`${origin.origin}/gzip`, {}, options());
    assert.deepEqual(await response.json(), { ok: true });
  });

  test('follows a redirect and reports it', async () => {
    const response = await agnesFetch(`${origin.origin}/redirect`, {}, options());
    assert.equal(response.status, 200);
    assert.equal(response.redirected, true);
    assert.equal(proxy.tunnels.length, 2, 'one tunnel per hop');
  });

  test('surfaces a proxy that refuses to tunnel', async () => {
    resetProxyCache();
    await assert.rejects(
      agnesFetch(`${origin.origin}/json`, {}, { env: { HTTPS_PROXY: 'http://127.0.0.1:1' }, systemProxy: () => undefined }),
      /the proxy 127\.0\.0\.1:1 could not tunnel/,
    );
  });

  test('aborts on the caller signal', async () => {
    const controller = new AbortController();
    const pending = agnesFetch(`${origin.origin}/json`, { signal: controller.signal }, options());
    controller.abort(new Error('cancelled by the operator'));
    await assert.rejects(pending, /cancelled by the operator/);
  });

  test('uses plain fetch when no proxy is configured', async () => {
    const response = await agnesFetch(`${origin.origin}/json`, {}, { env: {}, systemProxy: () => undefined });
    assert.equal(response.status, 200);
    assert.equal(proxy.tunnels.length, 0, 'the direct path never opens a tunnel');
  });
});
