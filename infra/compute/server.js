// Compute Resource job runner.
//
// Runs a set of CPU jobs (each its own process, see job.js), exposes a small HTTP API to
// list/start/stop jobs (used for load balancing / migration), reports real cgroup
// metrics, and optionally publishes them to CloudWatch (PUBLISH_CLOUDWATCH=true).
'use strict';

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createSampler } = require('./metrics');

const COMPUTE_ID = process.env.COMPUTE_ID || 'compute-unknown';
const PORT = Number(process.env.PORT || 8080);
const SAMPLE_INTERVAL_MS = Number(process.env.SAMPLE_INTERVAL_MS || 5000);
const DISK_PATH = process.env.DISK_PATH || '/';
const MAX_JOBS = 40;
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

const log = (level, msg, extra = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, source: 'job-runner', compute: COMPUTE_ID, msg, ...extra }));

// ---------------------------------------------------------------- jobs
/** @type {Map<string, {id:string,name:string,cpu_share:number,baseline:boolean,pid:number,started_at:string,child:import('child_process').ChildProcess}>} */
const jobs = new Map();

function publicJob(j) {
  const { child, ...rest } = j;
  return rest;
}

function startJob({ id, name, cpu_share, baseline = false }) {
  if (!id) id = jobs.has(name) ? `${name}-${crypto.randomBytes(3).toString('hex')}` : name;
  const share = Number(cpu_share);
  if (!SLUG.test(String(name))) throw new HttpError(400, 'name must be lowercase letters, digits and dashes (max 40)');
  if (!SLUG.test(String(id))) throw new HttpError(400, 'id must be lowercase letters, digits and dashes (max 40)');
  if (!Number.isInteger(share) || share < 1 || share > 100) throw new HttpError(400, 'cpu_share must be an integer 1-100');
  if (jobs.has(id)) throw new HttpError(409, `job ${id} already running`);
  if (jobs.size >= MAX_JOBS) throw new HttpError(429, 'too many jobs');

  const child = spawn(process.execPath, [path.join(__dirname, 'job.js'), `--id=${id}`, `--name=${name}`, `--share=${share}`], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const job = { id, name, cpu_share: share, baseline: Boolean(baseline), pid: child.pid, started_at: new Date().toISOString(), child };
  jobs.set(id, job);
  child.on('exit', (code, signal) => {
    if (jobs.get(id) === job) jobs.delete(id);
    log(code === 0 || signal === 'SIGTERM' ? 'info' : 'warn', 'job exited', { job_id: id, code, signal });
  });
  log('info', 'job scheduled', publicJob(job));
  return job;
}

function stopJob(id) {
  const job = jobs.get(id);
  if (!job) throw new HttpError(404, `job ${id} not found`);
  jobs.delete(id);
  job.child.kill('SIGTERM');
  log('info', 'job stop requested', { job_id: id });
  return job;
}

function jobsSummary() {
  const list = [...jobs.values()].map(publicJob);
  return { compute_id: COMPUTE_ID, total_cpu_share: list.reduce((s, j) => s + j.cpu_share, 0), jobs: list };
}

// ---------------------------------------------------------------- metrics
const sample = createSampler(DISK_PATH);
let latest = null;
let publish = null;

if (process.env.PUBLISH_CLOUDWATCH === 'true') {
  const { CloudWatchClient, PutMetricDataCommand } = require('@aws-sdk/client-cloudwatch');
  const cw = new CloudWatchClient({});
  const namespace = process.env.CLOUDWATCH_NAMESPACE || 'PanicNotFound/Compute';
  let failures = 0;
  publish = async (m) => {
    const dims = [{ Name: 'ComputeResource', Value: COMPUTE_ID }];
    const ts = new Date(m.timestamp);
    const data = [
      ['CPUUtilization', m.cpu_percent, 'Percent'],
      ['MemoryUtilization', m.memory_percent, 'Percent'],
      ['DiskAvailablePercent', m.disk_available_percent, 'Percent'],
      ['RunningJobs', jobs.size, 'Count'],
    ]
      .filter(([, v]) => v != null)
      .map(([MetricName, Value, Unit]) => ({ MetricName, Value, Unit, Dimensions: dims, Timestamp: ts, StorageResolution: 1 }));
    try {
      await cw.send(new PutMetricDataCommand({ Namespace: namespace, MetricData: data }));
      if (failures) log('info', 'cloudwatch publishing recovered', { after_failures: failures });
      failures = 0;
    } catch (err) {
      if (failures++ % 12 === 0) log('error', 'cloudwatch publish failed', { error: err.name, detail: err.message });
    }
  };
  log('info', 'cloudwatch publishing enabled', { namespace });
}

setInterval(() => {
  latest = sample();
  if (publish) publish(latest);
}, SAMPLE_INTERVAL_MS);

// ---------------------------------------------------------------- http
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10_000) reject(new HttpError(413, 'body too large'));
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new HttpError(400, 'invalid JSON'));
      }
    });
  });

const server = http.createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  try {
    const url = new URL(req.url, 'http://localhost');
    const stopMatch = url.pathname.match(/^\/jobs\/([^/]+)(\/stop)?$/);
    if (req.method === 'GET' && url.pathname === '/health') return send(200, { status: 'ok', compute_id: COMPUTE_ID, uptime_s: Math.round(process.uptime()) });
    if (req.method === 'GET' && url.pathname === '/metrics') return send(200, { compute_id: COMPUTE_ID, ...(latest || sample()) });
    if (req.method === 'GET' && url.pathname === '/jobs') return send(200, jobsSummary());
    if (req.method === 'POST' && url.pathname === '/jobs') return send(201, publicJob(startJob(await readBody(req))));
    if (stopMatch && ((req.method === 'POST' && stopMatch[2]) || (req.method === 'DELETE' && !stopMatch[2]))) {
      return send(200, { stopped: publicJob(stopJob(decodeURIComponent(stopMatch[1]))) });
    }
    send(404, { error: 'not found' });
  } catch (err) {
    send(err.status || 500, { error: err.message });
  }
});

// ---------------------------------------------------------------- startup
for (const spec of (process.env.BASELINE_JOBS || '').split(',').filter(Boolean)) {
  const [name, share] = spec.split(':');
  startJob({ id: name, name, cpu_share: Number(share), baseline: true });
}

server.listen(PORT, () => log('info', 'job runner listening', { port: PORT }));

const shutdown = () => {
  for (const j of jobs.values()) j.child.kill('SIGTERM');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
