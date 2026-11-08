import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanName, hashPassword, makeSalt, passwordProblem, roleForEmail, utf8, verifyPassword } from '../src/password.ts';

test('utf8 matches TextEncoder', () => {
  for (const s of ['abc', 'pässwörd', '密码', '🔒emoji', '']) assert.deepEqual(utf8(s), new TextEncoder().encode(s));
});

test('hash + verify', () => {
  const salt = makeSalt(new Uint8Array(16).fill(7), 'a@datacenter.com', 123n);
  const h = hashPassword('correct horse battery', salt);
  assert.match(h, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.equal(verifyPassword('correct horse battery', h), true);
  assert.equal(verifyPassword('correct horse batterY', h), false);
  assert.equal(verifyPassword('x', 'garbage'), false);
});

test('different emails get different salts and hashes', () => {
  const r = new Uint8Array(16);
  assert.notEqual(hashPassword('same-password', makeSalt(r, 'a@datacenter.com', 1n)), hashPassword('same-password', makeSalt(r, 'b@datacenter.com', 1n)));
});

test('email rules', () => {
  assert.equal(roleForEmail('shreyajpadigala@gmail.com'), 'admin');
  assert.equal(roleForEmail('jane.doe@datacenter.com'), 'technician');
  assert.equal(roleForEmail('jane@gmail.com'), null);
  assert.equal(roleForEmail('jane@datacenter.com.evil.io'), null);
  assert.equal(roleForEmail('jane@sub.datacenter.com'), null);
  assert.equal(roleForEmail('someone.else@gmail.com'), null);
});

test('password and name rules', () => {
  assert.match(passwordProblem('short') ?? '', /at least 8/);
  assert.equal(passwordProblem('longenough'), null);
  assert.equal(cleanName('  Jane   Doe '), 'Jane Doe');
  assert.equal(cleanName('J'), null);
  assert.equal(cleanName('<script>'), null);
});
