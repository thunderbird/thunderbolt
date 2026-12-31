# Models

A Thunderbolt deployment does not ship with a model. Either you set provider keys on the server and pay for the inference yourself, or each user adds their own key in the app. The second route also covers a model server of your own, which may not need a key at all.

## Two ways to provide models

|                               | Deployment-provided                       | Bring your own key                           |
| ----------------------------- | ----------------------------------------- | -------------------------------------------- |
| Who holds the credential      | Your server                               | The user's device                            |
| What the user does            | Nothing, the model works on first sign-in | Adds a provider key in **Settings → Models** |
| Who is billed                 | You, on one provider account              | Each user, on their own account              |
| Spend controls                | Per-account rolling limits you set        | None, Thunderbolt does not meter these       |
| Works without internet access | No                                        | No, unless the model runs locally            |

The two can coexist. Users pick per chat from whatever is available to them.

We recommend server keys if you are willing to fund inference. Users get a working model on first sign-in with nothing to configure, and you get spend limits, which bring-your-own-key gives you no way to apply.

## When no server keys are set

Neither provider key is set by default, so a deployment is bring-your-own-key only until you set one.

An admin can turn off or remove a deployment-provided model for everyone under **Admin → Models** (see [Managing the built-in models](#managing-the-built-in-models)). Each user can also disable or delete a model in **Settings → Models**. If you do not intend to fund server-side inference, tell your users to add their own key.

> Four deployment-provided models are listed in the app regardless of what you configure, because the list ships with the release. Without the matching server key they look selectable and fail when a message is sent.

## Deployment-provided models

Set these on the API service and restart. They are read once: on the first start that sees a key, the server imports it into a deployment connection, and from then on the connection is the source of truth. Manage it under **Admin → Connections**, where an admin can turn it off, replace its key, or change its URL where the variable set one. An admin can also remove it and add it back with a key; a removed connection is never imported again from the variables. See [Removing a deployment connection](#removing-a-deployment-connection).

After the import, the server no longer reads these variables. Changing or removing one has no effect, and each start logs `deployment_env_ignored` with the variable names (never the values) while the variable differs from the stored connection. Setting a variable for a provider that was never imported does import it on the next start. See [Upgrading](./upgrading.md#provider-keys-move-into-the-database).

Changing an imported key needs an admin, so set [`BOOTSTRAP_ADMIN_EMAILS`](./configuration.md#first-admin) before the first start: a deployment with no admin can't rotate its keys until someone holds the role. The keys are sealed with `SECRETS_ENCRYPTION_KEY` before they reach the database; see [Stored provider keys](../admin/security-and-privacy.md#stored-provider-keys).

| Variable              | Default                           | Enables                                                                 |
| --------------------- | --------------------------------- | ----------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`   | none                              | Opus 5.5, routed to Anthropic through your server                       |
| `TINFOIL_API_KEY`     | none                              | DeepSeek V4.1 Flash, GLM 5.3 and Kimi K3.1 Pro, the confidential models |
| `TINFOIL_ENCLAVE_URL` | `https://inference.tinfoil.sh/v1` | The enclave endpoint. Keep the `/v1` suffix                             |

Those keys cover four models. The first start with a release seeds them into **Admin → Models**; a model a later release adds is seeded on its first start.

| Model               | Tier         | Context window   | Notes                                                                                                                                         |
| ------------------- | ------------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| DeepSeek V4.1 Flash | Confidential | 1,048,576 tokens | The default model on a new account. Fastest and cheapest of the four. Accepts image attachments                                               |
| GLM 5.3             | Confidential | 131,072 tokens   | Stronger and slower. Text only, image attachments are dropped before sending                                                                  |
| Kimi K3.1 Pro       | Confidential | 262,144 tokens   | Moonshot's flagship, for coding and agentic work. The most expensive confidential model. Accepts image attachments                            |
| Opus 5.5            | Standard     | 1,000,000 tokens | Anthropic's top reasoning model, and the only one of the four where your server sees the full request and response. Accepts image attachments |

Beyond these four, an admin can add models on any connection, including the deployment ones, under **Admin → Models**. Users can also add their own keys or a custom endpoint.

### Managing the built-in models

Once seeded, each of the four models is a row in **Admin → Models**, listed with the models an admin added and edited the same way. An admin can turn a model off, remove it, restore it by adding it back, and change its visibility (**Everyone**, which includes people who aren't members of the organization, or **Members only**) and its prices (input, output and cache read, in USD per 1M tokens). A model that is off or removed is hidden from every model picker and refused by the server, for everyone. The refusal comes before the spend check, so it is never charged. A device drops the model when it next reads the server's config, which is at launch, when the app becomes visible, and every five minutes. Until then sending to it shows the model as unavailable.

Every model is priced and counted against the spend limits below, so a model with no price is refused with a 503 until an admin sets one. A model also needs its provider's connection. A row on a connection that is off or removed does nothing, and the row says which connection it needs.

Some limits:

- Edits and removals stick. The release's defaults are not read again for a slug that has a row, deleted or not.
- Adding a model on the Tinfoil connection lists the chat models the enclave serves, with Tinfoil's list prices and context windows filled in. Every model on it is confidential. Its ID can't be changed afterwards: the app seals each request to the enclave with the name it already holds.
- Older confidential model names that earlier app releases still send aren't rows; turn the Tinfoil connection off to stop them.
- Voice follows only the Tinfoil connection, not the models.
- The hosted agent's model (`AGENT_MODEL`) is not a row in this list. Turning its provider's connection off stops it.
- For confidential chats, the server reads which model a request is for from a header the app sends, as spend accounting does. It can't read the sealed body.

### Removing a deployment connection

An admin can remove a deployment connection under **Admin → Connections**, like any other. The dialog says what stops: for Anthropic, Opus 5.5 and any model on it and the hosted agent if it runs there; for Tinfoil, the confidential models and voice; for Exa, web search and page fetches. The key is deleted. The models on it leave the list and return when the connection is added back.

To add it back, open **New Connection**, choose the name under **Add back** and enter a key. The same provider and URL restore the removed connection with its models, and nothing else needs a restart. The environment variables are not read again, so a removed connection stays removed across restarts until an admin adds it back.

### Spend limits

The server checks the price of every managed chat request, including calls to built-in models, models an admin adds and the hosted agent's model. In **Admin → Usage → Settings**, set separate amounts per account for the last 5 hours and the last 7 days. Both windows move continuously. You can turn each window on or off independently for anonymous and registered users. [New installations](./configuration.md#spending-limits) start with all four limits off. Set anonymous limits before admitting visitors.

A [monthly limit](../admin/organization-resources.md#usage-limits) can also apply to a member. It includes managed models and organization agents. Members who reach a limit can select **Ask for more** in chat. They can still use their own keys and personal endpoints.

The database stores estimated token prices. Check your provider's bill for actual costs.

Before a request starts, the server reserves its estimated maximum cost. If a limit applies, the server reserves at most the smallest amount left across the enabled limits. This reservation is called a hold. All API instances share holds.

In each window that counts a running request's hold, another request can start only if its full estimated cost fits. A single request can still take spending past a limit. The server then refuses new requests until spending falls below that limit.

The reported cost replaces the hold when the request finishes. A request that never reaches the provider costs nothing. The server also releases the hold if the provider refuses the request without reporting usage. If a successful response lacks usage data, the server keeps the hold as the charge and logs `inference_usage_missing`. During a graceful shutdown the server releases holds for requests it interrupts. A crash can leave those holds in place.

On a built-in model, pressing Stop still charges the whole answer because the server reads the response to the end. On a model from a connection an admin added, Stop ends the provider call. The server estimates the cost of what streamed so far and charges nothing if there was no output.

Your server cannot read requests sent to confidential models, so it asks the Tinfoil enclave for their token counts and charges them at the stored price. Two kinds of usage are not counted: Tinfoil fees beyond tokens, such as built-in web search, and audio requests.

Requests made with a user's own key or through a custom endpoint they added themselves do not count.

### Model prices

Quota accounting looks up a price for every deployment-provided request in the `inference_prices` table, keyed by `(provider, model)`. A model with no row is refused with `price-unavailable` before any upstream call, so a price row is necessary for a model to be usable, but not sufficient: the model must also be registered and routed. The managed chat routes recognize the Anthropic and confidential models only; the Fireworks rows are used by the hosted agent when `AGENT_MODEL` names a Fireworks model (see [Hosted agent](./configuration.md#hosted-agent)). Prices are integers in nano-USD per token (USD per million tokens x 1000), so $1.40 per million input tokens is `1400`.

Rows are seeded by data-only Drizzle migrations (`backend/drizzle/0028_*`, `0029_*`, `0033_*`, `0034_*`, `0035_*`, `0047_*`), `0037` adds the cache-read column and sets the Fireworks rates, and `0040` moves the Tinfoil rows to Tinfoil's list prices; there is no admin route. To add a model:

1. Run `bun db generate --custom --name=seed-<provider>-<model>-price` from `backend/`. This creates an empty migration and its `_journal.json` entry, and also writes `meta/00NN_snapshot.json`, which must be committed with the migration.
2. Add an `INSERT INTO "inference_prices"` row, with the source and verification date in a comment. The `model` value must match the id the request sends; for Fireworks that is the full `accounts/fireworks/models/<name>`. End the statement with `ON CONFLICT` so it keeps an operator's hand-set price: the live upsert below can create the same row out of band, and a plain INSERT would then fail at startup. Set the cached-input rate when the provider publishes one; null bills cache reads at the input rate (Anthropic: a tenth of it).

   ```sql
   INSERT INTO "inference_prices" ("provider", "model", "input_nano_usd_per_token", "output_nano_usd_per_token", "cache_read_nano_usd_per_token")
   VALUES ('fireworks', 'accounts/fireworks/models/glm-5p3', 1400, 4400, 260)
   ON CONFLICT ("provider", "model") DO NOTHING;
   ```

3. Deploy; migrations run on startup.

To change a price on a running deployment without a migration, run the equivalent SQL:

```sql
INSERT INTO inference_prices (provider, model, input_nano_usd_per_token, output_nano_usd_per_token, cache_read_nano_usd_per_token)
VALUES ('fireworks', 'accounts/fireworks/models/glm-5p3', 1400, 4400, 260)
ON CONFLICT (provider, model) DO UPDATE
SET input_nano_usd_per_token = EXCLUDED.input_nano_usd_per_token,
    output_nano_usd_per_token = EXCLUDED.output_nano_usd_per_token,
    cache_read_nano_usd_per_token = EXCLUDED.cache_read_nano_usd_per_token,
    updated_at = now();
```

Migration `0033` seeds `accounts/fireworks/models/glm-5p3` and `accounts/fireworks/models/minimax-m3`. Those two and `claude-opus-5-5` are the ids the [hosted agent](./configuration.md#hosted-agent) accepts as `AGENT_MODEL` (`managedAgentModels` in `backend/src/inference/managed-models.ts`); a new agent model needs an entry there as well as a price row.

Prompt tokens served from the provider's cache are priced by the nullable `cache_read_nano_usd_per_token` column. Migration `0037` sets it from Fireworks' published cached-input prices, 260 for `glm-5p3` and 60 for `minimax-m3`, `0040` sets Tinfoil's, 450 for `glm-5-3` and 10 for `deepseek-v4-1-flash`, and `0047` sets 400 for `kimi-k3-1-pro`. When the column is null, Anthropic rows bill cache reads at a tenth of the input price and every other provider bills them at the full input price, which overstates spend. The upsert above sets it on a running deployment.

## Company models

An admin can also add models for every member of the organization, on provider connections they set
up under **Admin → Connections**: OpenAI, Anthropic, OpenRouter, Fireworks or any OpenAI-compatible
server. The key is stored on your server and never reaches a device. Admins set a price for each
company model, its calls count against spending limits, and the per-user request rate limit applies.
Anonymous users and people outside the organization don't get them. Every request goes through your server, which can read it. See
[Organization resources](../admin/organization-resources.md#models).

## Confidential inference

The confidential models run inside a hardware enclave: an isolated, memory-encrypted part of a server that can prove which software it is running and that nobody, not even whoever operates the machine, can read what is inside. Before sending anything, the app checks that proof and then encrypts the request so that only that enclave can open it. Your server relays sealed bytes it cannot read, in either direction.

In the app these models carry a **Private** badge. The badge describes the model, not the chat: users can switch any chat between confidential and standard models, and only the requests sent to a confidential model take the enclave path. Moving a chat to an agent other than the built-in one needs no confirmation, and that agent can read the history sent to it.

Message content is what the enclave path protects, in both directions, from your server, from the operators of the relay, and from the inference provider's own operators. The metadata around it stays visible: your server records the account, the model name, token counts and timing, which reveals who is talking to the model and the fact that the conversation happened.

Voice input and speech output use the same protected path by default, so they need the Tinfoil connection too. Without it, or with it turned off, the built-in voice engine returns an error. Voice requests are never counted against spend limits.

By default a personal access token cannot reach confidential models: the request is refused and the user is told to sign in through the app. `CONFIDENTIAL_API_KEYS_ENABLED=true` lifts that, so don't set it until you have reviewed what it means for the way you issue tokens.

If the enclave cannot be verified, the message fails with an error saying so. There is no fallback to an unprotected path. Without a Tinfoil connection that is on and has a key, confidential requests are refused with `503 Tinfoil provider not configured`, while a missing or switched-off Anthropic connection makes the standard tier fail less cleanly, with a generic server error.

## Bring your own key

Users add models in **Settings → Models**.

| Provider   | API key  | Endpoint URL | Catalog fills itself in            |
| ---------- | -------- | ------------ | ---------------------------------- |
| Anthropic  | Required | No           | Yes, once the key is valid         |
| OpenAI     | Required | No           | Yes, once the key is valid         |
| OpenRouter | Required | No           | Yes, once the key is valid         |
| Tinfoil    | Required | No           | Yes, no key needed to list         |
| Custom     | Optional | Required     | Only if the endpoint publishes one |

The key is stored on the device it was typed on and is never synced to other devices, so a user who adds a model on a laptop will be asked for the key again on their phone. It never reaches your database and is not part of any configuration the server publishes.

Requests are relayed by your API service so the browser can reach providers that refuse cross-origin calls. The relay forwards the key untouched, stores nothing, and logs the upstream hostname rather than the URL. It never logs message content.

Desktop and mobile send provider requests directly from the device by default, using native HTTP. Turning on **Settings → Preferences → Network → Use Cloud Proxy** opts into relaying non-loopback requests through your API service. Models, HTTP/SSE MCP servers and external agents on the same device (loopback) always connect directly in desktop and mobile. The switch is always on and greyed out in the browser. Custom loopback models always connect directly on every platform.

**Upgrade note:** Upgrading the desktop or mobile app enables direct routing for own-key model and HTTP/SSE MCP requests when **Settings → Preferences → Network → Use Cloud Proxy** is off or unset; earlier releases relayed these requests despite that setting. Providers then see the device's egress IP. Deployments that require backend egress should have users enable **Use Cloud Proxy**. An existing enabled setting stays enabled.

For direct connections in desktop and mobile, enter the server's final address. If requests through Use Cloud Proxy fail because you are signed out, sign in. In desktop and mobile, you can also turn off Use Cloud Proxy.

Adding a model requires a successful **Test Connection** first. The only exception is the deployment-provided models, which have nothing for the user to verify.

## A local or self-hosted model server

Anything that speaks the OpenAI API works: Ollama, LM Studio, llama.cpp, vLLM, or an internal gateway. Choose the **Custom** provider and leave the API key blank if the endpoint does not need one. The app appends `/v1` for you when the address does not already end in it, so give it the server root rather than a full request path.

```text
http://localhost:11434/v1   Ollama
http://localhost:1234/v1    LM Studio
```

"Local" means local to the user's device, not to your server.

| Where the model server runs                                                        | Web app                                                                                                     | Desktop app                        |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| On the same machine as the browser (`localhost`, any `127.x.x.x` address, `[::1]`) | Works, called directly from the device                                                                      | Works                              |
| Public address over HTTPS                                                          | Works, relayed by your API service                                                                          | Works                              |
| A private LAN address, or `host.docker.internal`                                   | Blocked. The relay refuses private and internal addresses, and browsers block plain HTTP from an HTTPS page | Works with **Use Cloud Proxy** off |

Public `http://` model addresses are upgraded to `https://`, so an HTTP-only endpoint on a public address will not work. Direct connections in desktop and mobile keep plain HTTP for local and private addresses, including link-local and IPv4-mapped private addresses, `host.docker.internal`, `.local` and `*.localhost` names. Other hostnames, including single-word names such as `nas`, `ollama` and `llm-box`, are upgraded to `https://` even if they resolve to a private address. For an HTTP-only model server on your local network, turn off **Use Cloud Proxy** in the desktop or mobile app and use its private IP address (for example, `http://192.168.1.10:8080`) or a `.local` name your device can resolve (for example, `http://nas.local:8080`).

No server setting points the whole deployment at one OpenAI-compatible endpoint, but an admin can add the server once as an organization connection. Under **Admin → Connections**, a model provider's URL may be plain `http` and sit on a private network (RFC 1918, a tailnet or IPv6 unique-local address), so a model server on your LAN is reachable from the web app and every device without each user configuring it. Your API service makes those calls, so the server must be reachable from the API host's network. Loopback and link-local addresses stay refused, and `ORG_PRIVATE_MODEL_URLS_ENABLED=false` turns private addresses off for every connection. See [Addresses](../admin/organization-resources.md). A user who adds the server in their own **Settings → Models** still goes through the rules above: a LAN-only model server cannot be reached from the web app that way, and we recommend putting it behind HTTPS on a resolvable name or using the desktop app.

## Verify

The deep health check sends one real chat message to every deployment-provided model, including one sent into the enclave over the protected path. It needs `MONITORING_TOKEN` set.

```bash
curl -H "Authorization: Bearer $MONITORING_TOKEN" https://your-host/v1/health/models
```

`{"status":"ok"}` means every model answered. A model an admin switched off is not probed. Otherwise the response is `503` and names each failure:

| Reason           | Meaning                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `not-configured` | That model's provider has no deployment connection or its connection has no key. Off and removed connections are skipped |
| `missing-price`  | The model has no price entry, so every request will be refused                                                           |
| `timeout`        | No answer within 30 seconds                                                                                              |
| `upstream-error` | The provider rejected the request. Usually a bad or exhausted key                                                        |
| `no-text`        | The provider answered but returned nothing usable                                                                        |

## Troubleshooting

| Symptom                                                 | Likely cause                                                                                                                                                                                |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A deployment-provided model fails on every message      | Its connection is missing, off or has no key. Check **Admin → Connections**. A key set in the env after the first import is ignored                                                         |
| A built-in model is missing from every picker           | An admin turned it off or removed it under **Admin → Models**, or its connection is off or removed                                                                                          |
| "AI usage limit reached"                                | The user reached a 5-hour, 7-day or monthly spending limit, named in chat. Members can select **Ask for more**. An admin can reset their quota or change the limits under **Admin → Usage** |
| A model shows "API key not configured"                  | A bring-your-own-key model with no key on this device. Keys do not sync, so this is expected on a second device                                                                             |
| Test Connection fails with a key set                    | The provider rejected the key, or the address is wrong. Give an OpenAI-compatible server its root address and let the app add `/v1`                                                         |
| A custom endpoint works on desktop but not in a browser | It is on a private address or plain HTTP. See the reachability table above                                                                                                                  |
| Confidential models erroring after a provider outage    | The app could not verify the enclave. Retry, then check `/v1/health/models`                                                                                                                 |

See [Configuration](./configuration.md) for every setting named on this page.
