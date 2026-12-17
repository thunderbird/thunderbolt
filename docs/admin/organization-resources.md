# Organization Resources

An admin can set up the skills and agents that every member of the organization uses, and two
policies around them. Without any of this, each member sets these up alone, on their own device. This
page covers the admin screens and what members see.

All of it lives on your Thunderbolt server and reaches members through their app, never through sync.
Members get changes the next time their app reads the organization's resources: at start, when the
window regains focus, and every 5 minutes while it is open.

## Where the screens are

Open the **Admin** section in the app's sidebar. Organization resources sit in two groups:

| Group             | Screen | What it holds                                                                     |
| ----------------- | ------ | --------------------------------------------------------------------------------- |
| Agents            | Agents | External ACP agents for chosen groups, the built-in agent, and the agent policies |
| Thunderbolt agent | Skills | Skills the built-in agent loads for every member                                  |

Skills, connections and MCP servers are open to every member. Agents are the one resource
granted to groups. Every change is recorded in the **Audit Log**.

## Connections

**Connections** → **New Connection** (on an empty list, **Add connection**) offers OpenAI, Anthropic, OpenRouter, Fireworks, an
OpenAI-compatible model provider, and an MCP server.

- **Model providers.** Give it a name, a URL where the provider needs one, and an API key. **Test
  connection** checks the key before you save.
- **MCP servers.** Give it a name, an HTTPS URL and, optionally, a key. With a key, members reach the
  server only through your Thunderbolt server, which adds the key to each request, so the key never
  reaches a device. Without one, members connect to it directly. An SSE server can't take a key.
- **Keys.** A key is stored on your server and sent only to the URL it was saved with. The screen
  shows only whether one is set and its last 4. A key is at least 16 characters. Changing the URL
  needs the key entered again.
- **Addresses.** URLs must be `https` (`wss` for agents), with no username, password, query or
  fragment. An address that resolves to a private or internal network is refused, so a model server
  or agent on your internal network can't be added. Only a development or test server accepts plain
  `http` or `ws` on `localhost`.

Removing a connection deletes its key, and members lose it at their next
refresh. Removing an MCP server with a key stops it from the next request.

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
  **Extensible** gets each member's own enabled skills. Neither gets organization skills. Both get the instructions and knowledge of the member's project when the chat is in one.
- **Groups with access.** Only members of the groups you pick see the agent. Local groups and groups
  from your identity provider both work.
- **Capabilities.** What the agent reported when it was checked: its modes, its models, and whether it
  accepts images or audio. **Check again** reads them once more.

The list also shows the built-in **Thunderbolt agent**, open to everyone, with a link to its skills.

The same access shows from the other side: a member's detail lists **Agents with access**, and a
group's detail lists **Agents shared with this group**. A member's list, and the previews in the
invite and edit forms, start with the built-in agent, marked **Everyone**, while **Built-in
Thunderbolt agent** is on. A member who can't sign in has none.

> Granting an agent to a group controls what members see in the app and what your server relays for
> them. It does not stop someone who knows the agent's URL from reaching it another way. Protect an
> agent that must stay private on the agent itself. See
> [ACP agents](../internals/architecture/acp-agents.md#limits).

## Policies

Two switches, both on by default, behind the gear button on **Agents**. They hide parts of the app
only: your server refuses nothing by them, and what a member already set up keeps working.

| Policy                     | Off hides                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| Allow personal agents      | **New Agent**, in Settings and in the agent picker. `ALLOW_CUSTOM_AGENTS=false` hides it too |
| Built-in Thunderbolt agent | The built-in agent from the agent list. `DISABLE_BUILT_IN_AGENT=true` removes it too         |

The built-in agent's switch, and the sidebar section for its skills, carry your deployment's app name
in place of "Thunderbolt" when you set one.

## What members see

| Where             | What appears                                                                                                                                                                                       |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings → Skills | Organization skills under **Organization**, read-only                                                                                                                                              |
| The `/` menu      | Organization skills with an **Organization** badge, for the built-in agent only                                                                                                                    |
| Settings → Agents | The agents granted to the member's groups under **Organization agents**, labeled "Organization agent", and your deployment's agents under **System agents**, labeled "Deployment agent". Read-only |
| The agent picker  | The same agents in one list without headings, after the built-in assistant and before the member's own                                                                                             |

A member's own skill with the same slug or name hides the organization's for that member.
