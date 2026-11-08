# 404: Panic Not Found
Autonomous Data Center Incident Response — HackUTD 2026

A multi-agent AI operations platform (NVIDIA Nemotron + LangGraph + SpacetimeDB) that monitors
data center infrastructure, investigates root causes, assigns the right technician, executes an
authorized recovery on their behalf, verifies it with fresh telemetry, and reports to the admin.
Technicians reach the agent by phone (Twilio + Cartesia) or chat, inside an interactive
Three.js data center.

- Requirements decisions agreed during planning: [`docs/decisions.md`](docs/decisions.md)

## Build phases

| # | Phase | Status |
|---|---|---|
| 1 | AWS infrastructure & monitoring — [guide](docs/phase-1-infrastructure.md) | ✅ deployed & verified on EC2 |
| 2 | SpacetimeDB backend (schema, technicians, incidents, assignments) — [guide](docs/phase-2-spacetimedb.md) | ✅ deployed & verified on Maincloud (`panic-not-found-hackutd`) |
| 3 | Authentication & technician management — [guide](docs/phase-3-accounts.md) | ✅ deployed & verified on Maincloud (admin account created) |
| 4 | Multi-agent system (LangGraph, CloudWatch MCP, Docker MCP) — [guide](docs/phase-4-agents.md) | ✅ verified on laptop + EC2 + Maincloud (CloudWatch, Docker over SSH, Nemotron) |
| 5 | Docker Control API, automated recovery & verification, load balancing — [guide](docs/phase-5-recovery.md) | ✅ verified on EC2 (runaway resolved automatically) |
| 6 | Phone (Twilio), voice (Cartesia), email (Gmail SMTP) — [guide](docs/phase-6-phone-email.md) | ✅ verified: real call to +1 636 837 0642, Cartesia voice, both emails delivered |
| 7 | Frontend: 3D data center, operations console, portal, AI sidebar — [guide](docs/phase-7-frontend.md) | ✅ code ready, build & open on your laptop |
| 8 | End-to-end testing | ⏳ |

## Repository layout

```
docs/                      decisions + per-phase guides
spacetimedb/                SpacetimeDB 2.14.1 TypeScript module (primary backend) + tests
agent/                      agent runtime: telemetry, LangGraph + Nemotron agents, MCP, phone, email, chat API
web/                        frontend: Three.js data center + holographic panels (Vite + SpacetimeDB SDK)
infra/
  compute/                 Compute Resource image (job runner, migratable CPU jobs, cgroup metrics)
  docker-compose.yml       compute-1, compute-2, cAdvisor
  docker-compose.aws.yml   EC2 overrides: CloudWatch metrics + awslogs
  cloudwatch/              CloudWatch Agent config (host metrics)
  ec2/bootstrap.sh         one-time EC2 setup
  aws/create-alarms.sh     CloudWatch alarms (run in CloudShell)
  scripts/                 status, jobs, runaway load, demo scenarios
```

## Quick local run (no AWS)

```bash
cd infra && docker compose up -d --build compute-1 compute-2 && ./scripts/status.sh
```
