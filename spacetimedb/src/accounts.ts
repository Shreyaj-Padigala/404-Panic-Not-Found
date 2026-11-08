// Accounts, sessions and technician management.
//
// Web users authenticate with email + password; a successful sign-in maps the caller's
// SpacetimeDB identity to the account (private `session` table). Phone callers identify by
// worker id only (handled by the agent runtime, per project decision).
import { SenderError, t } from 'spacetimedb/server';
import { Timestamp } from 'spacetimedb';
import spacetimedb from './schema';
import { SPECIALTIES } from './rules';
import { formatMinute } from './time';
import { MICROS, nextCounter, notify, nowMicros, refreshDuty, type Ctx } from './helpers';
import {
  LOCKOUT_SECONDS,
  MAX_FAILED_ATTEMPTS,
  cleanName,
  hashPassword,
  makeSalt,
  normalizeEmail,
  passwordProblem,
  roleForEmail,
  verifyPassword,
} from './password';

const SENIORITIES = ['senior', 'junior', 'intern'];
const NEW_TECH_SPECIALTY = 'unassigned';
const GENERIC_LOGIN_ERROR = 'Invalid email or password';

// ------------------------------------------------------------------ helpers (not exported from the module)

function makeHash(ctx: Ctx, email: string, password: string): string {
  const salt = makeSalt(ctx.random.fill(new Uint8Array(16)), email, nowMicros(ctx));
  return hashPassword(password, salt);
}

export function currentAccount(ctx: Ctx) {
  const s = ctx.db.session.identity.find(ctx.sender);
  return s ? ctx.db.account.email.find(s.email) ?? undefined : undefined;
}

function isService(ctx: Ctx): boolean {
  return !!ctx.db.serviceAccount.identity.find(ctx.sender);
}

/** Administrator (signed in) or the backend service. */
export function requireAdminOrService(ctx: Ctx): void {
  if (isService(ctx)) return;
  if (currentAccount(ctx)?.role === 'admin') return;
  throw new SenderError('not authorized: administrator only');
}

function startSession(ctx: Ctx, email: string) {
  const existing = ctx.db.session.identity.find(ctx.sender);
  if (existing) ctx.db.session.identity.delete(ctx.sender);
  ctx.db.session.insert({ identity: ctx.sender, email, createdAt: ctx.timestamp });
}

function setAuthStatus(ctx: Ctx, ok: boolean, message: string) {
  const row = { identity: ctx.sender, ok, message, updatedAt: ctx.timestamp };
  if (ctx.db.authStatus.identity.find(ctx.sender)) ctx.db.authStatus.identity.update(row);
  else ctx.db.authStatus.insert(row);
}

function endSessionsFor(ctx: Ctx, email: string) {
  for (const s of [...ctx.db.session.email.filter(email)]) ctx.db.session.identity.delete(s.identity);
}

function requireName(name: string): string {
  const n = cleanName(name);
  if (!n) throw new SenderError('Name must be 2-60 characters');
  return n;
}

function requirePassword(password: string) {
  const problem = passwordProblem(password);
  if (problem) throw new SenderError(problem);
}

/** Creates an account row (used by sign-up and by the seed in `init`). */
export function createAccount(ctx: Ctx, o: { email: string; name: string; role: string; workerId?: number; password: string }) {
  ctx.db.account.insert({
    email: o.email,
    name: o.name,
    role: o.role,
    workerId: o.workerId,
    passwordHash: makeHash(ctx, o.email, o.password),
    failedAttempts: 0,
    lockedUntil: undefined,
    createdAt: ctx.timestamp,
    lastLoginAt: undefined,
  });
}

// ------------------------------------------------------------------ views (per caller)

const AccountInfo = t.object('AccountInfo', {
  email: t.string(),
  name: t.string(),
  role: t.string(),
  workerId: t.option(t.u32()),
});

/** The signed-in account for this connection's identity (empty when signed out). */
export const myAccount = spacetimedb.view({ name: 'my_account', public: true }, t.option(AccountInfo), (ctx) => {
  const s = ctx.db.session.identity.find(ctx.sender);
  const a = s ? ctx.db.account.email.find(s.email) : undefined;
  return a ? { email: a.email, name: a.name, role: a.role, workerId: a.workerId } : undefined;
});

const AuthStatusInfo = t.object('AuthStatusInfo', { ok: t.bool(), message: t.string(), updatedAt: t.timestamp() });

/** Outcome of this identity's last sign-in attempt (failed attempts are recorded, not thrown). */
export const myAuthStatus = spacetimedb.view({ name: 'my_auth_status', public: true }, t.option(AuthStatusInfo), (ctx) => {
  const s = ctx.db.authStatus.identity.find(ctx.sender);
  return s ? { ok: s.ok, message: s.message, updatedAt: s.updatedAt } : undefined;
});

// ------------------------------------------------------------------ sign up / in / out

/**
 * Registers a technician (@datacenter.com) or the single administrator account, then signs in.
 * New technicians get the next sequential worker id and a pending role until the admin sets it.
 */
export const signUp = spacetimedb.reducer({ name: t.string(), email: t.string(), password: t.string() }, (ctx, a) => {
  const email = normalizeEmail(a.email);
  const name = requireName(a.name);
  const role = roleForEmail(email);
  if (!role) throw new SenderError('Only @datacenter.com technician emails (or the administrator email) can register');
  requirePassword(a.password);
  if (ctx.db.account.email.find(email) || ctx.db.technician.email.find(email)) {
    throw new SenderError('An account with this email already exists');
  }

  let workerId: number | undefined;
  if (role === 'admin') {
    if ([...ctx.db.account.iter()].some((x) => x.role === 'admin')) throw new SenderError('The administrator account already exists');
  } else {
    workerId = Number(nextCounter(ctx, 'worker_id'));
    ctx.db.technician.insert({
      workerId,
      name,
      email,
      jobTitle: 'Technician (role pending)',
      seniority: 'junior',
      specialty: NEW_TECH_SPECIALTY,
      incidentsHandled: 0,
      shiftStartMinute: 9 * 60,
      shiftEndMinute: 17 * 60,
      isOnDuty: false,
      isBusy: false,
      assignedResourceId: undefined,
      assignedIncidentId: undefined,
      active: true,
      createdAt: ctx.timestamp,
    });
    refreshDuty(ctx);
    notify(ctx, { kind: 'account', message: `New technician registered: ${name} (Worker ${workerId}) — role pending administrator review` });
  }
  createAccount(ctx, { email, name, role, workerId, password: a.password });
  startSession(ctx, email);
  setAuthStatus(ctx, true, role === 'admin' ? 'Administrator account created' : `Registered as Worker ${workerId}`);
  console.info(`account registered: ${email} (${role}${workerId ? `, worker ${workerId}` : ''})`);
});

/**
 * Signs in. Wrong credentials do not throw (a thrown error would roll back the failure counter);
 * the outcome is written to `my_auth_status`. 5 failures lock the account for 5 minutes.
 */
export const signIn = spacetimedb.reducer({ email: t.string(), password: t.string() }, (ctx, a) => {
  const email = normalizeEmail(a.email);
  const acct = ctx.db.account.email.find(email);
  if (!acct) {
    verifyPassword(a.password, 'scrypt$16384$8$1$00000000000000000000000000000000$' + '0'.repeat(64)); // equalize timing
    setAuthStatus(ctx, false, GENERIC_LOGIN_ERROR);
    return;
  }
  const now = nowMicros(ctx);
  if (acct.lockedUntil && acct.lockedUntil.microsSinceUnixEpoch > now) {
    const mins = Math.ceil(Number(acct.lockedUntil.microsSinceUnixEpoch - now) / 60e6);
    setAuthStatus(ctx, false, `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
    return;
  }
  if (!verifyPassword(a.password, acct.passwordHash)) {
    const failed = acct.failedAttempts + 1;
    const lock = failed >= MAX_FAILED_ATTEMPTS;
    ctx.db.account.email.update({
      ...acct,
      failedAttempts: lock ? 0 : failed,
      lockedUntil: lock ? new Timestamp(now + BigInt(LOCKOUT_SECONDS) * MICROS) : acct.lockedUntil,
    });
    setAuthStatus(ctx, false, lock ? `Too many failed attempts. Account locked for ${LOCKOUT_SECONDS / 60} minutes.` : GENERIC_LOGIN_ERROR);
    return;
  }
  if (acct.role === 'technician') {
    const tech = acct.workerId != null ? ctx.db.technician.workerId.find(acct.workerId) : undefined;
    if (!tech?.active) {
      setAuthStatus(ctx, false, 'This technician account has been deactivated');
      return;
    }
  }
  ctx.db.account.email.update({ ...acct, failedAttempts: 0, lockedUntil: undefined, lastLoginAt: ctx.timestamp });
  startSession(ctx, email);
  setAuthStatus(ctx, true, `Signed in as ${acct.name}`);
});

export const signOut = spacetimedb.reducer((ctx) => {
  if (ctx.db.session.identity.find(ctx.sender)) ctx.db.session.identity.delete(ctx.sender);
  if (ctx.db.authStatus.identity.find(ctx.sender)) ctx.db.authStatus.identity.delete(ctx.sender);
});

// ------------------------------------------------------------------ self-service

export const changePassword = spacetimedb.reducer({ currentPassword: t.string(), newPassword: t.string() }, (ctx, a) => {
  const acct = currentAccount(ctx);
  if (!acct) throw new SenderError('Sign in first');
  if (!verifyPassword(a.currentPassword, acct.passwordHash)) throw new SenderError('Current password is incorrect');
  requirePassword(a.newPassword);
  ctx.db.account.email.update({ ...acct, passwordHash: makeHash(ctx, acct.email, a.newPassword) });
  // Sign out every other browser that used the old password.
  for (const s of [...ctx.db.session.email.filter(acct.email)]) {
    if (!s.identity.equals(ctx.sender)) ctx.db.session.identity.delete(s.identity);
  }
});

/** Technicians may change their own display name (and nothing else about their profile). */
export const updateMyName = spacetimedb.reducer({ name: t.string() }, (ctx, a) => {
  const acct = currentAccount(ctx);
  if (!acct) throw new SenderError('Sign in first');
  const name = requireName(a.name);
  ctx.db.account.email.update({ ...acct, name });
  if (acct.workerId != null) {
    const tech = ctx.db.technician.workerId.find(acct.workerId);
    if (tech) ctx.db.technician.workerId.update({ ...tech, name });
  }
});

// ------------------------------------------------------------------ administrator

/** Job title, seniority, specialty, schedule, starting incident history and active flag. */
export const adminUpdateTechnician = spacetimedb.reducer(
  {
    workerId: t.u32(),
    jobTitle: t.string(),
    seniority: t.string(),
    specialty: t.string(),
    shiftStartMinute: t.u16(),
    shiftEndMinute: t.u16(),
    incidentsHandled: t.u32(),
    active: t.bool(),
  },
  (ctx, a) => {
    requireAdminOrService(ctx);
    const tech = ctx.db.technician.workerId.find(a.workerId);
    if (!tech) throw new SenderError(`worker ${a.workerId} not found`);
    const jobTitle = a.jobTitle.trim();
    if (jobTitle.length < 2 || jobTitle.length > 80) throw new SenderError('Job title must be 2-80 characters');
    if (!SENIORITIES.includes(a.seniority)) throw new SenderError(`Seniority must be one of ${SENIORITIES.join(', ')}`);
    if (![...SPECIALTIES, NEW_TECH_SPECIALTY].includes(a.specialty)) throw new SenderError(`Specialty must be one of ${SPECIALTIES.join(', ')}`);
    if (a.shiftStartMinute >= 1440 || a.shiftEndMinute >= 1440) throw new SenderError('Shift minutes must be 0-1439');
    if (tech.isBusy && (a.specialty !== tech.specialty || !a.active)) {
      throw new SenderError(`Worker ${a.workerId} is handling an active incident; resolve or hand it off first`);
    }
    ctx.db.technician.workerId.update({
      ...tech,
      jobTitle,
      seniority: a.seniority,
      specialty: a.specialty,
      shiftStartMinute: a.shiftStartMinute,
      shiftEndMinute: a.shiftEndMinute,
      incidentsHandled: a.incidentsHandled,
      active: a.active,
    });
    if (!a.active) endSessionsFor(ctx, tech.email);
    refreshDuty(ctx);
    notify(ctx, {
      workerId: a.workerId,
      kind: 'profile',
      message: `Profile updated by administrator: ${jobTitle}, ${a.specialty}, ${formatMinute(a.shiftStartMinute)}-${formatMinute(a.shiftEndMinute)} Central${a.active ? '' : ' (deactivated)'}`,
    });
  },
);

export const adminResetPassword = spacetimedb.reducer({ workerId: t.u32(), newPassword: t.string() }, (ctx, a) => {
  requireAdminOrService(ctx);
  requirePassword(a.newPassword);
  const tech = ctx.db.technician.workerId.find(a.workerId);
  const acct = tech ? ctx.db.account.email.find(tech.email) : undefined;
  if (!acct) throw new SenderError(`worker ${a.workerId} has no account`);
  ctx.db.account.email.update({ ...acct, passwordHash: makeHash(ctx, acct.email, a.newPassword), failedAttempts: 0, lockedUntil: undefined });
  endSessionsFor(ctx, acct.email);
});

/** Database owner only: removes the administrator account so it can be registered again. */
export const resetAdminAccount = spacetimedb.reducer((ctx) => {
  if (!isService(ctx)) throw new SenderError('not authorized: database owner only');
  for (const a of [...ctx.db.account.iter()]) {
    if (a.role === 'admin') {
      endSessionsFor(ctx, a.email);
      ctx.db.account.email.delete(a.email);
    }
  }
});
