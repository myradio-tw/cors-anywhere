'use strict';
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns').promises;
const { checkTarget, isPublicIPv4 } = require('./target-policy');

const defaults = { maxRequestBytes: 64 * 1024, maxResponseBytes: 2 * 1024 * 1024,
  timeoutMs: 20000, maxConcurrent: 32, maxRedirects: 3 };
const redirectCodes = new Set([301, 302, 303, 307, 308]);
function failure(status, message) { return Object.assign(new Error(message), { status }); }

function createServer(options = {}) {
  const limits = { ...defaults, ...options.limits };
  const origins = new Set(options.origins || []);
  const resolve = options.resolve || dns.lookup;
  let active = 0;

  const server = http.createServer(async (req, res) => {
    const controllers = new Set();
    let done = false;
    let timer;
    let counted = false;
    const release = () => { if (counted) { active--; counted = false; } };
    const cancel = () => {
      for (const request of controllers) request.destroy();
      controllers.clear();
    };
    const finish = (status, body, headers = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cancel();
      release();
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store', ...headers });
      res.end(body);
    };
    res.on('close', () => { done = true; clearTimeout(timer); cancel(); release(); });
    const origin = req.headers.origin;
    if (!origins.has(origin)) { finish(403, 'Origin is not allowed.'); return; }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    const method = req.method === 'OPTIONS' ? req.headers['access-control-request-method'] : req.method;
    const target = checkTarget(req.url.slice(1), method);
    if (!target) { finish(403, 'Target URL or method is not allowed.'); return; }
    if (req.method === 'OPTIONS') {
      const names = String(req.headers['access-control-request-headers'] || '')
        .toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
      const allowed = ['content-type', 'x-requested-with', 'accept'];
      if (names.some((name) => !allowed.includes(name))) {
        finish(403, 'Request headers are not allowed.'); return;
      }
      finish(204, '', { 'Access-Control-Allow-Methods': method,
        'Access-Control-Allow-Headers': allowed.join(', '), 'Access-Control-Max-Age': '600' });
      return;
    }
    if (active >= limits.maxConcurrent) { finish(503, 'Proxy is busy.'); return; }
    active++;
    counted = true;
    timer = setTimeout(() => {
      finish(504, 'Proxy request timed out.');
      // Close a stalled inbound upload after delivering the error.
      res.once('finish', () => { if (!req.complete) req.destroy(); });
    }, limits.timeoutMs);
    try {
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > limits.maxRequestBytes) throw failure(413, 'Request body is too large.');
      const body = await new Promise((accept, reject) => {
        const chunks = []; let size = 0;
        req.on('data', (chunk) => {
          size += chunk.length;
          if (size > limits.maxRequestBytes) {
            req.pause(); reject(failure(413, 'Request body is too large.'));
          } else chunks.push(chunk);
        });
        req.once('end', () => accept(Buffer.concat(chunks)));
        req.once('error', reject);
        req.once('aborted', () => reject(failure(400, 'Request aborted.')));
        res.once('close', () => reject(failure(400, 'Client disconnected.')));
      });
      if (done) return;
      const send = async (current, currentMethod, currentBody, redirects) => {
        if (done) throw failure(504, 'Request stopped.');
        const addresses = await resolve(current.hostname, { family: 4, all: true });
        if (done) throw failure(504, 'Request stopped.');
        if (!addresses.length || addresses.some((item) => !isPublicIPv4(item.address))) {
          throw failure(403, 'Destination IP is not allowed.');
        }
        const address = addresses[0].address;
        const headers = { accept: req.headers.accept || '*/*', 'accept-encoding': 'identity',
          origin, 'user-agent': req.headers['user-agent'] || 'myRadio API proxy',
          'content-length': currentBody.length };
        if (req.headers['content-type'] && currentBody.length) headers['content-type'] = req.headers['content-type'];
        // The server binds to loopback; the dedicated Nginx site supplies the
        // validated single visitor IP. Preserve it for IP-bound API tokens.
        if (req.headers['x-forwarded-for']) headers['x-forwarded-for'] = req.headers['x-forwarded-for'];
        if (req.headers['x-real-ip']) headers['x-real-ip'] = req.headers['x-real-ip'];
        const result = await new Promise((accept, reject) => {
          const transport = options.request || (current.protocol === 'https:' ? https.request : http.request);
          const upstream = transport(current, { method: currentMethod, headers,
            agent: false, family: 4,
            lookup: (_host, lookupOptions, callback) => {
              if (lookupOptions.all) callback(null, [{ address, family: 4 }]);
              else callback(null, address, 4);
            },
          }, (response) => {
            const status = response.statusCode;
            if (redirectCodes.has(status)) {
              const location = response.headers.location;
              response.destroy();
              if (!location) { reject(failure(502, 'Upstream redirect is missing a location.')); return; }
              const nextMethod = status === 303 || ((status === 301 || status === 302) && currentMethod === 'POST') ? 'GET' : currentMethod;
              let next;
              try { next = checkTarget(new URL(location, current).href, nextMethod); } catch (_) {}
              if (!next || redirects >= limits.maxRedirects) {
                reject(failure(403, 'Upstream redirect is not allowed.')); return;
              }
              accept({ next, method: nextMethod, body: nextMethod === currentMethod ? currentBody : Buffer.alloc(0) });
              return;
            }
            if (status < 200 || status >= 300 && status < 400) {
              response.destroy(); reject(failure(502, 'Unsupported upstream response.')); return;
            }
            if (Number(response.headers['content-length']) > limits.maxResponseBytes) {
              response.destroy(); reject(failure(502, 'Upstream response is too large.')); return;
            }
            const chunks = []; let size = 0;
            response.on('data', (chunk) => {
              size += chunk.length;
              if (size > limits.maxResponseBytes) {
                response.destroy(); reject(failure(502, 'Upstream response is too large.'));
              } else chunks.push(chunk);
            });
            response.once('error', reject);
            response.once('aborted', () => reject(failure(502, 'Upstream response was interrupted.')));
            response.once('end', () => accept({ status, headers: response.headers, body: Buffer.concat(chunks) }));
          });
          controllers.add(upstream);
          upstream.once('close', () => controllers.delete(upstream));
          upstream.once('error', reject);
          if (done) { upstream.destroy(); reject(failure(504, 'Request stopped.')); return; }
          upstream.end(currentBody);
        });
        if (result.next) return send(result.next, result.method, result.body, redirects + 1);
        return result;
      };
      const result = await send(target, req.method, body, 0);
      const headers = { 'Content-Type': result.headers['content-type'] || 'application/octet-stream',
        'Content-Length': result.body.length };
      // Do not forward Set-Cookie, Location, or upstream CORS/cache headers.
      if (result.headers['content-encoding']) headers['Content-Encoding'] = result.headers['content-encoding'];
      finish(result.status, result.body, headers);
    } catch (error) {
      finish(error.status || 502, error.status ? error.message : 'Upstream request failed.');
    } finally {
      release();
      clearTimeout(timer);
    }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 20000;
  return server;
}
module.exports = { createServer, defaults };
