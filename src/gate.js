'use strict';
// Timed call start. Every new call reserves the next free start slot, spaced 1/rate apart
// and shared by all tune server instances through Redis.
const crypto = require('crypto');
const { signTicket } = require('./tokens');

// KEYS: next free slot, this user+booking's pending slot. Times are Redis server ms.
const RESERVE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local mine = tonumber(redis.call('GET', KEYS[2]))
if mine and mine > now then return {1, mine - now} end
local slot = math.max(now, tonumber(redis.call('GET', KEYS[1]) or '0'))
local wait = slot - now
if wait > tonumber(ARGV[2]) then return {0, wait - tonumber(ARGV[2])} end
local nxt = slot + tonumber(ARGV[1])
redis.call('SET', KEYS[1], nxt, 'PX', math.ceil(nxt - now) + 1000)
if wait > 0 then redis.call('SET', KEYS[2], slot, 'PX', math.ceil(wait)) end
return {1, math.ceil(wait)}`;

/** Share of the base rate to allow at a given load (1 = full speed, 0 = stop). */
const factor = (load, soft, hard) => load <= soft ? 1 : load >= hard ? 0 : (hard - load) / (hard - soft);

module.exports = (cfg, redis) => {
  let cached = { at: 0, load: 0, capacity: 0 };

  /** Highest of fleet call usage and worst event loop delay, from recent reports. */
  async function load() {
    if (Date.now() - cached.at < 1000) return cached.load;
    const flat = await redis.command('HGETALL', 'tune:load');
    let active = 0, capacity = 0, lag = 0;
    for (let i = 0; i < flat.length; i += 2) {
      const r = JSON.parse(flat[i + 1]);
      if (Date.now() - r.at > 15000) { await redis.command('HDEL', 'tune:load', flat[i]); continue; }
      active += r.activeCalls; capacity += r.capacity; lag = Math.max(lag, r.lagMs);
    }
    cached = { at: Date.now(), capacity, load: Math.max(capacity ? active / capacity : 0, lag / cfg.maxLagMs) };
    return cached.load;
  }

  /** Base calls per second: fixed if set, else sized to the main servers now reporting. */
  const rate = () => cfg.callsPerSecond || (cached.capacity ? Math.max(1, cached.capacity / cfg.rampSeconds) : 50);

  // Spread retries out so refused phones do not all come back in the same second.
  const later = ms => Math.ceil(ms * (1 + Math.random() / 2));

  const report = (node, r) => redis.command('HSET', 'tune:load', node, JSON.stringify({ ...r, at: Date.now() }));

  /** {status:'go'|'wait', waitMs, ticket} or {status:'reject', retryAfterMs} */
  async function admit(userId, bookingId) {
    const rlKey = `tune:rl:${userId}`;
    const count = await redis.command('INCR', rlKey);
    if (count === 1) await redis.command('EXPIRE', rlKey, 60);
    if (count > cfg.perUserPerMinute) return { status: 'reject', reason: 'rate_limited', retryAfterMs: 60000 };

    const current = await load();
    const share = factor(current, cfg.softLoad, cfg.hardLoad);
    if (share === 0) return { status: 'reject', reason: 'overloaded', retryAfterMs: later(10000) };

    const interval = 1000 / (rate() * share);
    const [ok, ms] = await redis.command('EVAL', RESERVE, 2, 'tune:next',
      `tune:slot:${userId}:${bookingId}`, interval, cfg.maxWaitMs);
    if (!ok) return { status: 'reject', reason: 'queue_full', retryAfterMs: later(Math.max(1000, ms)) };

    const nbf = Date.now() + ms;
    const ticket = signTicket({ sub: userId, b: bookingId, nbf, exp: nbf + cfg.ticketTtlMs, jti: crypto.randomUUID() }, cfg.ticketSecret);
    return { status: ms > 0 ? 'wait' : 'go', waitMs: ms, ticket };
  }

  return { admit, report, load, rate };
};
module.exports.factor = factor;
