# Claude Agent provider

`claude-agent` runs the station's LLM calls through the
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), which is
Claude Code packaged as a library. It sits beside the plain `anthropic` provider:

| | `anthropic` | `claude-agent` |
| --- | --- | --- |
| Transport | Messages API over HTTPS | Claude Code subprocess (bundled with the SDK) |
| Credentials | `ANTHROPIC_API_KEY` | `ANTHROPIC_API_KEY`, or a `claude setup-token` token for your own use |
| Embeddings | none (falls back to OpenAI) | none (set an embedding provider explicitly) |

Everything else stays the same: the DJ agent, its tools, the forced `done` step,
failover, the daily token cap and `/debug` all work as on any other provider.

## How it works

Each AI SDK model call starts one Claude Code query and makes exactly **one**
model request:

- The station's tools (`search_library`, `done`, …) are exposed to Claude as an
  in-process MCP server (`mcp__subwave__<name>`). When Claude calls one, the
  query stops and the call goes back to the AI SDK, which runs the tool, as it
  does for every other provider. The MCP handlers never do the work.
- Claude Code's own tools (Bash, Read, Edit, WebFetch, …) are switched off,
  no settings, `CLAUDE.md`, skills or plugins are loaded, and no session is
  written to disk. Claude Code keeps its config under
  `$TMPDIR/subwave-claude-agent/config`, never in your home directory.
- The conversation so far (earlier tool calls and their results) is replayed as
  a tagged transcript, because the Agent SDK cannot be handed an external
  message history.
- A forced `tool_choice` has no channel in the Agent SDK, so it becomes an
  instruction and the offered tools are narrowed to the forced one.
- Structured output uses the SDK's `json_schema` output format.
- The `llm.reasoning` toggle maps to effort `high` (on) or `low` (off).
- A rate limit, usage limit, auth or billing refusal fails the step at once
  instead of sitting through Claude Code's own back-off, so the station's
  failover decides what happens next.

## Credentials

Pick one. The controller reads them from its environment (the root `.env`
reaches it through `env_file`).

1. **Anthropic API key (recommended).** Set `ANTHROPIC_API_KEY` in the root
   `.env`, or save it with the Anthropic provider's key field in admin Settings.
   Usage is billed to the Console account that owns the key.
2. **Your Claude plan, on your own station only.** Run `claude setup-token` on a
   machine where you are signed in to Claude Code and put the token in the
   root `.env` as `CLAUDE_CODE_OAUTH_TOKEN`. Usage then counts against your
   plan's limits ([Use the Claude Agent SDK with your plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-plan)).
   Anthropic does not allow third parties to offer claude.ai sign-in in their
   own products, so this is for an operator's personal station, not a feature
   to offer other people.

Precedence: a key stored for the `claude-agent` provider itself
(`settings.llm.keys`, settable through the settings API) wins. Otherwise, if
`CLAUDE_CODE_OAUTH_TOKEN` is set, a stray `ANTHROPIC_API_KEY` in the environment
(for example one kept for the `anthropic` provider) is hidden from Claude Code,
so choosing your plan never quietly bills the API.

Keep `.env` private: the token is a credential.

## Selecting it

Admin → Settings → LLM → **Claude Agent**, then a model: an alias (`sonnet`,
`opus`, `haiku`) or a full id such as `claude-sonnet-5-5`. Then:

- Set an **embedding provider** explicitly if the library tagger uses
  embeddings. With none set, embeddings fall back to the Ollama default.
- Review the **fallback leg**. On a rate or usage limit the station fails over
  to it, so a metered fallback is billed while your plan is limited.

The onboarding wizard's "Test" button also accepts `claude-agent`.

## Cost and footprint

- Each step spawns a short-lived Claude Code process (a few hundred ms of
  overhead), on top of the model's own latency.
- The SDK pulls a platform binary of about 290 MB into the controller image.
- Claude Code adds its own environment block to every request, a few hundred
  input tokens per step.
