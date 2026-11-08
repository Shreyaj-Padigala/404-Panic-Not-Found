# Phase 2 — SpacetimeDB Backend

**Goal:** the primary backend for the data center: shared state, technicians, schedules,
incidents, assignment rules, recovery records, verification, handoffs and agent events — running
as a SpacetimeDB 2.14.1 TypeScript module on Maincloud.

Code: [`spacetimedb/`](../spacetimedb) · Pure rules: `src/rules.ts` · Central time: `src/time.ts` ·
Schema: `src/schema.ts` · Reducers: `src/index.ts`

---

## What lives in SpacetimeDB

| Responsibility | How |
|---|---|
| Threshold detection | `record_compute_metrics` tracks how long each condition holds; **CPU > 90 % for 30 s** opens a `cpu_overload` incident (memory > 85 %, disk < 15 % available and failed health checks likewise). Duplicate open incidents are never created. |
| Resource colors | `healthy` (green) / `warning` (orange) / `critical` (red, any P1) / `offline` (gray, no sample for 30 s) |
| Incident IDs | Sequential `INC-0001`, `INC-0002`, … |
| Priorities | P1 compute failure / critical physical risk · P2 compute warnings · P3 facility warnings · P4 maintenance. A facility reading at its **critical** level escalates the incident to **P1**. |
| Assignment rules | `assign_incident` rejects: wrong specialty, off duty, busy / already holding an incident, already assigned to a resource, or a compute resource that already has a technician. Reducers run as serialized transactions, so two assignments can't race. |
| Queueing | `queue_incident` keeps unassignable incidents visible with the reason. |
| Recovery records | `record_recovery_action` stores the action, result and `ai_executed`, attributed to the assigned technician (`on_behalf_of_worker_id`). |
| Verification | `verify_and_resolve` **refuses** unless the recovered condition (e.g. CPU < 50 %) has held for **60 s** on **fresh** samples (≤ 20 s old) and the resource is healthy. On success: incident resolved with before/after metrics, technician Not Busy, assignment cleared, `incidents_handled + 1`, history closed as `resolved`. |
| Escalation | `escalate_incident` (e.g. no load-balancing split keeps both ≤ 90 %) — incident stays open. |
| Shift handoffs | `record_handoff` validates the incoming technician and transfers ownership atomically. |
| Duty clock | Every 15 s a scheduled reducer recomputes **On Duty** from each shift in **US Central time** (DST-aware), marks stale resources offline and prunes samples older than 1 h. |
| Agent activity | `log_agent_event` (ordered by `seq`), notifications, email log, phone call sessions. |
| Simulated facility data | `facility_system.simulated = true`; facility incidents are flagged `simulated` and their warning text starts with `[SIMULATED]`. |

### Who can call what
- **Service reducers** (everything above) only accept identities in the private `service_account`
  table. The identity that publishes the module is added automatically. The agent runtime
  (Phase 4+) calls `request_service_access`, then you approve it once with
  `spacetime call <db> approve_service_access <request_id>`.
- **Private tables:** `account` (password hashes — Phase 3), `session`, `service_account`,
  `service_access_request`, `counter`, `condition_state`, `maintenance_timer`.
- **Public tables** (readable by every connected client; writes only through reducers):
  `technician`, `compute_resource`, `metric_sample`, `facility_system`, `incident`, `assignment`,
  `recovery_action`, `handoff`, `agent_event`, `notification`, `email_log`, `call_session`.

### Seeded technicians (shifts in US Central time)

| Worker | Name | Job title | Specialty | Shift | Incidents handled |
|---|---|---|---|---|---|
| 1 | Priya Shah | Junior Server Hardware Technician | compute_hardware | 12:00–00:00 | 4 |
| 2 | Alex Morgan | Senior Server Hardware Technician | compute_hardware | 06:00–18:00 | 27 |
| 3 | Marcus Reed | Senior Cooling Technician | cooling | 06:00–18:00 | 19 |
| 4 | Sofia Alvarez | Cooling Technician Intern | cooling | 12:00–00:00 | 1 |
| 5 | Daniel Kim | Senior Electrical Technician | electrical | 06:00–18:00 | 22 |
| 6 | Aisha Patel | Junior Electrical Technician | electrical | 12:00–00:00 | 6 |
| 7 | Ethan Brooks | Senior Network Technician | network | 06:00–18:00 | 18 |
| 8 | Maya Chen | Network Technician Intern | network | 12:00–00:00 | 2 |

Emails are `first.last@datacenter.com`. Between **12:00 and 18:00** both technicians of every
specialty are on duty (best window for demos); from 00:00 to 06:00 nobody is, so incidents queue.
Change a shift any time (minutes after midnight, Central):

```bash
spacetime call <db> set_technician_shift 2 0 0
```

(`0 0` = 24 hours; `360 1080` = 06:00–18:00.)

Facility seed (simulated): cooling 22.5 °C (warn 27, critical 32), water 31,200 L today
(fictional municipal limit 50,000 L; warn 45,000), electrical 312 kW (capacity 500; warn 425,
critical 475).

---

## Deploy to Maincloud (Windows, PowerShell)

You need **Node.js** for the build. Check with `node -v`; if it's missing, install the LTS version
from <https://nodejs.org> and reopen VS Code.

1. Get the latest code (after merging this phase's pull request):
   ```bash
   git checkout main
   ```
   ```bash
   git pull origin main
   ```
2. Install the module's dependencies:
   ```bash
   cd spacetimedb
   ```
   ```bash
   npm install
   ```
3. Publish. Database names on Maincloud are global, so pick one, e.g. `panic-not-found-hackutd`
   (if it's taken, choose another and tell Claude which one you used):
   ```bash
   spacetime publish -p . --yes panic-not-found-hackutd
   ```
4. Check the seed data:
   ```bash
   spacetime sql panic-not-found-hackutd "SELECT worker_id, name, job_title, is_on_duty FROM technician"
   ```
   ```bash
   spacetime sql panic-not-found-hackutd "SELECT resource_id, status FROM compute_resource"
   ```
   Resources show `offline` until the agent runtime starts sending real metrics (Phase 4).
5. Logs:
   ```bash
   spacetime logs panic-not-found-hackutd
   ```

### Optional: run the full end-to-end test against Maincloud (~3 minutes)

This exercises detection, every assignment rule, verification, handoff, escalation and the
simulated facility incident on your real database, using test data. In PowerShell, from
`spacetimedb/`:

```bash
$env:STDB_URL="https://maincloud.spacetimedb.com"; $env:STDB_DB="panic-not-found-hackutd"; $env:SPACETIME_CONFIG="$env:LOCALAPPDATA\SpacetimeDB\config\cli.toml"; npm run test:e2e
```

It ends with `ALL 25 CHECKS PASSED`. Then wipe the test data (re-seeds everything):

```bash
spacetime publish -p . --delete-data --yes panic-not-found-hackutd
```

### Updating the module later

`spacetime publish -p . --yes <db>` hot-swaps the code and keeps data. Use `--delete-data` only
when you want to reset to the seed.

---

## What was verified before handoff

Against a local SpacetimeDB **2.14.1** server (same version and commit as your CLI):

- `npm test` — 8 unit tests: Central time matches the IANA tz database every 37 minutes across
  2024–2028 (including DST switches), shift windows, eligibility rules, thresholds, colors.
- `npm run test:e2e` — **25 end-to-end checks passed**, in real time: anonymous callers rejected;
  service approval flow; seed data; no incident at 20 s of high CPU but one at 30 s (deduplicated);
  wrong specialty / off duty / busy / double assignment / resource-already-assigned all rejected;
  queueing; verification refused while CPU high and at 30 s of stability, accepted at 60 s;
  technician freed with `incidents_handled` 27 → 28; atomic handoff; escalation; simulated water
  incident at P3 escalating to P1 at the critical level; agent events and call sessions; resources
  turning gray after 30 s without samples.

**Verified on Maincloud** (`panic-not-found-hackutd`): seed data checked and all 25 end-to-end checks passed, then the database was reset with `--delete-data`.
