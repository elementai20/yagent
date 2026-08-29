import { createModels, createProvider, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models';
import { OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models';
import { config } from '../config.js';

/**
 * The pi side of `src/llm.ts`: one provider, and a `Model` per model id.
 *
 * Why we register our own provider instead of using pi's built-in `openrouter` one:
 * pi's resolves its key from `OPENROUTER_API_KEY` and hard-codes openrouter.ai as the
 * base URL, whereas yagent's contract — stated in CLAUDE.md and relied on by every
 * deployment — is that `OPENAI_API_KEY` + `OPENAI_BASE_URL` point at *any*
 * OpenAI-compatible endpoint. Registering the provider ourselves keeps that contract.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * **A second provider is where this file is going, and it is deliberately not here
 * yet** (Azure OpenAI / Bedrock / a customer's llama.cpp — DESIGN Phase 4, deferred
 * because there is no tenant and no GPU to test against; see CLAUDE.md). What is
 * reserved is the *shape*, not a registry: `registerEndpoint()` below takes everything
 * that differs between endpoints, so a second one is another call to it plus a branch
 * in `modelFor` — no restructuring, and nothing to unwind if the shape turns out wrong.
 *
 * Concretely, when the resources exist:
 *
 * - **llama.cpp / vLLM / any self-hosted OpenAI-compatible server** — the same
 *   `openAICompletionsApi()`, a different `baseUrl`, and whichever `compat` switches
 *   that server needs (`supportsFinishReason`, `requiresToolResultName`,
 *   `maxTokensField`, …). This is the cheap one; it is also the one that most needs a
 *   real box, because those switches are exactly what you cannot guess.
 * - **Azure OpenAI** — a different API module entirely:
 *   `azureOpenAIResponsesApi()` from `@earendil-works/pi-ai/api/azure-openai-responses.lazy`,
 *   and `Model.api: 'azure-openai-responses'`. That is why `api` is a parameter here
 *   rather than a constant.
 * - **Bedrock** — `@earendil-works/pi-ai/bedrock-provider`, SigV4 auth instead of a
 *   bearer key, so it goes through `auth` rather than `apiKey.resolve`.
 *
 * ⚠️ Whatever gets added, verify tool calling on it *first* and separately. It is the
 * thing that silently differs between endpoints, and this repo has already lost ten
 * days to a model that could not do it (see `.env.example` on `OPENAI_MODEL`).
 * ─────────────────────────────────────────────────────────────────────────────
 */

const PROVIDER_ID = 'yagent';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

/** Where every request goes. Read once — `config` freezes env at import anyway. */
const baseUrl = config.openaiBaseUrl || DEFAULT_BASE_URL;

export const models = createModels();

/**
 * Register one endpoint with pi. Everything that differs between endpoints is an
 * argument, so the second one is a second call and not a rewrite.
 */
function registerEndpoint(opts: {
  id: string;
  name: string;
  baseUrl: string;
  /** How to get the credential. Bearer key today; Bedrock would resolve SigV4 here. */
  resolveKey: () => string;
  /** The pi API module. Azure would pass `azureOpenAIResponsesApi()` instead. */
  api: Parameters<typeof createProvider>[0]['api'];
}): void {
  models.setProvider(
    createProvider({
      id: opts.id,
      name: opts.name,
      baseUrl: opts.baseUrl,
      auth: {
        apiKey: {
          name: 'OPENAI_API_KEY',
          async resolve() {
            return { auth: { apiKey: opts.resolveKey() }, source: 'OPENAI_API_KEY' };
          },
        },
      },
      // Empty: we never look a model up by id in a catalog, we hand-build it below.
      // pi is explicit that this is supported, and it is what lets an arbitrary
      // self-hosted endpoint serve a model no catalog has ever heard of.
      models: [],
      api: opts.api,
    }),
  );
}

registerEndpoint({
  id: PROVIDER_ID,
  name: 'yagent endpoint',
  baseUrl,
  resolveKey: () => config.openaiApiKey,
  api: openAICompletionsApi(),
});

type CatalogEntry = { contextWindow?: number; maxTokens?: number };

/**
 * pi's published model catalogs, keyed by model id. Read-only, and used only for
 * `contextWindow` / `maxTokens` — never for `cost` or `compat` (see `modelFor`).
 *
 * Both are consulted regardless of which endpoint is configured, because their keys
 * don't collide: every OpenRouter id is namespaced (`openai/gpt-4o-mini`) while
 * OpenAI's are bare (`gpt-4o-mini`). Looking in both means a gateway that proxies
 * OpenAI ids straight through still resolves.
 */
const CATALOGS = [OPENROUTER_MODELS, OPENAI_MODELS] as unknown as Record<string, CatalogEntry>[];

function catalogEntry(id: string): CatalogEntry | undefined {
  for (const catalog of CATALOGS) {
    const hit = catalog[id];
    if (hit) return hit;
  }
  return undefined;
}

/**
 * OpenRouter-only routing controls, attached per model.
 *
 * Not a micro-optimisation: OpenRouter silently picks an upstream per request, and the
 * same model on different upstreams is measurably different money. On
 * minimax/minimax-m3 the same 1440x900 image costs 719 prompt tokens on DeepInfra and
 * 1,895 on Together — and Together never caches the image, so replaying it across a
 * turn's iterations re-bills it in full every time (4 identical sends: $0.00042 vs
 * $0.00223). Leaving this unset means the bill moves for reasons nothing in this repo
 * can explain.
 *
 * Two things this got wrong first time round, both still encoded here:
 *
 * 1. **The pin is per model**, because which upstreams exist is per model. A single
 *    global `only` list applies to `OPENAI_MODEL` too, and DeepInfra serves
 *    minimax-m3 but not minimax-m2.5 — so pinning the *vision* model's upstream made
 *    every agent turn die with `404 No allowed providers are available for the
 *    selected model`. Hence `pinsFor(model)`, not one list for everything.
 * 2. **It stays `only`, not `order` + `allow_fallbacks`.** The fail-open version looks
 *    like the safer fix and isn't a fix at all: measured on m3, `order: [DeepInfra]`
 *    served CoreWeave in 4 of 5 calls. A preference is not a pin, and a pin that
 *    silently doesn't hold is worse than none, because you stop checking.
 *
 * This used to be merged into the request body by hand in `llm.ts`. pi models the same
 * idea as `compat.openRouterRouting` — also per model — so the *parsing* stays in
 * `config.ts` and only the application point moved here (DESIGN §6 D5).
 */
function pinsFor(model: string): { only: string[] } | undefined {
  if (!baseUrl.includes('openrouter')) return undefined;
  const { byModel, any } = config.openrouterProviderOnly;
  const only = byModel[model] ?? any;
  // Left undefined rather than `{}`: pi sets `provider` on the wire for any object it
  // finds here, and an empty routing block is not the same request as no routing block.
  return only.length > 0 ? { only } : undefined;
}

/**
 * How big is this model's window? — the denominator of the context meter.
 *
 * `MODEL_CONTEXT_TOKENS` wins because it is the only answer available for an endpoint
 * nobody publishes a catalog for. Otherwise pi's catalogs answer: they cover every
 * model this stack currently runs (minimax m1/m2/m2.1/m2.5/m2.7/m3 at 524288, and the
 * bare OpenAI ids), so the common case needs no configuration at all.
 *
 * This replaced a three-layer resolver in `context/window.ts` (env → a live fetch of
 * openrouter.ai/api/v1/models cached 6h → a hand-maintained regex table). One thing
 * genuinely got worse and is worth knowing: that fetch was *live*, so a model released
 * after this code shipped still resolved, whereas these catalogs are frozen at the
 * pinned pi version. A model newer than pi 0.84.4 therefore reads as unknown until pi
 * is bumped — and `MODEL_CONTEXT_TOKENS` is the one-line fix in the meantime.
 *
 * `0` means unknown: pi reads it as "don't clamp", and the meter renders a token count
 * with no percentage rather than inventing a denominator.
 */
function contextWindowFor(id: string): number {
  if (config.modelContextTokens > 0) return config.modelContextTokens;
  return catalogEntry(id)?.contextWindow ?? 0;
}

const cache = new Map<string, Model<'openai-completions'>>();

/**
 * The `Model` object for one model id — pure data, built here rather than looked up,
 * because a catalog entry is a convenience and must never be a dependency.
 *
 * Two fields are deliberately *not* taken from the catalog even when it has them:
 *
 * - `reasoning` stays `false`. The catalog says `true` for minimax-m3, which makes pi
 *   add a `reasoning: {effort: ...}` block to the request. Today's requests carry no
 *   such block, and Phase 1's whole contract is that the wire does not change.
 * - `cost` stays zero. Cost is resolved in `usage/meter.ts` from what the gateway
 *   reported, falling back to `billing.json`'s table — one accounting rule, in the
 *   module that owns the ledger. Letting pi's price table answer here would quietly
 *   introduce a second one.
 */
export function modelFor(id: string): Model<'openai-completions'> {
  const hit = cache.get(id);
  if (hit) return hit;

  const openRouterRouting = pinsFor(id);
  const model: Model<'openai-completions'> = {
    id,
    name: id,
    api: 'openai-completions',
    provider: PROVIDER_ID,
    baseUrl,
    reasoning: false,
    // Always both, so a vision call is never silently downgraded to a text
    // placeholder. Whether the model actually accepts images is the caller's problem
    // (`VISION_MODEL`), exactly as it was before.
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: contextWindowFor(id),
    maxTokens: catalogEntry(id)?.maxTokens ?? 0,
    compat: {
      // `store: false` is an OpenAI-only field pi adds by default. Nothing in this
      // stack has ever sent it; suppressing it keeps the wire identical.
      supportsStore: false,
      ...(openRouterRouting ? { openRouterRouting } : {}),
    },
  };
  cache.set(id, model);
  return model;
}
