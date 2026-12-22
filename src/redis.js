'use strict';
// Small pipelining Redis client (RESP2): one connection, per-command timeout, auto reconnect.
const net = require('net'), tls = require('tls');

const encode = args => {
  let s = `*${args.length}\r\n`;
  for (const a of args) { const v = String(a); s += `$${Buffer.byteLength(v)}\r\n${v}\r\n`; }
  return s;
};

// Returns [value, nextOffset], or null if the reply is not complete yet.
function parse(buf, at) {
  const end = buf.indexOf('\r\n', at);
  if (end < 0) return null;
  const type = String.fromCharCode(buf[at]), line = buf.toString('utf8', at + 1, end), next = end + 2;
  if (type === '+') return [line, next];
  if (type === '-') return [new Error(line), next];
  if (type === ':') return [Number(line), next];
  const n = Number(line);
  if (n < 0) return [null, next];
  if (type === '$') return buf.length < next + n + 2 ? null : [buf.toString('utf8', next, next + n), next + n + 2];
  const items = [];
  let off = next;
  for (let i = 0; i < n; i++) {
    const r = parse(buf, off);
    if (!r) return null;
    items.push(r[0]); off = r[1];
  }
  return [items, off];
}

module.exports = function redis(url, { timeoutMs = 250 } = {}) {
  const u = new URL(url);
  let socket = null, ready = false, closed = false, buf = Buffer.alloc(0), queue = [], delay = 100;

  const fail = err => { const q = queue; queue = []; for (const c of q) { clearTimeout(c.timer); c.reject(err); } };
  const send = args => new Promise((resolve, reject) => {
    // A timeout means replies can no longer be trusted to match, so reconnect.
    const timer = setTimeout(() => socket.destroy(new Error('redis timeout')), timeoutMs);
    queue.push({ resolve, reject, timer });
    socket.write(encode(args));
  });

  function connect() {
    const opts = { host: u.hostname, port: Number(u.port || 6379) };
    socket = u.protocol === 'rediss:' ? tls.connect({ ...opts, servername: u.hostname }) : net.connect(opts);
    socket.setNoDelay(true);
    socket.on(u.protocol === 'rediss:' ? 'secureConnect' : 'connect', () => {
      ready = true; delay = 100;
      if (u.password) send(['AUTH', ...(u.username ? [decodeURIComponent(u.username)] : []), decodeURIComponent(u.password)]).catch(() => {});
    });
    socket.on('data', d => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      let off = 0, r;
      while (off < buf.length && (r = parse(buf, off))) {
        off = r[1];
        const c = queue.shift();
        if (!c) continue;
        clearTimeout(c.timer);
        r[0] instanceof Error ? c.reject(r[0]) : c.resolve(r[0]);
      }
      buf = buf.subarray(off);
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      ready = false; buf = Buffer.alloc(0); fail(new Error('redis disconnected'));
      if (!closed) setTimeout(connect, delay = Math.min(delay * 2, 3000)).unref();
    });
  }
  connect();

  return {
    get ready() { return ready; },
    command: (...args) => (ready ? send(args) : Promise.reject(new Error('redis unavailable'))),
    close() { closed = true; socket.end(); },
  };
};
