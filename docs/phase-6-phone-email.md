# Phase 6 — Phone, Voice & Email

**Goal:** technicians call a real phone number, identify with their worker ID, ask about the data
center or ask for an incident to be handled; the agents investigate while the caller listens to
short updates; the call ends right after the assignment; recovery continues on its own; emails go
out for warnings, final reports and escalations.

Code: `agent/src/server.ts`, `agent/src/voice/` (Twilio, Cartesia, call flow),
`agent/src/assistant.ts` (shared request understanding — reused by chat in Phase 7),
`agent/src/email.ts`.

---

## How a call works

```
Twilio number ──webhook──► ngrok ──► agent runtime :8787  (every request's X-Twilio-Signature verified)
  "Welcome to 404: Panic Not Found. What's your worker ID?"
  caller: "Worker ID 3"            -> worker ID is the only verification (or "admin")
  "Hi Marcus. How can I help?"
  caller: "How's the data center doing?"
  "Compute Resource 1 has a high CPU warning. Other resources are healthy. Anything else?"
  caller: "Get the right person to fix this ASAP."
  "High CPU warning detected." "Investigating Compute Resource 1."
      ... three agents run (LangGraph) ...           "Root cause identified."
  "I've assigned this incident to Worker 2, Alex Morgan. You'll receive an email when the task
   is complete. Thank you for calling 404: Panic Not Found."     <Hangup>
recovery continues without the caller -> verified -> final report email to the administrator
```

| Caller says | What happens |
|---|---|
| health / "how's the data center doing" | Summary from SpacetimeDB (compute, simulated facility) |
| "get the right person to fix this" / "find someone…" | Runs the incident workflow on the most urgent unassigned incident; speaks milestones; hangs up after assignment |
| "who's handling the current incident" | Open incidents and their technicians |
| "latest resolved incident" | Most recent resolved incident |
| "stop job etl batch A on compute two" / "terminate the yes process on compute one" | **Administrator or compute-hardware technicians only.** Matched deterministically against the live job/process list, executed through the Restricted Docker Control API, then recovery re-plans; hangs up with a confirmation |
| "bye" | Ends the call |

- **Speech:** Twilio speech recognition (`<Gather input="speech dtmf">`, keypad digits also work for
  the worker ID). Common requests are recognized instantly by rules; anything else is classified
  by Nemotron Lightning.
- **Voice:** Cartesia text-to-speech (MP3 served at `/tts/<id>.mp3`). If Cartesia isn't configured,
  errors or takes > 3 s, that reply uses Twilio's built-in voice — the call never goes silent.
- **Admin sidebar data:** every call is recorded in `call_session` (caller worker ID, status,
  linked workflow) for the Phase 7 dashboard.
- **Security:** requests without a valid Twilio signature get HTTP 403.

## Emails (Gmail SMTP)

| Email | When | To |
|---|---|---|
| **Warning** — incident ID, resource, warning type, priority, current measurements, time, how to call the agent | SpacetimeDB opens an incident | administrator (+ `EMAIL_EXTRA_RECIPIENTS`) |
| **Final report** — warning, root cause, severity, technician (name + worker ID), actions (AI-executed on behalf of the technician), before/after measurements, verification, created/completed times | after verified resolution | administrator |
| **Action needed** (escalation) — why it is still open, e.g. 182 % > 180 % capacity, and what to do | recovery impossible or failed | administrator |

Each email is recorded in `email_log` and never sent twice for the same incident.

---

## Set up on your laptop

### 1. Get the code
Merge this phase's pull request, then:
```bash
git checkout main
```
```bash
git pull origin main
```
```bash
cd agent
```
```bash
npm install
```
(No SpacetimeDB re-publish is needed for this phase.)

### 2. Add to `agent\.env`
```
PUBLIC_BASE_URL=https://shrink-definite-unbutton.ngrok-free.dev
TWILIO_ACCOUNT_SID=AC...
TWILIO_AUTH_TOKEN=...
TWILIO_PHONE_NUMBER=+17372324091
CARTESIA_API_KEY=...
GMAIL_USER=<the gmail address the app password belongs to>
GMAIL_APP_PASSWORD=<16-character app password>
```

### 3. Start everything (three terminals)
Terminal 1 — the tunnel:
```bash
ngrok http --url=shrink-definite-unbutton.ngrok-free.dev 8787
```
Terminal 2 — the runtime (`Ctrl+C` any old one first):
```bash
npm start
```
Look for `[server] listening on …` and `[phone] twilio ready; voice: Cartesia; email: Gmail`.

Terminal 3 — point your Twilio number at the runtime (one time; re-run only if the URL changes):
```bash
npm run phone-setup
```
Then check every connection:
```bash
npm run check
```
All checks should PASS: SpacetimeDB, Docker, CloudWatch ×2, NVIDIA, **Twilio** (webhook OK),
**Cartesia**, **Gmail**, **Public URL**. Any FAIL prints the real error.

### 4. The demo
1. Put a compute technician on duty if needed: `spacetime call panic-not-found-hackutd set_technician_shift 2 0 0`
2. On EC2: `~/infra/scripts/scenario.sh runaway` → ~40 s later the **warning email** arrives.
3. From the phone you verified with Twilio, call **+1 737 232 4091**. (Trial accounts may first
   play a short Twilio trial message and ask you to press a key.)
4. Say **"Worker ID 3"**, then **"How's the data center doing?"**, then **"Get the right person to
   fix this ASAP."** The agent hangs up after the assignment.
5. ~2 minutes later the **final report email** arrives; `npm start` shows the recovery.

Also try: "Who's handling the current incident?", "Show the latest resolved incident", and the
escalation flow (`scenario.sh unbalanceable` → call → "fix this" → *Action needed* email → call
back as **admin** → "Stop job E T L batch A on compute two").

Reset afterwards on EC2: `~/infra/scripts/scenario.sh reset`; restore the shift:
`spacetime call panic-not-found-hackutd set_technician_shift 2 360 1080`.

### Troubleshooting
| Symptom | Fix |
|---|---|
| Caller hears "an application error has occurred" | ngrok or `npm start` isn't running, or `PUBLIC_BASE_URL` doesn't match the ngrok URL. `npm run check` → Public URL. |
| `npm start` logs `rejected unsigned/invalid Twilio request` | `TWILIO_AUTH_TOKEN` or `PUBLIC_BASE_URL` in `.env` doesn't match Twilio / ngrok. |
| Voice sounds like Twilio's robot voice | Cartesia failed — `npm run check` shows why (the call still works). The API version/model can be changed with `CARTESIA_VERSION` / `CARTESIA_MODEL` in `.env`. |
| No emails | `npm run check` → Gmail. The app password must belong to `GMAIL_USER`. |

---

## What was verified before handoff

In the dev sandbox (local SpacetimeDB, local compute containers, live Nemotron; Twilio simulated
with correctly signed webhook requests by `test/call-sim.mjs`):

- **Signature:** matches Twilio's official library; tampered speech, wrong URL, wrong token and
  missing signature rejected; a forged request to the server → HTTP 403.
- **The document's call script**, end to end: worker ID 3 → health ("Compute Resource 1 has a high
  CPU warning. Other resources are healthy.") → "Get the right person to fix this ASAP" →
  milestones → "I've assigned this incident to Worker 2, Alex Morgan…" → hang-up at **19 s**;
  recovery after the call terminated `yes`, `cpu_recovered held for 63s`, **resolved**; call
  recorded (`caller 3`, `ended`, linked workflow).
- **Escalation by phone:** 95 %/87 % → call → assigned → recovery **escalated**; a cooling
  technician's "stop job…" refused by role; **admin call-back** "Stop job E T L batch A on compute
  two" → executed → re-plan → moved `render-batch-a` → `cpu_balanced held for 63s` → **resolved**.
- **Emails composed and triggered** at the right moments (warning, escalation, final report) with
  correct before/after measurements (96.9 % → 19.9 %) and Central/UTC times.
- Unit tests: 16 (signature, TwiML, worker-ID parsing, intent rules, operator-request matching,
  SQL decoding, guardrails, load balancing).

**Verified on the real setup:** `npm run check` passed all nine checks (SpacetimeDB, Docker over SSH,
CloudWatch ×2, NVIDIA, Twilio number +1 636 837 0642 with webhook, Cartesia 0.48 s, Gmail, public
URL). A real call followed the script end to end (worker ID → health → "get the right person to fix
this" → assignment → hang-up), recovery ran on EC2 afterwards, and both the warning email and the
final report email were delivered.

Setup issues found on the laptop and fixed: the default Cartesia model `sonic-2` was sunsetted (now
`sonic-latest`); `PUBLIC_BASE_URL` without `https://` (now added automatically); Gmail app password
entered with spaces (now stripped); `.env` changes need an `npm start` restart; the Twilio test
wizard's "From" number is not owned by the account (phone-setup now lists the owned numbers).

Bugs found and fixed while testing: SQL structured values (before/after metrics) decoded as
positional arrays (emails showed `undefined%`); Nemotron Lightning mis-assigning fields for
spoken job names (now deterministic matching against the live inventory first); severity
"critical" on P2 incidents.
