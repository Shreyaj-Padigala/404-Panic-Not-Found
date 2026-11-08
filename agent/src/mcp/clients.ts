// MCP client connections used by the investigation tools:
//   - official AWS CloudWatch MCP server (awslabs.cloudwatch-mcp-server, launched with uvx)
//   - our read-only Docker MCP server (src/mcp/docker-server.ts)
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { appendFileSync, mkdirSync } from 'node:fs';
import { config } from '../config.ts';

// The CloudWatch MCP server reports the real cause of failures (credentials, region, permissions)
// on stderr. Keep it in logs/cloudwatch-mcp.log and the last lines in memory for error messages.
const stderrTail: string[] = [];
function captureStderr(name: McpServerName, transport: StdioClientTransport) {
  mkdirSync('logs', { recursive: true });
  transport.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    appendFileSync(`logs/${name}-mcp.log`, text);
    for (const line of text.split('\n')) if (line.trim()) stderrTail.push(line.trim());
    while (stderrTail.length > 200) stderrTail.shift();
  });
}
function recentServerError(): string {
  // The server logs "... | ERROR | module:func:line - Error in <tool>: <AWS error message>"
  const errs = stderrTail.filter((l) => /\|\s*ERROR\s*\|/.test(l)).map((l) => l.replace(/^.*?\|\s*ERROR\s*\|[^-]*-\s*/, ''));
  return (errs[errs.length - 1] ?? '').replace(/\s+/g, ' ').slice(0, 400);
}

export type McpServerName = 'cloudwatch' | 'docker';
const clients = new Map<McpServerName, Promise<Client>>();
const unavailable = new Map<McpServerName, string>();

function childEnv(extra: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...extra })) if (v != null) env[k] = v;
  return env;
}

async function connect(name: McpServerName): Promise<Client> {
  const transport =
    name === 'docker'
      ? new StdioClientTransport({
          command: process.execPath,
          args: ['--import', 'tsx', fileURLToPath(new URL('./docker-server.ts', import.meta.url))],
          env: childEnv({}),
          stderr: 'inherit',
        })
      : new StdioClientTransport({
          command: config.CLOUDWATCH_MCP_COMMAND,
          args: [config.CLOUDWATCH_MCP_PACKAGE],
          env: childEnv({ AWS_REGION: config.AWS_REGION, FASTMCP_LOG_LEVEL: 'ERROR', NVIDIA_API_KEY: undefined }),
          stderr: 'pipe',
        });
  if (name === 'cloudwatch') captureStderr(name, transport);
  const client = new Client({ name: `panic-agent-${name}`, version: '1.0.0' });
  await client.connect(transport);
  return client;
}

export function mcpUnavailableReason(name: McpServerName): string | undefined {
  if (name === 'cloudwatch' && !config.CLOUDWATCH_ENABLED) return 'CloudWatch MCP disabled (CLOUDWATCH_ENABLED=false)';
  return unavailable.get(name);
}

export async function getMcp(name: McpServerName): Promise<Client> {
  const reason = mcpUnavailableReason(name);
  if (reason) throw new Error(reason);
  let p = clients.get(name);
  if (!p) {
    p = connect(name);
    clients.set(name, p);
    p.catch((e) => {
      clients.delete(name);
      unavailable.set(name, `${name} MCP server failed to start: ${(e as Error).message}`);
    });
  }
  return p;
}

/** Calls an MCP tool and returns its text result (parsed as JSON when possible). */
export async function callMcp(name: McpServerName, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const client = await getMcp(name);
  const res = (await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 60_000 })) as {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
  if (res.isError) {
    const detail = name === 'cloudwatch' ? recentServerError() : '';
    throw new Error(`${text.slice(0, 300) || `${name}.${tool} failed`}${detail ? ` — ${detail}` : ''}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Starts both MCP servers ahead of time (the first `uvx` launch can take a while). */
export async function warmMcp(): Promise<Record<McpServerName, string>> {
  const out = {} as Record<McpServerName, string>;
  await Promise.all(
    (['docker', 'cloudwatch'] as McpServerName[]).map(async (n) => {
      const t = Date.now();
      try {
        await getMcp(n);
        out[n] = `ready in ${((Date.now() - t) / 1000).toFixed(1)}s`;
      } catch (e) {
        out[n] = `unavailable: ${(e as Error).message}`;
      }
    }),
  );
  return out;
}

export async function closeMcp(): Promise<void> {
  for (const p of clients.values()) {
    try {
      await (await p).close();
    } catch {
      /* ignore */
    }
  }
  clients.clear();
}
