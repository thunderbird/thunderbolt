# Organization Resources

What an org admin sets up for every member: provider connections and their keys, MCP servers,
models, skills, agents, group grants and policies. The admin screens are in `admin/screens/`
(agents, `org-connections`, `org-models`, `org-skills`); the user-facing guide is
[docs/admin/organization-resources.md](../../admin/organization-resources.md).

The shape in one line: **server-only Postgres tables, copied to each member's device through one
signed-in read, checked again by the server on every use.** None of it syncs through PowerSync.

## Tables

All in [`backend/src/db/org-schema.ts`](../../../backend/src/db/org-schema.ts), keyed by `org_id`.

| Table                     | Holds                                                                                                                                      | Delete |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| `org_secret`              | One key, its `last4` and the `bound_url` it may be sent to. The value is sealed                                                            | Hard   |
| `org_provider_connection` | An AI, search or agent provider (`provider`, `url`, typed `config`), pointing at its key through `secret_id`                               | Soft   |
| `org_mcp_server`          | An HTTP or SSE MCP server, with an optional key                                                                                            | Soft   |
| `org_model`               | A model on a connection: one an admin added (`origin = 'admin'`) or a built-in seeded once per slug (`origin = 'deployment'`)              | Soft   |
| `org_skill`               | A skill the built-in agent loads for every member; `name` is the slash slug                                                                | Soft   |
| `org_agent`               | An admin's ACP agent (a URL) or pipeline (a connection), with its category and capabilities                                                | Soft   |
| `org_resource_grant`      | A local group, or a SCIM group by its stable id, granted one resource. Agents only today                                                   | Hard   |
| `org_policy`              | One policy override as text. A missing row reads as the default                                                                            | Never  |
| `org_usage_limit`         | A monthly limit in cents on a member (`membership_id`), a local group, or a SCIM group by its stable id. See [Usage limits](#usage-limits) | Hard   |

- **Not synced.** None of these is in `powersyncTableNames`, so the upload endpoint refuses them and
  no sync rule reads them.
- **Two origins.** `origin` (`shared/org-resources.ts`) is `admin` for what an admin made and
  `deployment` for what the server imported from its own env: provider connections and the
  built-in models. The deployment rows' unique indexes count soft-deleted
  rows, so a removed one is never imported or seeded again. An admin can remove a deployment
  connection like any other and add it back: a connection added with the same provider and URL
  restores the removed row with its id and models. The import is in
  [managed-inference.md](managed-inference.md#deployment-connections).
- **Open or granted.** Models, skills, connections and MCP servers are open to every member with
  access. Agents need a grant reaching one of the member's groups.
  `org_resource_grant.resource_id` has no foreign key, so a grant on a removed resource stays inert.
- **Policies** are a registry in [`shared/org-policies.ts`](../../../shared/org-policies.ts): each key,
  its default and its parser: `personal_models_allowed`, `personal_agents_allowed` and
  `builtin_agent_allowed`, all default `true`, and `member_usage_visible`, default `false`. They hide UI only, and the server refuses nothing by them. The one server-side read is `member_usage_visible`: while it is off, `GET /v1/org/usage` answers `null`. An unknown or unparsable row reads as the default.

## Secrets

[`backend/src/org/secrets.ts`](../../../backend/src/org/secrets.ts) is the only reader and writer of
`org_secret`.

- **Sealed at rest.** `org_secret.value` goes through the `encryptedText` column codec
  ([`encrypted-text.ts`](../../../backend/src/db/encrypted-text.ts)), so `secrets.ts` and every other
  reader see plaintext and the database holds an envelope. [`secret-box.ts`](../../../backend/src/lib/secret-box.ts)
  encapsulates to an ML-KEM-768 public key per value, expands the shared secret with HKDF-SHA-256 into
  an AES-256-GCM key and nonce, and stores `$tbs1$<kid>$<base64url(kem ciphertext, ciphertext, tag)>`.
  The key pair is derived from `SECRETS_ENCRYPTION_KEY`; `kid` is the first 8 hex characters of the
  SHA-256 of the public key. A value that is not an envelope reads as plaintext, so rows an older
  release wrote keep working until the sweep seals them. The same codec seals
  `sso_provider.oidc_config` ([identity-and-access.md](identity-and-access.md#secrets-at-rest)).
- **Rotation and backfill.** `reencryptStoredSecrets`
  ([`reencrypt-secrets.ts`](../../../backend/src/db/reencrypt-secrets.ts)) runs at boot and hourly. It
  seals plaintext rows and reseals rows under a retired key (`SECRETS_DECRYPTION_KEYS`), in batches,
  replacing a value only if it is unchanged since it was read. A row under a key id that is in
  neither variable makes boot fail, naming the column and key id, never the value. Operator steps:
  [Secrets at rest](../../self-hosting/configuration.md#secrets-at-rest).
- **Write-only through the API.** A key is 16 to 4096 printable ASCII characters (`orgSecretMinLength`),
  trimmed, so the last 4 are never a large share of it. A view is `{ set: false }` or
  `{ set: true, last4 }`. An imported key under 12 characters stores a masked `last4` and shows
  `last4: null`. Audit events record only that the credential changed.
- **Bound to one URL.** A key is read only for the URL it was saved with (`bound_url`), and a read for
  any other URL throws `OrgSecretUrlMismatchError`. Changing an owner's URL needs the key again
  (`ORG_SECRET_URL_CHANGED`). The Tinfoil exception, where the confidential route also sends the key
  to the attested enclave on a `tinfoil.sh` host, is in
  [managed-inference.md](managed-inference.md).
- **Imported keys skip the admin rules.** `importOrgSecret` stores an env key bound to its URL as
  given; an admin's later change must follow the rules (`https`, no credentials, query or fragment,
  no private address; `validateOrgUrl` and `refuseBlockedOrgUrl`).
- **Changing one needs an admin.** Every route under `/v1/admin` needs the admin role, so a deployment
  with no admin can't change an imported key until one exists (`BOOTSTRAP_ADMIN_EMAILS`, see
  [identity-and-access.md](identity-and-access.md)).

Nothing in the module logs, and no error carries a key or its URL.

## Admin API

Every route is in `backend/src/org/*-routes.ts`, under `/v1/admin` on the admin server
(`createOrgAdminRoutes` in `backend/src/org/routes.ts`), behind an admin pass or an admin API key: `org-connections` (with `/test`), `org-mcp-servers` (with `/test`), `org-models` (with
`/catalog`, `/prices` and `/test`), `org-skills`, `org-agents` (with `/:agentId/probe`,
`/grants` and `/member-access/:userId`) and `policies`. The usage routes sit beside them on the same server, in `backend/src/inference/admin-usage.ts` (`usage-events`, `usage-totals`, `usage-report`, `usage-members`) and `admin-usage-limits.ts` (`GET` and `PUT usage-limits`). `/open-access` is kept only for released admin builds and
always answers an empty list; it can go once no released build calls it. Each write is audited;
the actions are `auditActions` in [`shared/admin-api.ts`](../../../shared/admin-api.ts) and their labels are in [`admin/api/audit-action-labels.ts`](../../../admin/api/audit-action-labels.ts).

## Distribution

`GET /v1/org/resources` ([`backend/src/org/member-routes.ts`](../../../backend/src/org/member-routes.ts))
answers what the signed-in member may use, as `OrgResourcesResponse`
([`shared/org-resources.ts`](../../../shared/org-resources.ts)): policies, MCP servers, skills and agents. It never holds a
key or a provider connection's URL. It carries no models: those reach the app only through `GET /config`
([managed-inference.md](managed-inference.md#built-in-models-are-org-models)). A seeded model's `model` is its
slug and an admin model's is its upstream id, so members can see the upstream id; calls resolve by the row id
the app sends in `X-Inference-Model-Id`.

- An anonymous user gets the default policies (never the org's own) and empty lists otherwise. A request without a session, or from a member without access, is a 401.
- Access is computed on every call with no cache (`loadMemberGroups` in
  [`backend/src/org/access.ts`](../../../backend/src/org/access.ts)), so a grant added or removed, or a
  member blocked, applies at the next request.

On the device, [`useOrgResourcesSync`](../../../src/org/use-org-resources-sync.ts) fetches it at start,
on focus, on reconnect and every 5 minutes, for whoever is signed in.
[`fetchAndStoreOrgResources`](../../../src/org/org-resources-sync.ts) replaces four local-only tables in
one transaction: `org_policies`, `org_mcp_servers`,
`org_skills` and `org_agents` (`localOnlyTables` in `src/db/powersync/schema.ts`).

- A 401 empties them; any other failure keeps the cached rows.
- The abort signal is checked after the reply and again inside the transaction, so a late reply for
  the previous user never lands in the current user's tables.
- A refresh that changes an org agent's URL or category clears its threads' ACP sessions
  ([acp-agents.md](acp-agents.md#org-agents)).
- Sign-out empties the tables ([delete-account-and-revoke-device.md](delete-account-and-revoke-device.md)),
  and the export leaves them out ([export-format.md](export-format.md)).

How each surface reads its table: MCP servers in
[mcp-connections.md](mcp-connections.md#org-mcp-servers), skills in
[skills.md](skills.md#organization-skills), agents in [acp-agents.md](acp-agents.md#org-agents).

## Enforcement at use

The local tables decide what the app shows. The server decides what runs, and checks again at each
use, whatever the device holds.

| Resource                | Where it is checked                                                                                              | What is checked                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Model                   | `/v1/chat/*` and `/v1/tinfoil/*`, `resolveModelForCall` in [`org/models.ts`](../../../backend/src/org/models.ts) | The model and its connection on and not removed; `members` visibility needs a member; the wire matches the route; then admission |
| Org MCP server with key | `/v1/proxy`, [`org/mcp-proxy.ts`](../../../backend/src/org/mcp-proxy.ts)                                         | A member with access; the server live and on; the target is its stored URL                                                       |
| Org agent               | `/v1/org/agents/ws`, [`org/agent-ws.ts`](../../../backend/src/org/agent-ws.ts)                                   | A live admin agent of the org, on, and granted to one of the member's groups; checked at every connection                        |
| Pipeline                | `/v1/haystack/ws`, [`haystack/routes.ts`](../../../backend/src/haystack/routes.ts)                               | A live admin agent on an admin `haystack` connection, both on, and `canUseOrgResource`; checked at open and before every turn    |

- A member's refusal of an agent or MCP server is recorded as `org_resource.access_denied`, at most 10
  per user an hour ([`org/audit.ts`](../../../backend/src/org/audit.ts)), never for anonymous callers.
  A refused model call is not recorded.
- **Skills have no server check.** The built-in agent runs on the device, so an org skill is only as
  current as the member's last refresh.
- **A keyless MCP server** connects like the member's own, so turning it off applies at the next
  refresh, not the next request.
- **The route does not stop someone who knows the agent's URL.** See
  [acp-agents.md](acp-agents.md#limits).

## Usage limits

An admin can cap what a member spends in a UTC calendar month, in USD. `org_usage_limit` holds one row per target: a member, a local group, or a SCIM group (`identity_connection_id` and `scim_group_id`, as grants store it). The limit is `monthly_limit_cents`, 1 to `usageLimitMaxCents` ($1,000,000). There is no org-wide default.

- **Which limit applies.** The member's own, else the highest among their groups, else none (`effectiveMonthlyLimitCents` in [`shared/usage-limits.ts`](../../../shared/usage-limits.ts)). Groups come from `loadMemberGroups`, so local and SCIM groups count alike, and a member without access has none. `loadMemberUsageLimit` and `memberMonthlyLimitCents` are in [`usage-ledger.ts`](../../../backend/src/inference/usage-ledger.ts). An org with no limit at all answers from one indexed query.
- **What counts.** Every `inference_usage` row of the member since `date_trunc('month', now() at time zone 'utc')`, on the database clock: managed models and org agents alike. Enforcement counts unsettled holds, and so do the month figures on the admin Members and Usage screens and in a member's own shares; the usage report counts settled rows only.
- **Where it refuses.** At or above the limit, a new turn is refused and a turn already running finishes. Managed models: admission answers `429 { error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: 'month' } }` ([managed-inference.md](managed-inference.md#the-monthly-usage-limit)). Org agents: each `session/prompt` is checked before it reaches the agent, and a refused one is answered on the socket with a JSON-RPC error, code `usageLimitRpcCode` (-32029), `data` equal to `usageLimitRefusal`. A lookup that throws answers that prompt with -32603 and leaves the socket open ([acp-agents.md](acp-agents.md#the-org-agent-route)). Pipelines are never refused, because they have no price.
- **Admin API.** `GET /v1/admin/usage-limits` pages the limits, newest change first (`cursor`, `limit`), of one `kind` (`member` or `group`) when asked, and only the `userIds` members' when given (at most `adminPageMaxSize`): the Members page asks for the own limits of the members it has loaded, a page at a time, plus every group limit, so it never reads the whole org's member limits. `PUT` sets one (`monthlyLimitCents`) or removes it (`null`), by `{ kind: 'member', userId }` or `{ kind: 'group', groupId }` with the id the groups API uses. An unknown member or group is a 404, a change writes one `usage_limit.updated` event, and a change to nothing writes none. `PUT /v1/admin/usage-limits/members` gives 1 to `usageLimitBulkMaxMembers` (100) members the same limit, or removes each one's own with `null`, in one transaction: one id that is not a member is a 404 that writes nothing, and each member whose limit changes gets its own event. `GET /v1/admin/usage-members` pages the members with usage in the window, highest cost first, then by user id: the cursor carries the last cost and id, the first page's clock (so every page reads the same window), and how many members the earlier pages delivered. A hold settles after its `created_at`, so between pages a member not yet shown can climb above the cursor. Each later page counts, in the same query, the members ranked at or before the cursor, and answers 400 `INVALID_CURSOR` when that count differs from what the earlier pages delivered, rather than leave someone out. The limit and spend reads run for that page alone (the overview asks for `limit=5`; with `userId` it returns that member alone, usage or not). It gives each member's month to date, both their monthly limits, and their 5-hour and 7-day managed spend beside the registered rolling limits, all three spends holds included, from `readInferenceSpend`, as enforcement counts them, each window null when no limit applies. Both windows are also null while the member's 7-day managed spend is zero (`hasRollingSpend`), so a member who uses only org agents gets no rolling meters: the windows leave agents out.
- **Members.** `GET /v1/org/usage` answers no amounts: the share the caller has used of each limit that applies (`fiveHour`, `sevenDay`, `month`, each `usageLimitRatio` or null without a limit, and both rolling windows null while the 7-day managed spend is zero, as above) and `resetsAt`. The shares come from `readInferenceSpend`, holds included, so a share at 1 matches a refusal. It answers `{ usage: null }` unless `member_usage_visible` is on and the caller is a member with access.

## Trace redaction

With `OTEL_EXPORTER_OTLP_ENDPOINT` set, `@elysiajs/opentelemetry` copies request and response
bodies, cookies, every header and error messages into spans, and those carry org keys among other
secrets. [`withoutSecrets`](../../../backend/src/config/trace-redaction.ts) wraps the span processor
(`backend/src/config/instrumentation.ts`) and drops, before export:

- `http.request.body`, `http.response.body` and `http.request.cookie`;
- the credential headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`,
  `set-auth-token`, and `sec-websocket-protocol`, which carries the WebSocket relay's bearer);
- every `x-proxy-passthrough-*` header but a fixed list of harmless ones, since a provider key can
  travel under any name;
- the span's status message, and each exception event's message and stack, keeping only its type.

The full upstream URL is still recorded (`x-proxy-target-url`, `url.full`). The redaction relies on
the SDK span keeping its state in its own fields (`sdk-trace-base` 2.x), so check it on an
OpenTelemetry upgrade.

## Accepted limits

- **The deployment reads chats on company models.** The backend calls the provider with the stored
  key, so each turn crosses it in plaintext, as on the direct managed tier. See
  [e2ee-threat-model.md](e2ee-threat-model.md#known-and-accepted).
- **Sealed agents still get the chat's project context**, since that is context the member chose,
  not a skill ([acp-agents.md](acp-agents.md#sealed-and-extensible)).
- **Policies are UI only.** Nothing on the server refuses a personal model or agent.
- **Older app builds lose the Haystack agents.** Pipelines left agent discovery for
  `GET /v1/org/resources`; `MIN_APP_VERSION` is the lever
  ([upgrading.md](../../self-hosting/upgrading.md#pipelines-become-agents)).

## Files

| File                                                     | What it is                                      |
| -------------------------------------------------------- | ----------------------------------------------- |
| `backend/src/db/org-schema.ts`                           | the tables                                      |
| `backend/src/org/secrets.ts`                             | the key store                                   |
| `backend/src/lib/secret-box.ts`                          | the ML-KEM + AES-256-GCM envelope               |
| `backend/src/db/encrypted-text.ts`                       | the column codec that seals on write            |
| `backend/src/db/reencrypt-secrets.ts`                    | the boot and hourly backfill and rotation sweep |
| `backend/src/org/access.ts`                              | member groups, grants, `canUseOrgResource`      |
| `backend/src/org/member-routes.ts`                       | `GET /v1/org/resources`                         |
| `backend/src/org/deployment-import.ts`                   | the boot import of env provider keys            |
| `backend/src/org/audit.ts`                               | the access-denied recorder and its budget       |
| `backend/src/config/trace-redaction.ts`                  | the span redaction                              |
| `shared/org-policies.ts`                                 | the policy registry                             |
| `shared/org-resources.ts`                                | origins, audit target types, the member reply   |
| `src/org/org-resources-sync.ts`                          | the fetch-and-replace of the local tables       |
| `src/org/use-org-resources-sync.ts`                      | when the app refreshes                          |
| `src/org/agent-policies.ts`, `src/org/model-policies.ts` | the member-side policy reads                    |
