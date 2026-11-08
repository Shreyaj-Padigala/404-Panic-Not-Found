# Clarified Requirements & Decisions

These are answers agreed with the project owner on top of the original project
document. Where they conflict with the original document, **this file wins**.

## Delivery
- Built **one phase at a time**; the CPU-overload flow is made to work end to end
  first, other scenarios (memory, disk, app failure, facility, network, handoffs)
  come afterwards.
- Accounts the owner has: AWS account (no EC2 yet), Gmail app password.
  Still to create: EC2 instance, Twilio number, NVIDIA Nemotron API key, Cartesia key.

## Where things run
| Component | Location |
|---|---|
| `compute-1`, `compute-2` (+ cAdvisor, CloudWatch Agent) | AWS EC2 — nothing else runs there |
| SpacetimeDB | Maincloud |
| Agent runtime (LangGraph, Twilio webhooks, email, detection loop, Docker MCP, Docker Control API) | Owner's laptop, exposed to Twilio through a tunnel (ngrok) |
| Docker access from the laptop | `DOCKER_HOST=ssh://ec2-user@<EC2>` — no Docker port is opened on EC2 |

## Detection
- CPU warning: **> 90 % for 30 s**. Recovered: **< 50 % stable for 60 s**.
- Hysteresis (added in Phase 4 after testing): an active CPU warning only clears below 80 %
  (memory 85 → 75 %, disk available 15 → 20 %), so a single noisy sample can't reset the timer.
- Detection polls Docker stats every few seconds; CloudWatch is used for evidence
  and agent MCP calls (CloudWatch alarm latency is too high to drive detection).
- Each container is limited to **1 vCPU**; CPU % is relative to that limit.
- The demo runaway load has **no timeout** (`yes > /dev/null` runs until recovery kills it).

## Load balancing (new scenario)
- Each compute resource runs a job runner with separate, **migratable CPU jobs**.
- Two kinds of overload:
  - **Runaway process** (`yes`) → technician assigned → process is killed.
  - **Job overload** → Nemotron chooses which jobs to move between compute resources.
- A deterministic check decides whether a placement exists with **both resources ≤ 90 %**
  using whole jobs. If not (e.g. 95 % / 87 %), the incident stays open and the admin is
  emailed to call back to terminate processes or consider buying a new compute resource.
- Rebalancing **only happens after someone calls in** and a technician is assigned
  (simulates a real data center where a person must initiate the fix).
- The phone agent can execute "terminate job/process X on Compute N" (for now).
- Verification after load balancing (Phase 5): the rebalanced resource must stay **<= 90 %** (the
  balancing target) for 60 s (`cpu_balanced`); other CPU fixes keep the **< 50 %** criterion.
  The planner prefers placements that keep both resources <= 80 % so the warning fully clears.
- Operator actions: administrator may run any approved operation; technicians only with the
  `compute_hardware` role. After an operator action, recovery re-plans and verifies.

## Authentication
- Phone: the **worker_id is the only verification**. The admin's worker_id is `"admin"`.
- Web: password auth; technicians `@datacenter.com`, admin `shreyajpadigala@gmail.com`.
- The 8 technicians are **seeded** (demo password `Datacenter!2026`); sign-up for new
  technicians remains available. New technicians start with specialty `unassigned` until the
  administrator sets their role.
- Passwords: 8–128 chars, salted scrypt hashes in a private table; 5 failed sign-ins lock the
  account for 5 minutes.
- The administrator registers through sign-up (first registration wins); the database owner can
  reset it with `reset_admin_account`.
- Administrator edits technician job title, seniority, specialty, shift, starting incident count
  and active flag; technicians may change only their own name and password.

## UI / permissions
- Technicians can **see everything**, but may only use the agent to change resources
  that match their role/specialty.
- The AI chat sidebar **auto-opens for the admin only** while a call is in progress and
  closes when the call ends. Other users receive alerts instead.

## Time
- All schedules use **US Central time** (`America/Chicago`, CDT/CST as applicable).

## Backend data visibility (Phase 2)
- Operational tables are **public** (readable by any connected client) because technicians can
  see everything; every write goes through a reducer that checks the caller.
- Credentials, sessions, service identities and internal detection state are **private** tables.
- The agent runtime is a **service identity** approved once by the database owner.

## Seeded technicians
- Names were made up (owner said names don't matter). Seniors 06:00–18:00, juniors/interns
  12:00–00:00 Central, so 12:00–18:00 has both technicians of every specialty on duty.

## Nemotron model roles (Phase 4+)
All three models are free endpoints on build.nvidia.com and share one `nvapi-` key. Each role's
model is configurable in `.env`, with automatic fallback to another model if one is unavailable.

| Role | When | Model |
|---|---|---|
| Voice/chat front end (intent, worker ID, short replies) | live, during the call | `nemotron-3.5-lightning-30b-a3b` |
| Investigation, risk assessment, technician coordination | during the call | `nemotron-3.5-super-vl-120b-a12b` |
| Remediation planning/execution (kill process, load balancing, capacity decision) | after the call ends | `nemotron-3-ultra-550b-a55b` |
| Final incident report, shift handoff briefings | after the call ends | `nemotron-3-ultra-550b-a55b` |

DeepSeek is not used (the NVIDIA challenge is specifically Nemotron).

## Phone & email (Phase 6)
- Twilio webhooks reach the laptop through an ngrok static domain; every webhook's signature is
  verified with the Twilio Auth Token.
- Spoken replies use Cartesia; any failure falls back to Twilio's built-in voice for that reply.
- Spoken operator actions are matched deterministically against the live job/process list; the
  model is only a fallback, and the result is validated before execution.
- Emails go to the administrator only by default (`EMAIL_EXTRA_RECIPIENTS` adds warning-email
  recipients). Warning on incident creation, final report on verified resolution, "action needed"
  on escalation; each recorded in `email_log` and never duplicated.

## Frontend (Phase 7)
- Style: high-tech holographic operations center, explicitly not a basic dashboard. The 3D data
  center is the app; Operations, Portal and the AI agent open as panels over the live scene.
- Served by the agent runtime (port 8787, shareable through ngrok); the browser talks to
  SpacetimeDB directly for live data and sign-in, and to the runtime only for chat.
- Chat requests are authenticated by reading `my_account` as the caller's own SpacetimeDB identity.
