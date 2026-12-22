'use strict';
// What this machine or container really has (cgroup limits first, then the host).
// Keep src/resources.js and integration/resources.js identical.
const fs = require('fs'), os = require('os');

const read = f => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
const first = (...files) => { for (const f of files) { const v = read(f); if (v) return v; } return ''; };

function cpus() {
  const host = os.availableParallelism();
  let [quota, period] = read('/sys/fs/cgroup/cpu.max').split(' ');
  if (!quota) { quota = read('/sys/fs/cgroup/cpu/cpu.cfs_quota_us'); period = read('/sys/fs/cgroup/cpu/cpu.cfs_period_us'); }
  const limit = Number(quota) / Number(period);
  return limit > 0 ? Math.min(host, limit) : host;
}

function memoryLimit() {
  const v = Number(first('/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes'));
  return v > 0 && v < os.totalmem() ? v : os.totalmem();
}

/** Share of memory in use (0..1), not counting file cache the kernel can drop. */
function memoryUse() {
  const limit = memoryLimit();
  const used = Number(first('/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes'));
  if (limit < os.totalmem() && used > 0) {
    const stat = first('/sys/fs/cgroup/memory.stat', '/sys/fs/cgroup/memory/memory.stat');
    const cache = Number((/^(?:total_)?inactive_file (\d+)/m.exec(stat) || [])[1]) || 0;
    return Math.max(0, used - cache) / limit;
  }
  return 1 - os.freemem() / os.totalmem();
}

module.exports = { cpus, memoryLimit, memoryUse };
