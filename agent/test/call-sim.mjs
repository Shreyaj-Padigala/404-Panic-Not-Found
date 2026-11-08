// Simulates Twilio calling the phone agent: sends signed webhook requests to the running server
// and prints what the caller would hear. Usage (with `npm start` running and TWILIO_AUTH_TOKEN set):
//
//   node test/call-sim.mjs "Worker ID 3" "How's the data center doing?" "Get the right person to fix this ASAP"
//
// Env: SIM_BASE (server, default http://127.0.0.1:8787), PUBLIC_BASE_URL (URL Twilio would sign,
// default SIM_BASE), TWILIO_AUTH_TOKEN.
import { createHmac } from 'node:crypto';
import 'dotenv/config';

const base = process.env.SIM_BASE ?? 'http://127.0.0.1:8787';
const signedBase = (process.env.PUBLIC_BASE_URL ?? base).replace(/\/$/, '');
const token = process.env.TWILIO_AUTH_TOKEN;
if (!token) throw new Error('TWILIO_AUTH_TOKEN is required');
const sid = `CAsim${Date.now()}`;
const utterances = process.argv.slice(2);

const sign = (url, params) => createHmac('sha1', token).update(url + Object.keys(params).sort().map((k) => k + params[k]).join('')).digest('base64');

async function post(path, extra = {}) {
  const params = { CallSid: sid, From: '+15550001234', To: '+17372324091', AccountSid: 'ACsim', ...extra };
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sign(`${signedBase}${path}`, params) },
    body: new URLSearchParams(params),
  });
  return { status: res.status, xml: await res.text() };
}

function heard(xml) {
  const said = [...xml.matchAll(/<Say[^>]*>([^<]*)<\/Say>|<Play>([^<]*)<\/Play>/g)].map((m) => (m[1] !== undefined ? m[1] : `[audio ${m[2]}]`));
  return said.map((s) => s.replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
}
const next = (xml) => {
  if (/<Hangup\/>/.test(xml)) return { kind: 'hangup' };
  const g = xml.match(/<Gather[^>]*action="([^"]+)"/);
  if (g) return { kind: 'gather', path: g[1].replace(/&amp;/g, '&') };
  const r = xml.match(/<Redirect[^>]*>([^<]+)<\/Redirect>/);
  if (r) return { kind: 'redirect', path: r[1] };
  return { kind: 'end' };
};

const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;

// Security check first: an unsigned request must be refused.
const forged = await fetch(`${base}/twilio/voice`, { method: 'POST', body: new URLSearchParams({ CallSid: 'CAforged' }) });
console.log(`${stamp()}  [security] unsigned request -> HTTP ${forged.status}`);

let r = await post('/twilio/voice');
for (;;) {
  for (const line of heard(r.xml)) console.log(`${stamp()}  AGENT: ${line}`);
  const n = next(r.xml);
  if (n.kind === 'hangup' || n.kind === 'end') {
    console.log(`${stamp()}  [call ended by agent]`);
    break;
  }
  if (n.kind === 'redirect') {
    r = await post(n.path);
    continue;
  }
  const say = utterances.shift();
  if (say === undefined) {
    console.log(`${stamp()}  [caller hangs up]`);
    await post('/twilio/status', { CallStatus: 'completed' });
    break;
  }
  console.log(`${stamp()}  CALLER: ${say}`);
  r = await post(n.path, { SpeechResult: say, Confidence: '0.9' });
}
