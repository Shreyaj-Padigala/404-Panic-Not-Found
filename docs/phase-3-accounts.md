# Phase 3 — Authentication & Technician Management

**Goal:** password sign-in for technicians and the administrator, SpacetimeDB identity mapping,
and administrator-controlled technician profiles. Everything lives in the SpacetimeDB module
(`spacetimedb/src/accounts.ts`, `spacetimedb/src/password.ts`).

---

## How it works

| Topic | Behaviour |
|---|---|
| Who can register | `@datacenter.com` emails → technician. `shreyajpadigala@gmail.com` → the single administrator. Everything else (including look-alikes such as `@datacenter.com.evil.io`) is rejected. Emails are not verified (per the project document). |
| Passwords | 8–128 characters. Stored only as a salted **scrypt** hash (`N=16384, r=8, p=1`, 16-byte salt, 32-byte key) in the **private** `account` table. Verification uses a constant-time comparison. |
| Identity mapping | Every browser has a SpacetimeDB identity. Signing in links that identity to the account in the private `session` table; the per-caller view **`my_account`** returns `{email, name, role, workerId}` (empty when signed out). One account can be signed in from several browsers. |
| Failed sign-ins | Same message for wrong password and unknown email. **5 failures lock the account for 5 minutes.** The outcome of each attempt is in the per-caller view **`my_auth_status`** (failures are recorded, not thrown, so the counter isn't rolled back). |
| Worker IDs | Sequential: seeded technicians are 1–8, the next sign-up is 9, then 10, … |
| New technicians | Signed in right away with a pending role: job title "Technician (role pending)", specialty `unassigned` (so they can't be assigned incidents yet), shift 09:00–17:00. Everyone gets a notification so the administrator can set the role. |
| Administrator powers | `admin_update_technician` (job title, seniority, specialty, shift, starting incident count, active), `admin_reset_password`, `set_technician_shift`. A technician who is handling an incident can't have their specialty changed or be deactivated until it's resolved or handed off. Deactivating signs them out everywhere. |
| Technician powers | Change their own display name (`update_my_name`) and password (`change_password`, which signs out their other browsers). They cannot change anyone else's data, their own role/specialty/shift, or call service reducers. |
| Phone | Callers identify with their **worker ID only** (or `admin`) — handled by the agent runtime in Phase 6. |
| Recovery | The database owner (your CLI login) can run `reset_admin_account` if the admin password is lost; the admin can then register again. |

### Demo credentials (seeded technicians)

All 8 seeded technicians use the password **`Datacenter!2026`** (change any of them from the
admin page later, or with `admin_reset_password`).

| Worker | Email |
|---|---|
| 1 | priya.shah@datacenter.com |
| 2 | alex.morgan@datacenter.com |
| 3 | marcus.reed@datacenter.com |
| 4 | sofia.alvarez@datacenter.com |
| 5 | daniel.kim@datacenter.com |
| 6 | aisha.patel@datacenter.com |
| 7 | ethan.brooks@datacenter.com |
| 8 | maya.chen@datacenter.com |

### Reducers added

| Reducer | Caller |
|---|---|
| `sign_up(name, email, password)` | anyone (domain rules apply) |
| `sign_in(email, password)` / `sign_out()` | anyone |
| `change_password(current, new)` / `update_my_name(name)` | signed-in user |
| `admin_update_technician(workerId, jobTitle, seniority, specialty, shiftStartMinute, shiftEndMinute, incidentsHandled, active)` | administrator or service |
| `admin_reset_password(workerId, newPassword)` | administrator or service |
| `set_technician_shift(workerId, start, end)` | administrator or service |
| `reset_admin_account()` | database owner / service |

Views: `my_account`, `my_auth_status`.

---

## Deploy to Maincloud (Windows, PowerShell)

This phase changes the `account` table and must seed the technicians' passwords, so the database
is **re-created** (`--delete-data`). Your database is currently just the clean seed, so nothing is
lost.

1. Merge this phase's pull request, then in VS Code:
   ```bash
   git checkout main
   ```
   ```bash
   git pull origin main
   ```
2. From the `spacetimedb` folder, install the new dependency and publish:
   ```bash
   cd spacetimedb
   ```
   ```bash
   npm install
   ```
   ```bash
   spacetime publish -p . --delete-data --yes panic-not-found-hackutd
   ```
3. Check the seeded accounts (only emails and roles — hashes are never shown here):
   ```bash
   spacetime sql panic-not-found-hackutd "SELECT email, role, worker_id FROM account"
   ```
4. Try a sign-in from the CLI, then see the result through the per-caller views:
   ```bash
   spacetime call panic-not-found-hackutd sign_in alex.morgan@datacenter.com "Datacenter!2026"
   ```
   ```bash
   spacetime sql panic-not-found-hackutd "SELECT * FROM my_account"
   ```
   It shows Alex Morgan, worker 2. Sign the CLI back out:
   ```bash
   spacetime call panic-not-found-hackutd sign_out
   ```

### Create your administrator account now (recommended)

Claiming it now means nobody else can register the admin email before the sign-up page exists.
This prompts for the password without showing it or saving it in PowerShell history. **Don't use
a double quote (`"`) in the password** — the CLI can't pass it through.

```bash
$p = Read-Host "Admin password" -AsSecureString; $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($p)); spacetime call panic-not-found-hackutd sign_up "Shreyaj Padigala" shreyajpadigala@gmail.com $plain; Remove-Variable plain, p
```

Then sign the CLI out (`spacetime call panic-not-found-hackutd sign_out`). You'll sign in with
this email and password on the website in Phase 7. If you ever lose it:
`spacetime call panic-not-found-hackutd reset_admin_account`, then register again.

### Optional: run the account tests against Maincloud (~20 s)

From `spacetimedb/` (it registers a test technician and a test admin, so re-publish with
`--delete-data` afterwards — and then create your admin account again):

```bash
$env:STDB_URL="https://maincloud.spacetimedb.com"; $env:STDB_DB="panic-not-found-hackutd"; $env:SPACETIME_CONFIG="$env:LOCALAPPDATA\SpacetimeDB\config\cli.toml"; npm run test:auth
```

---

## What was verified before handoff

Against a local SpacetimeDB 2.14.1 server:

- `npm test` — 13 unit tests, including scrypt hash/verify, salts, UTF-8 encoding, and email
  rules (look-alike and sub-domains rejected).
- `npm run test:auth` — **16 end-to-end checks passed**: private tables unreadable by clients;
  seeded sign-in and `my_account`; identical messages for wrong password / unknown email;
  lockout after 5 failures (even the right password refused); sign-up domain, password, name and
  duplicate rules; worker 9 assigned sequentially with a pending role; technicians blocked from
  admin and service reducers; single administrator; admin profile edits put the technician on
  duty; own-name change only; password change signs out other browsers; admin reset ends
  sessions; deactivation signs out and blocks sign-in; owner admin recovery; no password text in
  any public table.
- `npm run test:e2e` — the 25 Phase 2 checks still pass after the refactor.
- Timing inside SpacetimeDB: seeding 8 hashed accounts ≈ 0.6 s; a sign-in ≈ 0.1 s.
