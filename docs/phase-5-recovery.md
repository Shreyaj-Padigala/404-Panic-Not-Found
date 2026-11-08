# Phase 5 — Automated Recovery, Verification & Load Balancing

**Goal:** after a technician is assigned (when the phone call ends), the system recovers on its
own: Nemotron Ultra plans the fix, code validates it, the Restricted Docker Control API executes
it on behalf of the assigned technician, SpacetimeDB verifies it on fresh telemetry, and a final
report is written. If no safe or feasible fix exists, the incident is escalated and stays open.

Code: `agent/src/control/` (Control API), `agent/src/recovery/` (balance math, recovery workflow,
operator actions).

---

## Flow

```
assignment (call ends) ──► recovery workflow (LangGraph)
   take_snapshot   fresh read-only evidence via Docker MCP (both resources: CPU, processes, jobs)
   make_plan       Nemotron Ultra (thinking) proposes approved operations
                   code validates: runaway must be observed & not a job; job moves must keep
                   every resource <= 90 % — otherwise the deterministic plan is used
                   no feasible placement ──► escalate_incident (stays open)
   execute_plan    Restricted Docker Control API; each action recorded as AI-executed on behalf
                   of the assigned technician
   verify_recovery SpacetimeDB verify_and_resolve on fresh telemetry, retried every 10 s
                   (up to 3 min) — fails ──► escalate_incident
   write_report    Nemotron Ultra writes the final report from facts formatted by code
```

### Restricted Docker Control API (`agent/src/control/api.ts`)
- The **only** component allowed to change compute resources. HTTP on `127.0.0.1` only, with a
  random bearer token per runtime process.
- Exactly four approved operations: `kill_process` (by command name; refuses PID 1, the job
  runner and job processes), `move_job`, `stop_job`, `restart_container`. Anything else → 400.
- Only `compute-1` / `compute-2`. Every request and result is appended to
  `agent/logs/control-api.log` (audit trail).
- The Docker MCP server stays strictly read-only for investigation.

### Recovery criteria (enforced by SpacetimeDB)
| Fix | Verified when |
|---|---|
| Runaway process killed (and other CPU fixes) | CPU **< 50 %** stable for **60 s** on fresh samples |
| Load balancing (jobs moved) | the resource stays **≤ 90 %** (the balancing target) for **60 s** |

The verification text records which criterion was used (`cpu_recovered` or `cpu_balanced`).
On success: incident **resolved** with before/after measurements, technician **Not Busy**,
`incidents_handled + 1`, assignment closed as `resolved`, resource back to green.

### Load balancing (`agent/src/recovery/balance.ts`)
- Each resource's load = measured non-job overhead + the CPU shares of the jobs placed on it.
- Exhaustive search over job placements: prefer a placement that keeps both resources ≤ 80 %
  (clears the warning), otherwise ≤ 90 %; fewest moves first.
- Nemotron Ultra proposes the moves; the proposal is validated against the projection.
- **Infeasible** (e.g. 95 % / 87 % → 182 % > 180 %): no action; the incident is **escalated** with
  the numbers and "call back to terminate specific jobs/processes, or consider adding a new compute
  resource". (The administrator email is sent in Phase 6.)

### Operator actions (administrator call-back)
`operatorAction` (used by the phone/chat agent in Phase 6, and by `npm run action` now):
- Administrator: any approved operation. Technicians: only with the `compute_hardware` role.
- Executed through the Control API, recorded on the incident (`requested_by: admin`), then the
  recovery workflow re-plans and verifies (e.g. after stopping a job, balancing becomes feasible).

### Resilience
- On startup, `npm start` resumes recovery for incidents left `assigned` / `recovering` /
  `verifying` (e.g. after a restart).
- Verification needs fresh telemetry; if no runtime is sending samples, the workflow starts
  telemetry itself.
- Model fallback: Ultra unavailable (e.g. HTTP 502) → the request is served by Super.

---

## Run it on your laptop

1. Merge this phase's pull request, then:
   ```bash
   git checkout main
   ```
   ```bash
   git pull origin main
   ```
2. Update the database module (keeps your data — tested):
   ```bash
   cd spacetimedb
   ```
   ```bash
   spacetime publish -p . --yes panic-not-found-hackutd
   ```
3. Restart the runtime (`Ctrl+C` the old one first):
   ```bash
   cd ..\agent
   ```
   ```bash
   npm install
   ```
   ```bash
   npm start
   ```
   Your old **INC-0001** (assigned to Alex in Phase 4, runaway already stopped) is picked up
   automatically: `[recovery] resuming INC-0001` → no action needed → verified → resolved.
4. Put a compute technician on duty if it's outside 06:00–00:00 Central:
   ```bash
   spacetime call panic-not-found-hackutd set_technician_shift 2 0 0
   ```

### Scenario A — runaway process
On EC2: `~/infra/scripts/scenario.sh runaway`. After the incident opens (~40 s):
```bash
npm run investigate -- INC-0002
```
Expect: assigned in ~15 s ("the call would end here"), then `terminated 1 "yes" process(es)`,
verification `cpu_recovered held for 6xs`, `RESOLVED`, and the report.

### Scenario B — load balancing
On EC2: `~/infra/scripts/scenario.sh rebalanceable`, then `npm run investigate -- <new code>`.
Expect a `move_job` and `cpu_balanced held for 6xs` → `RESOLVED`.

### Scenario C — no feasible split, then administrator call-back
On EC2: `~/infra/scripts/scenario.sh unbalanceable`, then `npm run investigate -- <new code>`.
Expect `ESCALATED (still open)` with "combined load 182% exceeds the capacity…". Then:
```bash
npm run action -- admin stop_job compute-2 etl-batch-a
```
Expect the job stopped, a `move_job`, `cpu_balanced held…` and `RESOLVED`.

Reset afterwards on EC2: `~/infra/scripts/scenario.sh reset`. Restore Alex's shift:
`spacetime call panic-not-found-hackutd set_technician_shift 2 360 1080`.

---

## What was verified before handoff

Local SpacetimeDB 2.14.1 + local compute containers + live Nemotron (Super + Ultra):

| Scenario | Result |
|---|---|
| Control API | 401 without token, 400 for unapproved operations, refused `node`/unknown container/missing job, job moves both ways, runaway killed; audit log written |
| A — runaway | assigned in 10.9 s → `yes` terminated → `cpu_recovered held for 63s` → **RESOLVED** in 101 s; technician freed, handled 27 → 28, resource green, action `ai_executed` on behalf of worker 2 |
| B — load balancing | moved `render-batch-c` → compute-1 97 % → 68 %, compute-2 19 % → 42 % → `cpu_balanced held for 68s` → **RESOLVED** |
| C — infeasible (95 % / 87 %) | no action, **ESCALATED**, incident open with the capacity explanation |
| C — admin call-back | cooling technician refused; admin `stop_job etl-batch-a` → re-plan → moved `render-batch-a` → 67 % / 86 % → **RESOLVED**; both actions audited (`admin`, `admin (operator follow-up)`); Ultra returned 502 once and Super served the request |
| Regression | SpacetimeDB e2e 25/25, accounts e2e 16/16, agent unit tests 8/8 (incl. load-balancing math), module 14/14; hot-swap publish keeps the admin account |

**Verified on the real setup** (laptop → EC2 → Maincloud): the Phase 4 incident INC-0001 was resumed
and resolved automatically after the runtime restart; scenario A on EC2 — INC-0002 assigned to
Alex Morgan in 22.7 s, then the Control API terminated `yes` on compute-1, `cpu_recovered held for
70s`, **RESOLVED** in 134 s with the final report.

Issues found and fixed during testing (including one from the real run: the model labelled a
runaway process as job overload, so the recorded recommendation said `rebalance_jobs`; the
workload type is now derived from the process evidence in code): LangGraph node/state name clash; moved jobs losing their
baseline flag; report dates/labels converted by the model (now formatted by code); priority
guardrail allowing P1 for CPU overload; verification criterion conflicting with the balancing
target (added `cpu_balanced`).
