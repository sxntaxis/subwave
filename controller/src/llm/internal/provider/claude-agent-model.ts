// `claude-agent` provider: an AI SDK LanguageModelV4 over the Claude Agent SDK
// (Claude Code packaged as a library). It is the Claude counterpart of a
// subscription-backed provider: the station's existing agent loop, tools and
// failover stay exactly as they are, and only the transport changes.
//
// The adapter is deliberately ONE MODEL STEP per call. The AI SDK owns the tool
// loop (generateText / ToolLoopAgent executes `search_library`, `done`, …), so
// each doGenerate starts a fresh, stateless Agent SDK query and stops it the
// moment the model asks for a tool:
//   • every station tool is exposed as an in-process MCP tool whose handler has
//     no side effect — the real execution happens in the AI SDK, as with every
//     other provider;
//   • Claude Code's own built-in tools (Bash, Read, Edit, WebFetch …) are all
//     switched off (`tools: []`), no settings/CLAUDE.md/skills are loaded
//     (`settingSources: []`), and nothing is persisted (`persistSession: false`);
//   • the conversation so far is replayed as a tagged transcript, because the
//     Agent SDK has no way to be handed a foreign assistant/tool history.
//
// Credentials are whatever the operator gave Claude Code: an Anthropic API key
// (settings key or ANTHROPIC_API_KEY) or, for an operator's OWN station only, a
// long-lived token from `claude setup-token` (CLAUDE_CODE_OAUTH_TOKEN). Nothing
// here implements a login flow. See docs/claude-agent.md.

import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type {
  JSONSchema7,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
  SharedV4Warning,
} from '@ai-sdk/provider';

export const CLAUDE_AGENT_PROVIDER = 'claude-agent';
// The in-process MCP server's name. Claude sees each tool as
// `mcp__subwave__<name>`; the AI SDK only ever sees the bare name.
export const MCP_SERVER = 'subwave';
const MCP_PREFIX = `mcp__${MCP_SERVER}__`;
// One model step must fit inside the agent's shared wall clock; the strategy
// layer's own deadline still applies on top of this.
const DEFAULT_TIMEOUT_MS = 120_000;

// Aliases Claude Code resolves itself, then current full ids. The list only
// feeds the admin model picker — any id Claude Code accepts works.
export const CLAUDE_AGENT_MODELS = [
  'sonnet', 'opus', 'haiku',
  'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5',
];

type Obj = Record<string, unknown>;

export class ClaudeAgentError extends Error {
  code: string;
  statusCode?: number;
  constructor(code: string, message: string, statusCode?: number) {
    super(message);
    this.name = 'ClaudeAgentError';
    this.code = code;
    if (statusCode != null) this.statusCode = statusCode;
  }
}

// Assistant-message error codes from the Agent SDK → a status + wording that
// the existing failover classifiers (core/pure.ts) already understand, so no
// classifier has to learn a provider name.
const ERROR_MAP: Record<string, { status: number; message: string }> = {
  authentication_failed: { status: 401, message: 'Claude Agent authentication failed' },
  oauth_org_not_allowed: { status: 403, message: 'Claude Agent: forbidden for this organization' },
  account_on_hold: { status: 403, message: 'Claude Agent: account forbidden (on hold)' },
  verification_required: { status: 403, message: 'Claude Agent: forbidden until verified' },
  billing_error: { status: 402, message: 'Claude Agent: payment required (billing error)' },
  rate_limit: { status: 429, message: 'Claude Agent rate limit or usage limit reached' },
  overloaded: { status: 529, message: 'Claude Agent upstream overloaded' },
  model_not_found: { status: 404, message: 'Claude Agent: model not found' },
  invalid_request: { status: 400, message: 'Claude Agent: invalid request' },
  max_output_tokens: { status: 400, message: 'Claude Agent: max output tokens reached' },
  server_error: { status: 500, message: 'Claude Agent upstream error' },
};

// Retries Claude Code would otherwise sit through inside one step. Overload and
// server errors keep its own short retry; the step deadline still bounds them.
const FAIL_FAST = new Set(['rate_limit', 'authentication_failed', 'billing_error', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required']);

export function errorFor(code: string, detail?: string): ClaudeAgentError {
  const known = ERROR_MAP[code];
  const message = known ? known.message : `Claude Agent error (${code})`;
  return new ClaudeAgentError(code, detail ? `${message}: ${detail.slice(0, 200)}` : message, known?.status ?? 500);
}

// ---------------------------------------------------------------------------
// Prompt rendering
// ---------------------------------------------------------------------------

function toolOutputText(output: Obj): string {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return String(output.value ?? '');
    case 'json':
    case 'error-json':
      return JSON.stringify(output.value);
    case 'execution-denied':
      return String(output.reason || 'Tool execution denied');
    case 'content':
      return Array.isArray(output.value)
        ? output.value.map((p: Obj) => (p.type === 'text' ? String(p.text ?? '') : `[${String(p.type)}]`)).join('\n')
        : '';
    default:
      return '';
  }
}

const escapeAttr = (s: string) => s.replace(/[&"<>]/g, c => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }[c] as string));

export interface RenderedPrompt {
  system: string;
  prompt: string;
}

// System messages become the system prompt; everything else becomes ONE user
// prompt. A plain single user turn is sent as-is, so a one-shot text call reads
// exactly like it does on every other provider.
export function renderPrompt(prompt: LanguageModelV4CallOptions['prompt']): RenderedPrompt {
  const system: string[] = [];
  const turns: string[] = [];
  let onlyUserText: string[] | null = [];
  for (const message of prompt) {
    if (message.role === 'system') {
      system.push(message.content);
      continue;
    }
    if (message.role === 'user') {
      const text = message.content
        .map(part => (part.type === 'text' ? part.text : `[${part.mediaType} file omitted]`))
        .join('\n');
      if (onlyUserText) onlyUserText.push(text);
      turns.push(`<user>\n${text}\n</user>`);
      continue;
    }
    onlyUserText = null;
    if (message.role === 'assistant') {
      const lines: string[] = [];
      for (const part of message.content) {
        if (part.type === 'text' && part.text.trim()) lines.push(part.text);
        else if (part.type === 'tool-call') {
          const input = typeof part.input === 'string' ? part.input : JSON.stringify(part.input);
          lines.push(`<tool_call id="${escapeAttr(part.toolCallId)}" name="${escapeAttr(part.toolName)}">${input}</tool_call>`);
        } else if (part.type === 'tool-result') {
          lines.push(`<tool_result id="${escapeAttr(part.toolCallId)}" name="${escapeAttr(part.toolName)}">\n${toolOutputText(part.output as Obj)}\n</tool_result>`);
        }
      }
      if (lines.length) turns.push(`<assistant>\n${lines.join('\n')}\n</assistant>`);
      continue;
    }
    // role === 'tool'
    for (const part of message.content) {
      if (part.type !== 'tool-result') continue;
      turns.push(`<tool_result id="${escapeAttr(part.toolCallId)}" name="${escapeAttr(part.toolName)}">\n${toolOutputText(part.output as Obj)}\n</tool_result>`);
    }
  }
  if (onlyUserText && onlyUserText.length) {
    return { system: system.join('\n\n'), prompt: onlyUserText.join('\n\n') };
  }
  const preface = 'The conversation so far, oldest first. <tool_call> entries are tool calls you already made and <tool_result> entries are what those tools returned. Continue as the assistant from the end.';
  return { system: system.join('\n\n'), prompt: `${preface}\n\n${turns.join('\n\n')}` };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export interface ToolPlan {
  tools: LanguageModelV4FunctionTool[];
  // Extra system instruction standing in for a forced tool_choice, which the
  // Agent SDK has no channel for.
  instruction: string;
  warnings: SharedV4Warning[];
}

export function planTools(options: Pick<LanguageModelV4CallOptions, 'tools' | 'toolChoice'>): ToolPlan {
  const warnings: SharedV4Warning[] = [];
  let tools: LanguageModelV4FunctionTool[] = [];
  for (const tool of options.tools || []) {
    if (tool.type === 'function') tools.push(tool);
    else warnings.push({ type: 'unsupported', feature: `provider tool ${tool.id}` });
  }
  const choice = options.toolChoice;
  let instruction = '';
  if (!tools.length || choice?.type === 'none') {
    return { tools: [], instruction: '', warnings };
  }
  if (choice?.type === 'tool') {
    tools = tools.filter(t => t.name === choice.toolName);
    if (tools.length) instruction = `You must respond now by calling the \`${choice.toolName}\` tool. Do not answer in plain text.`;
  } else if (choice?.type === 'required') {
    instruction = 'You must respond now by calling one of the available tools. Do not answer in plain text.';
  }
  instruction = [
    instruction,
    `Your tools are named ${MCP_PREFIX}<name>; the transcript refers to them by <name> alone. Call them through the tool interface, never by writing <tool_call> tags as text.`,
  ].filter(Boolean).join('\n');
  return { tools, instruction, warnings };
}

// JSON Schema → the zod raw shape the Agent SDK's MCP helper takes. The SDK
// turns it straight back into JSON Schema for the model; anything zod cannot
// read degrades to an open object so the tool still loads.
export function zodShapeFor(schema: JSONSchema7 | undefined): Record<string, z.ZodType> {
  try {
    const t = z.fromJSONSchema((schema || { type: 'object' }) as Parameters<typeof z.fromJSONSchema>[0]);
    if (t instanceof z.ZodObject) return t.shape as Record<string, z.ZodType>;
  } catch { /* fall through */ }
  return {};
}

// The model sometimes imitates the transcript and WRITES a call instead of
// making one. When it names an offered tool with parseable JSON, honour it.
const TEXT_CALL_RE = /<tool_call(?:\s+id="[^"]*")?\s+name="([^"]+)"(?:\s+id="[^"]*")?\s*>([\s\S]*?)<\/tool_call>/g;

export function textToolCalls(text: string, offered: Set<string>): Array<{ toolName: string; input: string }> {
  const calls: Array<{ toolName: string; input: string }> = [];
  for (const m of text.matchAll(TEXT_CALL_RE)) {
    const name = m[1].startsWith(MCP_PREFIX) ? m[1].slice(MCP_PREFIX.length) : m[1];
    if (!offered.has(name)) continue;
    try {
      const input = JSON.parse(m[2].trim() || '{}');
      if (input && typeof input === 'object' && !Array.isArray(input)) calls.push({ toolName: name, input: JSON.stringify(input) });
    } catch { /* not a call */ }
  }
  return calls;
}

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

// The subset of the Agent SDK this adapter uses, injectable for tests.
export interface AgentSdk {
  query(params: { prompt: string; options: Obj }): AsyncIterable<Obj> & { return?: (v?: unknown) => Promise<unknown> };
  createSdkMcpServer(options: Obj): unknown;
}

export interface ClaudeAgentModelOptions {
  apiKey?: string;
  reasoning?: boolean;
  timeoutMs?: number;
  sdk?: () => Promise<AgentSdk>;
  env?: NodeJS.ProcessEnv;
}

// Child environment. An explicit key wins; otherwise a setup-token
// (CLAUDE_CODE_OAUTH_TOKEN) is preferred over a stray ANTHROPIC_API_KEY that
// the `anthropic` provider may have left in the environment, so choosing the
// plan never silently bills the API. Claude Code keeps its own config out of
// the operator's home.
export function childEnv(base: NodeJS.ProcessEnv, apiKey: string | undefined, configDir: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base, CLAUDE_CONFIG_DIR: configDir, CLAUDE_AGENT_SDK_CLIENT_APP: 'subwave' };
  if (apiKey) {
    env.ANTHROPIC_API_KEY = apiKey;
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
  } else if (env.CLAUDE_CODE_OAUTH_TOKEN) {
    delete env.ANTHROPIC_API_KEY;
  }
  return env;
}

function workDir(): string {
  const dir = path.join(tmpdir(), 'subwave-claude-agent');
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* exists */ }
  return dir;
}

const loadSdk = async (): Promise<AgentSdk> =>
  (await import('@anthropic-ai/claude-agent-sdk')) as unknown as AgentSdk;

function n(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function usageOf(u: Obj | undefined): LanguageModelV4GenerateResult['usage'] {
  const usage = u || {};
  const fresh = n(usage.input_tokens);
  const cacheRead = n(usage.cache_read_input_tokens);
  const cacheWrite = n(usage.cache_creation_input_tokens);
  const total = fresh != null ? fresh + (cacheRead || 0) + (cacheWrite || 0) : undefined;
  return {
    inputTokens: { total, noCache: fresh, cacheRead, cacheWrite },
    outputTokens: { total: n(usage.output_tokens), text: undefined, reasoning: undefined },
  };
}

export function createClaudeAgentModel(modelId: string, opts: ClaudeAgentModelOptions = {}): LanguageModelV4 {
  const getSdk = opts.sdk || loadSdk;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const generate = async (options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> => {
    options.abortSignal?.throwIfAborted();
    const sdk = await getSdk();
    const rendered = renderPrompt(options.prompt);
    const toolPlan = planTools(options);
    const warnings: SharedV4Warning[] = [...toolPlan.warnings];
    if (options.temperature != null) warnings.push({ type: 'unsupported', feature: 'temperature' });

    const offered = new Set(toolPlan.tools.map(t => t.name));
    const mcpTools = toolPlan.tools.map(t => ({
      name: t.name,
      description: t.description || t.name,
      inputSchema: zodShapeFor(t.inputSchema),
      // Never executed for real: the AI SDK runs the tool once this step
      // returns. The query is stopped as soon as the call is seen.
      handler: async () => ({ content: [{ type: 'text', text: 'Accepted; the result will arrive in the next turn.' }] }),
    }));

    let outputFormat: Obj | undefined;
    let jsonInstruction = '';
    if (options.responseFormat?.type === 'json') {
      if (options.responseFormat.schema) outputFormat = { type: 'json_schema', schema: options.responseFormat.schema };
      else jsonInstruction = 'Reply with a single JSON value and nothing else.';
    }

    const system = [rendered.system, toolPlan.instruction, jsonInstruction].filter(Boolean).join('\n\n');
    const dir = workDir();
    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    options.abortSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => abortController.abort(), timeoutMs);

    const queryOptions: Obj = {
      model: modelId,
      systemPrompt: system || undefined,
      tools: [],
      settingSources: [],
      persistSession: false,
      cwd: dir,
      env: childEnv(opts.env || process.env, opts.apiKey, path.join(dir, 'config')),
      abortController,
      effort: opts.reasoning ? 'high' : 'low',
      permissionMode: 'dontAsk',
      // Each call is ONE model request: with a tool call the turn ends before
      // Claude Code would send the tool results back, so a step never costs
      // two requests. Structured output still completes inside this turn.
      maxTurns: 1,
      ...(outputFormat ? { outputFormat } : {}),
    };
    if (toolPlan.tools.length) {
      queryOptions.mcpServers = {
        [MCP_SERVER]: sdk.createSdkMcpServer({ name: MCP_SERVER, version: '1.0.0', alwaysLoad: true, tools: mcpTools }),
      };
      queryOptions.allowedTools = toolPlan.tools.map(t => `${MCP_PREFIX}${t.name}`);
      queryOptions.strictMcpConfig = true;
    }

    const content: LanguageModelV4Content[] = [];
    const calls: Array<{ toolCallId: string; toolName: string; input: string }> = [];
    let text = '';
    let usage: Obj | undefined;
    let stopRaw = 'end_turn';
    let structured: unknown;
    let failure: ClaudeAgentError | undefined;

    const q = sdk.query({ prompt: rendered.prompt, options: queryOptions });
    try {
      for await (const msg of q) {
        if (msg.type === 'system' && msg.subtype === 'api_retry' && typeof msg.error === 'string' && FAIL_FAST.has(msg.error)) {
          // Claude Code would back off and retry on its own; a limit or an
          // auth refusal is the station's to route (failover), not to wait on.
          failure = errorFor(msg.error, typeof msg.error_status === 'number' ? `HTTP ${msg.error_status}` : undefined);
          break;
        }
        if (msg.type === 'assistant') {
          if (msg.parent_tool_use_id) continue;
          const m = (msg.message || {}) as Obj;
          if (typeof msg.error === 'string') {
            const detail = Array.isArray(m.content) ? m.content.map((b: Obj) => (b.type === 'text' ? b.text : '')).join(' ') : '';
            failure = errorFor(msg.error, detail);
            break;
          }
          if (m.usage) usage = m.usage as Obj;
          for (const block of (Array.isArray(m.content) ? m.content : []) as Obj[]) {
            if (block.type === 'text' && typeof block.text === 'string') text += block.text;
            else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name.startsWith(MCP_PREFIX)) {
              const toolName = block.name.slice(MCP_PREFIX.length);
              if (!offered.has(toolName)) continue;
              calls.push({ toolCallId: String(block.id || `call_${calls.length}`), toolName, input: JSON.stringify(block.input ?? {}) });
            }
          }
        } else if (msg.type === 'user' && calls.length) {
          // Tool results are being fed back: every call of this turn is in.
          stopRaw = 'tool_use';
          break;
        } else if (msg.type === 'result') {
          if (msg.subtype === 'success') {
            if (!text && typeof msg.result === 'string') text = msg.result;
            structured = msg.structured_output;
            if (msg.usage) usage = msg.usage as Obj;
            stopRaw = calls.length ? 'tool_use' : String(msg.stop_reason || 'end_turn');
          } else if (!calls.length) {
            const errs = Array.isArray(msg.errors) ? (msg.errors as unknown[]).join('; ') : '';
            failure = new ClaudeAgentError(String(msg.subtype), `Claude Agent run failed (${String(msg.subtype)})${errs ? `: ${errs.slice(0, 200)}` : ''}`, 500);
          }
          break;
        }
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        if (options.abortSignal?.aborted) throw options.abortSignal.reason ?? err;
        if (!calls.length) {
          const e = new Error(`Claude Agent step timed out after ${timeoutMs}ms`);
          e.name = 'TimeoutError';
          throw e;
        }
      } else throw err;
    } finally {
      clearTimeout(timer);
      options.abortSignal?.removeEventListener('abort', onAbort);
      if (!abortController.signal.aborted) abortController.abort();
      await q.return?.().catch(() => {});
    }
    if (failure) throw failure;

    if (!calls.length && offered.size && text) {
      for (const c of textToolCalls(text, offered)) calls.push({ toolCallId: `call_${calls.length}`, ...c });
      if (calls.length) text = '';
    }

    if (structured !== undefined && !calls.length) text = JSON.stringify(structured);
    if (text) content.push({ type: 'text', text });
    for (const c of calls) content.push({ type: 'tool-call', toolCallId: c.toolCallId, toolName: c.toolName, input: c.input });

    return {
      content,
      finishReason: { unified: calls.length ? 'tool-calls' : stopRaw === 'max_tokens' ? 'length' : 'stop', raw: calls.length ? 'tool_use' : stopRaw },
      usage: usageOf(usage),
      warnings,
    };
  };

  return {
    specificationVersion: 'v4',
    provider: CLAUDE_AGENT_PROVIDER,
    modelId,
    supportedUrls: {},
    doGenerate: generate,
    async doStream(options) {
      const result = await generate(options);
      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: result.warnings });
          let id = 0;
          for (const part of result.content) {
            if (part.type === 'text') {
              const name = String(id++);
              controller.enqueue({ type: 'text-start', id: name });
              controller.enqueue({ type: 'text-delta', id: name, delta: part.text });
              controller.enqueue({ type: 'text-end', id: name });
            } else if (part.type === 'tool-call') controller.enqueue(part);
          }
          controller.enqueue({ type: 'finish', finishReason: result.finishReason, usage: result.usage });
          controller.close();
        },
      });
      return { stream };
    },
  };
}
