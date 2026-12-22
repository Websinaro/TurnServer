'use strict';
// Needs a Redis on REDIS_URL (its "tune:*" keys are used). Run: npm test
const test = require('node:test'), assert = require('node:assert'), crypto = require('crypto');
const createServer = require('../src/server'), createRedis = require('../src/redis');
const callGate = require('../integration/call-gate');

const S = 'j'.repeat(32), T = 't'.repeat(32), K = 'k'.repeat(32);
const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const cfg = {
  redisUrl, jwtSecret: S, ticketSecret: T, internalKey: K, tunesDir: `${__dirname}/../tunes`,
  callsPerSecond: 2, maxWaitMs: 2000, ticketTtlMs: 5000, softLoad: 0.7, hardLoad: 0.95,
  maxLagMs: 200, perUserPerMinute: 5, maxInFlight: 100,
};
const jwt = (sub, exp = 60, secret = S) => {
  const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${enc({ alg: 'HS256' })}.${enc({ sub, exp: Math.floor(Date.now() / 1000) + exp })}`;
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
};
const wipe = async () => {
  const r = createRedis(redisUrl);
  while (!r.ready) await new Promise(ok => setTimeout(ok, 10));
  for (const k of await r.command('KEYS', 'tune:*')) await r.command('DEL', k);
  r.close();
};
const start = async over => {
  const server = createServer({ ...cfg, ...over });
  await new Promise(ok => server.listen(0, ok));
  for (let i = 0; i < 100 && !server.redis.ready && !over?.redisUrl; i++) await new Promise(ok => setTimeout(ok, 10));
  const base = `http://127.0.0.1:${server.address().port}`;
  const admit = async (user, booking = 'b1', token = jwt(user)) => {
    const r = await fetch(`${base}/v1/admission`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ bookingId: booking }) });
    return { code: r.status, ...(await r.json()) };
  };
  return { server, base, admit };
};

test('tunes: manifest, hashes, caching', async t => {
  await wipe();
  const s = await start(); t.after(() => s.server.drain());
  const res = await fetch(`${s.base}/v1/tunes/manifest`), manifest = await res.json();
  assert.deepStrictEqual(Object.keys(manifest.languages.en).sort(), ['busy', 'network_busy', 'no_answer', 'queued', 'ringback', 'unavailable']);
  for (const f of Object.values(manifest.languages.en)) {
    const data = Buffer.from(await (await fetch(s.base + f.url)).arrayBuffer());
    assert.strictEqual(crypto.createHash('sha256').update(data).digest('hex'), f.sha256);
  }
  assert.strictEqual((await fetch(`${s.base}/v1/tunes/manifest`, { headers: { 'If-None-Match': res.headers.get('etag') } })).status, 304);
  assert.strictEqual((await fetch(`${s.base}/v1/tunes/files/..%2Fsecret`)).status, 404);
  assert.strictEqual((await fetch(`${s.base}/metrics`)).status, 404);
});

test('admission: auth, timed slots, queue limit, idempotent', async t => {
  await wipe();
  const s = await start(); t.after(() => s.server.drain());
  assert.strictEqual((await s.admit('a', 'b1', jwt('a', -5))).code, 401);
  assert.strictEqual((await s.admit('a', 'b1', jwt('a', 60, 'x'.repeat(32)))).code, 401);
  const got = [];
  for (const u of ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']) got.push(await s.admit(u));
  assert.strictEqual(got[0].status, 'go');
  assert.strictEqual(got[1].status, 'wait');
  assert.ok(got[2].waitMs > got[1].waitMs, 'later callers wait longer');
  assert.strictEqual(got[5].reason, 'queue_full');
  const again = await s.admit('u4');
  assert.ok(again.waitMs <= got[3].waitMs, 'asking again keeps the same slot');
});

test('admission: per-user limit', async t => {
  await wipe();
  const s = await start(); t.after(() => s.server.drain());
  for (let i = 0; i < 5; i++) await s.admit('spam', `b${i}`);
  assert.strictEqual((await s.admit('spam', 'b9')).reason, 'rate_limited');
});

test('load reports slow and then stop new calls', async t => {
  await wipe();
  const s = await start(); t.after(() => s.server.drain());
  const report = (activeCalls, key = K) => fetch(`${s.base}/internal/load`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify({ node: 'm1', activeCalls, capacity: 100, lagMs: 0 }) });
  assert.strictEqual((await report(99, 'wrong')).status, 401);
  assert.strictEqual((await report(99)).status, 200);
  assert.strictEqual((await s.admit('full')).reason, 'overloaded');
});

test('redis down: calls fail open without a ticket, tunes still served', async t => {
  const s = await start({ redisUrl: 'redis://127.0.0.1:1' }); t.after(() => s.server.drain());
  const r = await s.admit('a');
  assert.deepStrictEqual([r.status, r.degraded, r.ticket], ['go', true, undefined]);
  assert.strictEqual((await fetch(`${s.base}/v1/tunes/manifest`)).status, 200);
});

test('main server check: ticket is bound, single use, and capacity is a hard stop', async t => {
  await wipe();
  const s = await start(); t.after(() => s.server.drain());
  let active = 80;
  const gate = callGate({ tuneUrl: s.base, ticketSecret: T, internalKey: K, capacity: 100, activeCalls: () => active, reportMs: 60000 });
  t.after(() => gate.stop());
  const { ticket } = await s.admit('u1', 'b1');
  assert.strictEqual(gate.check(undefined, 'u1', 'b1').ok, false);
  assert.strictEqual(gate.check(ticket, 'other', 'b1').ok, false);
  assert.strictEqual(gate.check(ticket, 'u1', 'b2').ok, false);
  assert.strictEqual(gate.check(ticket + 'x', 'u1', 'b1').ok, false);
  assert.strictEqual(gate.check(ticket, 'u1', 'b1').ok, true);
  assert.strictEqual(gate.check(ticket, 'u1', 'b1').ok, false, 'replay');
  active = 100;
  assert.strictEqual(gate.check((await s.admit('u2')).ticket, 'u2', 'b1').ok, false);
});
