# Managed Inference

Most models are bring-your-own-key: the credential lives on the device and the universal proxy forwards it ([`src/lib/proxy-fetch.ts`](../../../src/lib/proxy-fetch.ts)). **Managed inference** is the other path, where the deployment holds the credential and any signed-in user (including an anonymous session) chats unconfigured. Every managed request is priced and quota-checked before reaching an upstream; a hosted-agent run that calls tools is checked once, before its first step.

| Tier             | Route           | Credential                          | What the server sees                                                            | Metering                                                   |
| ---------------- | --------------- | ----------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **Direct**       | `/v1/chat/*`    | the Anthropic deployment connection | the request and the response stream                                             | backend writes the usage row itself                        |
| **Confidential** | `/v1/tinfoil/*` | the Tinfoil deployment connection   | neither direction; the client attests a Tinfoil enclave and HPKE-seals the body | backend writes the row from the enclave's own usage report |

Both tiers share one admission check, one price table, and one usage ledger: [`backend/src/inference/usage-ledger.ts`](../../../backend/src/inference/usage-ledger.ts).

## Deployment connections

The credentials live in the database, not the environment. On boot, `importDeploymentProviders` ([`backend/src/org/deployment-import.ts`](../../../backend/src/org/deployment-import.ts)) copies each provider variable that is set (`ANTHROPIC_API_KEY` with `ANTHROPIC_BASE_URL`, `TINFOIL_API_KEY` with `TINFOIL_ENCLAVE_URL`, `FIREWORKS_API_KEY`, `EXA_API_KEY`, the `HAYSTACK_*` settings and each `HAYSTACK_PIPELINES` entry) into an `org_provider_connection` row with `origin = 'deployment'` and its key into `org_secret`, bound to the same URL string. It runs once per provider: the unique partial index on `(org_id, provider)` for deployment rows counts soft-deleted rows, the insert is `ON CONFLICT DO NOTHING`, and only the worker whose insert won writes the secret and the `org_connection.imported` event, in the same transaction. From then on the env is read only to warn (`deployment_env_ignored`, `deployment_env_outside_org_rules`, `deployment_env_invalid`), by variable name. A failed write logs `deployment_import_failed` with the provider only, never the error, because a Postgres error can quote the row and the key in it. Values are stored as they are, a plain `http` URL or a short key included. The URL rules apply only when an admin later changes the URL; the key rules apply to every key an admin types. A URL's userinfo and query are masked in the admin views and the audit log.

Every reader goes through `createDeploymentConnectionReader` ([`deployment-connections.ts`](../../../backend/src/org/deployment-connections.ts)), one indexed query per call with no cache (a managed chat request also reads its catalog switch, so it makes two), so a key an admin changes on one worker applies on every worker's next request. `AppDeps.deploymentConnections` overrides it in tests. A row that is off, removed, has no key, or holds a key bound to another URL reads as `null`, the same as none: callers never hold a missing key, which the SDKs would otherwise fill in from the env (`@anthropic-ai/sdk` from `ANTHROPIC_API_KEY`, exa-js from `EXA_API_KEY`). The OpenAI and Anthropic SDK clients also set the options they would read from the env (`authToken`, the OpenAI organization, project and admin key, the log level), and their fetch rebuilds each request's headers from the wire's allowlist plus the one stored key (`withWireHeaders` in [`org/model-upstream.ts`](../../../backend/src/org/model-upstream.ts)). Both SDKs merge `*_CUSTOM_HEADERS` from the env with no way to turn it off, and the allowlist drops what they add, so no server env value follows a key to a URL an admin chose. Haystack is the exception, its key being optional. SDK clients are built per request from the row; there is no client cache.

Boot checks never read through the reader, since an admin's switch must not decide whether the server starts: `hasDeploymentConnection` ignores `enabled` and the key. The hosted agent fails the boot only with no row for its provider, and the keep-warm probe starts only when a Tinfoil row exists.

### Catalog switches

An admin turns a built-in model off for everyone under Admin → Models ([`backend/src/org/catalog-models.ts`](../../../backend/src/org/catalog-models.ts)), stored as an `org_model` row with `origin = 'deployment'` keyed by `catalog_model = <slug>`. A missing row reads as on, and the row is never deleted. `isCatalogModelEnabled` runs after the slug resolves and before admission, so a refused request takes no hold, and refuses with the org models' `404 { error: { code: 'ORG_MODEL_UNAVAILABLE' } }`, for every caller, anonymous ones included. Refusals are not audited. The app gets the list in `GET /v1/org/resources` (`disabledCatalogModels`) and hides those rows.

## The shipped catalog

Four models ship as reconciled defaults in [`shared/defaults/models.ts`](../../../shared/defaults/models.ts):

| Model               | Default row (`models.ts`)      | `provider`    | Public slug           | Upstream identity                 | Route           |
| ------------------- | ------------------------------ | ------------- | --------------------- | --------------------------------- | --------------- |
| Opus 5.5            | `defaultModelOpus55`           | `thunderbolt` | `opus-5-5`            | `anthropic` / `claude-opus-5-5`   | `/v1/chat/*`    |
| DeepSeek V4.1 Flash | `defaultModelDeepSeekV41Flash` | `tinfoil`     | `deepseek-v4-1-flash` | `tinfoil` / `deepseek-v4-1-flash` | `/v1/tinfoil/*` |
| GLM 5.3             | `defaultModelGlm53`            | `tinfoil`     | `glm-5-3`             | `tinfoil` / `glm-5-3`             | `/v1/tinfoil/*` |
| Kimi K3.1 Pro       | `defaultModelKimiK31Pro`       | `tinfoil`     | `kimi-k3-1-pro`       | `tinfoil` / `kimi-k3-1-pro`       | `/v1/tinfoil/*` |

- **The default model is confidential.** `defaultModelId` is DeepSeek V4.1 Flash, also the cheapest: 600 / 1450 nano-USD against GLM 5.3's 1800 / 5750, Kimi K3.1 Pro's 4000 / 20000 and Opus 5.5's 5000 / 25000 (migrations `0034`, `0035`, `0040`, `0047`).
- **`provider` is transport, not branding.** The UI shows system-managed Tinfoil rows as Thunderbolt so the vendor does not leak into the product (`models.ts:130-131`); `provider: 'tinfoil'` does not mean the user configured Tinfoil.
- **Slug and upstream identity differ on the direct tier.** `managedDirectRuntimes` ([`managed-models.ts`](../../../backend/src/inference/managed-models.ts)) maps `opus-5-5` to `internalName: 'claude-opus-5-5'`, using `Object.hasOwn` so a slug like `constructor` cannot resolve through the prototype. Pricing, usage and telemetry key on the resolved identity, hence the Opus price row `('anthropic', 'claude-opus-5-5')` against GLM's public slugs. Direct slugs have no legacy map: a client still sending `opus-5` gets `Model not found`.
- **The confidential catalog is derived.** `resolveConfidentialManagedModel` (`managed-models.ts:32-44`) filters `defaultModels` for `provider === 'tinfoil' && isConfidential === 1`, plus legacy ids `glm-5-2`, `deepseek-v4-flash` and `glm-5-3-flash` that older clients still send. A new confidential model needs no backend edit but 503s until it has a price row.

## Admission: price first, then quota

Both tiers call `checkManagedInferenceAdmission` ([`usage-ledger.ts`](../../../backend/src/inference/usage-ledger.ts)) before any upstream request. It loads the price first, so a missing price row reports configuration, not quota. It then checks the quota and records the request's [hold](#holds) in one transaction.

| Outcome               | Status | Body                                                                                                       |
| --------------------- | ------ | ---------------------------------------------------------------------------------------------------------- |
| `price-unavailable`   | 503    | `{ "error": { "code": "INFERENCE_PRICE_UNAVAILABLE" } }`                                                   |
| `quota-exceeded`      | 429    | `{ "error": { "code": "INFERENCE_QUOTA_EXCEEDED", "window": … } }`                                         |
| `request-in-progress` | 429    | `{ "error": { "code": "INFERENCE_REQUEST_IN_PROGRESS" } }`; the hosted agent sends `AGENT_RUN_IN_PROGRESS` |
| `allowed`             | n/a    | request proceeds with the loaded price                                                                     |

Bodies come from [`usage-responses.ts`](../../../backend/src/inference/usage-responses.ts) and are stable. This 429 is **not** the request rate limiter, whose body is a flat `{ error: 'Too many requests. Please try again later.' }` ([`rate-limit.ts:81`](../../../backend/src/middleware/rate-limit.ts)): body shape alone tells a spend ceiling from a request ceiling. See [rate-limiting.md](../../../backend/docs/rate-limiting.md).

### Prices are data, not code

- `inference_prices` ([`inference-usage-schema.ts:9`](../../../backend/src/db/inference-usage-schema.ts)) is keyed `(provider, model)`, nano-USD per token as `bigint` with non-negative checks. No fallback, no default: a model with no row is unbuyable.
- Rows come from [`0028_seed-inference-prices.sql`](../../../backend/drizzle/0028_seed-inference-prices.sql), [`0029_seed-glm-5-3-prices.sql`](../../../backend/drizzle/0029_seed-glm-5-3-prices.sql), [`0033_seed-fireworks-prices.sql`](../../../backend/drizzle/0033_seed-fireworks-prices.sql) and [`0047_seed-tinfoil-kimi-k3-1-pro-price.sql`](../../../backend/drizzle/0047_seed-tinfoil-kimi-k3-1-pro-price.sql).
- **A new managed model needs a price migration** and its `backend/drizzle/meta/_journal.json` entry. Drizzle finds migrations through the journal; an unlisted SQL file never runs.
- Catalog in TypeScript, prices in Postgres, so drift runs one way: the model ships, the price does not, every request 503s.
- The live Tinfoil rows are Tinfoil's list prices. `0029` and `0034` first seeded GLM 5.3 and DeepSeek V4.1 Flash with the weights of the models they replaced; `0040` moves them to Tinfoil's list prices (`1800 / 5750` and `600 / 1450`) and sets their cached-input rates (`450` and `10`), so the quota counts what Tinfoil charges. It changes a row only while it still holds the seeded weight. The retired `glm-5-2`, `deepseek-v4-flash` and `glm-5-3-flash` rows keep their weights. `0047` seeds Kimi K3.1 Pro straight at Tinfoil's list price (`4000 / 20000`, cached input `400`).
- The Fireworks rows (0033, 0037) are Fireworks' Standard list prices. With `AGENT_FIREWORKS_SERVICE_TIER=priority`, the hosted agent records each reply at the stored price times the model's Priority surcharge (1.25x GLM 5.3, 1.5x MiniMax M3; [`pricing.ts`](../../../backend/src/hosted-agent/pricing.ts)), so the 5 h and 7 d limits bound real spend. All managed models draw on the same limits.
- The tier is a multiplier rather than its own row because `inference_prices` is keyed `(provider, model)` and the tier is a deployment setting, not a property of the model.
- `calculateInferenceCost` ([`usage-ledger.ts`](../../../backend/src/inference/usage-ledger.ts)) applies Anthropic's cache-write multipliers (5-minute ×1.25, 1-hour ×2) only when `provider === 'anthropic'`. Cache reads bill at the row's nullable `cache_read_nano_usd_per_token` when it is set, for any provider; a null rate falls back to ×0.1 of input for Anthropic and to the full input rate for everyone else. Migration `0037` sets it for the two Fireworks rows, `0040` for GLM 5.3 and DeepSeek V4.1 Flash, and `0047` for Kimi K3.1 Pro; the Anthropic rows leave it null.
- Cache tokens above the prompt-token total, or a cost above Postgres `bigint` max, throw (`InferenceTokenCountOutOfRangeError` / `InferenceCostOverflowError`).

### The two rolling windows

Defaults, overridden by the `INFERENCE_QUOTA_*` knobs:

| Window | Anonymous session | Registered account |
| ------ | ----------------- | ------------------ |
| 5 h    | 10¢               | 1500¢              |
| 7 d    | 60¢               | 7500¢              |

- Admission reads the spend with `readInferenceSpend`, inside `checkManagedInferenceAdmission`'s transaction. It sums `inference_usage.cost_nano_usd` over both windows in one aggregate using Postgres's own `now()`, keeping windows consistent across replicas. The sum includes holds.
- Limits are integer cents, split anonymous from registered (`getInferenceQuotaLimits`), because anonymous sessions are free to create. Knobs: [configuration.md](../../self-hosting/configuration.md#managed-inference-quotas).
- Settlement is idempotent on the event id: `recordInferenceUsage` overwrites only an unsettled row and returns `'inserted'` or `'duplicate'`. A replayed write cannot change the charge, which is what lets `createUsageCallbacks` retry a failed write twice, after 100 ms and 500 ms, with the same id. A third failure is logged and the hold stays charged.

### Holds

Admission writes the request's ledger row before the provider is called. Until the request's usage arrives, that row is a hold: `settled` is false and `cost_nano_usd` is the request's maximum cost, capped at what was left of the limit. The quota sums every row in the window, so a request that is still running counts at its hold.

- **One user, one admission at a time.** The quota check and the hold insert run in one transaction under `pg_advisory_xact_lock` keyed on the user. A second admission for that user, on any backend process, waits for the first to commit and then sees its hold.
- **Admission never lets settled spend plus holds pass a limit.** Beside requests still running, a request is admitted only if its whole maximum cost fits in what is left of both windows. A request that does not fit gets `request-in-progress`, and this check runs before the limit check. The request is admitted alone once the others end, so the app shows a plain rate limit rather than a spent quota. A request with no other request still running is admitted while both windows are below their limits. Its hold is its maximum cost or what is left, whichever is less. That request's usage can still take spend past the limit by up to its own cost. When the hold is capped at what is left, no other request fits while it runs.
- **Maximum cost.** `calculateMaxInferenceCost` charges every prompt token at the highest input rate the provider bills (for Anthropic, the one-hour cache write at twice the input price) and every output token the request may produce. The prompt token count is the request body's UTF-8 byte count (`maxPromptTokens` in [`managed-request.ts`](../../../backend/src/inference/managed-request.ts)), since no token is shorter than a byte. The exception is content whose cost its bytes do not bound, which `hasUnsizedContent` finds: an image (billed by its pixels, however few bytes encode it), a document (its pages can cost more than its bytes), or a file sent by ID. A request with such content counts the model's whole `contextWindow` as prompt.

| Route                       | Prompt tokens                                                                                                                                     | Output tokens                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `POST /v1/chat/completions` | the request body's bytes, or the model's `contextWindow` for unsized content                                                                      | the model's `maxOutputTokens` (128,000 for Opus 5.5); the route sends no output limit upstream |
| `POST /v1/chat/v1/messages` | the request body's bytes, or the model's `contextWindow` for unsized content                                                                      | the request's `max_tokens`, capped at the model's `maxOutputTokens`                            |
| `/v1/tinfoil/*` chat        | the model's catalog context window (`confidentialContextWindow`), since the body is sealed; prompt and output share it                            | the same window, so the hold is the window at the higher of the two rates                      |
| `POST /v1/agent/chat`       | `AGENT_MAX_STEPS` × (request bytes + `AGENT_SYSTEM_PROMPT` bytes + the run's output + 20 tool results × 20,000 tokens); excludes tool definitions | `AGENT_MAX_STEPS` × 8,192                                                                      |

- **Settled.** The route's usage callback replaces the hold with the reported counts and their cost.
- **Released.** A request that never reached the provider, or that the provider refused on every attempt, costs nothing, so `releaseInferenceHold` deletes its hold. That covers a direct-route request whose client or messages fail to build, an SDK error with a status when no attempt went unanswered, a non-2xx Tinfoil answer without a report, a hosted-agent run refused before any step finished, and an agent request that ends before its run starts. An attempt that got no answer (a connection error or timeout, on any retry) may have run, so the request's hold stays charged.
- **Retained.** A request that ends without usage keeps its hold as its charge: a stream that breaks (even after the client left), a missing or malformed usage report, an attempt that got no answer, or a usage write that fails (an out-of-range count, or a database error after the retries). When the request ends, the usage callbacks' `onEnd` marks the hold settled at the cost it held (`retainInferenceHold`), so it counts as spent quota rather than as a request still running.
- **Shutdown.** Each process tracks the holds of its requests still running. On `SIGTERM` or `SIGINT` it releases them (`releaseOpenHolds`, called from [`index.ts`](../../../backend/src/index.ts)) before it exits, so a deploy charges nothing for the requests it cuts off. A process that crashes leaves its holds unsettled. Only holds from the last 5 hours count as requests still running, so after 5 hours such a hold no longer forces the next request to fit its whole maximum cost. The 7-day window still charges it.
- **Reports.** `getUsageReport` reads settled rows only. It leaves out the hold of a request still running, and counts a retained hold as a turn with no tokens at the cost it held.

## Direct tier: `/v1/chat/*`

| Route                       | Shape              | Notes                                                                                                             |
| --------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `POST /v1/chat/completions` | OpenAI             | streaming only                                                                                                    |
| `POST /v1/chat/v1/messages` | Anthropic Messages | streaming only; Zod-validated, Anthropic-specific fields passed through as `unknown` for the upstream to validate |

[`backend/src/inference/routes.ts`](../../../backend/src/inference/routes.ts) mounts both under `prefix: '/chat'`; `/v1` comes from the app mount in `backend/src/index.ts`. Both sit behind `createMeteredRouteGuard` ([`metered-route-guard.ts`](../../../backend/src/inference/metered-route-guard.ts)), the guard in front of every managed-inference route: a session, personal access tokens allowed, the CLI device binding, then the `inference` rate limit. Only slugs in `managedDirectRuntimes` are accepted, today `opus-5-5`, and org models (`org:<id>`, [below](#org-models)).

- Messages adds request-level `cache_control: { type: 'ephemeral' }` to the upstream body; Anthropic moves that breakpoint to the last cacheable block each turn, coexisting with the Pi harness's per-block breakpoints.
- `sanitizeMessageRoles` downgrades `developer` and `system` to `user` on the completions route for every message but the first, blocking a smuggled second system prompt. Messages needs no equivalent: its system prompt is a separate field.
- **A client that leaves does not stop the provider.** Both APIs report usage last (the `include_usage` chunk on completions, the final `message_delta` on Messages), so the stream helpers ([`streaming.ts`](../../../backend/src/utils/streaming.ts), [`anthropic-streaming.ts`](../../../backend/src/utils/anthropic-streaming.ts)) keep reading after the client disconnects and the request is charged what it used, as on the confidential route. A provider error after the client left is still reported through `onError`. The direct routes give the provider call a two-hour deadline (`providerCallDeadlineMs` in [`routes.ts`](../../../backend/src/inference/routes.ts)), because the provider's keep-alive pings reset the fetch idle timeout. A call cut off there ends without usage, and its hold stays charged.
- `createUsageCallbacks` ([`managed-request.ts`](../../../backend/src/inference/managed-request.ts)) settles the hold at the admitted price in the SSE `onUsage`. `onUsageMissing` / `onUsageError` log upstreams with no usage block, and their hold stays charged. The hosted agent drives the same callbacks from the AI SDK's `onFinish` through `recordLanguageModelUsage`. A run that a client disconnect or its upstream timeout aborts usually ends before the provider's final usage chunk (Fireworks reports usage only there), so it is billed by estimate once the stream ends (`getAbortedRunCounts`, [`hosted-agent/usage-estimate.ts`](../../../backend/src/hosted-agent/usage-estimate.ts)). The steps it finished are billed at the usage they reported, from the `steps` `onAbort` receives; only the step in flight is estimated. A step stays in flight until its tool calls end, so an abort while a tool runs estimates the step that called it. The estimate counts one token per Han, Hiragana, Katakana or Hangul code point plus `ceil(chars / 3)` of the remaining text. For prompt tokens it reads the system prompt, the tool definitions (none for the final step, which offers no tools and carries the final-step nudge instead) and the JSON-serialized messages, earlier steps' tool calls and results included; for completion tokens, the text, reasoning and tool-call input that step streamed. Cache tokens are zero. Three characters a token rather than the usual four errs high for alphabetic text, and CJK, which tokenizes at roughly one token per one to one and a half characters, is counted one for one so it is not undercharged up to threefold; either way a client that aborts every run cannot spend past its quota. A run whose later step fails upstream reports no total, so it is billed at what its finished steps reported (`getSettledRunCounts`). If the abort lands after the run's last step and the provider's usage arrived, that is billed instead, once. `inference_usage` has no column marking an estimated row; the `agent_usage_estimated` log line (reason, prompt and completion counts) is the only record that a row is one.
- Telemetry is body-free: status, model, provider, error kind, token counts, never content (`posthog-privacy.test.ts` pins this).
- **Client routing.** Managed rows with `vendor: 'anthropic'` route to Messages (`src/acp/built-in-adapter.ts:449`) via `resolveManagedAnthropicConnection` ([`src/ai/fetch.ts:328`](../../../src/ai/fetch.ts)), shared by the legacy AI-SDK path and the Pi harness so they cannot drift. It deletes the `x-api-key` the Anthropic SDK insists on writing and re-sends the value as `Authorization: Bearer`: the backend authenticates the app session, not an Anthropic key. The `thunderbolt` placeholder for a missing bearer under SSO cookie auth is dropped, not promoted (`fetch.ts:272-284`).
- **No configuration pre-check here.** With the Anthropic connection off or keyless, admission passes and the async client factory (`getInferenceClient`, `getAnthropicMessagesClient` in `client.ts`) throws "not configured" as a 500. `prepareOrReleaseHold` awaits the factory, so the hold is released; the confidential route answers a clean 503.

### Org models

Both routes also take an org model, `model: "org:<id>"`, which an org admin added on one of the org's connections (Admin → Models, [`backend/src/org/models.ts`](../../../backend/src/org/models.ts)). The member's app copies them from `GET /v1/org/resources` into the local-only `org_models` table, never into the synced `models` table, and runs each as a `thunderbolt` model whose `model` is its `org:<id>` (`orgRowToModel` in [`src/dal/org-models.ts`](../../../src/dal/org-models.ts)), so the client routing above carries it unchanged: an Anthropic-wire model has `vendor: 'anthropic'` and goes to Messages, any other to completions. Only the `org:<id>` reaches synced rows, the member's `selected_model` and each message's `model_id`. The app never sees the upstream model id, the connection's URL or its key; it gets only the connection's provider type, to name and draw the model's provider.

On every request [`org/inference.ts`](../../../backend/src/org/inference.ts) checks, in order: the caller is a member with access (an anonymous caller is refused unrecorded); the model and its connection are enabled and not removed, and the model is an admin row of this org; the model's wire matches the route. A member's refusal is recorded as `org_resource.access_denied` within the per-caller denial budget. The key is then read for this one call, bound to the connection's stored URL, which is also the SDK's `baseURL` ([`org/secrets.ts`](../../../backend/src/org/secrets.ts)). The call ([`org/model-upstream.ts`](../../../backend/src/org/model-upstream.ts)) goes through `createOrgUpstreamFetch` (no redirect is followed, and private and internal addresses are refused except the loopback URL development and tests use), makes no SDK retries, and sends only the headers its wire needs plus the org key as its one credential, so nothing from the server's environment (`ANTHROPIC_AUTH_TOKEN`, `*_CUSTOM_HEADERS`, `OPENAI_ORG_ID`, …) reaches the admin's host. Unlike the managed path, a member who stops or leaves aborts the provider call.

- Org models skip admission and the usage ledger: no price and no quota, only the per-user `inference` rate limit. That is why a deployment connection never carries one: the add check refuses it, and the list and call queries join only `origin = 'admin'` connections.
- An org call never carries `temperature`: an org model has no per-model setting for it, and reasoning models refuse it.
- Every refusal is `{ error: { code } }` with a fixed status, never the provider's status or body. The codes are `orgModelErrorCodes` in [`shared/org-model-errors.ts`](../../../shared/org-model-errors.ts), which the app reads before any status rule (`src/lib/error-utils.ts`):
  - `404 ORG_MODEL_UNAVAILABLE`: no access, or the model or its connection is off or removed. The app shows "This model is no longer available", does not retry, and reads the org resources again.
  - The refusals only an admin can fix (`orgModelSetupErrorCodes`: a refused or unusable key, an unknown model, a redirect or blocked address, the wrong wire) are 502s the app names `model-setup` and does not retry.
  - A request the provider rejects is `422 ORG_MODEL_UPSTREAM_REJECTED`, or `422 ORG_MODEL_CONTEXT_LENGTH` for a conversation too long. A 429 stays a 429, and an unreachable or failing provider is a retried 502.
  - An upstream 401 is never answered as a 401, which the app would read as its own session ending, nor a 426 as one, which would block the app for an update.
- The reply names the pick id, never the provider's model id: each OpenAI chunk's `model` and Anthropic's `message_start` are rewritten to `org:<id>` before they leave, since Pi keeps a chunk's model id and compaction saves it into synced message metadata.
- A stream the provider breaks mid-way ends with a body-free error, since the SDK's error can quote the provider's body, and logs one `org_model_stream_failed` line with a reason code and an error class. The SDKs' own logging is off (`logLevel: 'off'`, so `OPENAI_LOG`/`ANTHROPIC_LOG` can't turn it on): it prints a malformed event as it came. The OpenAI SDK's one log that ignores its level, a malformed event named `thread.*`, can't run either: on the OpenAI wire the fetch drops SSE `event:` lines, which Chat Completions never sends.
- A provider's error body is read only up to 8 KB, since it is only classified, never passed on.
- A personal access token (the CLI) may call an org model, as it may a managed one: the token is the member.
- Telemetry names the provider and model `org`, with no id, URL or key, and a call the member stopped, or that ran into the two-hour deadline, reports nothing.
- A chat on an org model stays on it: a reopened chat reads its last message's `org:<id>`, and a missing one (on reopen, or removed while the chat is open) becomes a placeholder the send guard refuses, so the member picks another model instead of moving to one silently. A chat on a model of the member's own never moves to an org model either. Compaction works on both wires; on the Anthropic wire Pi builds the model from its own facts, since its catalog can't know `org:<id>` (`synthetic` in [`shared/agent-core/anthropic-model.ts`](../../../shared/agent-core/anthropic-model.ts)).

## Confidential tier: `/v1/tinfoil/*`

[`backend/src/tinfoil/routes.ts`](../../../backend/src/tinfoil/routes.ts) is a pass-through, not a client. `{ parse: 'none' }` keeps the HPKE-sealed request byte-for-byte, and the response bytes stay opaque for the frontend SDK. `GET`, `POST` and `OPTIONS` only, else 405; a Tinfoil connection that reads as `null` (read per request) is 503 `Tinfoil provider not configured`.

- **The header blocklist (`upstreamRequestHeaderBlocklist`) is a security boundary.** `authorization`, `x-api-key`, `host`, `cookie`, `x-app-version`, `x-app-language`, the device headers and `X-Inference-Model` are dropped before `Authorization: Bearer <stored Tinfoil key>` is injected. The session credential must never reach the enclave, nor the enclave's key the client.
- **`X-Tinfoil-Enclave-Url` is client-supplied and guarded.** Tinfoil's ATC picks the enclave whose HPKE key sealed the body, so the client names it. `resolveEnclaveUrl` accepts only HTTPS `tinfoil.sh` hosts, else 400. That is the SSRF guard. It is also, with keep-warm and the deep-health probe (whose `SecureClient` attests Tinfoil's own default enclave), the one place a stored key goes to a URL other than its bound one: the Tinfoil key is bound to the stored enclave URL, and is sent to the enclave ATC assigns.
- **Upstream CORS headers are stripped (L416)**: the enclave emits a duplicated `Access-Control-Allow-Credentials: true, true` that browsers reject. The backend's own `cors()` sets the correct ones.
- **Only chat is metered**: a `POST` whose decoded upstream path is `/v1/chat/completions` (L355). A `POST` may reach only that path and the two voice paths, `/v1/audio/transcriptions` and `/v1/audio/speech` (`allowedPostPaths`, L39-43). Any other `POST`, such as `/v1/responses` or `/v1/embeddings`, gets 404 before any quota read, because it would spend the operator's key outside the quota. Voice uses the same attested route ([`thunderbolt-engine.ts`](../../../src/voice/engine/thunderbolt-engine.ts), [`audio-engine.ts:110`, `:140`](../../../src/voice/engine/audio-engine.ts)) and is forwarded with no admission check and no charge, as are `GET` and `OPTIONS`. Opening another paid path means adding it to `allowedPostPaths` and metering it.
- **The model comes from a header.** The body is sealed, so the client sends `X-Inference-Model` ([`shared/inference-usage.ts:5`](../../../shared/inference-usage.ts)). An unrecognized value is 400 before the enclave; an _absent_ one prices as `glm-5-3`  for clients predating the header. The catalog switch is checked here, on chat only, after the model resolves: an earlier check would refuse voice, which carries the same default. The backend also sets `X-Tinfoil-Model` to the declared model, and the enclave rejects a sealed body that names another one.
- **The prompt-cache secret is not ours to see.** The enclave partitions its cache by a client-generated 32-byte `userCacheSecret` ([`src/lib/auth-token.ts:61`](../../../src/lib/auth-token.ts) in the app, `randomBytes(32)` in the CLI), sent to the attested enclave, never the backend.
- **A personal access token is refused by default.** `x-api-key` gets 403 `WEB_LOGIN_REQUIRED` unless `CONFIDENTIAL_API_KEYS_ENABLED=true` ([`web-session.ts:24`](../../../backend/src/inference/web-session.ts)); its JSDoc and [pat-lifecycle.md](../../../backend/docs/pat-lifecycle.md) explain why this is authorization, not cryptography. Under `CLI_DEVICE_REGISTRATION_ENABLED`, a CLI-device-grant session must also match a live, unrevoked `cli` device row or get 409 `CLI_DEVICE_NOT_BOUND` ([`cli-device.ts`](../../../backend/src/inference/cli-device.ts)), as on every route behind `createMeteredRouteGuard`. Here the guard sets `allowPersonalAccessTokens` from that flag and applies the `pro` rate limit.
- **Attestation is slow, so the pool is kept warm.** `createTinfoilKeepWarm` ([`keep-warm.ts`](../../../backend/src/tinfoil/keep-warm.ts)) issues `GET /models` every 60 s against the last-used enclave origin, and logs failures at debug without affecting availability. It starts only when a Tinfoil deployment connection exists at boot, on or off (admins can't create one later), and each tick reads the connection, skipping while it reads as `null`. It uses the proxy's own transport (below), so it warms the pool real requests use. Built and started in `startServer`, after the import.

Client-side attestation and caching live in [`src/ai/tinfoil-client.ts`](../../../src/ai/tinfoil-client.ts): one cached `SecureClient` per kind (`system` keyed by cloud URL, `user` for BYOK Tinfoil keys), a 15-second bound on the SDK's non-abortable `ready()`, eviction of the failed generation only, and `isTinfoilTransportWedgedError` for failures needing a fresh client.

### Inspecting verification

The model selector includes a lock beside confidential model names. A connection privacy row between the model list and reasoning controls opens verification details in a modal; the row reflects pending, successful, and failed verification. The lock and the catalog's **Private** badge describe a model, not a completed verification. Evidence is held in memory and never synced, persisted, or attached to old messages as if it verified those responses. Identity teardown clears the SDK clients and their evidence so the next identity also gets a fresh prompt-cache namespace.

[`src/attestation/types.ts`](../../../src/attestation/types.ts) defines provider-neutral connection state, checks, and public evidence. [`store.ts`](../../../src/attestation/store.ts) scopes them to a transport and client generation. Replacing or evicting a client revokes its reporting handle, so a late verification cannot overwrite a newer connection. Managed connections are keyed by backend URL; BYOK uses a separate key.

[`tinfoil.ts`](../../../src/attestation/tinfoil.ts) adapts the SDK's public `ready()` and `reset()` lifecycle, including calls made internally during key rotation. The SDK still performs all cryptography and encrypts requests. The adapter requires `securityVerified` and successful hardware, code, measurement, and certificate-binding checks before exposing evidence or allowing `ready()` to succeed. Concurrent callers share one bounded readiness operation, including re-attestation inside `fetch()`. Failed or timed-out instances are retired and evicted. Resetting during initialization also retires the instance: the SDK cannot abort its old initialization, so reusing it would allow a late completion to overwrite newer transport state. Reusing a verified SDK document preserves its original verification time. The SDK adapter and its crypto dependencies remain lazily loaded.

To add a TEE provider, adapt its SDK at the transport boundary, publish the same state/evidence contract, and add its routing identity to [`target.ts`](../../../src/attestation/target.ts). A provider must bind the verified identity to the connection that actually carries the request; a separately verified public endpoint is insufficient. Only report checks the SDK performed. Do not infer success from a catalog flag or a server-supplied boolean.

The four checks mean hardware attestation, signed build provenance, matching measurements, and an encryption key bound to the enclave. They do not mean the source code has been audited for safety. The browser SDK encrypts request bodies to the attested router; HTTP headers and network metadata are outside that body encryption. This device verifies the router endpoint, whose attested code verifies downstream model enclaves. Verification time records when that SDK document was checked, not a fresh hardware check for every message.

**ACP boundary:** the built-in adapter runs locally and uses this observed Tinfoil transport. Remote ACP, managed ACP, and hosted HTTP agents receive the chat and control their own inference connections; the selected local model is unused for those paths. Their panel therefore explains that the execution environment is not verified on this device, even if a local Tinfoil connection has been verified. TLS or iroh encryption, and ACP `_meta` claims, do not establish enclave attestation. Future ACP support needs locally verified evidence bound to the agent connection itself before it can use the verified state. Model inference verification also does not cover external tools or MCP services.

## Confidential usage metering

The backend cannot read a sealed request or response, so it asks the enclave for a usage report. Clients send no usage.

- **Request.** After admission, the backend adds `X-Tinfoil-Request-Usage-Metrics: true` to an exact managed `POST /v1/tinfoil/v1/chat/completions` and sets `X-Tinfoil-Model` to the declared `X-Inference-Model`. The enclave answers 400 to a sealed body that names a different model. The header names are in [`usage-metrics.ts`](../../../backend/src/tinfoil/usage-metrics.ts).
- **Report.** The enclave answers with `X-Tinfoil-Usage-Metrics: prompt=…,completion=…,total=…,model=…,cost_usd=…`, as a response header for an unstreamed answer and as an HTTP trailer after a streamed one. `parseTinfoilUsageMetrics` reads the fields by name and requires `prompt`, `completion` and `total` to be safe integers. It also reads `cached_prompt_tokens`, the part of the prompt Tinfoil bills at its cached rate, when that is a valid count no larger than `prompt`.
- **Ledger.** `recordEnclaveUsage` ([`tinfoil/routes.ts`](../../../backend/src/tinfoil/routes.ts)) settles the hold through the shared `createUsageCallbacks` and `recordTokenCounts`, at the price loaded at admission. It ignores Tinfoil's `cost_usd` and prices the counts from `inference_prices`, which holds Tinfoil's list prices. It logs `inference_usage_completed` (transport `tinfoil`) and `inference_usage_inserted`.
- **Missing report.** A successful chat without a usable report logs `inference_usage_missing`, and its hold stays charged. A non-2xx response is charged only when it carries a report. Without one, its hold is released.
- **Stop.** The backend does not abort a metered chat when the client disconnects. `relayToEnd` ([`tinfoil/routes.ts`](../../../backend/src/tinfoil/routes.ts)) reads the body to the end itself and forwards it to the client, so the trailer arrives and the whole generation is charged. The client's stream ends only after `recordEnclaveUsage` finishes, so a request sent right after finds this one's hold settled or released. A client that falls more than 1 MiB behind is disconnected instead of buffered. Only the proxy's own timeouts end the read: 30 s for headers and 60 s of idle stream. Unmetered paths still abort when the client disconnects.
- **Transport.** Bun's `fetch` drops HTTP trailers, so the proxy and the keep-warm probe use `fetchWithTrailers` ([`trailer-fetch.ts`](../../../backend/src/tinfoil/trailer-fetch.ts)), which is built on `node:http(s)`. Bun 1.3 drops trailers there too, so the backend needs Bun 1.4 or newer.

### Usage that is not charged

- Voice, the two `/v1/audio/*` paths, is forwarded but not metered.
- Tinfoil fees beyond tokens, such as built-in web search, are not charged, because the price comes from token counts.

A request whose usage the backend never records is not in this list: its hold stays charged (see [Holds](#holds)).

The CLI refuses a confidential model on a PAT before any binding (`credential.type === 'pat' && model.isConfidential === 1` throws `WEB_LOGIN_REQUIRED`, `cli/src/provider-runtime/runtime.ts:115`, `:635`) and does not fall back. Service callers: [pat-lifecycle.md](../../../backend/docs/pat-lifecycle.md#metering-for-a-service-caller).

## Model rows, keys, and the catalog

Managed and bring-your-own-key rows share the synced `models` table, so the distinction must be legible in data and not just in the UI.

| Kind               | Identifying fields                                                                              | Needs a key?                                          |
| ------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **System-managed** | `isSystem: 1`, `provider` `thunderbolt` or `tinfoil`; confidential ones add `isConfidential: 1` | no, server-authenticated                              |
| **BYOK**           | `openai`, `anthropic`, `openrouter`, `tinfoil`, `custom`                                        | yes, except `custom` (a local endpoint may need none) |

- `needsApiKey` exempts `thunderbolt` by provider and `tinfoil` only when `isSystem === 1` ([`model-policy.ts:52-60`](../../../src/settings/models/model-policy.ts)). Test Connection is narrower, skipped for `thunderbolt` alone (`:39`), the only provider with nothing to verify.
- **Keys are never in the model row.** `SharedModel` ([`shared/defaults/models.ts:18`](../../../shared/defaults/models.ts)) omits `apiKey`; keys live in `models_secrets`, a local-only SQLite table that is never synced ([`src/db/tables.ts:144`](../../../src/db/tables.ts)), LEFT-JOINed by the DAL at read time ([`src/dal/models.ts:17-25`](../../../src/dal/models.ts)). That also makes the public `/v1/config` payload structurally incapable of leaking a key.
- **Key edits are three-valued.** `ApiKeyEdit` is `keep | replace | clear`, mapping to `undefined | value | null` for the DAL (`model-policy.ts:7-15`): `undefined` keeps the stored key, `null` deletes the row. `modelApiKeyForConnection` (`:18`) resolves the key for a catalog refresh or connection test, so a test can validate a key the user typed but has not saved.
- **Catalog discovery is per provider** ([`model-catalog.ts`](../../../src/settings/models/model-catalog.ts)): Thunderbolt's derives from the shipped defaults and is never fetched, Tinfoil's loads without a key, OpenAI/OpenRouter/Anthropic need the user's key (`catalogRequiresApiKey`, `providerAutoFetchesCatalog`).

### Changing the defaults

**Bump `defaultModelsVersion`** (`models.ts:175`) on any change, including reordering, or the colocated snapshot test fails. Model profiles ride the models gate rather than carrying their own version. Contract: [AGENTS.md](../../../AGENTS.md#reconciled-defaults-and-version-bumps).

Retiring a model is a one-way door. `cleanupRemovedDefaults` soft-deletes every alive `isSystem: 1` row missing from `defaultModels` without checking for local edits (`reconcile-defaults.ts:408-418`), so customizations on a retired default are lost. That is deliberate: historical `hashModel` field-list changes made unmodified rows look edited, stranding retired system models on devices forever. User-created rows are exempt via their null `defaultHash`.

## Self-hosting

The first four are imported once into deployment connections (above) and then ignored.

| Variable                        | Enables                                                         |
| ------------------------------- | --------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`             | the direct tier (`/v1/chat/*`)                                  |
| `FIREWORKS_API_KEY`             | the hosted agent, when `AGENT_MODEL` is a Fireworks model       |
| `TINFOIL_API_KEY`               | the confidential tier (`/v1/tinfoil/*`) and the keep-warm probe |
| `TINFOIL_ENCLAVE_URL`           | enclave base URL; must include the `/v1` prefix                 |
| `CONFIDENTIAL_API_KEYS_ENABLED` | lets a PAT reach the confidential routes                        |
| `INFERENCE_QUOTA_*`             | the four rolling-window budgets                                 |

Full descriptions: [configuration.md](../../self-hosting/configuration.md#models-and-inference). With neither connection the four catalog rows still appear (they are client-side defaults) but every managed request fails; the deployment is BYOK-only.

`GET /v1/health/models` (token-gated, `backend/src/api/health.ts:131`) probes every `defaultModels` entry against its real upstream: one non-streaming completion, 30 s per model, all at once, confidential ones through a freshly attested enclave. Failures report as `not-configured` (the connection reads as `null`), `missing-price`, `timeout`, `upstream-error` or `no-text` ([`model-probe.ts`](../../../backend/src/inference/model-probe.ts)), so the two silent failure modes above are distinguishable without reading logs. The route skips a model an admin switched off.

## File map

| Path                                                       | Role                                                                  |
| ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `backend/src/inference/routes.ts`                          | direct tier: `/chat/completions`, `/chat/v1/messages`                 |
| `backend/src/inference/managed-models.ts`                  | public slug → upstream identity, for both tiers and the hosted agent  |
| `backend/src/inference/usage-ledger.ts`                    | price lookup, cost math, rolling windows, admission and holds         |
| `backend/src/inference/usage-responses.ts`                 | the stable 503 / 429 bodies                                           |
| `backend/src/inference/managed-request.ts`                 | admission for both tiers, hold sizing, and the ledger-write callbacks |
| `backend/src/utils/streaming.ts`, `anthropic-streaming.ts` | SSE relays that read the provider stream to its final usage           |
| `backend/src/inference/metered-route-guard.ts`             | session, PAT, CLI-binding and rate-limit guard for metered routes     |
| `backend/src/inference/web-session.ts`                     | the PAT gate on confidential routes                                   |
| `backend/src/inference/cli-device.ts`                      | CLI device-grant binding check                                        |
| `backend/src/inference/client.ts`                          | upstream SDK clients and per-attempt telemetry                        |
| `backend/src/inference/model-probe.ts`                     | the deep health probe                                                 |
| `backend/src/org/deployment-import.ts`                     | the boot import of env provider keys and Haystack pipelines           |
| `backend/src/org/deployment-connections.ts`                | the per-request deployment connection reader and the boot check       |
| `backend/src/org/catalog-models.ts`                        | catalog model switches and their refusal                              |
| `backend/src/org/inference.ts`                             | org models on the direct tier: access, row, wire, key, call           |
| `backend/src/org/model-upstream.ts`                        | org model calls: header allowlist, one credential, catalog and test   |
| `shared/org-model-errors.ts`                               | the codes a refused org model call answers with                       |
| `backend/src/tinfoil/routes.ts`                            | confidential tier: the HPKE pass-through and its metering             |
| `backend/src/tinfoil/usage-metrics.ts`                     | the enclave's usage-report headers and their parser                   |
| `backend/src/tinfoil/trailer-fetch.ts`                     | upstream transport that can read HTTP trailers                        |
| `backend/src/tinfoil/keep-warm.ts`                         | enclave connection warm-up                                            |
| `backend/src/db/inference-usage-schema.ts`                 | `inference_prices`, `inference_usage`                                 |
| `shared/inference-usage.ts`                                | the `X-Inference-Model` header name                                   |
| `shared/agent-core/confidential-model.ts`                  | the confidential Pi provider (app + CLI)                              |
| `shared/defaults/models.ts`                                | the shipped catalog and its version gate                              |
| `src/ai/tinfoil-client.ts`                                 | attestation lifecycle and client caching                              |
| `src/ai/fetch.ts`                                          | managed connection resolution (`thunderbolt` provider, Messages path) |
| `cli/src/provider-runtime/tinfoil.ts`                      | CLI confidential binding                                              |
