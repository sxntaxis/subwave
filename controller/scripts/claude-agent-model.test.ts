// `claude-agent` provider — the AI SDK LanguageModelV4 over the Claude Agent SDK
// (llm/internal/provider/claude-agent-model.ts).
//
// What is pinned, each a different way the provider can be dead or dangerous:
//   - ONE STEP PER CALL: a tool_use for a station tool ends the query and comes
//     back as an AI SDK tool-call (not provider-executed), so the AI SDK — not
//     Claude Code — runs `search_library`/`done`, as on every other provider;
//   - ISOLATION: Claude Code's built-in tools are off, no settings/CLAUDE.md are
//     loaded, nothing is persisted, and only the station's MCP tools are allowed;
//   - the transcript replay carries prior tool calls and results;
//   - a forced tool_choice becomes an instruction (the SDK has no channel);
//   - structured output maps to the SDK's json_schema outputFormat;
//   - credentials: a setup-token is never shadowed by a stray API key, and an
//     explicit key always wins;
//   - SDK errors surface with a status the failover classifiers understand.
//
// No credentials, no subprocess: the SDK is injected.

import assert from 'node:assert/strict';
import test from 'node:test';
import { generateText, tool, stepCountIs } from 'ai';
import { z } from 'zod';
import {
  createClaudeAgentModel,
  renderPrompt,
  planTools,
  textToolCalls,
  childEnv,
  zodShapeFor,
  type AgentSdk,
} from '../src/llm/internal/provider/claude-agent-model.js';
import { isQuotaOrAuthError, isUpstreamOverloaded } from '../src/llm/internal/core/pure.js';

type Msg = Record<string, unknown>;
interface Call { prompt: string; options: Record<string, unknown> }

// A fake SDK whose query() replays a scripted message list per call.
function fakeSdk(script: Msg[][]): { sdk: () => Promise<AgentSdk>; calls: Call[]; servers: Msg[] } {
  const calls: Call[] = [];
  const servers: Msg[] = [];
  let i = 0;
  const sdk: AgentSdk = {
    createSdkMcpServer(options) { servers.push(options); return { type: 'sdk', name: options.name, instance: {} }; },
    query({ prompt, options }) {
      calls.push({ prompt, options });
      const msgs = script[i++] || [];
      let idx = 0;
      return {
        [Symbol.asyncIterator]() { return this; },
        async next() { return idx < msgs.length ? { value: msgs[idx++], done: false } : { value: undefined, done: true }; },
        async return() { idx = msgs.length; return { value: undefined, done: true }; },
      } as unknown as AsyncIterable<Msg> & { return: () => Promise<unknown> };
    },
  };
  return { sdk: async () => sdk, calls, servers };
}

const assistant = (content: Msg[], extra: Msg = {}): Msg => ({
  type: 'assistant', parent_tool_use_id: null,
  message: { id: 'msg_1', content, usage: { input_tokens: 10, output_tokens: 5 } }, ...extra,
});
const success = (result: string, extra: Msg = {}): Msg => ({
  type: 'result', subtype: 'success', result, stop_reason: 'end_turn',
  usage: { input_tokens: 20, output_tokens: 7, cache_read_input_tokens: 3 }, ...extra,
});

test('a one-shot text call is sent as the bare prompt, with the station system prompt', async () => {
  const f = fakeSdk([[assistant([{ type: 'text', text: 'Hola' }]), success('Hola')]]);
  const out = await generateText({
    model: createClaudeAgentModel('sonnet', { sdk: f.sdk, env: {} }),
    system: 'You are the DJ.',
    prompt: 'Say hi.',
  });
  assert.equal(out.text, 'Hola');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].prompt, 'Say hi.');
  const o = f.calls[0].options;
  assert.equal(o.model, 'sonnet');
  assert.equal(o.systemPrompt, 'You are the DJ.');
  assert.equal(o.maxTurns, 1);
  assert.equal(out.usage.inputTokens, 23);
  assert.equal(out.usage.outputTokens, 7);
});

test('Claude Code is isolated: no built-in tools, no settings, no persistence, own config dir', async () => {
  const f = fakeSdk([[success('ok')]]);
  await generateText({ model: createClaudeAgentModel('haiku', { sdk: f.sdk, env: { HOME: '/home/x' } }), prompt: 'x' });
  const o = f.calls[0].options;
  assert.deepEqual(o.tools, []);
  assert.deepEqual(o.settingSources, []);
  assert.equal(o.persistSession, false);
  assert.equal(o.permissionMode, 'dontAsk');
  assert.equal(o.mcpServers, undefined, 'no MCP server when no tools are offered');
  const env = o.env as Record<string, string>;
  assert.match(env.CLAUDE_CONFIG_DIR, /subwave-claude-agent/);
  assert.equal(env.HOME, '/home/x');
});

test('a station tool call ends the step and is executed by the AI SDK, then the transcript replays it', async () => {
  const f = fakeSdk([
    [
      assistant([{ type: 'text', text: 'Let me look.' }]),
      assistant([{ type: 'tool_use', id: 'toolu_1', name: 'mcp__subwave__search_library', input: { query: 'dub' } }]),
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] } },
      // Anything after the tool results must never be read.
      assistant([{ type: 'text', text: 'SHOULD NOT APPEAR' }]),
    ],
    [assistant([{ type: 'tool_use', id: 'toolu_2', name: 'mcp__subwave__done', input: { id: 't42', reason: 'deep' } }]),
      { type: 'user', message: { content: [] } }],
    [success('Picked.')],
  ]);
  const executed: string[] = [];
  const out = await generateText({
    model: createClaudeAgentModel('sonnet', { sdk: f.sdk, env: {} }),
    system: 'Pick a track.',
    prompt: 'A track just started.',
    tools: {
      search_library: tool({
        description: 'Search the library',
        inputSchema: z.object({ query: z.string() }),
        execute: async ({ query }) => { executed.push(`search:${query}`); return [{ id: 't42', title: 'King Tubby' }]; },
      }),
      done: tool({
        description: 'Commit the pick',
        inputSchema: z.object({ id: z.string(), reason: z.string() }),
        execute: async ({ id }) => { executed.push(`done:${id}`); return { ok: true }; },
      }),
    },
    stopWhen: stepCountIs(5),
  });
  assert.deepEqual(executed, ['search:dub', 'done:t42']);
  assert.equal(out.text, 'Picked.');
  assert.ok(!JSON.stringify(out.steps).includes('SHOULD NOT APPEAR'));

  // Step 1: the tools are exposed as MCP tools and only they are allowed.
  const o1 = f.calls[0].options;
  assert.deepEqual(o1.allowedTools, ['mcp__subwave__search_library', 'mcp__subwave__done']);
  assert.equal(o1.strictMcpConfig, true);
  assert.equal(o1.maxTurns, 1, 'one request per step: the turn ends before tool results go back');
  const server = f.servers[0];
  assert.equal(server.name, 'subwave');
  assert.equal(server.alwaysLoad, true);
  const mcpTools = server.tools as Array<{ name: string; inputSchema: Record<string, unknown>; handler: () => Promise<unknown> }>;
  assert.deepEqual(mcpTools.map(t => t.name), ['search_library', 'done']);
  assert.deepEqual(Object.keys(mcpTools[0].inputSchema), ['query']);
  // The MCP handler must never do the work itself.
  await mcpTools[0].handler();
  assert.deepEqual(executed, ['search:dub', 'done:t42']);

  // Step 2 replays step 1's call and its result.
  const p2 = f.calls[1].prompt;
  assert.match(p2, /<user>\nA track just started\.\n<\/user>/);
  assert.match(p2, /<tool_call id="toolu_1" name="search_library">\{"query":"dub"\}<\/tool_call>/);
  assert.match(p2, /<tool_result id="toolu_1" name="search_library">\n\[\{"id":"t42","title":"King Tubby"\}\]/);
});

test('parallel tool calls in one turn all come back', async () => {
  const f = fakeSdk([[
    assistant([{ type: 'tool_use', id: 'a', name: 'mcp__subwave__x', input: { n: 1 } }]),
    assistant([{ type: 'tool_use', id: 'b', name: 'mcp__subwave__x', input: { n: 2 } }]),
    { type: 'user', message: { content: [] } },
  ]]);
  const model = createClaudeAgentModel('sonnet', { sdk: f.sdk, env: {} });
  const r = await model.doGenerate({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
    tools: [{ type: 'function', name: 'x', description: 'x', inputSchema: { type: 'object', properties: { n: { type: 'number' } } } }],
  });
  const calls = r.content.filter(c => c.type === 'tool-call');
  assert.equal(calls.length, 2);
  assert.equal(r.finishReason.unified, 'tool-calls');
});

test('a forced tool_choice becomes an instruction and narrows the offered tools', () => {
  const tools = [
    { type: 'function' as const, name: 'search', inputSchema: { type: 'object' as const } },
    { type: 'function' as const, name: 'done', inputSchema: { type: 'object' as const } },
  ];
  const forced = planTools({ tools, toolChoice: { type: 'tool', toolName: 'done' } });
  assert.deepEqual(forced.tools.map(t => t.name), ['done']);
  assert.match(forced.instruction, /must respond now by calling the `done` tool/);
  const required = planTools({ tools, toolChoice: { type: 'required' } });
  assert.equal(required.tools.length, 2);
  assert.match(required.instruction, /must respond now by calling one of the available tools/);
  assert.equal(planTools({ tools, toolChoice: { type: 'none' } }).tools.length, 0);
});

test('a call the model WROTE as text is recovered when it names an offered tool', () => {
  const offered = new Set(['done']);
  assert.deepEqual(
    textToolCalls('ok <tool_call name="done">{"id":"t1"}</tool_call>', offered),
    [{ toolName: 'done', input: '{"id":"t1"}' }],
  );
  assert.deepEqual(textToolCalls('<tool_call name="rm">{}</tool_call>', offered), []);
  assert.deepEqual(textToolCalls('<tool_call name="done">not json</tool_call>', offered), []);
});

test('structured output rides the SDK json_schema outputFormat', async () => {
  const f = fakeSdk([[success('', { structured_output: { mood: 'late-night' } })]]);
  const model = createClaudeAgentModel('sonnet', { sdk: f.sdk, env: {} });
  const schema = { type: 'object' as const, properties: { mood: { type: 'string' as const } }, required: ['mood'] };
  const r = await model.doGenerate({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'mood?' }] }],
    responseFormat: { type: 'json', schema },
  });
  assert.deepEqual(f.calls[0].options.outputFormat, { type: 'json_schema', schema });
  assert.deepEqual(r.content, [{ type: 'text', text: '{"mood":"late-night"}' }]);
});

test('reasoning toggle maps to effort', async () => {
  const f = fakeSdk([[success('a')], [success('b')]]);
  await generateText({ model: createClaudeAgentModel('opus', { sdk: f.sdk, env: {}, reasoning: true }), prompt: 'x' });
  await generateText({ model: createClaudeAgentModel('opus', { sdk: f.sdk, env: {} }), prompt: 'x' });
  assert.equal(f.calls[0].options.effort, 'high');
  assert.equal(f.calls[1].options.effort, 'low');
});

test('credentials: setup-token beats a stray API key; an explicit key beats both', () => {
  const both = { ANTHROPIC_API_KEY: 'sk-stray', CLAUDE_CODE_OAUTH_TOKEN: 'oat-plan', PATH: '/bin' };
  const plan = childEnv(both, undefined, '/c');
  assert.equal(plan.ANTHROPIC_API_KEY, undefined);
  assert.equal(plan.CLAUDE_CODE_OAUTH_TOKEN, 'oat-plan');
  assert.equal(plan.PATH, '/bin');
  const keyed = childEnv(both, 'sk-explicit', '/c');
  assert.equal(keyed.ANTHROPIC_API_KEY, 'sk-explicit');
  assert.equal(keyed.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  const apiOnly = childEnv({ ANTHROPIC_API_KEY: 'sk-env' }, undefined, '/c');
  assert.equal(apiOnly.ANTHROPIC_API_KEY, 'sk-env');
});

test('SDK errors carry a status the failover classifiers already read', async () => {
  for (const [code, check] of [
    ['authentication_failed', isQuotaOrAuthError],
    ['billing_error', isQuotaOrAuthError],
    ['rate_limit', isQuotaOrAuthError],
    ['overloaded', isUpstreamOverloaded],
  ] as const) {
    const f = fakeSdk([[assistant([{ type: 'text', text: 'nope' }], { error: code })]]);
    const model = createClaudeAgentModel('sonnet', { sdk: f.sdk, env: {} });
    await assert.rejects(
      model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err: unknown) => { assert.ok(check(err as never), `${code} should classify`); return true; },
    );
  }
});

test('a rate-limit retry inside Claude Code fails fast so the station can route it', async () => {
  const f = fakeSdk([[{ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 30000, error_status: 429, error: 'rate_limit' }, success('late')]]);
  const model = createClaudeAgentModel('sonnet', { sdk: f.sdk, env: {} });
  await assert.rejects(
    model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
    (err: unknown) => { assert.equal((err as { statusCode?: number }).statusCode, 429); assert.ok(isQuotaOrAuthError(err as never)); return true; },
  );
  // An overload retry is left to Claude Code's own short retry.
  const g = fakeSdk([[{ type: 'system', subtype: 'api_retry', error: 'overloaded', error_status: 529 }, success('ok')]]);
  const r = await createClaudeAgentModel('sonnet', { sdk: g.sdk, env: {} }).doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] });
  assert.deepEqual(r.content, [{ type: 'text', text: 'ok' }]);
});

test('the transcript replays tool results from tool messages and keeps system out of the prompt', () => {
  const r = renderPrompt([
    { role: 'system', content: 'SYS' },
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: { q: 'a' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'search', output: { type: 'error-text', value: 'boom' } }] },
  ]);
  assert.equal(r.system, 'SYS');
  assert.ok(!r.prompt.includes('SYS'));
  assert.match(r.prompt, /<tool_result id="c1" name="search">\nboom\n<\/tool_result>/);
});

test('JSON Schema converts to a zod shape, and an unreadable schema degrades to an open object', () => {
  const shape = zodShapeFor({ type: 'object', properties: { id: { type: 'string' }, n: { type: 'number' } }, required: ['id'] });
  assert.deepEqual(Object.keys(shape).sort(), ['id', 'n']);
  assert.deepEqual(zodShapeFor({ type: 'string' }), {});
});
