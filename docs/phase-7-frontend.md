# Phase 7 — Interactive Frontend

**Goal:** a high-tech, interactive operations experience (not a basic dashboard): the 3D data
center is the app, and everything else opens as holographic panels over the live scene.

Code: [`web/`](../web) — HTML/CSS/TypeScript + Three.js + the SpacetimeDB TypeScript SDK, built
with Vite and served by the agent runtime.

---

## What's in it

| Area | Details |
|---|---|
| **Sign in / Request access** | Secure-terminal gate over an animated perspective grid. Uses the Phase 3 accounts (scrypt, lockout). Errors are shown inline; sign-up follows the domain rules. |
| **3D data center** (Three.js) | Two rows of racks with blinking LEDs and glowing edges; **Compute Resource 1 & 2** with status-colored light bars, floor rings, a live CPU meter and floating labels; **cooling** (CRAC units, spinning fans, cold-air particles), **electrical** (UPS/PDU, energy pulses along cable trays), **facility water** (chiller, flowing pipes) — each tagged **SIMULATED**. Green / orange / red / gray from SpacetimeDB in real time; critical pulses. Rotate, zoom, hover highlight, click to fly the camera to an object. |
| **Inspector** | Click any object: compute → live CPU ring, memory/disk meters, health check, jobs, 10-minute CPU chart, active incident, assigned technician, incident history. Facility → simulated reading vs warning/critical/limit with the note. |
| **Operations console** (key 2) | Health index, live CPU and memory traces for both resources, compute availability tiles, priority-ordered incident cards with a status pipeline (open → investigate → assigned → recovering → verifying → resolved, escalations in red), simulated facility gauges, history with AI-executed recovery results and durations. |
| **Technician Portal** (key 3) | Technicians: identity, worker ID, title/specialty, on/off duty and busy chips, a **24-hour shift dial** with a live Central-time needle, current assignment, completed incidents, shift handoffs, alerts, change name/password. **Administrator:** the full roster (click a card to edit job title, seniority, specialty, shift, incident count, active; reset password) and the assignment log. |
| **AI agent sidebar** (key A) | **Chat** with the same brain as the phone agent (one-click prompts for the document's example questions) and the **Activity** timeline — every stage, MCP tool call, result and decision streamed live from SpacetimeDB, plus an incident summary card (priority, root cause, technician, recovery, verification). "Fix this" starts the agents and the final assignment message arrives when they finish. |
| **Phone calls** | For the administrator, the sidebar **opens automatically while a call is active** (red LIVE CALL banner with the caller) and **closes after the call ends**. Other users get alerts instead. |
| **HUD** | Health index pill, Central-time clock, alerts bell, user menu; bottom telemetry strip (CPU bars, simulated facility readings, incident ticker); toasts for new alerts. Shortcuts: 1 / 2 / 3 / A / Esc. |
| **Performance** | Static racks are merged into 3 meshes; the 3D view throttles while a full-screen panel covers it; on software or very weak GPUs (or `?lite=1`) it switches to a lighter mode (no bloom or reflections, lower resolution). |

### How it connects
- The browser connects **directly to SpacetimeDB** with its own identity (stored in the browser),
  subscribes to the tables it shows, and signs in with the account reducers.
- `npm start` (the agent runtime) serves the built app on **port 8787**, tells the browser which
  database to use (`/api/config`), and answers chat at `/api/chat`. Chat requests are verified by
  reading the user's own `my_account` view **as their identity**, so nobody can impersonate another
  user. Technicians can ask anything; resource-changing actions are limited to the administrator
  and compute-hardware technicians.

---

## Run it on your laptop

1. Merge this phase's pull request, then:
   ```bash
   git checkout main
   ```
   ```bash
   git pull origin main
   ```
2. Build the frontend (once, and again after future frontend updates):
   ```bash
   cd web
   ```
   ```bash
   npm ci
   ```
   ```bash
   npm run build
   ```
3. Restart the runtime so it serves the app and the chat API:
   ```bash
   cd ..\agent
   ```
   ```bash
   npm ci
   ```
   ```bash
   npm start
   ```
4. Open **http://localhost:8787** (or your ngrok URL to share it). Sign in as the administrator, or
   as a seeded technician (`alex.morgan@datacenter.com` / `Datacenter!2026`).

Use Chrome or Edge with hardware acceleration enabled for the full visuals.

### Demo flow
1. Sign in as the administrator — the 3D data center flies in; everything is green.
2. On EC2: `~/infra/scripts/scenario.sh runaway` — ~40 s later Compute Resource 1 turns **orange**,
   a toast and the warning email arrive, the incident appears in Operations.
3. Call the Twilio number — the **AI sidebar opens by itself** with the LIVE CALL banner and the
   agent timeline filling in (MCP calls, root cause, decision, assignment). It closes after the call.
4. Watch recovery in the timeline and in Operations (status pipeline → **resolved**); the rack
   returns to **green**; the final report email arrives.
5. Or do it from chat: "Get the right person to fix this ASAP."

---

## What was verified before handoff

Against the local stack (SpacetimeDB 2.14.1, compute containers, live Nemotron, simulated Twilio
calls) in headless Chromium:
- TypeScript strict build, no console errors.
- Sign-in with a wrong password shows "Invalid email or password"; the correct password opens the
  app; the 3D scene, inspector, Operations, Portal and chat render (screenshots reviewed).
- Chat answered "What's the current health of the data center?" from live data.
- As administrator: a runaway on compute-1 appeared live in the UI; a simulated call made the
  sidebar **open automatically** with "LIVE CALL Worker 3 · Marcus Reed".
- The chat API rejects requests without a valid session (HTTP 401).

The sandbox renders WebGL in software (~2 fps), so visual polish (bloom, reflections, full
lighting) is best judged on your laptop.
