# Phase 4 — Multi-Agent System

**Goal:** a Node.js/TypeScript agent runtime on your laptop that streams real compute telemetry
into SpacetimeDB and runs three Nemotron agents (LangGraph) that investigate an incident with real
CloudWatch MCP and Docker MCP tool calls, assess it, and assign the right technician.

Code: [`agent/`](../agent)

---

## Architecture

```
            EC2 (compute-1, compute-2)                     AWS CloudWatch
                 │  Docker API over SSH                         │
     ┌───────────┴───────────┐                                  │
     │                       │                                  │
 telemetry loop      Docker MCP server (read-only)     CloudWatch MCP server
 (every 5 s)          src/mcp/docker-server.ts        (awslabs, via uvx)
     │                       └──────────┬───────────────────────┘
     ▼                                  ▼  MCP tool calls
 SpacetimeDB ◄──── events ──── LangGraph workflow:  load → investigate → assess → coordinate
 (thresholds,                    Agent 1  Investigation  (Nemotron 3.5 Super, tool loop)
  incidents,                     Agent 2  Risk & Remediation (Super)
  assignment rules)              Agent 3  Technician Coordination (Super) → assign_incident
```

| Piece | What it does |
|---|---|
| **Telemetry** (`src/telemetry.ts`) | Every 5 s reads real Docker stats for both compute resources (CPU averaged over the full interval, memory, disk via `df`, job count, health) and calls `record_compute_metrics`. SpacetimeDB's threshold logic opens incidents (CPU > 90 % for 30 s). |
| **Docker MCP** (`src/mcp/docker-server.ts`) | Read-only MCP server: `list_containers`, `container_stats`, `container_processes`, `container_health`, `container_logs`. Only inspect/stats/top/logs APIs — no exec, start, stop or kill. Only `compute-1`/`compute-2` are accessible. |
| **CloudWatch MCP** | The official `awslabs.cloudwatch-mcp-server` 0.3.1, launched with `uvx`, using the read-only IAM key. |
| **Investigation tools** (`src/agents/tools.ts`) | Small strict tools for the agent (`cloudwatch_metric`, `cloudwatch_active_alarms`, `cloudwatch_logs`, `docker_stats`, `docker_processes`, `docker_health`, `docker_logs`). Each one is a real MCP call; results are condensed (series → latest/min/max/avg; logs filtered) before reaching Nemotron; identical calls (even parallel ones) are made once; every call and result is recorded as an `agent_event`. |
| **Agent 1 — Investigation** | Tool loop (≤ 6 rounds) on Nemotron Super, then a structured report: root cause, workload type (`runaway_process`, `job_overload`, …), offending processes, migratable jobs, measurements, confidence. |
| **Agent 2 — Risk & Remediation** | Severity, priority, cascading risks, required specialty, and the approved recovery operation. Guardrails enforce the priority policy (compute P1/P2, facility P1/P3) and that the operation matches the diagnosis (runaway → `kill_process`, job overload → `rebalance_jobs`). Stored with `set_incident_assessment`. |
| **Agent 3 — Technician Coordination** | Applies the hard rules with the **same code SpacetimeDB enforces** (specialty, on duty, not busy, one resource per technician), lets Nemotron rank the eligible technicians (experience, seniority), then calls `assign_incident` — the database makes the final check. No one eligible → `queue_incident`. |
| **Models** (`src/llm.ts`) | Role-based (voice = Lightning, agents = Super, remediation = Ultra), `enable_thinking` per role, a shared limiter (default 30 requests/min, under the free 40), and automatic fallback to the next model on 404/429/5xx. |

### Detection improvement (SpacetimeDB module)

Testing showed a single noisy sample (e.g. 85 %) could reset the 30 s timer. Two fixes:
- Telemetry measures CPU over the **whole 5 s interval** (cumulative counters), not Docker's ~1 s window.
- **Hysteresis:** a warning *starts* above 90 % CPU (85 % memory, < 15 % disk available) but, once
  active, only *clears* below 80 % (75 % memory, > 20 % disk). This needs a module re-publish (no
  data loss).

---

## Set up on your laptop (Windows, PowerShell)

Before you start: **resume** the SpacetimeDB database (dashboard → Resume) and **start** the EC2
instance. Note the instance's new **Public IPv4 address**.

### 1. Get the code and update the database module
```bash
git checkout main
```
```bash
git pull origin main
```
```bash
cd spacetimedb
```
```bash
spacetime publish -p . --yes panic-not-found-hackutd
```
This hot-swaps the code and **keeps your data** (admin account included). Then:
```bash
cd ..\agent
```
```bash
npm install
```

### 2. Create `agent\.env`
```bash
copy .env.example .env
```
```bash
notepad .env
```
Fill in:
- `DOCKER_HOST=ssh://ec2-user@<EC2 public IP>`
- `SSH_KEY_PATH=C:\Users\shrey\Downloads\panic-dc-key.pem`
- `AWS_ACCESS_KEY_ID=` and `AWS_SECRET_ACCESS_KEY=` — the `panic-agent-readonly` key
- `NVIDIA_API_KEY=` — your `nvapi-...` key

Save. `.env` is git-ignored, so the keys never get committed.

### 3. Approve the runtime once
```bash
npm run setup
```
It prints a request and waits. In a **second** terminal:
```bash
spacetime sql panic-not-found-hackutd "SELECT request_id, label FROM service_access_request"
```
```bash
spacetime call panic-not-found-hackutd approve_service_access <request_id>
```
The first terminal prints `Approved`. (The identity is saved in `agent\.service-token`, so this is
one-time.)

### 3b. Check every connection (recommended)
```bash
npm run check
```
Prints PASS/FAIL for SpacetimeDB, Docker over SSH, CloudWatch (alarms + a real metric query) and
NVIDIA, with the real error for any failure (e.g. an invalid AWS key). The CloudWatch MCP server's
full log is in `agent\logs\cloudwatch-mcp.log`.

### 4. Start the runtime (telemetry)
```bash
npm start
```
Leave it running. Within ~10 s both resources turn **healthy** (green):
```bash
spacetime sql panic-not-found-hackutd "SELECT resource_id, status, cpu_percent, running_jobs FROM compute_resource"
```

### 5. Trigger a real CPU incident
In an SSH session to the instance:
```bash
cd ~/infra/scripts && ./scenario.sh runaway
```
About **35–40 s** later SpacetimeDB opens `INC-0001`:
```bash
spacetime sql panic-not-found-hackutd "SELECT code, status, priority, original_warning FROM incident"
```

### 6. Run the three agents
Pick a time when a compute technician is on duty (06:00–00:00 Central), or put one on a 24-hour
shift first: `spacetime call panic-not-found-hackutd set_technician_shift 2 0 0`.
```bash
npm run investigate -- INC-0001
```
You'll see each MCP call (CloudWatch and Docker), the root cause, severity, the recovery plan and
the assigned technician, typically in **15–25 s**. Everything is also in the database:
```bash
spacetime sql panic-not-found-hackutd "SELECT agent, kind, summary FROM agent_event"
```

### 7. Clean up after the test
On the instance: `./scenario.sh reset`. The incident stays **assigned** — Phase 5 adds the
automated recovery and verification that resolves it. To clear test incidents before then, re-run
step 1's publish with `--delete-data` and re-create your admin account (Phase 3 guide).

---

## What was verified before handoff

In the dev sandbox with a local SpacetimeDB 2.14.1, the local compute containers and **live
Nemotron** (your key):

- Model IDs, tool calling, JSON structured output and `enable_thinking` on all three models
  (Lightning 0.4 s with thinking off; Super ~1 s; Ultra with thinking ~3.7 s).
- Docker MCP server: all 5 tools on real containers; unknown containers rejected.
- Telemetry → SpacetimeDB → **incident opened 37 s after** a runaway process started (smooth
  samples 94.7–97.8 %, disk and job counts correct).
- **Runaway scenario:** 3 agents in **14.3 s / 5 LLM requests** — found `yes` by PID, P2,
  `kill_process`, assigned **Worker 2, Alex Morgan**.
- **Job-overload scenario:** classified as job overload (not runaway), compared compute-2's load,
  listed job shares, chose **`rebalance_jobs`**, assigned Worker 2 — **16.6 s / 6 requests**.
- All workflow stages, MCP calls/results and decisions recorded in `agent_event`; incident
  `assigned`, technician busy on compute-1.
- CloudWatch MCP server starts and fails gracefully without credentials (agent continues with
  Docker evidence).
- Unit tests: agent guardrails and Docker metric math (3), SpacetimeDB rules incl. hysteresis (14).

**Verified on the real setup** (Windows laptop → EC2 over SSH → Maincloud): `npm run check` passed
all five checks (SpacetimeDB service access, Docker MCP over SSH, CloudWatch active alarms —
`panic-compute-1-cpu-high` in ALARM — CloudWatch metric query with compute-1 at 99.8 %, NVIDIA).
A real runaway on EC2 opened INC-0001 in SpacetimeDB; the three agents identified the `yes` process
by PID, assessed P2 / `kill_process`, and assigned **Worker 2, Alex Morgan** in **17.5 s** with 5
Nemotron requests.

Issues found during the laptop run and fixed: the CloudWatch MCP server's real error was hidden
(now surfaced — it was an invalid access key in `.env`), the first `uvx` launch slowed the first
investigation to 73 s (MCP servers are now pre-started), and a harmless `DEP0170` warning.
