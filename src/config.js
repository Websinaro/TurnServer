'use strict';
const resources = require('./resources');
const num = (name, def, min = 0) => {
  const v = process.env[name] === undefined ? def : Number(process.env[name]);
  if (!Number.isFinite(v) || v < min) throw new Error(`${name} must be a number >= ${min}`);
  return v;
};
// A number fixes the value; unset or "auto" lets the server work it out.
const auto = (name, def, min) => ['', 'auto', undefined].includes(process.env[name]) ? def : num(name, def, min);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.floor(v)));
const secret = name => {
  const v = process.env[name] || '';
  if (v.length < 32) throw new Error(`${name} must be set, at least 32 characters`);
  return v;
};

const MB = 1024 * 1024;

module.exports = () => {
  // One worker per CPU, as long as each can have 128 MB.
  const workers = auto('WEB_CONCURRENCY', clamp(Math.min(resources.cpus(), resources.memoryLimit() / (128 * MB)), 1, 64), 1);
  // A quarter of memory for open requests, about 32 KB each.
  const inFlight = clamp(resources.memoryLimit() / 4 / workers / (32 * 1024), 200, 20000);
  return {
  workers,
  port: num('PORT', 8080),
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  jwtSecret: secret('JWT_SECRET'),          // same secret the main server signs access tokens with (HS256)
  ticketSecret: secret('TICKET_SECRET'),    // shared with the main server only
  internalKey: secret('INTERNAL_KEY'),      // main server -> tune server
  tunesDir: process.env.TUNES_DIR || require('path').join(__dirname, '..', 'tunes'),
  callsPerSecond: auto('CALLS_PER_SECOND', 0, 0.1),  // new calls the whole system may start; 0 = auto
  rampSeconds: num('RAMP_SECONDS', 10, 1),          // auto: time to fill the reported capacity from empty
  maxWaitMs: num('MAX_WAIT_SECONDS', 60, 1) * 1000,
  ticketTtlMs: num('TICKET_TTL_SECONDS', 30, 5) * 1000, // time to use a slot once it opens
  softLoad: num('SOFT_LOAD', 0.7),
  hardLoad: num('HARD_LOAD', 0.95),
  maxLagMs: num('MAX_LAG_MS', 200, 1),      // main-server event loop delay that counts as 100 % load
  perUserPerMinute: num('PER_USER_PER_MINUTE', 20, 1),
  maxInFlight: auto('MAX_IN_FLIGHT', inFlight, 1), // per worker
  };
};
