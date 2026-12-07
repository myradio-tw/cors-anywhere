'use strict';
const net = require('node:net');
const rules = require('../allowed-targets.json');

function checkTarget(raw, method) {
  // Require an explicit URL. Do not accept parser ambiguities or normalized paths.
  if (typeof raw !== 'string' || raw.length > 4096 ||
      !/^https?:\/\//.test(raw) || /[\\\s\x00-\x1f\x7f#]/.test(raw)) return null;
  let target;
  try { target = new URL(raw); } catch (_) { return null; }
  if (target.username || target.password || target.hash) return null;
  const path = raw.replace(/^https?:\/\/[^/\?]+/, '').split('?')[0] || '/';
  if (path !== target.pathname) return null;
  const rule = rules.find((entry) => {
    const allowed = new URL(entry.url);
    return allowed.origin === target.origin && allowed.pathname === target.pathname &&
      entry.method === method;
  });
  if (!rule) return null;
  const seen = new Set();
  for (const [key, value] of target.searchParams) {
    if (!Object.hasOwn(rule.query, key) || seen.has(key)) return null;
    if (rule.query[key] !== null && value !== rule.query[key]) return null;
    if (key === 'radio_id' && !/^\d{1,10}$/.test(value)) return null;
    seen.add(key);
  }
  for (const key of Object.keys(rule.query)) {
    if (!seen.has(key)) return null;
  }
  return target;
}

// IPv4 only, fail closed for non-public/special-use destinations. DNS is pinned
// to this validated result for each connection; redirects resolve afresh.
function isPublicIPv4(address) {
  if (!net.isIPv4(address)) return false;
  const [a, b, c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}
module.exports = { checkTarget, isPublicIPv4 };
