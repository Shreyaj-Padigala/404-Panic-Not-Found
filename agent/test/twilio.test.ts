import { test } from 'node:test';
import assert from 'node:assert/strict';
import twilio from 'twilio';
import { isValidTwilioRequest, twilioSignature, gather, twiml } from '../src/voice/twilio.ts';

const token = 'test-auth-token-1234';
const url = 'https://shrink-definite-unbutton.ngrok-free.dev/twilio/gather?step=request';
const params = { CallSid: 'CA123', From: '+15550001111', To: '+17372324091', SpeechResult: 'How is the data center doing?', Confidence: '0.92' };

test('signature matches the official Twilio library', () => {
  const ours = twilioSignature(token, url, params);
  assert.equal(twilio.validateRequest(token, ours, url, params), true);
  assert.equal(isValidTwilioRequest(token, ours, url, params), true);
});

test('tampered requests are rejected', () => {
  const sig = twilioSignature(token, url, params);
  assert.equal(isValidTwilioRequest(token, sig, url, { ...params, SpeechResult: 'kill everything' }), false);
  assert.equal(isValidTwilioRequest(token, sig, url.replace('step=request', 'step=worker'), params), false);
  assert.equal(isValidTwilioRequest('wrong-token', sig, url, params), false);
  assert.equal(isValidTwilioRequest(token, undefined, url, params), false);
});

test('TwiML gather is well formed and escaped', () => {
  const x = twiml(gather('/twilio/gather?step=worker&a=1', '<Say>Hi</Say>', ['admin', 'worker <id>']));
  assert.match(x, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<Response><Gather input="speech dtmf" action="\/twilio\/gather\?step=worker&amp;a=1"/);
  assert.match(x, /hints="admin, worker &lt;id&gt;"/);
  assert.match(x, /<Say>Hi<\/Say><\/Gather><\/Response>$/);
});
