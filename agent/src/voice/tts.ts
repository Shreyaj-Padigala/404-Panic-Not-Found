// Spoken responses: Cartesia text-to-speech, served to Twilio as short-lived MP3 URLs.
// If Cartesia isn't configured, errors, or is slow, the reply falls back to Twilio's built-in
// <Say> voice so a caller never hears silence.
import { randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { xmlEscape } from './twilio.ts';

type Clip = { audio: Buffer; createdAt: number };
const clips = new Map<string, Clip>();
const TTL_MS = 10 * 60_000;
const SYNTH_TIMEOUT_MS = 3000;

export type TtsStatus = { lastError: string | null; lastLatencyMs: number | null; served: number; fallbacks: number };
export const ttsStatus: TtsStatus = { lastError: null, lastLatencyMs: null, served: 0, fallbacks: 0 };

export const cartesiaConfigured = () => !!config.CARTESIA_API_KEY && !!config.PUBLIC_BASE_URL;

/** Calls Cartesia's bytes endpoint and returns MP3 audio. */
export async function synthesize(text: string, timeoutMs = SYNTH_TIMEOUT_MS): Promise<Buffer> {
  const started = Date.now();
  const res = await fetch(config.CARTESIA_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'X-API-Key': config.CARTESIA_API_KEY ?? '',
      'Cartesia-Version': config.CARTESIA_VERSION,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model_id: config.CARTESIA_MODEL,
      transcript: text,
      voice: { mode: 'id', id: config.CARTESIA_VOICE_ID },
      output_format: { container: 'mp3', sample_rate: 44100, bit_rate: 128000 },
      language: 'en',
    }),
  });
  if (!res.ok) throw new Error(`Cartesia HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const audio = Buffer.from(await res.arrayBuffer());
  ttsStatus.lastLatencyMs = Date.now() - started;
  return audio;
}

function sweep() {
  const now = Date.now();
  for (const [id, c] of clips) if (now - c.createdAt > TTL_MS) clips.delete(id);
}

/** TwiML for speaking `text`: Cartesia <Play> when possible, otherwise <Say>. */
export async function speak(text: string): Promise<string> {
  if (cartesiaConfigured()) {
    try {
      const audio = await synthesize(text);
      sweep();
      const id = randomUUID();
      clips.set(id, { audio, createdAt: Date.now() });
      ttsStatus.served++;
      ttsStatus.lastError = null;
      return `<Play>${xmlEscape(`${config.PUBLIC_BASE_URL!.replace(/\/$/, '')}/tts/${id}.mp3`)}</Play>`;
    } catch (e) {
      ttsStatus.lastError = (e as Error).message;
      ttsStatus.fallbacks++;
      console.warn(`[tts] Cartesia failed, using Twilio voice: ${ttsStatus.lastError}`);
    }
  }
  return `<Say voice="Polly.Joanna">${xmlEscape(text)}</Say>`;
}

export function getClip(id: string): Buffer | null {
  return clips.get(id)?.audio ?? null;
}
