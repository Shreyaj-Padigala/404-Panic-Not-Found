// Reads this container's real resource usage from its own cgroup (v1 or v2) so the
// numbers match what `docker stats` reports. CPU % is relative to the container's CPU limit.
'use strict';

const fs = require('fs');
const os = require('os');

const read = (p) => {
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch {
    return null;
  }
};

const isV2 = fs.existsSync('/sys/fs/cgroup/cgroup.controllers');

function cpuUsageMicros() {
  if (isV2) {
    const stat = read('/sys/fs/cgroup/cpu.stat');
    const m = stat && stat.match(/usage_usec (\d+)/);
    return m ? Number(m[1]) : null;
  }
  const ns = read('/sys/fs/cgroup/cpuacct/cpuacct.usage') ?? read('/sys/fs/cgroup/cpu,cpuacct/cpuacct.usage');
  return ns ? Number(ns) / 1000 : null;
}

function cpuLimitCores() {
  if (isV2) {
    const max = read('/sys/fs/cgroup/cpu.max');
    if (max) {
      const [quota, period] = max.split(/\s+/);
      if (quota !== 'max') return Number(quota) / Number(period);
    }
  } else {
    const quota = Number(read('/sys/fs/cgroup/cpu/cpu.cfs_quota_us') ?? read('/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us'));
    const period = Number(read('/sys/fs/cgroup/cpu/cpu.cfs_period_us') ?? read('/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us'));
    if (quota > 0 && period > 0) return quota / period;
  }
  return os.cpus().length;
}

function memory() {
  let used;
  let limit;
  let inactive = 0;
  if (isV2) {
    used = Number(read('/sys/fs/cgroup/memory.current'));
    const max = read('/sys/fs/cgroup/memory.max');
    limit = max && max !== 'max' ? Number(max) : os.totalmem();
    const m = (read('/sys/fs/cgroup/memory.stat') || '').match(/^inactive_file (\d+)/m);
    if (m) inactive = Number(m[1]);
  } else {
    used = Number(read('/sys/fs/cgroup/memory/memory.usage_in_bytes'));
    limit = Number(read('/sys/fs/cgroup/memory/memory.limit_in_bytes'));
    if (!limit || limit > os.totalmem()) limit = os.totalmem();
    const m = (read('/sys/fs/cgroup/memory/memory.stat') || '').match(/^total_inactive_file (\d+)/m);
    if (m) inactive = Number(m[1]);
  }
  const usedBytes = Math.max(0, used - inactive);
  return { usedBytes, limitBytes: limit, percent: (usedBytes / limit) * 100 };
}

function disk(path) {
  const s = fs.statfsSync(path);
  const total = s.blocks * s.bsize;
  const avail = s.bavail * s.bsize;
  return { totalBytes: total, availableBytes: avail, usedPercent: ((total - avail) / total) * 100, availablePercent: (avail / total) * 100 };
}

function createSampler(diskPath) {
  let prev = { usage: cpuUsageMicros(), at: process.hrtime.bigint() };
  const limitCores = cpuLimitCores();
  return function sample() {
    const usage = cpuUsageMicros();
    const at = process.hrtime.bigint();
    const wallMicros = Number(at - prev.at) / 1000;
    const cpuPercent = usage != null && prev.usage != null && wallMicros > 0
      ? Math.min(100, Math.max(0, ((usage - prev.usage) / (wallMicros * limitCores)) * 100))
      : null;
    prev = { usage, at };
    const mem = memory();
    const d = disk(diskPath);
    return {
      timestamp: new Date().toISOString(),
      cpu_limit_cores: limitCores,
      cpu_percent: cpuPercent == null ? null : Math.round(cpuPercent * 10) / 10,
      memory_percent: Math.round(mem.percent * 10) / 10,
      memory_used_bytes: mem.usedBytes,
      memory_limit_bytes: mem.limitBytes,
      disk_path: diskPath,
      disk_used_percent: Math.round(d.usedPercent * 10) / 10,
      disk_available_percent: Math.round(d.availablePercent * 10) / 10,
    };
  };
}

module.exports = { createSampler };
