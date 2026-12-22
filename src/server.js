'use strict';
const http = require('http'), crypto = require('crypto'), cluster = require('cluster');
const { monitorEventLoopDelay } = require('perf_hooks');
const resources = require('./resources');
const loadConfig = require('./config'), createRedis = require('./redis'), createGate = require('./gate');
const loadTunes = require('./tunes'), { verifyJwt } = require('./tokens');

function createServer(cfg) {
  const redis = createRedis(cfg.redisUrl), gate = createGate(cfg, redis), tunes = loadTunes(cfg.tunesDir);
  const stats = { requests: 0, go: 0, wait: 0, reject: 0, degraded: 0, shed: 0, errors: 0 };
  let inFlight = 0, draining = false, limit = cfg.maxInFlight;

  // If this process itself falls behind, accept less; win it back slowly.
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  const adjust = setInterval(() => {
    const behind = (lag.percentile(99) || 0) / 1e6 - 20 > cfg.maxLagMs || resources.memoryUse() > 0.9;
    lag.reset();
    limit = behind ? Math.max(Math.min(50, cfg.maxInFlight), Math.floor(limit / 2))
      : Math.min(cfg.maxInFlight, limit + Math.ceil(cfg.maxInFlight / 20));
  }, 1000);
  adjust.unref();

  const send = (res, code, body, headers = {}) => {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(body === undefined ? '' : JSON.stringify(body));
    res.writeHead(code, {
      'Content-Type': 'application/json', 'Content-Length': data.length, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', ...headers,
    });
    res.end(data);
  };

  const readJson = req => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', d => {
      if ((size += d.length) > 4096) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(d);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks)) || {}); } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });

  const bearer = req => (req.headers.authorization || '').replace(/^Bearer /, '');
  const isInternal = req => {
    const a = Buffer.from(bearer(req)), b = Buffer.from(cfg.internalKey);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const id = v => typeof v === 'string' && /^[\w.-]{1,64}$/.test(v) ? v : null;

  async function route(req, res) {
    const url = req.url.split('?')[0];
    if (req.method === 'GET') {
      if (url === '/healthz') return send(res, 200, { ok: true });
      // Redis being down does not make us unready: tunes still work and calls fail open.
      if (url === '/readyz') return send(res, draining ? 503 : 200, { ready: !draining, redis: redis.ready });
      if (url === '/v1/tunes/manifest') {
        const headers = { ETag: tunes.etag, 'Cache-Control': 'public, max-age=300' };
        return req.headers['if-none-match'] === tunes.etag ? send(res, 304, undefined, headers) : send(res, 200, tunes.manifest, headers);
      }
      const file = url.startsWith('/v1/tunes/files/') && tunes.files.get(url.slice(16));
      if (file) return send(res, 200, file.data, { 'Content-Type': file.type, 'Cache-Control': 'public, max-age=31536000, immutable' });
      if (url === '/metrics' && isInternal(req)) {
        const lines = Object.entries(stats).map(([k, v]) => `tune_${k}_total ${v}`);
        lines.push(`tune_in_flight ${inFlight}`, `tune_redis_up ${redis.ready ? 1 : 0}`,
          `tune_in_flight_limit ${limit}`, `tune_calls_per_second ${gate.rate()}`, `tune_worker_pid ${process.pid}`);
        return send(res, 200, Buffer.from(lines.join('\n') + '\n'), { 'Content-Type': 'text/plain; version=0.0.4' });
      }
    }
    if (req.method === 'POST' && url === '/v1/admission') {
      const claims = verifyJwt(bearer(req), cfg.jwtSecret);
      if (!claims) return send(res, 401, { message: 'Unauthorized' });
      const bookingId = id((await readJson(req)).bookingId);
      if (!bookingId) return send(res, 422, { message: 'bookingId required' });
      let result;
      try {
        result = await gate.admit(claims.sub, bookingId);
      } catch (e) {
        // Fail open with no ticket: the main server still enforces its own limit.
        stats.degraded++;
        return send(res, 200, { status: 'go', waitMs: 0, degraded: true });
      }
      stats[result.status]++;
      return send(res, 200, result);
    }
    if (req.method === 'POST' && url === '/internal/load') {
      if (!isInternal(req)) return send(res, 401, { message: 'Unauthorized' });
      const b = await readJson(req);
      const ok = id(b.node) && [b.activeCalls, b.capacity, b.lagMs].every(n => Number.isFinite(n) && n >= 0);
      if (!ok) return send(res, 422, { message: 'node, activeCalls, capacity, lagMs required' });
      await gate.report(b.node, { activeCalls: b.activeCalls, capacity: b.capacity, lagMs: b.lagMs });
      return send(res, 200, {});
    }
    send(res, 404, { message: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    stats.requests++;
    // Health checks and load reports are never shed: they are how trouble gets noticed.
    if (inFlight >= limit && !/^\/(healthz|readyz|internal\/load)/.test(req.url)) { stats.shed++; return send(res, 503, { message: 'Busy' }, { 'Retry-After': '5' }); }
    inFlight++;
    res.once('close', () => { inFlight--; });
    route(req, res).catch(e => {
      if (!e.status) { stats.errors++; console.error(JSON.stringify({ level: 'error', msg: e.message })); }
      if (!res.headersSent) send(res, e.status || 500, { message: e.status ? e.message : 'Server error' });
    });
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 8000;
  server.keepAliveTimeout = 65000; // longer than the load balancer's idle timeout

  server.drain = () => new Promise(resolve => {
    draining = true;
    clearInterval(adjust);
    lag.disable();
    server.close(() => { redis.close(); resolve(); });
    server.closeIdleConnections();
  });
  server.redis = redis;
  return server;
}

module.exports = createServer;

function serve(cfg) {
  const server = createServer(cfg);
  server.listen(cfg.port, () => console.log(JSON.stringify({ level: 'info', msg: 'listening', port: cfg.port, pid: process.pid })));
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      setTimeout(() => process.exit(1), 10000).unref();
      server.drain().then(() => process.exit(0));
    });
  }
}

// Starts the workers, replaces any that die, and passes shutdown on to them.
function supervise(cfg) {
  let stopping = false;
  console.log(JSON.stringify({ level: 'info', msg: 'starting', workers: cfg.workers, maxInFlight: cfg.maxInFlight, callsPerSecond: cfg.callsPerSecond || 'auto' }));
  for (let i = 0; i < cfg.workers; i++) cluster.fork();
  cluster.on('exit', () => {
    if (!stopping) setTimeout(() => { if (!stopping) cluster.fork(); }, 1000);
    else if (!Object.keys(cluster.workers).length) process.exit(0);
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      stopping = true;
      for (const w of Object.values(cluster.workers)) w.process.kill('SIGTERM');
      setTimeout(() => process.exit(1), 12000).unref();
    });
  }
}

if (require.main === module) {
  const cfg = loadConfig();
  (cluster.isPrimary && cfg.workers > 1 ? supervise : serve)(cfg);
}
