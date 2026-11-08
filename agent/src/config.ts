// Runtime configuration from agent/.env (git-ignored). Validated at startup.
import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  // SpacetimeDB
  STDB_URL: z.string().default('https://maincloud.spacetimedb.com'),
  STDB_DB: z.string().default('panic-not-found-hackutd'),
  STDB_TOKEN_FILE: z.string().default('.service-token'),

  // Docker on the EC2 host. DOCKER_HOST=ssh://ec2-user@<ip> (or empty for the local Docker socket).
  DOCKER_HOST: z.string().optional(),
  SSH_KEY_PATH: z.string().optional(),

  // AWS (read-only key for CloudWatch MCP)
  AWS_REGION: z.string().default('us-east-1'),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  CLOUDWATCH_ENABLED: z.string().default('true').transform((v) => v !== 'false'),
  CLOUDWATCH_MCP_COMMAND: z.string().default('uvx'),
  CLOUDWATCH_MCP_PACKAGE: z.string().default('awslabs.cloudwatch-mcp-server@0.3.1'),

  // NVIDIA Nemotron
  NVIDIA_API_KEY: z.string().min(1, 'NVIDIA_API_KEY is required'),
  NVIDIA_BASE_URL: z.string().default('https://integrate.api.nvidia.com/v1'),
  MODEL_VOICE: z.string().default('nvidia/nemotron-3.5-lightning-30b-a3b'),
  MODEL_AGENTS: z.string().default('nvidia/nemotron-3.5-super-vl-120b-a12b'),
  MODEL_REMEDIATION: z.string().default('nvidia/nemotron-3-ultra-550b-a55b'),
  /** Comma-separated fallback chain used when a model is rate-limited or unavailable. */
  MODEL_FALLBACKS: z.string().default('nvidia/nemotron-3.5-super-vl-120b-a12b,nvidia/nemotron-3-super-120b-a12b,nvidia/nemotron-3.5-lightning-30b-a3b'),
  AGENT_THINKING: bool, // reasoning for in-call agents (slower, deeper)
  LLM_MAX_RPM: z.coerce.number().int().positive().default(30),

  // Phone + chat server (exposed to Twilio through ngrok)
  PORT: z.coerce.number().int().positive().default(8787),
  PUBLIC_BASE_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? (/^https?:\/\//.test(v.trim()) ? v.trim() : `https://${v.trim()}`).replace(/\/+$/, '') : undefined)), // e.g. https://your-name.ngrok-free.dev
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_PHONE_NUMBER: z.string().optional(),
  TWILIO_VALIDATE_SIGNATURE: z.string().default('true').transform((v) => v !== 'false'),

  // Cartesia text-to-speech (falls back to Twilio's built-in voice if unavailable)
  CARTESIA_API_KEY: z.string().optional(),
  CARTESIA_VOICE_ID: z.string().default('a0e99841-438c-4a64-b679-ae501e7d6091'),
  CARTESIA_MODEL: z.string().default('sonic-latest'), // 'sonic-2' was sunsetted by Cartesia
  CARTESIA_VERSION: z.string().default('2025-04-16'),
  CARTESIA_URL: z.string().default('https://api.cartesia.ai/tts/bytes'),

  // Email (Gmail SMTP + app password)
  GMAIL_USER: z.string().optional().transform((v) => v?.trim() || undefined),
  GMAIL_APP_PASSWORD: z.string().optional().transform((v) => v?.replace(/\s+/g, '') || undefined), // Google shows it with spaces
  ADMIN_EMAIL: z.string().default('shreyajpadigala@gmail.com'),
  /** Extra comma-separated recipients for warning emails (optional). */
  EMAIL_EXTRA_RECIPIENTS: z.string().default(''),

  // Telemetry
  TELEMETRY_INTERVAL_SEC: z.coerce.number().positive().default(5),
  COMPUTE_RESOURCES: z.string().default('compute-1,compute-2'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid agent/.env configuration:');
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}
export const config = parsed.data;
export const computeResources = config.COMPUTE_RESOURCES.split(',').map((s) => s.trim()).filter(Boolean);
