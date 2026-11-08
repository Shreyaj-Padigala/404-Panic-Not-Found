// HTTP server for Twilio voice webhooks and Cartesia audio (exposed through ngrok).
// Every /twilio/* request must carry a valid X-Twilio-Signature (TWILIO_AUTH_TOKEN).
import http from 'node:http';
import { config } from './config.ts';
import { isValidTwilioRequest, twiml } from './voice/twilio.ts';
import { getClip } from './voice/tts.ts';
import { onCallStatus, onGather, onIncomingCall, onProgress } from './voice/call.ts';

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
