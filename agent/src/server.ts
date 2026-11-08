// HTTP server for Twilio voice webhooks and Cartesia audio (exposed through ngrok).
// Every /twilio/* request must carry a valid X-Twilio-Signature (TWILIO_AUTH_TOKEN).
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { config } from './config.ts';
import { authenticate, handleChat, pollJob } from './chat.ts';
import { isValidTwilioRequest, twiml } from './voice/twilio.ts';
import { getClip } from './voice/tts.ts';
import { onCallStatus, onGather, onIncomingCall, onProgress } from './voice/call.ts';

const WEB_DIST = resolve(process.env.WEB_DIST ?? '../web/dist');
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

/** Serves the built dashboard (web/dist) with SPA fallback. */
async function serveStatic(pathname: string, res: http.ServerResponse): Promise<boolean> {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  let file = join(WEB_DIST, rel || 'index.html');
  if (!file.startsWith(WEB_DIST)) return false; // path traversal
  try {
    if (!(await stat(file)).isFile()) throw new Error('not a file');
  } catch {
    file = join(WEB_DIST, 'index.html'); // client-side routes
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': file.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16_000) throw new Error('body too large');
  }
  return raw ? JSON.parse(raw) : {};
}

async function readForm(req: http.IncomingMessage): Promise<Record<string, string>> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64_000) throw new Error('body too large');
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

export function startServer(port = config.PORT): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const xml = (body: string, status = 200) => {
      res.writeHead(status, { 'content-type': 'text/xml' });
      res.end(body);
    };
    try {
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && url.pathname === '/api/config') {
        return json(200, { stdbUrl: config.STDB_URL, stdbDb: config.STDB_DB, phone: config.TWILIO_PHONE_NUMBER ?? null });
      }
      if (url.pathname.startsWith('/api/chat')) {
        const acct = await authenticate((req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || undefined);
        if (!acct) return json(401, { error: 'Please sign in again — your session could not be verified.' });
        const job = url.pathname.match(/^\/api\/chat\/jobs\/([\w-]+)$/);
        if (req.method === 'GET' && job) {
          const r = pollJob(job[1]);
          return r ? json(200, r) : json(404, { error: 'unknown job' });
        }
        if (req.method === 'POST' && url.pathname === '/api/chat') {
          const body = await readJson(req);
          if (typeof body.message !== 'string' || !body.message.trim()) return json(400, { error: 'message is required' });
          try {
            return json(200, await handleChat(acct, body.message));
          } catch (e) {
            console.error(`[chat] ${(e as Error).message}`);
            return json(500, { error: `The agent hit an error: ${(e as Error).message.slice(0, 200)}` });
          }
        }
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, service: '404-panic-not-found-agent' }));
      }
      const clip = url.pathname.match(/^\/tts\/([0-9a-f-]{36})\.mp3$/);
      if (req.method === 'GET' && clip) {
        const audio = getClip(clip[1]);
        if (!audio) {
          res.writeHead(404);
          return res.end();
        }
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': audio.length, 'cache-control': 'no-store' });
        return res.end(audio);
      }
      if (req.method === 'POST' && url.pathname.startsWith('/twilio/')) {
        const params = await readForm(req);
        if (config.TWILIO_VALIDATE_SIGNATURE) {
          const publicUrl = `${(config.PUBLIC_BASE_URL ?? '').replace(/\/$/, '')}${req.url}`;
          const sig = req.headers['x-twilio-signature'] as string | undefined;
          if (!config.TWILIO_AUTH_TOKEN || !isValidTwilioRequest(config.TWILIO_AUTH_TOKEN, sig, publicUrl, params)) {
            console.warn(`[server] rejected unsigned/invalid Twilio request to ${url.pathname}`);
            res.writeHead(403);
            return res.end('invalid signature');
          }
        }
        const sid = params.CallSid ?? '';
        switch (url.pathname) {
          case '/twilio/voice':
            return xml(await onIncomingCall(sid, params.From ?? ''));
          case '/twilio/gather':
            return xml(await onGather(sid, url.searchParams.get('step') ?? 'req', params.SpeechResult ?? '', params.Digits ?? ''));
          case '/twilio/progress':
            return xml(await onProgress(sid));
          case '/twilio/status':
            await onCallStatus(sid, params.CallStatus ?? '');
            res.writeHead(204);
            return res.end();
        }
      }
      if (req.method === 'GET' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/twilio/') && (await serveStatic(url.pathname, res))) return;
      res.writeHead(404);
      res.end('not found');
    } catch (e) {
      console.error(`[server] ${url.pathname}: ${(e as Error).message}`);
      if (url.pathname.startsWith('/twilio/') && url.pathname !== '/twilio/status') {
        return xml(twiml('<Say voice="Polly.Joanna">Sorry, something went wrong. Please call again.</Say><Hangup/>'));
      }
      res.writeHead(500);
      res.end();
    }
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
