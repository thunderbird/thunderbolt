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
OpenAI-compatible model provider, a pipeline workspace, and an MCP server.

- **Model providers.** Give it a name, a URL where the provider needs one, and an API key. **Test
  connection** checks the key before you save. A connection on its own gives members nothing; add
  models on it under **Models**.
- **Pipeline workspaces.** Give it a name, the workspace URL and, optionally, an API key. See
  [Pipelines](#pipelines).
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
`FIREWORKS_API_KEY` and `EXA_API_KEY`) appear here as connections; the API key
tooltip on each says "Provided by your deployment". They are imported once, at the first start that sees them, and from
then on the environment variable is no longer read. Change their key or URL here, turn them off, or
remove them: a removed one is never imported again, and **New Connection** → **Add back** restores it
with its models once you enter a key. See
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
- **Prices.** To track cost, enter input and output prices in USD per 1M tokens. Use numbers from 0
  to 1,000,000 with up to three decimal places. Cache reads use the input price unless you set a
  **Cache read price**. Cache writes always use the input price. You can leave all prices blank when
  you register an agent. To make a priced agent free, set input and output to 0 and clear the cache read price.
- **Capabilities.** What the agent reported when it was checked: its modes, its models, and whether it
  accepts images or audio. **Check again** reads them once more.

The list also shows the built-in **Thunderbolt agent**, open to everyone, with links to its skills,
connections and models.

The same access shows from the other side: a member's detail lists **Agents with access**, and a
group's detail lists **Agents shared with this group**. A member's list, and the previews in the
invite and edit forms, start with the built-in agent, marked **Everyone**, while **Built-in
Thunderbolt agent** is on. A member who can't sign in has none.

> Members reach an agent through your server, which checks the grant and connects to the agent for
> them. Thunderbolt doesn't send the agent's address to their devices, but it does show the name,
> description and capabilities the agent reports, so an agent that names itself after its address
> reveals it. Nor does any of this stop someone who already knows the URL from reaching the agent
> another way. Protect an agent that must stay private on the agent itself.
> See
> [ACP agents](../internals/architecture/acp-agents.md#limits).

### Pipelines

A pipeline is an agent that answers from a workspace on a connected pipeline service. Set it up in two steps.

1. **Connections** → **New Connection** → **Haystack**. Enter a name, the workspace URL, `https://<host>/api/v1/workspaces/<workspace>`, and the API key if the workspace needs one. To add a second workspace, choose **Add another instance via API key** on the connection.
2. **Agents** → **Register Agent** → **Haystack pipeline**. Pick the connection, then enter the pipeline name, the pipeline ID and whether it accepts files, and choose the groups with access.

Members open a pipeline like any other agent, and only through a group grant. Pipelines have no prices and no usage figures. Removing or turning off the connection hides its agents from members. They stay in your list until you remove them.

## Usage

**Usage**, in the Security group beside the **Audit Log**, shows what your agents and managed models
used. You can set rolling limits per account and monthly limits for members or groups (see [Usage limits](#usage-limits)).

- **Period.** The menu at the top shows on **Overview**, **Members** and a member's usage, and picks
  the period they cover: **Month to date**, **Last 30 days** (the default), **Past month**, **Quarter to
  date**, **Year to date** or **Past year**, on your local calendar. Its button shows the period's name
  and its dates, or only the dates for a custom range. **Custom range…** adds **From** and
  **To** dates; an empty **From** means 30 days ago and an empty **To** means now. The period, the
  preset that set it and the open tab live in the page address, so a link opens the same view, and
  opening a member and going back keeps the period you picked.
- **Overview.** **Daily cost by agent** opens with the totals for the period (cost, turns, input tokens
  and output tokens), with the cost up or down against the previous period of the same length. Below
  them it draws each day's cost stacked by agent and model, with each one's share of the total.
  **Top members** lists the five members who spent the most, and **View all members**, under the list,
  opens the **Members** tab.
- **Members.** Select a member to open their usage. **Cost in period** includes all settled charges for the selected dates.
  **Monthly limit used** counts usage in the current UTC month, including amounts reserved for requests in progress. For a member with a monthly limit it counts only usage since the last monthly reset.
  **Load more** shows the next 50 members by cost.
- **Limits.** Review open **Usage requests** above the group and member limits. Each list shows the newest changes first, 50
  at a time, with **Load more** under each list. **Edit** opens the group's or
  the member's panel, where the limit is changed. **Set a group limit** opens the Groups list, where each
  row has its limit button. **Set member limits** picks up to 100 members and gives them all the same
  monthly limit in one save, or removes their own limits so each follows their group's limit, or none.
- **Settings.** Set rolling limits, reset quotas for all registered users or turn on **Show usage to members**.

A member's usage page shows their name and the group that sets their limit, if any.
Under **Limits**, each meter shows the amount spent and the percentage used. At 100% it says **Limit reached**.
The 5-hour and 7-day meters appear only for enabled limits and only after the member spends on a managed model in the last 7 days.
Organization agents count only toward the monthly limit.
The page shows where the monthly limit comes from and when it resets. Use the button beside **Limits** to change it. Then come
the same totals and daily cost as the overview for that member alone, and a table of their turns, tokens and
cost **By agent and model**, with a total row. Last comes **Turns**, folded until you open it, with the
number of turns in its title. Opening it reloads the member's figures, so that number matches the list.
It lists every turn they ran: when, which agent or model served it, its
tokens and its cost. Usage records never include prompts or replies. Newest turns come first; **Load
more** adds older ones. A member's panel shows the same meters under **Usage**, above the **Monthly limit** control,
and has a **View usage** link that opens their usage.

- **Cost.** The turn's tokens at the price you set on the agent or model, in USD. A cost under a cent
  shows up to four decimals, as in $0.0094, and a cost under $0.0001 shows two significant digits, so
  it is never rounded to zero. A turn that cost nothing, such as one from an agent with no price, shows a dash.
  A managed-model request that ends without a usage report, for example when its stream breaks, can
  keep the cost your server set aside for it, and that charge shows as a turn with no tokens. If the
  provider refuses every attempt, the request costs nothing.
- **What counts.** The agents you register and the managed models. The web, desktop and mobile apps
  always reach registered agents through your server, regardless of **Use Cloud Proxy**. An agent that
  reports no token usage for a turn is not counted. A member's own agents are never counted, even at
  the same address as one you registered.
  Agents must include reasoning tokens in `outputTokens` because a separate `thoughtTokens` count
  is not billed. Thunderbolt does not meter agent turns that end in an error or the CLI's `/compact` command.

### Usage limits

In **Usage → Settings → Rolling limits**, set a dollar amount per account for **Last 5 hours** or **Last 7 days**. Anonymous and registered users have separate switches for each window. New installations start with all four off. Set anonymous limits before admitting visitors. Turning a limit back on counts usage still in that window.

A monthly limit caps what a member can spend in a month, in USD. You set it on a member, or on a group,
with the limit button on each row of the Members and Groups lists, or in the member's or group's panel.
The button shows the amount and where it comes from: "per month" for a limit set right there, or "From"
and the group's name for a member who gets a group's limit. To give that member their own limit, pick
**Custom amount**; it replaces the group's limit for them.

- **What counts.** Every turn **Usage** counts: your agents and the managed models, at the prices you set.
  Pipelines have no price, so they add nothing, and the limit never blocks them.
- **The month.** The UTC calendar month. It resets on the 1st at 00:00 UTC.
- **Member or group.** A limit on the member wins, even when it is lower than a group's. Without one, the
  highest limit among the member's groups applies, local and synced groups alike. Without either, there
  is no limit. There is no organization-wide default.
- **At the monthly limit.** A member at or above 100% can't start another turn with an organization agent or a managed model.
  They can try again after a monthly reset, a limit increase or the start of the next month.
  A turn already running can take spending past the limit.
- **What members see.** Turn on **Show usage to members** in **Usage → Settings**.
  Under **Your usage** in the account menu, members see their own percentages and, if they have a monthly limit, its reset date.
  They never see dollar amounts or anyone else's usage. The menu hides **Your usage** when no meters apply.
  A rolling limit blocks managed models only. Members can still use organization agents if they have monthly usage left.
  The meters include amounts reserved for requests in progress. The percentage can drop when a request costs less than reserved.
  Chat tells members when they reach a limit.

#### Reset a quota

Choose **Reset quota** on a member's panel or usage page. For all registered users, choose **Reset everyone's quota** in **Usage → Settings**. Select **Last 5 hours**, **Last 7 days**, **This month** or **All limits**. Check the name or scope before you confirm with **Reset quota**. You cannot undo a reset.

Only the selected limits start over. The amounts you set, anonymous usage and report history stay the same.
After a monthly reset, **This month** still shows the full amount. **Counted toward monthly limit** appears when the two amounts differ.

A managed request that started before the reset stays out of the new count, even if it finishes later.
An organization agent turn counts when the server records its usage, so a turn already running at a monthly reset counts toward the new allowance.

#### Review requests

Members who reach a limit can select **Ask for more** in chat even when their meters are hidden. They can also ask from **Your usage** when it is visible. **Request sent** means one request is pending. Members cannot open another until you resolve it.

Check **Usage requests** in **Usage → Limits**. If email is configured, the server tries to notify each current admin separately.
The email includes the member's email address and a link to **Usage → Limits**. It contains no costs or chat content.
The request stays open even if delivery fails or you reset the quota separately.

Choose **Review** beside the member's email. Check their usage and the limit they reached.

- For a 5-hour or 7-day request, **Reset quota** starts that window over for this member alone. The limit stays the same.
- For a monthly request, you can raise the limit while the member is still at or above it. Enter more than both the current limit and the amount counted toward it. **Raise limit** sets a monthly limit for this member that overrides any group limit.
- **Dismiss request** closes any request without changing usage or limits.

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
| Settings → Models      | Your models in the same list as the built-in ones, shown as Thunderbolt models. A member can turn one off for themselves or customize it, and reset it                                             |
| The model picker       | Your models next to the built-in ones. Models that are off, removed or Members only for a non-member are gone                                                                                      |
| Settings → Skills      | Organization skills under **Organization**, read-only                                                                                                                                              |
| The `/` menu           | Organization skills with an **Organization** badge, for the built-in agent only                                                                                                                    |
| Settings → Agents      | The agents granted to the member's groups under **Organization agents**, labeled "Organization agent", and your deployment's own agents under **System agents**, labeled "System agent". Read-only |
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
