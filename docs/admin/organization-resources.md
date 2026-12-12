# Organization Resources

An admin can set up the agents, connections, models and skills that every member of the
organization uses, and three policies around them. Without any of this, each member sets these up
alone, on their own device. This page covers the admin screens and what members see.

All of it lives on your Thunderbolt server and reaches members through their app, never through sync.
Members get changes the next time their app reads the organization's resources: at start, when the
window regains focus, and every 5 minutes while it is open.

## Where the screens are

Open the **Admin** section in the app's sidebar. Organization resources sit in two groups:

| Group             | Screen      | What it holds                                                                     |
| ----------------- | ----------- | --------------------------------------------------------------------------------- |
| Agents            | Agents      | External ACP agents for chosen groups, the built-in agent, and the agent policies |
| Thunderbolt agent | Skills      | Skills the built-in agent loads for every member                                  |
| Thunderbolt agent | Connections | Model providers and MCP servers, including the ones your deployment provides      |
| Thunderbolt agent | Models      | Models on those connections, the built-in models included, and the model policy   |

Models, skills, connections and MCP servers are open to every member. Agents are the one resource
granted to groups. Every change is recorded in the **Audit Log**. What they cost is on
[Usage](#usage).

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
  shows only whether one is set and, for keys of 12 characters or more, its last 4. Changing the URL
  needs the key entered again.
- **Addresses.** URLs must be `https` (`wss` for agents), with no username, password, query or
  fragment. An address that resolves to a private or internal network is refused, so a model server
  or agent on your internal network can't be added. Only a development or test server accepts plain
  `http` or `ws` on `localhost`.

Removing a connection deletes its key, and members lose it, and any models on it, at their next
refresh. The dialog lists what stops. Removing an MCP server with a key stops it from the next request.

### Connections your deployment provides

The provider keys in your server's environment (`ANTHROPIC_API_KEY`, `TINFOIL_API_KEY`,
`FIREWORKS_API_KEY`, `EXA_API_KEY` and the `HAYSTACK_*` settings) appear here as connections; the API key
tooltip on each says "Provided by your deployment". They are imported once, at the first start that sees them, and from
then on the environment variable is no longer read. Change their key or URL here, turn them off, or
remove them: a removed one is never imported again, and **New Connection** → **Add back** restores it
with its models once you enter a key. The Haystack connection also has a **Pipelines** section, which turns each
Haystack pipeline agent on or off and shows its price, or a dash when it has none. **Edit prices** opens a
dialog for the input and output price in USD per 1M tokens, under the same rules as an agent's
[prices](#agents). See
[Configuration](../self-hosting/configuration.md#models-and-inference).

## Models

**Models** → **New Model** (on an empty list, **Add Model**) adds models on one of your connections. Choose a connection, then choose
from the models the provider lists, or enter a model ID. Each model can be edited, turned off or removed
later. Adding a removed model back restores it as it was.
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

**Skills** → **Create Skill** (on an empty list, **Create your first skill**) writes a skill with the same form members use for their own: a name, a
slug, a description and the instructions. Only the built-in agent gets organization skills; external
agents never do. A slug or name a built-in skill already uses is refused.

## Agents

**Agents** → **Register Agent** (on an empty list, **Register your first agent**) takes the agent's ACP URL. Your server connects to the agent before
it saves, to read its name and what it can do, and refuses the save if the agent can't be reached, if
it isn't an ACP agent, or if it asks for a sign-in. Agents behind a sign-in aren't supported.

- **Category.** **Sealed** runs only what it came with: members' skills aren't shared with it.
  **Extensible** gets each member's own enabled skills. Neither gets organization skills or MCP
  servers. Both get the instructions and knowledge of the member's project when the chat is in one.
- **Groups with access.** Only members of the groups you pick see the agent. Local groups and groups
  from your identity provider both work.
- **Prices.** An optional input and output price, in USD per 1M tokens, to put a cost on what the agent
  uses. Enter plain numbers from 0 to 1,000,000, with a period for decimals. Fill in both or neither.
  Once an agent has a price you can change it but not empty it: enter 0 in both to make the agent
  free. Agents have no cache read price.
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

## Usage

**Usage**, in the Security group beside the **Audit Log**, shows what your agents and managed models
used. The screen only measures. It adds no quota, and no agent turn is blocked by it. The spend and rate
limits on managed [models](#models) still apply and can refuse a model request.

The top shows the totals for the current filters: turns, input tokens, output tokens and cost. Below
them, each turn lists when it ran, who ran it, the agent or model that served it, its input and output
tokens, and its cost. Newest turns come first; **Load more** adds older ones.

- **Filters.** Member, **From** and **To**. With no dates the screen covers the last 30 days. The
  filters live in the page address, so a link opens the same view. A member's detail has a **View
  usage** link that opens the screen for that member.
- **Cost.** The turn's tokens at the price you set on the agent or model, in USD. A cost under a cent
  shows up to four decimals, as in $0.0094, and a cost too small for that shows enough digits to be
  above zero. A turn that cost nothing, such as one from an agent with no price, shows a dash.
  A managed-model request that ends without a usage report, for example when its stream breaks, can
  keep the cost your server set aside for it, and that charge shows as a turn with no tokens. If the
  provider refuses every attempt, the request costs nothing.
- **What counts.** The agents you register, the Haystack pipelines and the managed models. A
  registered agent's turn counts only when the chat goes through your server: always in the web app,
  and in the desktop or mobile app only with **Use Cloud Proxy** on. With it off, the device talks to
  the agent directly and the turn leaves no row. An agent or pipeline that reports no token usage for
  a turn is not counted either. A member's own agents are not counted. One exception: your server sees
  only the address of an agent it relays to. If a member adds a personal agent with the same address
  as one you registered, and the chat goes through your server, its turns are counted as the
  registered agent's.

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

## What members see

| Where                  | What appears                                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings → Connections | Organization MCP servers, marked **Organization**. Members can't edit them or turn them off                                                                                                        |
| Settings → Models      | Organization models in an **Organization** section, "Managed by your organization", read-only                                                                                                      |
| The model picker       | Organization models in an **Organization** group, above the member's own. Models that are off, removed or Members only for a non-member are gone                                                   |
| Settings → Skills      | Organization skills under **Organization**, read-only                                                                                                                                              |
| The `/` menu           | Organization skills with an **Organization** badge, for the built-in agent only                                                                                                                    |
| Settings → Agents      | The agents granted to the member's groups under **Organization agents**, labeled "Organization agent", and your deployment's agents under **System agents**, labeled "Deployment agent". Read-only |
| The agent picker       | The same agents in one list without headings, after the built-in assistant and before the member's own                                                                                             |

A member's own skill with the same slug or name hides the organization's for that member. Provider
connections and their keys never reach members' devices: members see only the models on them.

When a company model is turned off or removed, a chat on it shows the model as unavailable and asks
the member to pick another one. It never moves to a different model on its own.

## Privacy

Company models are not confidential. Your server relays every prompt and reply on them, and the
provider you connected receives them. Keys are stored unencrypted for now. See
[Security and privacy](./security-and-privacy.md#organization-resources).
