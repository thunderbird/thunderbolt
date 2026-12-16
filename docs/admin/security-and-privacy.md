# Security and Privacy

What Thunderbolt stores, what leaves your infrastructure, and what you can and cannot see as the
operator of a deployment.

> **End-to-end encryption is a preview feature** and has not had a cryptography audit.

## The short version

Conversations live on each device first, and reach your server only once sync is on for that device.
Synced content is encrypted on the device, so you cannot read a user's chats from your database
unless you run organizational key escrow. Own-key model and HTTP/SSE MCP traffic passes through
your Thunderbolt server in the web app and in desktop/mobile with **Use Cloud Proxy** on for
non-loopback targets. With it off (the default) in desktop and mobile, those requests go directly
from the device. Provider API keys are stored only on the device that entered them; a relayed request
forwards the key without storing it. Keys an admin enters for org connections and org MCP servers
are the exception: your server stores them, each bound to one URL. It adds an org MCP server's key to
that server's relayed requests, and uses a connection's key only to test it. Uploaded files stay on the device too, and are sent only inside
the request that answers that turn.

A prompt goes to whichever model provider answers it, and to a web search provider if the model
searches. Nothing goes to the Thunderbolt team by default: analytics need a key you configure, and
each user can turn them off.

## Where data lives

| Data                                                            | On the device | Stored on your server               |
| --------------------------------------------------------------- | ------------- | ----------------------------------- |
| Chats, messages, tasks, skills, projects, automations, settings | Always        | Only when the user enables sync     |
| Model configuration (names, endpoints, tuning)                  | Always        | Only when the user enables sync     |
| External agent entries (name, address, description)             | Always        | Only when the user enables sync     |
| The device list (names, last-seen times)                        | Always        | Once the device registers for sync  |
| Provider API keys                                               | Always        | Never                               |
| Tool server addresses and their credentials                     | Always        | Never                               |
| External agent credentials                                      | Always        | Never                               |
| Uploaded files (PDFs, images, documents)                        | Always        | Never                               |
| Account record and sign-in sessions                             | No            | Always                              |
| Managed inference usage (model, token counts, cost)             | No            | Always, when you run managed models |

A **tool server** here means an MCP server: a small service a user points the app at so the model can
call its tools.

Every device keeps a full local database and reads and writes there first, so the app works offline
once the user is signed in. Sync is per device and off by default. Signing in through the in-app sign-in modal opens the
device-setup wizard, and sync turns on once the wizard finishes. With `POWERSYNC_URL`
unset there is no sync at all and your server never receives conversation data. Even with sync on,
uploaded file contents, a user's own provider API keys, and tool server and external agent
credentials never leave the device (keys an admin enters for the org are stored on your server instead): a file attached on a laptop is not readable from the same account's phone, and a
tool server has to be added again on each device.

## End-to-end encryption

Always on, with nothing to configure. There used to be a server setting, and it was removed because
a compromised server could switch it off to collect plain text.

**How it works**

- Each device generates its own key pairs, one classical and one post-quantum. Private keys never
  leave the device.
- Data keys encrypt the content, and a single account key unlocks the data keys. Your server stores
  the data keys sealed under the account key, and a copy of the account key sealed to each device's
  public keys, so only that device can open its own copy.
- The first device on an account creates the keys and shows the user a 24-word recovery phrase,
  once. Sync turns on when they confirm it.
- A later device unlocks after fingerprint approval from an already-trusted device, entry of the
  current recovery phrase, or use of an available passkey enrolled for sync.
- If every trusted device is lost, the current phrase or an available sync passkey can unlock a new
  device. Organizational key escrow separately permits offline operator decryption with its private key.
- Revoking a device ends its sessions and replaces both the account key and the data key used for
  new writes, so the revoked device never receives the new ones. The recovery phrase keeps working.
  The device clears its local database and keys the next time it connects. One that never comes
  back online keeps its decrypted rows and old keys.

**What it covers**

Before upload the device encrypts message content, chat titles, task text, saved prompts, skill
text, project names, descriptions and instructions, setting values, model names and endpoints and
descriptions, per-model tuning overrides, automation schedule times, and external agent names,
addresses and descriptions. Anything not in that list syncs as plain text.

Record ids, timestamps, relationships, ordering, deletion markers, on/off flags and icons stay
readable on the server. So do device names, which the app sends in a header on every sync-token
request.

**Limits worth knowing**

- Encryption covers what is synced, not what the model provider sees: the prompt is decrypted on the
  device and sent to the provider that answers it.
- Rows synced in plain text before a deployment upgraded to always-on encryption are not
  re-encrypted. See the [upgrade note](../self-hosting/configuration.md#encryption).
- A user is capped at 10 trusted devices per account when one device approves another and when a bridge or CLI device is added. Recovering with the recovery phrase or a passkey can go past it.
- No cryptography audit yet.

> With [organizational key escrow](../self-hosting/configuration.md#organizational-key-escrow) on,
> each account key is also sealed to your organization's public key when it is created or replaced,
> so whoever holds the private half can decrypt that account's data offline.

## What leaves your deployment

| Destination                                                | What it receives                                                                                                                                                                                                                                                                      | How to stop it                                                                                                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model providers the user adds                              | The prompt, conversation history, and attachments, plus the user's own API key. With Use Cloud Proxy off (the desktop/mobile default), providers get requests directly from the device and see its IP address                                                                         | Point users at a local model server instead                                                                                                                                   |
| Tool servers and external agents the user adds             | An MCP server gets the arguments of each tool call; an external agent gets the conversation it answers. Both get the user's own credential. With Use Cloud Proxy off (the desktop/mobile default), servers get requests directly from the device and see its IP address               | `ALLOW_CUSTOM_AGENTS=false` hides the add-agent control; it is not enforced server-side. MCP servers have no equivalent switch                                                |
| Company models and organization tools and agents           | Your server relays the conversation to organization agents and sends prompts, history and attachments to company model providers. Organization MCP servers receive tool arguments. See [Organization resources](#organization-resources)                                              | Remove or turn them off under **Admin**. Agent access is granted per group                                                                                                    |
| Managed models you configure                               | Depends on the tier, see below                                                                                                                                                                                                                                                        | Turn the connection off under **Admin → Connections**, or never set the key. Once a key was imported, unsetting it changes nothing                                            |
| Google (when users connect it)                             | Each Google tool call's arguments and results, with the user's token. In the web app they pass through your server (`/v1/proxy`); with Use Cloud Proxy off (the desktop/mobile default), the device calls Google directly                                                             | Leave `GOOGLE_CLIENT_ID` unset. An empty `GOOGLE_MCP_SERVICES` only stops new connections                                                                                     |
| Exa (web search, page fetch)                               | The search query, and the URL of any page the model reads                                                                                                                                                                                                                             | Turn the Exa connection off under **Admin → Connections**, or never set `EXA_API_KEY`. A user can also switch the **Thunderbolt** connection off under Settings → Connections |
| Open-Meteo                                                 | A place name or coordinates, for location search and weather                                                                                                                                                                                                                          | Not separately configurable today                                                                                                                                             |
| Resend                                                     | The recipient address for sign-in codes                                                                                                                                                                                                                                               | Leave `RESEND_API_KEY` unset, which also disables email sign-in                                                                                                               |
| PostHog                                                    | Product analytics, never prompt or response content                                                                                                                                                                                                                                   | Leave `POSTHOG_API_KEY` unset                                                                                                                                                 |
| Google Fonts (`fonts.googleapis.com`, `fonts.gstatic.com`) | Requests from your server, at startup and on retry, for the fonts `BRANDING` names. No user data; users' browsers never contact Google                                                                                                                                                | Leave the font tokens out of `BRANDING`                                                                                                                                       |
| Your logo host                                             | Requests from your server, at startup and on retry, for the logo URLs in `BRANDING`. No user data; users' browsers and emails never contact it                                                                                                                                        | Leave `logo` out of `BRANDING`                                                                                                                                                |
| The Thunderbolt team                                       | Nothing beyond the desktop update check, unless you configure debug transcript forwarding                                                                                                                                                                                             | Leave `DEBUG_TRANSCRIPT_UPSTREAM_URL` unset, which is the default                                                                                                             |
| The update feed (desktop only)                             | App version, OS, architecture and IP, shortly after each launch                                                                                                                                                                                                                       | Rebuild the app with `updater.endpoints` removed                                                                                                                              |

Own-key model and HTTP/SSE MCP requests pass through your Thunderbolt server in the web app
and in desktop/mobile with **Use Cloud Proxy** on for non-loopback targets. With it off (the default)
in desktop and mobile, they go directly from the device. When relaying, your server forwards the
bytes and the user's credential untouched and stores neither; for an org MCP server with a key, it
drops any credential the user sends and adds the org's stored key instead. Access logs record the upstream
hostname, not the full URL, so a user's browsing is not written into your logs.

> Tracing is the exception. With `OTEL_EXPORTER_OTLP_ENDPOINT` set, each request's headers are
> recorded alongside the trace. Your server strips request and response bodies, cookies, credential
> headers (including every forwarded `X-Proxy-Passthrough-*` header but a few harmless ones) and
> error messages before export, but the full upstream URL is still recorded (`x-proxy-target-url`,
> `url.full`). Drop those attributes at your collector, or leave tracing off.

A model server on the user's own machine, such as Ollama or LM Studio, is the exception: the app
calls it directly, so the prompt and reply never cross your infrastructure. The rest of the turn
still does, including synced rows, link previews, web-search calls and analytics. The bypass covers
custom loopback models on every platform. On desktop and mobile, loopback models, HTTP/SSE MCP
servers and external agents always connect directly, even with Use Cloud Proxy on.
Servers elsewhere on the LAN need Use Cloud Proxy off for direct connections.

Only your server fetches a preview page, and only for a signed-in Pro user with Cloud integrations on:
a link a user pastes or a model returns becomes a request from your infrastructure to that site, with no
user credential attached to the upstream call. The card goes through `/v1/proxy` when the session proxies,
and through `POST /v1/preview` on desktop and mobile with Use Cloud Proxy off. The device never requests
the page itself. The preview image follows the session's hop instead: your server when the
session proxies, the device when Use Cloud Proxy is off. The app shows those bytes from memory, so
the webview does not request the publisher. That includes thumbnails from a user's own search
connection: on the web the image address reaches your server in `X-Proxy-Target-Url`. Only Otari and
Tinfoil search results skip the image request. A browser with no cloud session loads the thumbnail
directly from the publisher.

Each device keeps a cache of the previews it has shown, in IndexedDB in the signed-in account's local
data: thumbnail-sized images, page details, and pages or images that failed in the last 12 hours. Reopening
a chat, or seeing the same link again, makes no request. The cache is never synced, and it is deleted with
the account's other local data. Deleting a chat also removes what that device cached for the chat's links,
unless another chat still shows them. Other signed-in devices keep their own cache until the entry is pushed
out by newer ones or their local data is deleted.

> With debug transcript forwarding on, a user can share one thread at a time from the chat view,
> after an explicit consent check. A shared transcript carries the whole conversation plus the user id
> and email your deployment holds. Whoever runs the intake retains it (the share dialog names them,
> from `debugTranscriptRecipient` in `BRANDING`, and says the Thunderbolt team by default), and it survives
> deletion of the submitting account.

## Managed models and confidential inference

"Managed" means your deployment holds the provider key and any signed-in user can chat without
configuring anything. There are two tiers.

| Tier         | Enabled by                                     | What your server sees                                                                            |
| ------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Direct       | The Anthropic connection (`ANTHROPIC_API_KEY`) | The full request and the response stream                                                         |
| Confidential | The Tinfoil connection (`TINFOIL_API_KEY`)     | Neither. The device encrypts the request for a verified enclave and your server relays the bytes |

An **enclave** is a hardware-isolated environment the model runs inside. Before sending anything,
the device checks the enclave's attestation, a signed statement of exactly which software is running
there, and encrypts the request so that only that enclave can open it. Your server holds no key that
can open the payload.

The default shipped model is a confidential one, so a deployment that sets only `TINFOIL_API_KEY`
runs entirely on that tier. An admin can turn either connection off under **Admin → Connections**, and
each built-in model off under **Admin → Models**.

On the confidential tier your server still records the account, the
model, timing, HTTP status, and token counts. Those counts come back from the device, because only
the device can read the response, so a modified client can under-report its own usage. It cannot
charge another account or invent a price, because your server fixes the account, the model, and the
rate before the request goes out.

Chat turns on both tiers are metered against rolling per-user spend caps, and a model with no
configured price is refused rather than served for free. Voice transcription and speech run over the
same confidential route but are not metered or charged against those caps. See
[spending limits](../self-hosting/configuration.md#spending-limits).

### Stored provider keys

The provider keys in the environment are imported once into the database at startup, and from then
on they live there, beside any key an admin enters for an organization connection or MCP server.

- **Encrypted at rest.** Keys in the `org_secret` table, and the OIDC provider configuration
  including client secrets, are sealed with `SECRETS_ENCRYPTION_KEY` (ML-KEM-768 and AES-256-GCM), so a
  database dump or backup does not expose them. This does not protect against someone who holds the key
  or can run commands in the API's environment. Keep the key with your backups: a lost key cannot be recovered, and
  the API will not start until the values sealed under it are cleared and entered again. SAML provider
  configuration holds no secret and is not sealed. See
  [Secrets at rest](../self-hosting/configuration.md#secrets-at-rest).
- **Sign-in tokens.** OAuth access and refresh tokens stored for linked Google and Microsoft accounts
  are encrypted by Better Auth with a key derived from `BETTER_AUTH_SECRET`. The ID token is stored as
  issued: a signed token carrying the user's identity claims. Rows written before this release stay
  plain until the user next signs in.
- **Shown as "set".** The admin API never returns a key. It shows whether one is set and, from 12
  characters, its last 4; a shorter key shows only that it is set. Audit events record only whether a
  key changed, never its value or last 4.
- **Sent only to its URL.** Each key is bound to the URL it was saved with and is sent nowhere else. A
  URL change needs the key entered again.
- **The Tinfoil exception.** The Tinfoil key is bound to the stored enclave URL, but the confidential
  route also sends it to the enclave Tinfoil's router assigns a request, on a `tinfoil.sh` host over
  HTTPS, as the keep-warm probe and the health check do. That is how the attested enclave is reached.
- **Admin only.** Changing an imported key needs the admin role. Without `BOOTSTRAP_ADMIN_EMAILS` the
  keys can't be changed until someone is an admin.

## Organization resources

The connections, models, MCP servers, skills and agents an admin sets up for the organization (see
[Organization resources](./organization-resources.md)) live on your server, outside end-to-end
encryption.

- **Your server can read chats on company models.** Every request to a company model goes through
  your server, which adds the connection's key, so the prompt, the conversation history, the
  attachments and the reply pass through it in plain text, as on the direct managed tier. The
  provider you connected receives them too. End-to-end encryption protects stored rows, not these
  requests.
- **Organization MCP servers with a key** are reached only through your server, which adds the key.
  It sees each tool call and its result.
- **Organization agents get the conversation they answer.** A sealed agent gets none of the member's
  skills and no MCP servers, but it does get the instructions and knowledge of the member's project
  when the chat is in one: the member chose that project for the chat.
- **Your server reads organization agent turns.** Members reach an agent you registered only through
  your server, which connects to it for them. The messages and replies pass through it in plain text,
  and it reads each reply to count the turn's tokens for the usage report.
- **Agent access is checked on every connection, but it does not protect the agent.** Your server
  checks the group grant each time a member connects, and Thunderbolt doesn't send the agent's
  address to members' devices. What the agent says about itself (its name, description and
  capabilities) is shown as it gives it. Someone who already knows that address can still reach the agent another way. See
  [ACP agents](../internals/architecture/acp-agents.md#limits).
- **Skills and settings are stored in plain text.** Organization skills, models, connections and
  policies are server rows readable from your database, and their keys are encrypted at rest (see
  [Stored provider keys](#stored-provider-keys)). Members' devices hold a copy of what they may use,
  never a key.

## Telemetry

Two independent switches, and both must be on before anything is sent. `POSTHOG_API_KEY` on the
server is unset by default, and no key means no analytics client exists in the app. The user's own
preference, **Anonymous Usage Data**, is on by default and can be turned off under Settings →
Preferences → Help Thunderbolt Improve. Turning it off covers every device that syncs the account.

Events are sent to your server and relayed from there, so the app never contacts an analytics host
directly and you can block the egress at your firewall. Where your server forwards them is
`POSTHOG_HOST`, which defaults to PostHog's US cloud; point it at your own instance if you run
one.

We never collect prompts, model responses, API keys, search queries, file names, file
contents, skill or agent names, or the text of anything a user wrote, with two exceptions: a custom
model's identifier is the string the user typed, and an error's stack trace is passed through as the
runtime produced it, so it can contain a URL. Events carry event names and
single values such as a model identifier, a provider name, a character count, and timings. Query strings and fragments are removed from the URL
properties the app reports, `/chats/:id` is collapsed to its route pattern while other dynamic
segments are not, and any property literally named `apiKey` is stripped as the last step before
sending. Automatic collection is off entirely: no
click capture, no pageviews, no session recording, no surveys, no performance capture. An error the
app handles is reported with its code, message and stack trace.

Your server adds events of its own for managed inference: one per generation on the direct tier,
carrying the model, provider, latency, HTTP status and token counts, and one when an upstream fails,
carrying the error class plus any code or request id the provider returned. Neither carries request
or response content.

Every event the app can send is listed in the published
[telemetry disclosure](https://github.com/thunderbird/thunderbolt/blob/main/TELEMETRY.md).

## What an administrator can and cannot see

The admin app manages members, groups, sign-in methods, the organization's resources and the audit
log, and no screen in the product shows one user another user's conversations. What follows is about
direct access to your own database and logs.

**You can see**

- Account records: email address, sign-in sessions, and the list of registered devices with their
  names and last-seen times.
- Managed inference usage per account: model, token counts, and cost.
- Server logs and traces: request paths, status codes, and the hostnames of upstreams a proxied
  request reached.
- Every field outside the encrypted list above, for every account with sync on.
- Rows synced in plain text before a deployment upgraded to always-on encryption.
- Plaintext prompts, replies and attachments in transit for requests relayed through your server:
  own-key models in the web app or non-loopback models with Use Cloud Proxy on in desktop/mobile,
  and managed models except confidential inference. Direct device requests bypass the relay.
  Encryption covers stored rows.
- Plaintext prompts, replies and attachments of every chat on a company model, and every provider
  and MCP server key stored for the organization, imported or entered by an admin, to anyone who holds
  `SECRETS_ENCRYPTION_KEY` or can run commands in the API's environment. They are encrypted in the database.

**You cannot see**

- Users' own stored provider API keys, tool server credentials, or external agent credentials. They are excluded
  from sync, but own-key model and HTTP/SSE MCP credentials pass through your server in relayed requests.
- Uploaded file contents, which never reach your server for storage.
- Prompts or responses on the confidential inference tier.
- Encrypted content, including messages. User recovery requires a trusted device, the current
  recovery phrase or an available passkey enrolled for sync. Operator-held organizational escrow
  keys permit separate offline decryption.
- Anything on a device whose owner never enabled sync.

## What a user controls

| Action                   | Where                         | Effect                                                                                                                       |
| ------------------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Turn sync on or off      | Settings → Preferences → Data | Off keeps everything local to that device                                                                                    |
| Approve or deny a device | Settings → Devices            | An unapproved device cannot decrypt anything                                                                                 |
| Revoke a device          | Settings → Devices            | Ends its sessions and replaces the keys it held. Its local data is cleared the next time it connects                         |
| Export data              | Settings → Preferences → Data | One ZIP file with chats, attachments, settings, models, skills, and configuration                                            |
| Delete account           | Settings → Preferences → Data | Permanently deletes the account record on the server and everything synced with it. Other signed-in devices clear themselves |
| Delete all local data    | Settings → Preferences → Data | Clears this device only. The account and anything already synced are untouched                                               |

An export includes the attached files.

> An export contains the user's provider API keys, tool server credentials and external agent keys in
> plain text, and it is not encrypted at rest. Treat it as a secret. Google and Microsoft tokens are
> the one credential class left out; the user re-authorizes those on the new device.

## Hardening a deployment

| Do this                                                               | Why                                                                                                                                                          |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Replace every credential in the evaluation Compose file               | It ships a fixed PowerSync secret, OIDC client secret and Postgres password so the stack starts unattended                                                   |
| Generate `BETTER_AUTH_SECRET` with `openssl rand -hex 32`             | It signs sessions and is the one value with no default                                                                                                       |
| Generate `SECRETS_ENCRYPTION_KEY` with `openssl rand -base64 32`      | It seals stored provider keys and SSO client secrets; the API will not start without it. Back it up with the database                                        |
| Set `CORS_ORIGINS` to your exact origins                              | Wildcards are not accepted, and the default only covers local evaluation                                                                                     |
| Leave `RATE_LIMIT_ENABLED` at `true`                                  | Sign-in and inference limits protect spend and accounts                                                                                                      |
| Set `TRUSTED_PROXY` only if you know what fronts the server           | The wrong value lets a client claim any IP and walk past those limits. Empty behind a CDN puts every client in one bucket, and many users get `429` together |
| Set `MONITORING_TOKEN`                                                | The deeper health checks refuse to run without it                                                                                                            |
| Set `MIN_APP_VERSION=0.1.135` when upgrading from an older release    | Older apps can upload plain text, or silently stop syncing                                                                                                   |
| Rotate `POWERSYNC_JWT_SECRET` to cut off every outstanding sync token | Individual sync tokens cannot be revoked. They expire 5 minutes after issue by default                                                                       |

Full variable reference: [Configuration](../self-hosting/configuration.md).

## Reporting a vulnerability

Report privately through the
[security advisory form](https://github.com/thunderbird/thunderbolt/security/advisories/new). Don't
open a public issue. Triage, questions, and the fix confirmation all happen in the advisory thread,
and you are credited when it is published unless you ask otherwise.

Two areas are meant to take attacker-influenced input and are the most interesting targets: the
request forwarder, which fetches a URL the client supplies, and the end-to-end encryption.
Known non-findings: the published credentials in the evaluation Compose file, the fields the
encrypted list leaves readable, and rows synced in plain text before a deployment upgraded to
always-on encryption. Third-party services a deployment is pointed at,
including model providers and identity providers, are out of scope here; report those to their
owners.

Test against your own deployment or your own account. Don't read other people's data, and don't
degrade the service for others.
