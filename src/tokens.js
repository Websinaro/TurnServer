'use strict';
const crypto = require('crypto');

const mac = (data, secret) => crypto.createHmac('sha256', secret).update(data).digest('base64url');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const json = part => JSON.parse(Buffer.from(part, 'base64url'));

/** Claims of a valid, unexpired HS256 access token, else null. */
function verifyJwt(token, secret, now = Date.now()) {
  try {
    const [h, p, s, extra] = token.split('.');
    if (extra !== undefined || !same(Buffer.from(s), Buffer.from(mac(`${h}.${p}`, secret)))) return null;
    if (json(h).alg !== 'HS256') return null;
    const c = json(p);
    return typeof c.sub === 'string' && c.sub && c.exp * 1000 > now ? c : null;
  } catch { return null; }
}

function signTicket(claims, secret) {
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${mac(`ticket:${body}`, secret)}`;
}

module.exports = { verifyJwt, signTicket };
