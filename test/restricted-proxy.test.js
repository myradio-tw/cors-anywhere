'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { checkTarget, isPublicIPv4 } = require('../lib/target-policy');
const { createServer } = require('../lib/restricted-proxy');
const rules = require('../allowed-targets.json');
const origin = 'https://staging.myradio.com.tw';
const allowed = 'https://www.e-classical.com.tw/index.html';

for (const rule of rules) {
  test('allows configured endpoint: ' + rule.url, () => {
    const target = new URL(rule.url);
    for (const [key, value] of Object.entries(rule.query)) target.searchParams.set(key, value === null ? '997' : value);
    assert.ok(checkTarget(target.href, rule.method));
    assert.equal(checkTarget(target.href, rule.method === 'GET' ? 'POST' : 'GET'), null);
  });
}

test('rejects arbitrary URLs, alternate ports, normalization, queries and credentials', () => {
  for (const raw of ['https://example.com/', 'http://127.0.0.1/', 'http://169.254.169.254/computeMetadata/v1/',
    'https://www.e-classical.com.tw:444/index.html', 'http://www.e-classical.com.tw/index.html',
    'https://www.e-classical.com.tw/index.html/extra', 'https://www.e-classical.com.tw/a/../index.html',
    'https://www.e-classical.com.tw/%69ndex.html', 'https://www.e-classical.com.tw/index.html?url=http://127.0.0.1',
    'https://user:pass@www.e-classical.com.tw/index.html', 'https://www.e-classical.com.tw.evil.test/index.html',
    'https://www.e-classical.com.tw\\@127.0.0.1/index.html', 'https://www.e-classical.com.tw/index.html#fragment',
    'www.e-classical.com.tw/index.html', 'file:///etc/passwd',
    'https://api.ipify.org/?format=json&callback=getIP',
    'https://api.ipify.org/?format=jsonp&callback=getIP&callback=other']) {
    assert.equal(checkTarget(raw, 'GET'), null, raw);
  }
});
test('blocks non-public IPv4 and all IPv6 instead of falling back unsafely', () => {
  for (const address of ['0.0.0.0', '10.1.1.1', '127.0.0.1', '100.100.100.200', '169.254.169.254',
    '172.16.0.1', '192.168.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '255.255.255.255', '::1', '::ffff:127.0.0.1']) assert.equal(isPublicIPv4(address), false);
  assert.equal(isPublicIPv4('1.1.1.1'), true);
});

function fakeTransport(handler) {
  return (target, options, callback) => {
    const req = new EventEmitter();
    req.destroy = () => { req.emit('close'); };
    req.end = (body) => {
      queueMicrotask(() => {
        try {
          const data = handler(target, options, body);
          const res = Readable.from(data.chunks || [Buffer.from(data.body || 'ok')]);
          res.headers = data.headers || {};
          res.statusCode = data.status || 200;
          callback(res);
        } catch (error) { req.emit('error', error); }
      });
    };
    return req;
  };
}
async function fixture(t, overrides = {}) {
  const calls = [];
  const server = createServer({ origins: [origin],
    resolve: async () => [{ address: '1.1.1.1', family: 4 }],
    request: fakeTransport((target, options, body) => {
      calls.push({ target, options, body });
      return overrides.handler ? overrides.handler(target, options, body) : {};
    }), ...overrides });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  async function call(target = allowed, settings = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port,
        path: '/' + target, method: settings.method || 'GET',
        headers: { Origin: origin, ...settings.headers } }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject); req.end(settings.body);
    });
  }
  return { call, calls };
}
test('origin and target checks run before any upstream connection; no audio forwarding', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call(allowed, { headers: { Origin: 'https://evil.test' } })).status, 403);
  assert.equal((await f.call('https://example.com/')).status, 403);
  assert.equal((await f.call('https://hitoradiow-hichannel.cdn.hinet.net/live/playlist.m3u8')).status, 403);
  assert.equal(f.calls.length, 0);
});
test('OPTIONS validates both the target method and requested headers', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call(allowed, { method: 'OPTIONS', headers: {
    'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'content-type' } })).status, 204);
  assert.equal((await f.call(allowed, { method: 'OPTIONS', headers: {
    'Access-Control-Request-Method': 'POST' } })).status, 403);
  assert.equal((await f.call(allowed, { method: 'OPTIONS', headers: {
    'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } })).status, 403);
  assert.equal(f.calls.length, 0);
});
test('pins the validated DNS result and preserves visitor IP but strips secrets', async (t) => {
  const f = await fixture(t);
  const result = await f.call(allowed, { headers: {
    'X-Forwarded-For': '8.8.8.8', Cookie: 'secret=value', Authorization: 'Bearer secret' } });
  assert.equal(result.status, 200);
  const options = f.calls[0].options;
  options.lookup('ignored', {}, (error, address, family) => {
    assert.equal(error, null); assert.equal(address, '1.1.1.1'); assert.equal(family, 4);
  });
  assert.equal(options.headers['x-forwarded-for'], '8.8.8.8');
  assert.equal(options.headers.cookie, undefined);
  assert.equal(options.headers.authorization, undefined);
  assert.equal(result.headers['cache-control'], 'no-store');
});
test('rejects DNS containing a private address without contacting it', async (t) => {
  const f = await fixture(t, { resolve: async () => [{ address: '1.1.1.1' }, { address: '127.0.0.1' }] });
  assert.equal((await f.call()).status, 403);
  assert.equal(f.calls.length, 0);
});
test('blocks redirect escape and does not expose Location', async (t) => {
  for (const status of [301, 302, 303, 307, 308]) {
    const f = await fixture(t, { handler: () => ({ status, headers: { location: 'http://169.254.169.254/' } }) });
    const r = await f.call(); assert.equal(r.status, 403); assert.equal(r.headers.location, undefined);
    assert.equal(f.calls.length, 1);
  }
});
test('follows only allowed redirects, with a fresh DNS check', async (t) => {
  let lookups = 0;
  const f = await fixture(t, { resolve: async () => { lookups++; return [{ address: '1.1.1.1' }]; },
    handler: (target) => target.hostname === 'www.e-classical.com.tw' ?
      { status: 302, headers: { location: 'https://ipget2.apple-line.com/alinePlayer.php' } } : {} });
  assert.equal((await f.call()).status, 200); assert.equal(lookups, 2);
});
test('redirect loops stop after bounded hops', async (t) => {
  const f = await fixture(t, { handler: () => ({ status: 302, headers: { location: allowed } }) });
  assert.equal((await f.call()).status, 403); assert.equal(f.calls.length, 4);
});
test('buffers and caps response bytes including chunked responses', async (t) => {
  const f = await fixture(t, { limits: { maxResponseBytes: 8 }, handler: () => ({ chunks: [Buffer.alloc(5), Buffer.alloc(5)] }) });
  assert.equal((await f.call()).status, 502);
});
test('caps request body before contacting an upstream', async (t) => {
  const f = await fixture(t, { limits: { maxRequestBytes: 8 } });
  const r = await f.call('https://www.hitoradio.com/newweb/hichannel.php', { method: 'POST', body: '123456789' });
  assert.equal(r.status, 413); assert.equal(f.calls.length, 0);
});
test('absolute deadline interrupts an upstream that never responds', async (t) => {
  const f = await fixture(t, { limits: { timeoutMs: 30 }, request: () => {
    const req = new EventEmitter(); req.end = () => {}; req.destroy = () => req.emit('close'); return req;
  } });
  assert.equal((await f.call()).status, 504);
});

test('POST preserves JSON/form body and its content type', async (t) => {
  const f = await fixture(t);
  const payload = '{"station":"1"}';
  const r = await f.call('http://pop.olis.com.tw:8080/pop_api/index.php/Basic/GetHLS', {
    method: 'POST', body: payload, headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 200);
  assert.equal(f.calls[0].body.toString(), payload);
  assert.equal(f.calls[0].options.headers['content-type'], 'application/json');
});
test('enforces global concurrency and releases a slot after timeout', async (t) => {
  const f = await fixture(t, { limits: { timeoutMs: 40, maxConcurrent: 1 },
    resolve: async () => new Promise(() => {}) });
  const first = f.call();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await f.call()).status, 503);
  assert.equal((await first).status, 504);
  assert.equal((await f.call()).status, 504);
});
test('rejects changed DNS on an otherwise permitted redirect', async (t) => {
  let lookups = 0;
  const f = await fixture(t, { resolve: async () => [{ address: ++lookups === 1 ? '1.1.1.1' : '169.254.169.254' }],
    handler: () => ({ status: 302, headers: { location: 'https://ipget2.apple-line.com/alinePlayer.php' } }) });
  assert.equal((await f.call()).status, 403);
  assert.equal(f.calls.length, 1);
});
