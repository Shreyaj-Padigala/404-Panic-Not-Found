// Nemotron chat models per role (NVIDIA's OpenAI-compatible API).
//
// - One shared rate limiter for the whole runtime (free tier: 40 requests/min per key).
// - Fallback at the HTTP layer: if a model is rate-limited, overloaded or unavailable, the same
//   request is retried on the next model in MODEL_FALLBACKS (so tool calling keeps working).
// - Thinking (reasoning) can be switched per role: off for live phone turns, on for remediation.
import { ChatOpenAI } from '@langchain/openai';
import { config } from './config.ts';

export type Role = 'voice' | 'agents' | 'remediation';

const roleModel: Record<Role, string> = {
  voice: config.MODEL_VOICE,
  agents: config.MODEL_AGENTS,
  remediation: config.MODEL_REMEDIATION,
};
const roleThinking: Record<Role, boolean> = {
  voice: false, // spoken replies must be fast
  agents: config.AGENT_THINKING, // during the call
  remediation: true, // after the call: changes real infrastructure
};
const fallbacks = config.MODEL_FALLBACKS.split(',').map((s) => s.trim()).filter(Boolean);

// ------------------------------------------------------------------ rate limiter (sliding window)
const WINDOW_MS = 60_000;
const sent: number[] = [];
async function acquire(): Promise<void> {
  for (;;) {
    const now = Date.now();
    while (sent.length && now - sent[0] > WINDOW_MS) sent.shift();
    if (sent.length < config.LLM_MAX_RPM) {
      sent.push(now);
      return;
    }
    await new Promise((r) => setTimeout(r, WINDOW_MS - (now - sent[0]) + 50));
  }
}

export type ModelUsage = { requested: string; served: string; ms: number };
export const usageLog: ModelUsage[] = [];

/** fetch wrapper: rate limit + model fallback on 404/429/5xx. */
async function nemotronFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
  if (!body?.model) {
    await acquire();
    return fetch(input, init);
  }
  const requested: string = body.model;
  const chain = [requested, ...fallbacks.filter((m) => m !== requested)];
  let last: Response | undefined;
  for (const model of chain) {
    await acquire();
    const started = Date.now();
    const res = await fetch(input, { ...init, body: JSON.stringify({ ...body, model }) });
    if (res.ok) {
      usageLog.push({ requested, served: model, ms: Date.now() - started });
      if (model !== requested) console.warn(`[llm] ${requested} unavailable (HTTP ${last?.status}); served by fallback ${model}`);
      return res;
    }
    if (![404, 408, 429, 500, 502, 503, 504].includes(res.status)) return res; // real request error: don't mask it
    last = res;
    if (res.status === 429) await new Promise((r) => setTimeout(r, 1500));
  }
  return last!;
}

const cache = new Map<string, ChatOpenAI>();

/** Chat model for a role. `thinking` overrides the role default. */
export function chatModel(role: Role, opts: { thinking?: boolean; maxTokens?: number; temperature?: number } = {}): ChatOpenAI {
  const thinking = opts.thinking ?? roleThinking[role];
  const key = `${role}:${thinking}:${opts.maxTokens}:${opts.temperature}`;
  let m = cache.get(key);
  if (!m) {
    m = new ChatOpenAI({
      model: roleModel[role],
      apiKey: config.NVIDIA_API_KEY,
      temperature: opts.temperature ?? 0.2,
      maxTokens: opts.maxTokens ?? (thinking ? 4096 : 1500),
      maxRetries: 2,
      timeout: 120_000,
      useResponsesApi: false,
      configuration: { baseURL: config.NVIDIA_BASE_URL, fetch: nemotronFetch },
      modelKwargs: { chat_template_kwargs: { enable_thinking: thinking } },
    });
    cache.set(key, m);
  }
  return m;
}

export const modelName = (role: Role) => roleModel[role];
