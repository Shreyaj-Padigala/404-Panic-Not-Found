// Password hashing and account validation (pure functions; unit tested with plain Node).
//
// scrypt (memory-hard) via the audited @noble/hashes library. The stored string records its own
// parameters so they can be raised later without breaking existing accounts:
//   scrypt$<N>$<r>$<p>$<saltHex>$<hashHex>
import { scrypt } from '@noble/hashes/scrypt';
import { sha256 } from '@noble/hashes/sha256';

const N = 16_384;
const R = 8;
const P = 1;
const DK_LEN = 32;

export const ADMIN_EMAIL = 'shreyajpadigala@gmail.com';
export const TECHNICIAN_DOMAIN = 'datacenter.com';
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_SECONDS = 300;

/** UTF-8 encoding without relying on TextEncoder (may be absent in the module runtime). */
export function utf8(str: string): Uint8Array {
  const out: number[] = [];
  for (const ch of str) {
    let c = ch.codePointAt(0)!;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Uint8Array.from(out);
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

/** Derives a 16-byte salt from random bytes mixed with the email and time (uniqueness is what matters). */
export function makeSalt(randomBytes: Uint8Array, email: string, micros: bigint): Uint8Array {
  return sha256(new Uint8Array([...randomBytes, ...utf8(`${email}|${micros}`)])).slice(0, 16);
}

export function hashPassword(password: string, salt: Uint8Array): string {
  const hash = scrypt(utf8(password), salt, { N, r: R, p: P, dkLen: DK_LEN });
  return `scrypt$${N}$${R}$${P}$${toHex(salt)}$${toHex(hash)}`;
}

/** Constant-time comparison of the derived key. */
export function verifyPassword(password: string, encoded: string): boolean {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltHex, hashHex] = parts;
  const expected = fromHex(hashHex);
  const actual = scrypt(utf8(password), fromHex(saltHex), { N: Number(n), r: Number(r), p: Number(p), dkLen: expected.length });
  let diff = actual.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Which role an email may register as, or null if the address is not allowed. */
export function roleForEmail(email: string): 'admin' | 'technician' | null {
  if (email === ADMIN_EMAIL) return 'admin';
  const m = email.match(/^[a-z0-9._%+-]+@([a-z0-9.-]+)$/);
  return m && m[1] === TECHNICIAN_DOMAIN ? 'technician' : null;
}

/** Returns an error message, or null when the password is acceptable. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN) return `Password must be at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `Password must be at most ${PASSWORD_MAX} characters`;
  return null;
}

/** Returns a cleaned display name, or throws-friendly null if invalid. */
export function cleanName(name: string): string | null {
  const n = name.trim().replace(/\s+/g, ' ');
  if (n.length < 2 || n.length > 60 || /[\u0000-\u001f<>]/.test(n)) return null;
  return n;
}
