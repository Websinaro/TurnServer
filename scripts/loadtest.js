'use strict';
// URL=http://127.0.0.1:8080 JWT_SECRET=... node scripts/loadtest.js [seconds] [concurrency]
const http = require('http'), crypto = require('crypto');
const base = new URL(process.env.URL || 'http://127.0.0.1:8080'), secret = process.env.JWT_SECRET;
const seconds = +process.argv[2] || 10, concurrency = +process.argv[3] || 200;
const agent = new (base.protocol === 'https:' ? require('https') : http).Agent({ keepAlive: true });
const client = base.protocol === 'https:' ? require('https') : http;
const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = sub => {
  const b = `${enc({ alg: 'HS256' })}.${enc({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `${b}.${crypto.createHmac('sha256', secret).update(b).digest('base64url')}`;
};
const tokens = Array.from({ length: 5000 }, (_, i) => jwt(`load${i}`));
const results = {}, times = [];
let n = 0;
const one = () => new Promise(done => {
  const i = n++, t = process.hrtime.bigint();
  const req = client.request(new URL('/v1/admission', base), { method: 'POST', agent, headers: { Authorization: `Bearer ${tokens[i % tokens.length]}` } }, res => {
    let body = '';
    res.on('data', d => { body += d; });
    res.on('end', () => {
      times.push(Number(process.hrtime.bigint() - t) / 1e6);
      let j = {}; try { j = JSON.parse(body); } catch {}
      const k = res.statusCode === 200 ? (j.degraded ? 'degraded' : j.status) : res.statusCode;
      results[k] = (results[k] || 0) + 1; done();
    });
  });
  req.on('error', () => { results.error = (results.error || 0) + 1; done(); });
  req.end(JSON.stringify({ bookingId: `b${i}` }));
});
(async () => {
  const until = Date.now() + seconds * 1000;
  await Promise.all(Array.from({ length: concurrency }, async () => { while (Date.now() < until) await one(); }));
  times.sort((a, b) => a - b);
  const p = q => times[Math.floor(times.length * q)]?.toFixed(1);
  console.log({ requestsPerSecond: Math.round(times.length / seconds), p50ms: p(0.5), p99ms: p(0.99), results });
  agent.destroy();
})();
