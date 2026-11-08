// Twilio webhook security and TwiML helpers (no Twilio SDK needed at runtime).
import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Twilio signs each webhook: base64(HMAC-SHA1(authToken, fullUrl + concatenation of the POST
 * parameters sorted by name, each as name+value)). Compared in constant time.
 */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

export function isValidTwilioRequest(authToken: string, signature: string | undefined, url: string, params: Record<string, string>): boolean {
  if (!signature) return false;
  const expected = Buffer.from(twilioSignature(authToken, url, params));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export const xmlEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export const twiml = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${inner}</Response>`;

/** <Gather> for speech or keypad input; Twilio posts SpeechResult / Digits to `action`. */
export function gather(action: string, prompt: string, hints: string[] = [], opts: { numDigits?: number; timeout?: number } = {}) {
  const attrs = [
    'input="speech dtmf"',
    `action="${xmlEscape(action)}"`,
    'method="POST"',
    'speechTimeout="auto"',
    `timeout="${opts.timeout ?? 6}"`,
    'language="en-US"',
    'actionOnEmptyResult="true"',
    opts.numDigits ? `numDigits="${opts.numDigits}"` : '',
    hints.length ? `hints="${xmlEscape(hints.join(', '))}"` : '',
  ].filter(Boolean);
  return `<Gather ${attrs.join(' ')}>${prompt}</Gather>`;
}
