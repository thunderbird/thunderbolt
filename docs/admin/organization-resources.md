# Organization Resources

An admin can set up the agents, connections, models and skills that every member of the
organization uses, and three policies around them. Without any of this, each member sets these up
alone, on their own device. This page covers the admin screens and what members see.

All of it lives on your Thunderbolt server and reaches members through their app, never through sync.
Members get changes the next time their app reads the organization's resources: at start, when the
window regains focus, and every 5 minutes while it is open.

## Where the screens are

Open the **Admin** section in the app's sidebar. Organization resources sit in two groups (the look of the app has its own [Branding](#branding) screen):

| Group             | Screen      | What it holds                                                                     |
| ----------------- | ----------- | --------------------------------------------------------------------------------- |
| Agents            | Agents      | External ACP agents for chosen groups, the built-in agent, and the agent policies |
| Thunderbolt agent | Skills      | Skills the built-in agent loads for every member                                  |
| Thunderbolt agent | Connections | Model providers and MCP servers, including the ones your deployment provides      |
| Thunderbolt agent | Models      | Models on those connections, the built-in models included, and the model policy   |

Models, skills, connections and MCP servers are open to every member. Agents are the one resource
granted to groups. Every change is recorded in the **Audit Log**.

## Connections

**Connections** → **New Connection** (on an empty list, **Add connection**) offers OpenAI, Anthropic, OpenRouter, Fireworks, an
OpenAI-compatible model provider, and an MCP server.

- **Model providers.** Give it a name, a URL where the provider needs one, and an API key. **Test
  connection** checks the key before you save. A connection on its own gives members nothing; add
  models on it under **Models**.
- **MCP servers.** Give it a name, an HTTPS URL and, optionally, a key. With a key, members reach the
  server only through your Thunderbolt server, which adds the key to each request, so the key never
  reaches a device. Without one, members connect to it directly. An SSE server can't take a key.
- **Keys.** A key is stored on your server and sent only to the URL it was saved with. The screen
  shows only whether one is set and its last 4. A key is at least 16 characters. Changing the URL
  needs the key entered again.
- **Addresses.** URLs must have no username, password, query or fragment. MCP servers must be
  `https` and agents `wss`, and an address that resolves to a private or internal network is refused
  for both. A **model provider** is the exception, since a model server on your own network is the
  usual reason to self-host: it may use `http` or `https` and sit at a private address (`10.x`,
  `172.16-31.x`, `192.168.x`, a tailnet `100.64-127.x`, or IPv6 `fc00::/7`), by IP or by a name that
  resolves to one. Plain `http` works only there: a public address must use `https`, so a key
  never crosses the internet unencrypted. Loopback (`localhost`, `127.x`), link-local (including the
  cloud metadata address `169.254.169.254`, plus Alibaba's `100.100.100.200` and AWS's IPv6 `fd00:ec2::254`) and other internal ranges stay refused, so a model
  server on the API's own host needs the host's network address, not `localhost`. Only a development
  or test server accepts plain `http` or `ws` on `localhost`.
- **A server on your network, for example Ollama.** Add it as an OpenAI-compatible provider with its
  address, such as `http://192.168.1.20:11434/v1`. Saving the connection is all it takes: no
  allowlist to edit. **Test connection** works on the typed URL before you save it. The self-hoster can turn private addresses off for
  every connection with `ORG_PRIVATE_MODEL_URLS_ENABLED=false`, which a deployment whose admins are
  not trusted with its network should do.

Removing a connection deletes its key, and members lose it, and any models on it, at their next
refresh. The dialog lists what stops. Removing an MCP server with a key stops it from the next request.

### Connections your deployment provides

The provider keys in your server's environment (`ANTHROPIC_API_KEY`, `TINFOIL_API_KEY`,
`FIREWORKS_API_KEY`, `EXA_API_KEY` and the `HAYSTACK_*` settings) appear here as connections; the API key
tooltip on each says "Provided by your deployment". They are imported once, at the first start that sees them, and from
then on the environment variable is no longer read. Change their key or URL here, turn them off, or
remove them: a removed one is never imported again, and **New Connection** → **Add back** restores it
with its models once you enter a key. The Haystack connection also has a **Pipelines** section, which turns each
Haystack pipeline agent on or off. See
[Configuration](../self-hosting/configuration.md#models-and-inference).

## Models

**Models** → **New Model** (on an empty list, **Add Model**) adds models on one of your connections. Choose a connection, then choose
from the models the provider lists, or enter a model ID. Each model can be edited, turned off or removed
later. Adding a removed model back restores it as it was.
Turning a connection off also turns off every model on it. Turning the connection back on leaves those models off: turn each one on again.
A model can't be turned on while its connection is off; its switch is disabled until you turn the connection back on. Its other settings stay editable.
A model on a connection that is turned off shows "Connection off" and doesn't reach members.

Every model has a visibility and prices, set when you add it and editable later. **Everyone** includes
people who aren't members of the organization; **Members only** is the default for a model you add.
Prices are input, output and cache read, in USD per 1M tokens, and a model with no price is refused with
a 503. Requests go through your Thunderbolt server, which adds the connection's key, and count against
the spend limits and the per-user request rate limit.

### Built-in models

The models your deployment ships are rows in this list, seeded once, visible to **Everyone**, and
managed like any other: edit, turn off, remove, or add back. A model that is off or removed is hidden
from every model picker and refused by the server, for everyone, including people who aren't members of
the organization. It needs its provider's connection too, and the row names it. A confidential model's
ID can't be changed. See [Managing the built-in models](../self-hosting/models.md#managing-the-built-in-models).

## Skills

**Skills** → **New Skill** (on an empty list, **Create your first skill**) opens **Create Skill**, the
same form members use for their own: a name, a slug, a description and the instructions. Only the built-in agent gets organization skills; external
agents never do. A slug or name a built-in skill already uses is refused.

## Agents

**Agents** → **Register Agent** (on an empty list, **Register your first agent**) takes the agent's
ACP URL. Your server connects to the agent before
it saves, to read its name and what it can do, and refuses the save if the agent can't be reached, if
it isn't an ACP agent, or if it asks for a sign-in. Agents behind a sign-in aren't supported.

- **Category.** **Sealed** runs only what it came with: members' skills aren't shared with it.
  **Extensible** gets each member's own enabled skills. Neither gets organization skills or MCP
  servers. Both get the instructions and knowledge of the member's project when the chat is in one.
- **Groups with access.** Only members of the groups you pick see the agent. Local groups and groups
  from your identity provider both work.
- **Capabilities.** What the agent reported when it was checked: its modes, its models, and whether it
  accepts images or audio. **Check again** reads them once more.

The list also shows the built-in **Thunderbolt agent**, open to everyone, with links to its skills,
connections and models.

The same access shows from the other side: a member's detail lists **Agents with access**, and a
group's detail lists **Agents shared with this group**. A member's list, and the previews in the
invite and edit forms, start with the built-in agent, marked **Everyone**, while **Built-in
Thunderbolt agent** is on. A member who can't sign in has none.

> Granting an agent to a group controls what members see in the app and what your server relays for
> them. It does not stop someone who knows the agent's URL from reaching it another way. Protect an
> agent that must stay private on the agent itself. See
> [ACP agents](../internals/architecture/acp-agents.md#limits).

## Policies

Three switches, all on by default. They hide parts of the app only: your server refuses nothing by
them, and what a member already set up keeps working.

| Policy                     | Where                   | Off hides                                                                                    |
| -------------------------- | ----------------------- | -------------------------------------------------------------------------------------------- |
| Allow personal models      | Models, the gear button | The ways to add a model of one's own: **New Model**, the picker's add action, the palette    |
| Allow personal agents      | Agents, the gear button | **New Agent**, in Settings and in the agent picker. `ALLOW_CUSTOM_AGENTS=false` hides it too |
| Built-in Thunderbolt agent | Agents, the gear button | The built-in agent from the agent list. `DISABLE_BUILT_IN_AGENT=true` removes it too         |

The built-in agent's switch, and the sidebar section for its skills, connections and models, carry your
deployment's app name in place of "Thunderbolt" when you set one.

## Branding

**Branding**, in the Organization group, sets how the app looks for every member: the app name, light and dark logos, the default theme, colors, shadows, fonts, corner radius and the privacy, terms and support links. The page previews your draft across the whole app until you save or discard it. **Reset all** returns the draft to the default look; save to apply it.

- Changes reach members' apps the next time they read the configuration: at launch, when the app comes to the foreground, or within five minutes. The save is recorded in the **Audit Log**.
- Logos are uploaded (SVG, PNG, WebP or JPEG up to 512 KB). Google Fonts are downloaded once, when you save, and stored on your server. Each font shows its status (pending, retrying or failed; a downloaded font shows none). A temporary failure is retried in the background and a permanent one on the next save. A font Google does not host shows no status and is used from members' devices if installed.
- The passkey prompt takes the new app name after the API restarts, unless `PASSKEY_RP_NAME` is set.
- If the deployment still has `BRANDING` in its environment, it only seeded this screen the first time and is now ignored; remove it. `debugTranscriptRecipient` has no screen and stays in `BRANDING`. See [Branding in the configuration guide](../self-hosting/configuration.md#branding).

## What members see

| Where                  | What appears                                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings → Connections | Organization MCP servers, marked **Organization**. Members can't edit them or turn them off                                                                                                        |
| Settings → Models      | Your models in the same list as the built-in ones, shown as Thunderbolt models. A member can turn one off for themselves or customize it, and reset it                                             |
| The model picker       | Your models next to the built-in ones. Models that are off, removed or Members only for a non-member are gone                                                                                      |
| Settings → Skills      | Organization skills under **Organization**, read-only                                                                                                                                              |
| The `/` menu           | Organization skills with an **Organization** badge, for the built-in agent only                                                                                                                    |
| Settings → Agents      | The agents granted to the member's groups under **Organization agents**, labeled "Organization agent", and your deployment's agents under **System agents**, labeled "Deployment agent". Read-only |
| The agent picker       | The same agents in one list without headings, after the built-in assistant and before the member's own                                                                                             |

A member's own skill with the same slug or name hides the organization's for that member. Provider
connections and their keys never reach members' devices: members see only the models on them.

Your models reach a member's app through the same channel as the built-in ones, so they appear without
an extra step: an open app picks up a change when it regains focus, or within five minutes. Some things
follow from that:

- A Members only model reaches a member's app once they are signed in. A signed-out person doesn't get it.
- Removing a model, or turning it off, behaves like retiring a built-in: the app drops it at its next
  refresh, and a chat on it moves to the first model the member can use. Until then, sending to it shows
  the model as unavailable. Adding it back restores it, including a member's own edits to it.
- A model's confidentiality is fixed once a member has the model. Changing it later reaches only
  devices that don't have the model yet.
- Members can see the upstream model ID, since it is the model's ID in their app. They never see the
  connection's URL or key.

## Privacy

Company models are not confidential. Your server relays every prompt and reply on them, and the
provider you connected receives them. Keys are stored encrypted in your database. See
[Security and privacy](./security-and-privacy.md#organization-resources).
