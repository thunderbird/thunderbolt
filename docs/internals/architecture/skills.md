# Skills

A skill is a named, reusable block of instructions stored as a row in the synced `skills` table. An
organization's skills arrive separately, read-only, in the local-only `org_skills` table
([below](#organization-skills)).

| Path         | Trigger                            | Reaches the model as               | Persisted                                    |
| ------------ | ---------------------------------- | ---------------------------------- | -------------------------------------------- |
| Slash token  | User types `/slug` in the composer | A system message for that one send | No: re-resolved on every send and regenerate |
| `skill` tool | Model asks for the skill by name   | The tool's result                  | n/a                                          |

The prompt lists one `name: description` line per enabled skill and the model pulls bodies on
demand, so a prompt pays only for the guidance a turn actually uses. `description` is all the model
sees before deciding to load, which is why every model-facing widget contract, and the manual for
each Office format, ships as a seeded skill.

## What ships by default

[`src/defaults/skills.ts`](../../../src/defaults/skills.ts) ships fourteen rows, seeded per user by
`reconcileDefaults` during app initialization ([app-initialization.md](app-initialization.md)).

| Slug                  | Label                    | Kind            | Ships enabled | Ships pinned |
| --------------------- | ------------------------ | --------------- | ------------- | ------------ |
| `daily-brief`         | Daily Brief              | editable        | yes           | no           |
| `important-emails`    | Important Emails         | editable        | no            | no           |
| `manage-skills`       | Manage Skills            | guide contract  | yes           | no           |
| `search`              | Search                   | editable        | yes           | position 0   |
| `research`            | Research                 | editable        | yes           | position 1   |
| `weather`             | Weather                  | widget contract | yes           | position 2   |
| `link-preview`        | Link Preview             | widget contract | yes           | no           |
| `connect-integration` | Connect Integration      | widget contract | yes           | no           |
| `ask`                 | Ask                      | widget contract | yes           | no           |
| `map`                 | Map                      | widget contract | yes           | no           |
| `office-docx`         | Word documents           | Office contract | yes           | no           |
| `office-xlsx`         | Excel workbooks          | Office contract | yes           | no           |
| `office-pptx`         | PowerPoint presentations | Office contract | yes           | no           |
| `about-thunderbolt`   | About Thunderbolt        | FAQ contract    | yes           | no           |

**Any change here requires bumping [`defaultSkillsVersion`](../../../src/defaults/skills.ts#L516)**,
the signal reconciliation uses to pick which device owns the newest defaults; an unbumped change
silently breaks convergence across a sync group. The snapshot test
([`src/defaults/skills.test.ts:45`](../../../src/defaults/skills.test.ts#L45)) catches it. Algorithm:
[reconciled-defaults.md](reconciled-defaults.md); other versioned tables:
[AGENTS.md](../../../AGENTS.md#reconciled-defaults-and-version-bumps). The Office manuals and the
About Thunderbolt FAQ are not row content and need no bump ([below](#the-office-format-skills),
[About Thunderbolt](#the-about-thunderbolt-skill)).

A new default also needs its slug and label in
[`shared/defaults/skill-names.ts`](../../../shared/defaults/skill-names.ts), which the backend reads to
keep organization skills off them; the parity test in `src/defaults/skills.test.ts` fails until it has them.

Seeded `label` and `description` are **not** localized: they are reconciled by content hash, so a
translation reads as a user edit on a device running another language.

## How a skill is stored

[`skillsTable`](../../../shared/sync/tables.ts#L252) holds `name`, `label`, `description`, `instruction`,
`enabled`, `pinned_order`, `deleted_at`, `default_hash`, `user_id`, plus a partial index on active
rows.

| Field          | Rule                                                                                                                                                                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`         | The **slug** (the `/token`), stored bare. 1–64 characters, lowercase `a–z`, digits and hyphens, no leading, trailing or doubled hyphen ([AgentSkills spec](https://agentskills.io/specification#name-field), enforced by [`validateSkillName`](../../../shared/sync/dal/skills.ts#L22)).                                                   |
| `label`        | Free-text display name ("Daily Brief"). Nullable; rows predating the column read as `null`.                                                                                                                                                                                                                                                |
| `pinned_order` | Order of the chips in the composer's skills bar. Capped at `maxPinnedSkills = 10` ([`src/dal/skills.ts:18`](../../../src/dal/skills.ts#L18)).                                                                                                                                                                                              |
| `deleted_at`   | Soft-delete tombstone. [`softDeleteSkill`](../../../src/dal/skills.ts#L188) stamps it and nulls `name`, `label`, `description`, `instruction` and `pinned_order`. The row keeps `(id, user_id, deleted_at)` for PowerSync to propagate; with `name` `NULL`, `assertNameAvailable` needs no `deleted_at` filter and the slug is free again. |

The leading `/` is added at display and parse time, never stored. A missing `label` cannot be
backfilled (adding it to the hash would make every legacy row look user-edited), so
[`skillDisplayName`](../../../src/skills/display.ts#L26) title-cases the slug.

Composite primary key `(id, user_id)`, so every account holds the seeded defaults under one set of
ids ([composite-primary-keys-and-default-data.md](composite-primary-keys-and-default-data.md)).
Rows are in the data export ([export-format.md](export-format.md)) and indexed by the command
palette ([search.md](search.md)).

## Progressive disclosure: how the model learns a skill exists

[`shared/agent-core/skills.ts`](../../../shared/agent-core/skills.ts) owns the two prompt shapes;
`src/ai/prompt.ts` picks on one signal:

```ts
const skillDisclosure = supportsTools ? buildSkillListing(skills) : buildFallbackSkillDisclosure(skills)
```

([`src/ai/prompt.ts:144`](../../../src/ai/prompt.ts#L144))

| Builder                                                                    | Emits                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`buildSkillListing`](../../../shared/agent-core/skills.ts#L102)           | The `## Skills` catalog, plus a line telling the model to call the `skill` tool before acting on a skill and that a `/name` token means those instructions are already loaded.                                                    |
| [`buildFallbackSkillDisclosure`](../../../shared/agent-core/skills.ts#L87) | The same catalog with every instruction body inline, for models without tools. [`selectPromptSkillDefinitions`](../../../src/ai/fetch.ts#L612) narrows that set to widget contracts, since there is no way to fetch a body later. |

[`createSkillTool`](../../../src/skills/skill-tool.ts#L52) returns an enabled skill's instructions by
bare name or `/slug`, throwing on an unknown or disabled name. It and every other send path get the
skills from [`selectEnabledSkillDefinitions`](../../../src/skills/skill-tool.ts#L36), which keeps each
row's id so the tool and `/slug` resolution can load an Office skill's manual in place of the stub its
row holds, at the moment it is used. Registered only when the model
supports tools ([`addSkillTool`](../../../src/ai/fetch.ts#L490)).

`search` and `research` also widen the turn's web-tool budget: both map to wider intents in
[`src/ai/turn-web-budget.ts:8`](../../../src/ai/turn-web-budget.ts#L8), and `onSkillLoaded` promotes
the budget mid-turn ([`src/ai/fetch.ts:498`](../../../src/ai/fetch.ts#L498)) through the same map an
explicit `/research` token uses ([chat-runtime.md](chat-runtime.md)).

## How `/slug` tokens are parsed

[`skillTokenRegex`](../../../shared/agent-core/skills.ts#L142): `/` plus `[\w-]+`, matched only
after whitespace or start-of-input and terminated by whitespace or end-of-input. The lookbehind
stops `docs/meeting-notes` injecting a skill the user never invoked; the trailing boundary stops a
sentence-final period eating the last character of a slug.

The composer inserts human titles while the model sees only slugs, so
[`findSkillTokens`](../../../src/skills/parse-skill-tokens.ts#L87) matches **display tokens** (`/Daily
Brief`, resolved longest-first through a display-name → slug map) as well as hand-typed **slug
tokens**; [`normalizeSkillTokensToSlugs`](../../../src/skills/parse-skill-tokens.ts#L188) rewrites the
former at send time. Display names are not unique, so
[`buildDisplayNameToSlug`](../../../src/skills/display.ts#L50) drops any name claimed by two skills: an
unresolvable token degrading to plain text beats sending the wrong instructions.

Resolution is not persisted; a replay re-resolves against the library as it stands then.
[`resolveSkillTokenInstructions`](../../../src/skills/resolve-skill-system-messages.ts#L31) is the
single entry point, shared by two surfaces that must not drift: `chat-prompt-input.tsx` sums the
instructions into the context-overflow token estimate, and the send path prepends them as system
messages. The built-in paths and the estimate reach it through `resolveSkillTokenSkills`, which
returns the named skills themselves: the estimate measures them and `loadSkillTokenInstructions`
loads their text, so an Office manual loads only for its own `/office-…` token.

All three agent paths call it: `src/ai/fetch.ts` (built-in), `src/acp/built-in-adapter.ts` (Pi
harness), `src/chats/chat-instance.ts` (external ACP agents, which have no system channel). In the
built-in pipeline they land in [`buildVolatileSystemNotes`](../../../src/ai/fetch.ts#L830) after the
date/time and voice notes, in the per-send half of the prompt, kept out of the cacheable stable
half.

An overlay ([`renderHighlightedSkillTokens`](../../../src/skills/highlight-skill-tokens.tsx#L57))
classifies each committed token `enabled`, `disabled` or `unknown`, offering Enable or Create for
the latter two via [`SkillTokenPopover`](../../../src/skills/skill-token-popover.tsx). The `/` glyph is
transparent rather than removed, so caret alignment against the textarea holds.

## Why contract skills are locked down

Ten seeded defaults are contracts the app ships and corrects: five model-facing widget rendering
contracts, whose `instruction` is imported from a widget's `instructions.ts`
([`src/defaults/skills.ts:16`](../../../src/defaults/skills.ts#L16)), the three Office format skills
(next section), About Thunderbolt ([below](#the-about-thunderbolt-skill)), and the `manage-skills` guide.
[`isContractSkillId`](../../../src/defaults/skills.ts#L485) covers all ten;
[`isWidgetSkillId`](../../../src/defaults/skills.ts#L409) and
[`isOfficeSkillId`](../../../src/defaults/skills.ts#L412) name the first two groups.

| Operation         | On a contract skill                                   |
| ----------------- | ----------------------------------------------------- |
| `updateSkill`     | Rejects any patch other than `enabled`                |
| `softDeleteSkill` | Refuses outright                                      |
| `setPinned`       | Refuses any pin position; unpinning is allowed        |
| `reorderPins`     | Refuses to pin an unpinned one; a pinned one can move |

Settings → Skills shows a contract as "Built-in skill · Read-only" with only its toggle, and the
composer's skills bar never offers one as a pin.

[`hashSkill`](../../../src/defaults/skills.ts#L31) leaves `enabled`, `pinnedOrder` and `deletedAt` out
of a contract id's hash, in for an editable default's.

```ts
const contentFields = [skill.name, skill.label, skill.description, skill.instruction]
return hashValues(
  isContractSkillId(skill.id) ? contentFields : [...contentFields, skill.enabled, skill.pinnedOrder, skill.deletedAt],
)
```

Reconciliation reads a hash mismatch as "user edited this row, leave it alone": right for an
editable skill, but for a contract it would mean disabling Weather once blocks every later
fix to the weather tag contract. The user's choice survives via `frozenFields`, which keeps the
existing `enabled` and `pinned_order` when the reconciler rewrites the row
([`src/lib/reconcile-defaults.ts:698`](../../../src/lib/reconcile-defaults.ts#L698)). Dropping either
mechanism loses a property. The one-off data migration that re-stamped legacy widget hashes stays
scoped to `isWidgetSkillId`: Office rows never carried an old hash.

`isWidgetSkillId` stays separate because some behavior belongs to widgets only. Minimal mode and
models without tools keep widget contracts and inline their bodies into the prompt, since cards must
still render; doing that for the Office skills would put three long manuals into every request.

Recipe for a new model-facing widget:
[widgets.md](../widgets.md#making-a-widget-model-facing).

## The Office format skills

`office-docx`, `office-xlsx` and `office-pptx` teach the `run_office_script` tool: working calls for
the `docx`, `excelize` and `PptxGenJS` globals, how to edit an attached file, and the mistakes models
made in real runs. The manuals live in [`src/office/skills/`](../../../src/office/skills), one module
per format with no imports, so returning one never loads the sandbox or downloads a library.
`src/office/office-script-skills.test.ts` runs every `js` block in them through the real sandbox,
checks the saved files, and holds each manual to 12,000 characters.

**The row holds a stub; the build holds the manual.** The synced row keeps the label, description
and enabled toggle. Its `instruction` is a short stub: if `run_office_script` is not one of your
tools, this version of the app cannot run it, so create the file with your own tools or tell the
user to update.

The stub exists because builds older than `run_office_script` also get these rows through sync. With
the full text they would load a manual for a tool they lack, and their external ACP agents would get
about 28 KB of it in every new session. The stub is worded for both cases: the built-in model there
tells the user to update, and an external agent that can write the file itself is not told to refuse.

A build with the tool reads its own manual through
[`skillInstruction`](../../../src/defaults/skills.ts#L426), by stable id. The text therefore always
matches the sandbox it runs in, and a newer build's manual never reaches an older one. Every place a
body reaches the model or the user goes through it: the `skill` tool, `/slug` resolution at send time
in the legacy pipeline and the Pi harness (`loadSkillTokenInstructions`), and the skills bar's Add
instructions. The read-only detail in Settings reads the same cached promise through
[`skillManual`](../../../src/defaults/skills.ts#L420) with React's `use()`.

Each manual is a chunk of its own, loaded only by one of those actions. The entry bundle and the
preparation of an ordinary request never carry one. The composer's token estimate stays synchronous:
it sizes a token with `skillInstructionLength`, whose Office character counts
`src/defaults/skills.test.ts` keeps equal to the manuals. The search index still holds the stub,
because its triggers read the row, so a search excerpt can show it. Changing a manual needs no
`defaultSkillsVersion` bump.

An older build treats the Office rows as ordinary skills. A user there can pin one (the skills bar
here lets them unpin it, though it never pins one, and inserts it only where the composer offers it),
edit one, or delete one. Reconcile reads an edit
as the user's and leaves it, and a delete is permanent: `softDeleteSkill` clears the content the
hash would need to recognize the row. The manual still comes from this build's code.

**An Office row owns its name.** Names have no unique constraint, and a row created on a build
without the Office skills or a reconcile insert skips the DAL's name check, so another row can share
`office-xlsx`. Where the Office skills are offered,
[`selectOfferedSkillRows`](../../../src/defaults/skills.ts#L462) drops such a row wherever the Office
row is in the list, enabled or not, so `resolveSkill`'s first match and the `/slug` maps' last match
agree on the Office row. Where the Office rows are left out (below), the other row keeps the name.

There is one per format because a turn usually needs one format, and a single manual would make the
model read the other two each time. The tool's description keeps only the contract every call
needs ([prompt-and-tools.md](prompt-and-tools.md#tools-what-exists-and-when)).

**When they are offered.** Only where the model can both load one and run what it teaches: the
built-in agent, a model with tools (`toolUsage !== 0`, so `run_office_script` is registered), outside
minimal mode (so the `skill` tool exists), and the row enabled. One helper makes the decision:
`selectOfferedSkillRows` leaves the Office rows out unless its caller passes `offersOfficeSkills`, and
`selectEnabledSkillDefinitions` delegates to it, so a path that forgets the flag offers none.
`prepareAiRequestConfig` ([`src/ai/fetch.ts:662`](../../../src/ai/fetch.ts#L662)) passes its
tool-capability decision once, and that list feeds the prompt catalog, the `skill` tool, `/slug`
resolution, and the skill names in the Office tool's description and error hints. The legacy pipeline
and the Pi harness both go through it. The composer passes the same decision for the built-in agent
with a model that uses tools.

Every other path takes the default and leaves them out:

| Path                                                                      | Where they are left out                                                                                                     |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| External ACP agents (both capability branches, new and restored sessions) | [`getEnabledSkills`](../../../src/acp/connect.ts#L52), the one source of their skills metadata and fallback disclosure      |
| External ACP agents and the hosted agent, `/slug` tokens                  | [`resolveAcpSkillInstructions`](../../../src/chats/chat-instance.ts#L349)                                                   |
| Composer slash menu, highlight, token estimate and pinned chips           | `chat-prompt-input.tsx`, for any agent but the built-in one, or a model without tools; a chip it does not offer only unpins |

A disabled Office skill is gone from all of these, and the tool's error hints do not point to it.

## The About Thunderbolt skill

Models trained before Thunderbolt existed read the name as Thunderbird or the hardware port. The
chat prompt's `# Thunderbolt` section ([`src/ai/prompt.ts`](../../../src/ai/prompt.ts)) states the
facts that never change (who makes it, that it is not part of Thunderbird) and tells the model to
load `about-thunderbolt` before answering anything else about the product, or to point the user to
https://thunderbolt.io/docs if it does not load. When the request does not offer the skill (no tools,
minimal mode, the skill turned off), the section points to the docs site instead. The skill name, the
docs URL and the identity sentence live in `src/about-thunderbolt/constants.ts`, shared by the prompt
and the skill row.

**A rebranded deployment leaves both out.** When the operator's `BRANDING` sets an `appName`
(`selectOperatorAppName` in `src/lib/branding-selectors.ts`), the assistant introduces itself by that
name, the `# Thunderbolt` section is not emitted, and `selectOfferedSkillRows` drops the About
Thunderbolt row from the prompt, the `skill` tool, the ACP metadata and the composer menu, and
`selectListedSkillRows` hides it from every skills list, Settings → Skills included, so the
operator's users are never sent to Thunderbolt's FAQ. A user's own row of that name then keeps it.
This matches the hosted agent, whose identity is the operator's `AGENT_SYSTEM_PROMPT`.

**The FAQ is the manual, bundled at build time.** [`src/about-thunderbolt/manual.ts`](../../../src/about-thunderbolt/manual.ts)
imports [`docs/faq.md`](../../faq.md) with Vite's `?raw`, and `buildAboutThunderboltManual` adds a
short preamble and turns its relative links into absolute ones: published `docs/` pages to
thunderbolt.io/docs (the same routes as `computeSlug` in the docs-site loader), and anything else,
`docs/internals/` included, to GitHub. A test checks that every docs-site link it makes names a page
that exists. The preamble sends the model only to thunderbolt.io/docs for anything the FAQ lacks,
never to GitHub or other sites, where anyone can write. Keeping the FAQ
current is therefore all the upkeep: a docs edit ships with the next build, needs no
`defaultSkillsVersion` bump, and always describes the version the user runs, which a runtime fetch of
`main` would not. It works offline and on air-gapped deployments, and loads only when the model asks
for it. Like an Office manual it is a chunk of its own, served by `skillManual` and
`skillInstruction`. The composer's estimate, `aboutThunderboltManualLength`, is deliberately
approximate (the test allows 25%) so a docs-only FAQ change does not fail the frontend suite.

**The row's stub stands on its own.** Unlike the Office skills, About Thunderbolt is not held back
from external ACP agents, which receive the row's `instruction` rather than the bundled FAQ; the
hosted agent gets no skill catalog and sees the stub only through a typed `/about-thunderbolt`. So the
stub carries the fixed facts and sends the agent to https://thunderbolt.io/docs/faq, which it can read
with its own tools.

**It owns its name**, like an Office row: `selectOfferedSkillRows` drops any other row named
`about-thunderbolt`, even while the shipped row is turned off, so a user's own skill of that name is
never loaded as product docs.

**FAQ edits change what the assistant is told.** `docs/faq.md` is model-facing text in every build.
Review a FAQ change as you would a prompt change: the skill's preamble tells the model to trust it over
its own memory.

## How skills reach each agent type

| Agent                                           | How skills arrive                                                           |
| ----------------------------------------------- | --------------------------------------------------------------------------- |
| Built-in pipeline                               | Reads the library directly, plus the organization's skills                  |
| External ACP agent declaring `{ skills: true }` | Full definitions ride `session/new` and `session/resume` as `_meta`         |
| External ACP agent without the capability       | `buildFallbackSkillDisclosure` injected into the session, every body inline |
| CLI harness                                     | Reads the delivered definitions back off the same wire protocol             |
| Standalone CLI (interactive)                    | Reads the synced `skills` table live: the user's own enabled skills         |
| Standalone CLI (one-shot prompt)                | No database opened: empty list, no `## Skills` section at all               |
| Sealed org agent                                | None: no metadata, no disclosure, no `/slug` instructions, nothing offered  |
| Extensible org agent                            | As any external ACP agent, from the member's own `skills` table only        |

Both wire paths live on [`shared/agent-core/skills.ts`](../../../shared/agent-core/skills.ts).

**External ACP agents.** The capability sits under the `thunderbird.net/thunderbolt` ACP extension
namespace ([`thunderboltAcpMetaKey`](../../../shared/agent-core/skills.ts#L13)), declared `{ skills:
true }` in the capability `_meta` of the agent's `initialize` response
([`supportsWireSkills`](../../../shared/agent-core/skills.ts#L39), surfaced onto the UI capability
shape at [`src/acp/acp-adapter.ts:110`](../../../src/acp/acp-adapter.ts#L110)). Definitions ride as
[`buildWireSkillsMeta`](../../../shared/agent-core/skills.ts#L50) metadata
([`src/acp/acp-adapter.ts:557`](../../../src/acp/acp-adapter.ts#L557)); disclosing them to its model is
the agent's business. Without the capability the fallback disclosure goes into the session
([`src/acp/acp-adapter.ts:536`](../../../src/acp/acp-adapter.ts#L536)).

**The CLI.** `cli/src/acp/harness-agent.ts` declares `skillsCapabilityMeta` in its `initialize`
response ([`harness-agent.ts:244`](../../../cli/src/acp/harness-agent.ts#L244)), reads definitions with
`readWireSkills` on `session/new` and `session/resume`, then builds its own catalog with
`buildSkillListing` and registers its own `skill` tool
([`cli/src/agent/system-prompt.ts:69`](../../../cli/src/agent/system-prompt.ts#L69),
[`cli/src/agent/skill-tool.ts:19`](../../../cli/src/agent/skill-tool.ts#L19)).

The standalone CLI's interactive sessions have no client to send definitions, so
[`cli/src/skills/library.ts`](../../../cli/src/skills/library.ts) reads them from the local PowerSync copy with
`getAllSkills` and re-reads on every change to the `skills` table, so an edit in the app reaches a running
session without a restart. It offers only the user's own enabled skills with a valid slug and an instruction:
the built-in app skills (ids under `builtInSkillIdPrefix`) depend on widgets and app flows the terminal lacks.
The harness takes the list through a getter, so the `skill` tool and the `## Skills` listing follow it. Each
skill is also a `/name` command: typing `/name` anywhere in a message parses with the same `parseSkillTokens`
as the app and appends that skill's instruction to the system prompt for that run, while the stored message
stays verbatim. A built-in command wins a name clash (`/sync` stays `/sync`); the menu labels the built-in as
having skipped the skill, and the model can still load the skill through the `skill` tool. One-shot runs (a
positional prompt such as `thunderbolt "/name ..."`) do not load skills, and steered text sent during a turn is not expanded.

The composer's slash menu merges skills with the agent's ACP commands
([`SlashItem`](../../../src/skills/use-slash-command.ts#L18)); commands insert their literal name,
skills their display title.

## The agent manages skills

[`createSkillManagementTools`](../../../src/skills/skill-management-tools.ts) registers six tools beside
the `skill` tool in `prepareAiRequestConfig`: `list_skills`, `get_skill` and `view_skill` read;
`create_skill`, `update_skill` and `delete_skill` write. They share the `skill` tool's gate (a model that
uses tools, outside minimal mode) and also need a `chatThreadId`, since the skill panel and the delete
warning appear in a chat. Both built-in pipelines share them, so the Pi harness gets them too. External ACP
agents and the CLI do not; `manage-skills` tells a model without the tools to send the user to Settings.

### Writes

- **Validate first.** Each write checks the slug, a taken name, a missing skill, a built-in
  (`isContractSkillId`) and a no-op edit, and throws before anything changes.
- **Create and update save at once**, through the DAL Settings uses, so slug rules, name uniqueness and the
  contract lock hold unchanged. The result echoes the skill as read back from the database, with
  `shownToUser` saying whether the panel could be opened. The user reviews afterwards, in the skill panel.
- **One write at a time.** The name check and the write are separate queries and names are not unique in the
  table, while a model may call several tools at once, so `serializedWrite` runs each create and update
  (check and write together) after the previous one, and two calls cannot save one slug twice.
- **Renames.** `update_skill` renames a slug in place (`newName`): the row keeps its id. The result lists the
  skills that mention the old `/slug` (`stillMentionedBy`); they are not rewritten.
- **Delete asks first.** [`requestSkillDelete`](../../../src/skills/request-skill-delete.ts) is the sibling
  of the Mini App approval gate: a per-chat `skillDeleteQueue` on the chat session and a 2-minute deadline.
  It settles `approved`, `denied`, `expired` or `unavailable`, and the model is told which (a "you
  declined" about a warning the user never saw would be false). Stop settles it `unavailable`
  (`cancelSkillDeletes`). After approval the tool re-reads the row and deletes nothing if it changed
  meanwhile, so a version the user never saw is never removed. The delete is a soft delete that syncs.

### The skill panel

- **Opening.** `create_skill`, `update_skill` and `view_skill` raise `requestSkillView` on the chat store.
  `useOpenRequestedSkillView` (mounted in `ChatUI`) invalidates the skills query, because the tool wrote
  through the DAL and skipped the mutation's invalidation, then opens it once through `openCreateItem` and
  clears the request. The request waits while the user has a form open there (another quick-create panel, or a
  skill panel that reports unsaved edits through `setCreateItemDirty`), since opening would replace it, and
  opens once they save, discard or close. A finished skill-tool row in the reasoning group raises the same request instead of
  opening the raw output; a create or update row opens the saved slug, which after a rename is the new one,
  read through `parseToolOutput` because the Pi harness wraps results in its `{ content, details }` envelope.
- **Panel.** [`SkillDetailPanel`](../../../src/components/create-item/skill-detail-panel.tsx) is the
  `skill-detail` kind of the route-preserving quick-create surface (`DetailPanelSurface` over the chat). It
  renders the Skills screen's own `SkillDetail`: read-only, Edit and Delete in the ⋯ menu, the X to close.
  Edit swaps in `SkillForm`, with the discard question on a dirty Cancel or X. The agent's tools pass the saved
  row's id with the request, so a cached row that still holds the slug from before a rename is never shown in
  its place; a request without one (a reasoning-group click) finds the skill by slug once the library has
  refetched. Either way the panel then holds the id, so a rename made in the panel keeps showing it, and it
  shows a spinner while the library refetches. What the user does here goes straight through
  `useLibrarySkills`, as in Settings.
- **Saving an edit.** `SkillForm` keeps the values it started from and passes `onSubmit` the fields that differ
  from them, and every edit form (this panel, Settings and the quick-create panel) saves only those. The agent
  can save a skill while the user has it open, and writing back the untouched fields would undo that change.

### The delete warning

`SkillDeletePrompt` (lazy, mounted by `ChatUI` for the head of the queue and keyed per entry) opens
`ConfirmSkillDelete`, the question Settings asks: the dependents warning when other skills mention the skill,
the plain delete question otherwise. Its title names the slug beside the label, since labels can repeat.
Confirming is the approval; Cancel, Escape and the backdrop deny it.
Its confirm button stays disabled for `deleteArmDelayMs` (500 ms), because answering one deletion opens the
next in the same place and a double-click could otherwise confirm one the user never read.

### Shared pieces

- **Telemetry** reuses `skill_created`, `skill_edited` and `skill_deleted`.
- **`manage-skills` is a contract skill** (`isContractSkillId`): it documents these tools, so the app must
  be able to correct it, and the agent could otherwise rewrite its own rules. It is read-only in Settings,
  the user may only toggle it, and the edit tools refuse it like any built-in. It owns its name: names are not
  unique in the table and a reconcile insert skips the DAL's name check, so a user's own `manage-skills` row can
  sit beside it. `selectOfferedSkillRows` drops that row, and the agent's tools resolve names through
  `selectAgentManagedSkillRows`, where every built-in owns its name. Settings still lists both.

## Organization skills

An admin writes them on the server (`backend/src/org/skills.ts`); the app copies the enabled ones into
the local-only `org_skills` table on each org resources fetch and never writes them anywhere else.
[`getOrgSkills`](../../../src/dal/org-skills.ts) reads them and
[`toLibrarySkill`](../../../src/skills/org-skills.ts) shapes each as a read-only skill row.

Each surface merges them once: `prepareAiRequestConfig` in [`src/ai/fetch.ts`](../../../src/ai/fetch.ts)
for the built-in pipeline and the composer through
[`composerSkillRows`](../../../src/skills/composer-skill-rows.ts), both before
`selectOfferedSkillRows`, and Settings → Skills, which lists them in their own section. Every merge
goes through [`unshadowedOrgSkills`](../../../src/skills/org-skills.ts), which drops an org skill whose
slug or exact display name one of the member's own skills has, a disabled or built-in one included.
So the merged list never holds a slug, or an exact name, of the member's own. Two org skills can
still share a name, whose `/Name` token then resolves to neither, and a longer org name can win a
token's longest match, as between two of the member's own skills. The server refuses the shipped
slugs and names outright.

## Managing skills in settings

Settings → Skills (`/settings/skills`, lazy at [`src/app.tsx:277`](../../../src/app.tsx#L277)) renders
`SkillsView`; its state machine, [`skills-view-state.ts`](../../../src/skills/skills-view-state.ts), is
a list plus a detail panel doubling as a create/edit form, with confirmation on discarding a dirty
form.

Deletion and disabling run a dependents check first
([`skills-view.tsx:78`](../../../src/skills/skills-view.tsx#L78),
[`:140`](../../../src/skills/skills-view.tsx#L140)).
[`findDependents`](../../../src/skills/find-dependents.ts#L18) scans every other skill's `description`
and `instruction` for a `/target` reference, with a `(?![a-z0-9-])` lookahead so `/foo` does not
match `/foo-bar`. Skills compose by naming each other's tokens, so the dialog names the referrers
rather than breaking them silently.

[`src/skills/telemetry.ts`](../../../src/skills/telemetry.ts) records interaction counts and
coarse metadata (entry point, instruction length, reorder positions). It sends no account
IDs, skill IDs, account-derived hashes, or authored content.

## Invariants worth knowing

- Slugs are stored bare; strip the `/` before comparing a token to a stored `name`.
  [`resolveSkill`](../../../shared/agent-core/skills.ts#L119) does it for both skill tools.
- Token resolution is never persisted. Anything that must survive a replay comes from the user's
  text or the library, not turn state.
- Both resolution surfaces share one helper; changing matching semantics in only one makes the
  context-overflow estimate disagree with what is sent.
- A new injected system section needs both the built-in and the ACP paths, or it vanishes when the
  user switches agents
  ([chat-runtime.md](chat-runtime.md#what-must-stay-in-step-when-you-change-send-behaviour)).
- Contract ids are locked in the DAL, not just the UI. `updateSkill` on one throws. That holds on
  builds that know the contract: an older build can still edit or delete an Office row.
- The Office skills reach only the built-in agent with a model that uses tools, outside minimal mode.
  Read skills for a new path through `selectEnabledSkillDefinitions` or `selectOfferedSkillRows`,
  which leave them out unless the path passes `offersOfficeSkills`; opting in where
  `run_office_script` is missing promises a tool that is not there.
- Read a skill's text through `skillInstruction`, never `.instruction`, wherever it reaches the model
  or the user: an Office row's `instruction` is the stub meant for older builds. Never import a
  manual from `src/office/skills/<format>.ts` statically in app code: that puts it back in the
  entry bundle.
- An agent write to a skill always opens it in the skill panel (`requestSkillView`), and an agent delete never skips `requestSkillDelete`. A new write path for the agent does the same, or a model can change the user's library unseen.
- Changing a default without bumping `defaultSkillsVersion` breaks multi-device convergence.
- Organization skills reach the built-in agent only. The ACP and hosted paths read the member's
  `getAllSkills`; merge org rows into a new path only through `unshadowedOrgSkills`, and never into
  one that serves an external agent.

## Tests

```bash
bun test src/skills src/defaults/skills.test.ts shared/agent-core/skills.test.ts --timeout 5000
```

| File                                      | Covers                                                 |
| ----------------------------------------- | ------------------------------------------------------ |
| `parse-skill-tokens.test.ts`              | Token grammar, display/slug normalization              |
| `find-dependents.test.ts`                 | The reference scan                                     |
| `display.test.ts`                         | Label fallback and ambiguity rules                     |
| `skill-tool.test.ts`                      | The tool's resolution and error paths                  |
| `skill-management-tools.test.ts`          | The agent's tools: validation, writes, delete confirm  |
| `request-skill-delete.test.ts`            | The delete gate: settles once, per chat, expires       |
| `skills-view-state.test.ts`               | The settings state machine                             |
| `org-skills.test.ts`                      | Org skill rows, shadowing by slug and name             |
| `src/defaults/skills.test.ts`             | Snapshot, contract carve-out, reserved slugs, names    |
| `src/office/office-script-skills.test.ts` | Every example in the Office skills, run in the sandbox |
| `shared/agent-core/skills.test.ts`        | Prompt builders, ACP wire format                       |
