// AI agent sidebar: chat + the live agent timeline (stages, MCP tool calls, decisions, recovery).
// For the administrator it opens automatically while a phone call is active and closes after.
import { store, type AgentEvent, type Incident } from '../store';
import { h, clear, ago, priorityColor, resourceName, statusLabel, typeLabel, COLORS, STATUS_STEPS } from '../util';

const AGENT_META: Record<string, { label: string; color: string; icon: string }> = {
  investigation: { label: 'INVESTIGATION', color: '#3cf0ff', icon: '⌕' },
  risk_remediation: { label: 'RISK & REMEDIATION', color: '#ffad33', icon: '⚠' },
  coordination: { label: 'COORDINATION', color: '#8b7bff', icon: '⇄' },
  system: { label: 'SYSTEM', color: '#7f93ad', icon: '◎' },
  voice: { label: 'VOICE', color: '#2bffb4', icon: '◉' },
};
const KIND_LABEL: Record<string, string> = { stage: 'STAGE', tool_call: 'TOOL CALL', tool_result: 'RESULT', decision: 'DECISION', message: 'NOTE', error: 'ERROR' };
const PROMPTS = ["What's the current health of the data center?", 'Investigate Compute Resource 1.', 'Find someone to fix the CPU warning.', "Who's handling the current incident?", 'Show the latest resolved incident.'];

type Msg = { from: 'me' | 'agent'; text: string; at: number };

export class AgentPanel {
  private el: HTMLElement;
  private banner = h('div.call-banner');
  private focusCard = h('div.focus-card');
  private timeline = h('div.timeline');
  private chatLog = h('div.chat-log');
  private input = h('textarea.chat-input', { rows: 1, placeholder: 'Ask the agents… e.g. "Get the right person to fix this"' }) as HTMLTextAreaElement;
  private sendBtn = h('button.btn.btn-primary.send', { title: 'Send (Enter)' }, '➤') as HTMLButtonElement;
  private messages: Msg[] = [];
  private focusIncident: bigint | null = null;
  private seenEvents = new Set<string>();
  private autoOpened = false;
  private activeCall: string | null = null;
  open = false;

  constructor(parent: HTMLElement, private onToggle: (open: boolean) => void) {
    const tabs = h('div.agent-tabs');
    const chatPane = h('div.pane.chat-pane', this.chatLog, h('div.prompts', PROMPTS.map((p) => h('button.prompt', { onclick: () => this.send(p) }, p))), h('div.chat-row', this.input, this.sendBtn));
    const activityPane = h('div.pane.activity-pane', this.focusCard, h('div.section-title', 'AGENT ACTIVITY · LIVE FROM SPACETIMEDB'), this.timeline);
    const tChat = h('button.agent-tab.active', 'CHAT');
    const tAct = h('button.agent-tab', 'ACTIVITY');
    const select = (which: 'chat' | 'activity') => {
      tChat.classList.toggle('active', which === 'chat');
      tAct.classList.toggle('active', which === 'activity');
      chatPane.classList.toggle('hidden', which !== 'chat');
      activityPane.classList.toggle('hidden', which !== 'activity');
    };
    tChat.onclick = () => select('chat');
    tAct.onclick = () => select('activity');
    tabs.append(tChat, tAct);
    activityPane.classList.add('hidden');
    this.selectTab = select;

    this.el = h(
      'aside.agent.holo',
      h(
        'header.agent-head',
        h('div.orb', h('i'), h('i'), h('i')),
        h('div', h('div.agent-title', 'NEMOTRON AGENT MESH'), h('div.agent-models', h('span', 'LIGHTNING'), h('span', 'SUPER'), h('span', 'ULTRA'))),
        h('button.icon-btn', { title: 'Close', onclick: () => this.setOpen(false) }, '✕'),
      ),
      this.banner,
      tabs,
      chatPane,
      activityPane,
    );
    parent.append(this.el);

    this.sendBtn.onclick = () => this.send(this.input.value);
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.send(this.input.value);
      }
    });
    this.messages.push({ from: 'agent', text: `Hi ${store.me?.name.split(' ')[0] ?? 'there'} — I'm the 404: Panic Not Found agent mesh. Ask about data center health, or ask me to get the right person to fix an incident.`, at: Date.now() });
    this.renderChat();
    store.on((c) => {
      if (c.has('callSession') || c.has('agentEvent')) this.syncCall();
      if (c.has('agentEvent') || c.has('incident') || c.has('technician') || c.has('recoveryAction')) this.renderActivity();
    });
    this.syncCall();
  }

  private selectTab: (w: 'chat' | 'activity') => void;

  setOpen(open: boolean) {
    this.open = open;
    this.el.classList.toggle('open', open);
    if (!open) this.autoOpened = false;
    this.onToggle(open);
    if (open) setTimeout(() => this.input.focus(), 200);
  }

  /** Show the live agent timeline for an incident. */
  follow(incidentId: bigint) {
    this.focusIncident = incidentId;
    this.setOpen(true);
    this.selectTab('activity');
    this.renderActivity();
  }

  // ------------------------------------------------------------------ admin: auto-open during calls
  private syncCall() {
    const me = store.me;
    const active = store.calls.find((c) => c.status === 'active');
    if (active) {
      const who = active.callerWorkerId === 'admin' ? 'Administrator' : active.callerWorkerId ? (() => {
        const t = store.tech(Number(active.callerWorkerId));
        return t ? `Worker ${t.workerId} · ${t.name}` : `Worker ${active.callerWorkerId}`;
      })() : 'identifying caller…';
      clear(this.banner, h('span.rec'), h('b', 'LIVE CALL'), h('span', ` ${who}`), h('span.muted', ` · started ${ago(active.startedAt)}`));
      this.banner.classList.add('on');
      if (active.workflowId) {
        const ev = store.events.find((e) => e.workflowId === active.workflowId && e.incidentId != null);
        if (ev?.incidentId != null) this.focusIncident = ev.incidentId;
      }
      if (me?.role === 'admin' && this.activeCall !== active.callSid) {
        this.activeCall = active.callSid;
        if (!this.open) {
          this.autoOpened = true;
          this.setOpen(true);
        }
        this.selectTab('activity');
      }
    } else {
      this.banner.classList.remove('on');
      if (this.activeCall) {
        this.activeCall = null;
        // Per spec: the sidebar is shown during the call and closes after it ends.
        if (this.autoOpened) setTimeout(() => this.autoOpened && this.setOpen(false), 6000);
        clear(this.banner);
      }
    }
    this.renderActivity();
  }

  // ------------------------------------------------------------------ chat
  private async send(text: string) {
    text = text.trim();
    if (!text) return;
    this.input.value = '';
    this.messages.push({ from: 'me', text, at: Date.now() });
    const thinking: Msg = { from: 'agent', text: '…', at: Date.now() };
    this.messages.push(thinking);
    this.renderChat();
    this.sendBtn.disabled = true;
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${store.token()}` },
        body: JSON.stringify({ message: text }),
      });
      const body = await res.json().catch(() => ({}));
      thinking.text = res.ok ? body.reply : body.error ?? `The agent runtime returned HTTP ${res.status}.`;
      if (body.incidentId != null) {
        this.focusIncident = BigInt(body.incidentId);
        this.renderActivity();
        if (body.followActivity) setTimeout(() => this.selectTab('activity'), 900);
      }
      if (res.ok && body.jobId) this.awaitJob(body.jobId);
    } catch {
      thinking.text = 'The agent runtime is not reachable. Make sure `npm start` is running.';
    }
    this.sendBtn.disabled = false;
    this.renderChat();
  }

  /** Waits for a running workflow's final confirmation and posts it to the chat. */
  private async awaitJob(jobId: string) {
    const pending: Msg = { from: 'agent', text: '…', at: Date.now() };
    this.messages.push(pending);
    this.renderChat();
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        const res = await fetch(`/api/chat/jobs/${jobId}`, { headers: { authorization: `Bearer ${store.token()}` } });
        const body = await res.json();
        if (body.done) {
          pending.text = body.reply ?? 'Done.';
          this.renderChat();
          return;
        }
      } catch {
        /* keep waiting */
      }
    }
    pending.text = 'Still working — follow the Activity tab for progress.';
    this.renderChat();
  }

  private msgEls = new Map<Msg, HTMLElement>();

  /** Appends new messages and updates changed ones in place (no re-animation of old bubbles). */
  private renderChat() {
    for (const m of this.messages) {
      let el = this.msgEls.get(m);
      const typing = m.text === '…';
      if (!el) {
        el = h(`div.msg.${m.from}`);
        this.msgEls.set(m, el);
        this.chatLog.append(el);
      }
      if (el.dataset.text === m.text) continue;
      el.dataset.text = m.text;
      el.classList.toggle('typing', typing);
      clear(el, typing ? h('span.dots', h('i'), h('i'), h('i')) : m.text);
    }
    this.chatLog.scrollTop = this.chatLog.scrollHeight;
  }

  // ------------------------------------------------------------------ live activity
  private timelineFor: bigint | null = null;
  private eventEls = new Map<string, HTMLElement>();

  private renderActivity() {
    const inc = this.focusIncident != null ? store.incidents.find((i) => i.incidentId === this.focusIncident) : store.incidents.find((i) => i.status !== 'resolved') ?? store.incidents[0];
    if (!inc) {
      clear(this.focusCard, h('div.empty', 'No incidents yet. Agent activity appears here live.'));
      clear(this.timeline);
      this.timelineFor = null;
      this.eventEls.clear();
      return;
    }
    clear(this.focusCard, this.incidentSummary(inc));
    if (this.timelineFor !== inc.incidentId) {
      this.timelineFor = inc.incidentId;
      this.eventEls.clear();
      clear(this.timeline);
    }
    const events = store.events.filter((e) => e.incidentId === inc.incidentId && e.workflowId !== 'startup');
    const atBottom = this.timeline.scrollHeight - this.timeline.scrollTop - this.timeline.clientHeight < 60;
    if (!events.length && !this.eventEls.size) {
      clear(this.timeline, h('div.empty', 'Waiting for the agents…'));
      return;
    }
    this.timeline.querySelector(':scope > .empty')?.remove();
    for (const e of events) {
      const key = String(e.eventId);
      if (this.eventEls.has(key)) continue;
      const row = this.eventRow(e);
      this.eventEls.set(key, row);
      this.timeline.append(row);
    }
    if (atBottom) this.timeline.scrollTop = this.timeline.scrollHeight;
  }

  private incidentSummary(i: Incident) {
    const t = store.tech(i.assignedWorkerId);
    const color = priorityColor(i.priority);
    const idx = i.status === 'escalated' ? 3 : i.status === 'queued' ? 1 : STATUS_STEPS.indexOf(i.status as any);
    const actions = store.actions.filter((a) => a.incidentId === i.incidentId);
    return h(
      'div.summary',
      { style: { borderColor: `${color}88` } },
      h('div.summary-head', h('span.prio', { style: { color, borderColor: color } }, i.priority), h('b', i.code), h('span', typeLabel(i.incidentType)), h('span.muted', `· ${resourceName(i.resourceId)}`)),
      h('div.pipeline', STATUS_STEPS.map((s, k) => h(`span.pip${k < idx ? '.done' : ''}${k === idx ? '.now' : ''}${i.status === 'escalated' && k === idx ? '.bad' : ''}`, { title: s }))),
      h('div.summary-status', i.status === 'escalated' ? h('b', { style: { color: COLORS.critical } }, 'ESCALATED — ADMIN ACTION NEEDED') : h('b', statusLabel(i.status).toUpperCase())),
      i.rootCause ? h('div.kv2', h('span', 'ROOT CAUSE'), h('div', i.rootCause)) : null,
      h('div.kv2', h('span', 'TECHNICIAN'), h('div', t ? `Worker ${t.workerId}, ${t.name} — ${t.jobTitle}` : i.status === 'queued' ? `Queued — ${i.queueReason ?? ''}` : 'Not assigned yet')),
      actions.length ? h('div.kv2', h('span', 'RECOVERY'), h('div', actions.map((a) => h('div', `${a.succeeded ? '✓' : '✕'} ${a.result} `, a.aiExecuted ? h('span.ai-badge', `AI · on behalf of W${a.onBehalfOfWorkerId ?? '?'}`) : null)))) : null,
      i.verificationResult ? h('div.kv2', h('span', 'VERIFIED'), h('div', i.verificationResult)) : null,
    );
  }

  private eventRow(e: AgentEvent) {
    const meta = AGENT_META[e.agent] ?? AGENT_META.system;
    const key = String(e.eventId);
    const fresh = !this.seenEvents.has(key);
    this.seenEvents.add(key);
    const detail = e.detail ? pretty(e.detail) : '';
    const row = h(
      `div.ev.k-${e.kind}${fresh ? '.fresh' : ''}`,
      { style: { '--agent': meta.color } as any },
      h('div.ev-rail', h('span.ev-icon', meta.icon)),
      h(
        'div.ev-body',
        h('div.ev-meta', h('span.ev-agent', meta.label), h('span.ev-kind', KIND_LABEL[e.kind] ?? e.kind), h('span.muted', ago(e.createdAt))),
        h('div.ev-summary', e.summary),
        detail ? h('details.ev-detail', h('summary', e.kind === 'tool_call' ? 'arguments' : 'details'), h('pre', detail)) : null,
      ),
    );
    return row;
  }
}

function pretty(s: string) {
  try {
    return JSON.stringify(JSON.parse(s), null, 2).slice(0, 2500);
  } catch {
    return s.slice(0, 2500);
  }
}
