import {
  LLM_PROVIDER_CATALOG, PROVIDER_GROUPS, type LlmProviderEntry, type ProviderGroup,
} from '../../../lib/schemas.generated';

// Every table here derives from the provider catalogue
// (controller/src/schemas/providers.ts, mirrored by gen:schemas). 'plan' is the
// fork's subscription provider (chatgpt-plan): signed in, not keyed.

export type ProviderKind = LlmProviderEntry['kind'] | 'plan';

export interface ProviderMeta {
  id: string;
  // Short card name; LLM_PROVIDER_LABELS holds the longer dropdown descriptor.
  label: string;
  // One-line descriptor under the name — what the operator is choosing.
  blurb: string;
  // local: runs on a box you own, no key. self-hosted: your own
  // OpenAI-compatible server, key optional. cloud: hosted vendor, needs a key.
  // agent: Claude Code on the controller, signed in through its own env.
  kind: ProviderKind;
  // Controller env var the key is read from — cloud providers only.
  envVar?: string;
  // The picker group it sits in: on your network, a model vendor, a gateway.
  group: ProviderGroup;
}

// Catalogue order, which is the controller's settings.LLM_PROVIDERS order. Every
// picker renders the server's list through groupProviders and looks each id up
// here, so a provider the server adds first still renders as a bare card.
// The controller slots chatgpt-plan in right after openai (settings/vocab.ts); it
// is not a catalogue entry because the CLI and key routes cannot use it.
const CHATGPT_PLAN: ProviderMeta = {
  id: 'chatgpt-plan', label: 'ChatGPT plan', blurb: 'Sign in with ChatGPT · plan usage', kind: 'plan', group: 'vendor',
};
export const PROVIDERS: ProviderMeta[] = LLM_PROVIDER_CATALOG.flatMap(({ id, label, blurb, kind, group, envVar }) => {
  const meta: ProviderMeta = { id, label, blurb, kind, group, ...(envVar ? { envVar } : {}) };
  return id === 'openai' ? [meta, CHATGPT_PLAN] : [meta];
});

export const PROVIDER_META: Record<string, ProviderMeta> = Object.fromEntries(
  PROVIDERS.map(p => [p.id, p]),
);

// Only for a picker rendered before the server's list arrives.
export const PROVIDER_IDS: string[] = PROVIDERS.map(p => p.id);

// The picker's group headings.
export const PROVIDER_GROUP_LABELS: Record<ProviderGroup, string> = {
  network: 'On your network',
  vendor: 'Model vendors',
  gateway: 'Gateways: one key, many vendors',
};

export interface ProviderGroupView {
  group: ProviderGroup;
  label: string;
  ids: string[];
}

// The given ids under their picker groups, in PROVIDER_GROUPS order, each group
// keeping the order it was given (the server's). Empty groups are dropped. An id
// the catalogue doesn't know, a provider the server added first, is shown as a
// model vendor.
export function groupProviders(ids: readonly string[]): ProviderGroupView[] {
  return PROVIDER_GROUPS
    .map(group => ({
      group,
      label: PROVIDER_GROUP_LABELS[group],
      ids: ids.filter(id => (PROVIDER_META[id]?.group ?? 'vendor') === group),
    }))
    .filter(view => view.ids.length > 0);
}

// Derived from PROVIDERS so the two never drift.
export const LLM_ENV_VARS: Record<string, string> = Object.fromEntries(
  PROVIDERS.filter(p => p.envVar).map(p => [p.id, p.envVar as string]),
);

// Longer descriptors for the dropdown and the "Routing now" banner.
const LLM_PROVIDER_LABELS: Record<string, string> = Object.fromEntries(
  [...LLM_PROVIDER_CATALOG.map(p => [p.id, p.longLabel]), [CHATGPT_PLAN.id, 'ChatGPT plan (subscription)']],
);

// Embedding model suggestions per provider, for the Library model picker. dim
// is shown so an already-tagged library can be matched.
export const EMBED_MODEL_SUGGESTIONS: Record<string, { id: string; dim: number }[]> = Object.fromEntries(
  LLM_PROVIDER_CATALOG.flatMap(p => (p.embedding?.suggestions ? [[p.id, [...p.embedding.suggestions]]] : [])),
);

export const llmProviderLabel = (id: string | undefined): string =>
  (id && LLM_PROVIDER_LABELS[id]) || id || '—';

export type ProviderStatusTone = 'ok' | 'warn';
export interface ProviderStatus {
  label: string;
  tone: ProviderStatusTone;
}

// Local providers are always "ready" (no key to miss) and a self-hosted
// OpenAI-compatible server's bearer is optional. The one `warn` case is a cloud
// provider whose key var isn't set. keyAware=false is the onboarding case:
// first-run has no live controller env, so cloud providers read as a neutral
// "needs key" rather than a red "no key".
export function providerStatus(
  id: string,
  env: Record<string, unknown> | undefined,
  keyAware = true,
): ProviderStatus {
  const meta = PROVIDER_META[id];
  if (!meta) return { label: '', tone: 'ok' };
  switch (meta.kind) {
    case 'plan':
      return { label: 'sign-in', tone: 'ok' };
    case 'local':
      return { label: 'local', tone: 'ok' };
    case 'self-hosted':
      return { label: 'self-host', tone: 'ok' };
    case 'agent':
      // Credentials live in the controller's env (ANTHROPIC_API_KEY or
      // CLAUDE_CODE_OAUTH_TOKEN), which this page cannot see.
      return { label: 'agent', tone: 'ok' };
    case 'cloud':
      if (!keyAware) return { label: 'needs key', tone: 'ok' };
      return meta.envVar && (env || {})[meta.envVar]
        ? { label: 'key set', tone: 'ok' }
        : { label: 'no key', tone: 'warn' };
    default:
      return { label: '', tone: 'ok' };
  }
}
