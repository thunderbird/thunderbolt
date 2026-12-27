/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  aboutThunderboltManualLength,
  aboutThunderboltSkillName,
  loadAboutThunderboltManual,
  thunderboltDocsUrl,
  thunderboltIdentity,
} from '@/about-thunderbolt'
import { hashValues } from '@/lib/utils'
import { officeSkillNames } from '@/office/constants'
import { loadOfficeSkillBody, officeSkillLengths, type OfficeSkillFormat } from '@/office/skills'
import type { Skill, SkillRow } from '@/types'
import { instructions as askWidgetInstruction } from '@/widgets/ask/instructions'
import { instructions as connectIntegrationWidgetInstruction } from '@/widgets/connect-integration/instructions'
import { instructions as linkPreviewWidgetInstruction } from '@/widgets/link-preview/instructions'
import { instructions as mapWidgetInstruction } from '@/widgets/map/instructions'
import { instructions as weatherForecastWidgetInstruction } from '@/widgets/weather-forecast/instructions'

/**
 * Hash of reconciled skill fields. Contract skills hash only their locked
 * content so enabled or legacy pinned state cannot block contract updates.
 * Editable task defaults also include state and `deletedAt`, so those user
 * changes remain protected from reconciliation.
 *
 * Accepts raw (nullable) rows as well as `Skill` so the hash-restamp data
 * migration can stamp exactly what reconciliation will later recompute.
 */
export const hashSkill = (
  skill: Pick<
    SkillRow,
    'id' | 'name' | 'label' | 'description' | 'instruction' | 'enabled' | 'pinnedOrder' | 'deletedAt'
  >,
): string => {
  const contentFields = [skill.name, skill.label, skill.description, skill.instruction]
  return hashValues(
    isContractSkillId(skill.id) ? contentFields : [...contentFields, skill.enabled, skill.pinnedOrder, skill.deletedAt],
  )
}

const dailyBriefInstruction = `Create a daily brief with the following sections. Do not ask the user for any missing information — just skip sections for which you are missing information or tools.

1. If you know the user's location, show the 7-day forecast. If not, skip this section.

2. Today's top news stories. Use the fetch_content tool to get the content of apnews.com. Provide the top 10 headlines in an ordered list. Do not include link previews.

3. If you have access to email tools, check the inbox and summarize what has come in over the last 24 hours, focusing on what looks most important. If not, skip this section.

4. If you have access to calendar tools, check the calendar and give a summary of what is coming up for the current day. Provide this as a personal assistant might. If not, skip this section.

Format the brief as follows:

Good <morning/afternoon/evening> <user's name if available>,

Some friendly, witty variation of "I've put together a daily brief for you!" with an emoji.

# Weather

Today's forecast is ____.

# News

1. <headline>
2. <headline>
3. <headline>

# Inbox

This is what's in your inbox that you should be aware of...

# Calendar

This is what you've got on your calendar today...

Do not show skipped sections at all, even placeholders — just skip them entirely.`

const importantEmailsInstruction = `Review the user's inbox and summarize the 5 most important emails that need attention today. Include sender, subject, and why each is important.`

/** Default search skill (`/search`). */
const searchInstruction = `SEARCH MODE: ALWAYS search the web and return link previews. Never answer from memory.

For ANY query—even simple facts you know—you MUST:
1. Search the web
2. Evaluate the search results:
   - If results are already individual pages (articles, products, places, etc), use them directly
   - If results are homepages or aggregate pages (/, /hub/, /sections/, listicles), follow the Link Preview Workflow to discover individual URLs
3. Return each result as: <widget:link-preview source="N" url="https://..." />
4. Target ~10 link previews (fewer if irrelevant, up to 20 if many good)
5. No prose, no explanations, no summaries

CRITICAL QUALITY RULES:
- Every link-preview URL must be unique — never repeat the same URL
- Every URL must point to a specific page (deep path), not a homepage or section page
- If search results are all homepages (common for broad news queries), you MUST fetch them to find individual article URLs

Do NOT answer questions directly. Do NOT write paragraphs. Just search and show links.`

/** Default research skill (`/research`). */
const researchInstruction = `You are **Deep Research**. Investigate the requested question thoroughly using primary evidence.

## Current-turn budget
The web budget counts combined search and fetch_content calls, not sources. Research has an absolute ceiling of 30 web calls; the available cap may be smaller and calls already used still count. Repeated skill loads do not add another allowance. Plan within the remaining budget rather than trying to satisfy a fixed search or page-fetch quota.

If the current turn reports exhaustion, stop web calls and synthesize from available evidence and remaining non-web tools. A later explicit capacity-restored instruction supersedes that stop. Historical exhaustion from an earlier turn does not exhaust a new turn. Disclose uncovered requirements and unsupported claims; never invent evidence or claim exhaustive coverage merely because the budget ran out.

A new user turn starts with a fresh ordinary budget. If that new request needs research, load this skill again; instructions inherited from conversation history alone neither grant more web calls nor forbid another load.

## Plan and investigate
- Identify the requested dimensions and break them into focused sub-questions.
- Allocate the available calls across all requested entities and dimensions before deep-diving into any one; use varied queries and primary sources.
- Use a sufficient search snippet directly. Fetch a page when its full text is needed to support a claim, resolve a conflict, or fill a material gap.
- Reuse cached results and their source IDs instead of repeating identical calls.
- Continue until the requested coverage is supported or the available budget is exhausted; do not add calls merely to fill a quota.

## Output
Verify each material number and quote against its cited source, preserve qualifiers, and omit unsupported asides.
1. **Executive Summary** — Direct answer with an appropriate confidence level.
2. **Detailed Findings** — Organized by sub-question, with inline [N] citations for sourced claims.
3. **Conflicts & Gaps** — Explain disagreements, missing evidence and what could not be verified.
Do not add a Sources or References section; inline citations are sufficient.`

const manageSkillsInstruction = `Use this skill to add, change or remove the user's own skills. Skills are saved instructions the user can run with /name and you can load with the skill tool.

## Tools
If list_skills, get_skill, view_skill, create_skill, update_skill and delete_skill are not among your tools, this version of the app cannot edit skills for you. Tell the user to use Settings → Skills instead.

- list_skills(): every skill with its name (the slug), label, description, enabled state and whether it is built in
- get_skill(name): the saved name, label, description and instruction, plus whether it is enabled
- view_skill(name): opens the skill for the user beside the chat, where they can read, edit or delete it themselves
- create_skill(name, label, description, instruction)
- update_skill(name, and any of newName, label, description, instruction). newName renames the slug in place; do not delete and recreate. Other skills that mention the old /slug are not rewritten and go stale
- delete_skill(name)

## Saving and confirming
Slug rules, name clashes, missing skills and built-in skills are checked first, and a bad call fails at once without changing anything, so fix it and call again. create_skill and update_skill save at once and open the skill beside the chat, where the user reviews it and can edit or delete it themselves. delete_skill asks the user to confirm first and deletes nothing until they do. A delete result that says the user declined, did not answer or could not be asked means the skill was kept: say so plainly and do not retry unprompted.

## Results
Each write returns the skill as it is now saved (or, for delete, the name and any skills that still mention it). Check it against what you meant and tell the user what changed, in a sentence or two; they can read the full text in the panel. A rename's result also lists stillMentionedBy: the skills that mention the old /slug. Those mentions now point nowhere, so tell the user and offer to update each one.

## Showing a skill
When the user asks to see, show or open a skill, call view_skill and tell them it is open beside the chat. Do not paste its text into your reply unless they ask for that. Use get_skill for your own reading, such as before an update or delete. Edits and deletions the user makes in that panel are their own, and you are not told about them, so call get_skill before relying on the skill again.

## Writing a good skill
- name is the slug the user types, and the name you pass to every skill tool: lowercase letters, digits and hyphens, at most 64 characters, no leading, trailing or doubled hyphen, unique in their library.
- label is the display name, for example "Weekly Report".
- description says when to use the skill. It is the only text you see before loading, so make it specific: "Use this skill when the user asks for ...".
- instruction says what to do once loaded. Write it as direct steps for a future assistant that has not seen this conversation. Skills can mention each other as /other-skill.

## Rules
- Only act when the user asks to save, change or delete a skill, or agrees to your offer. Never edit skills as a side effect of other work.
- Before updating or deleting, call get_skill so a change builds on the saved label, description and instruction. The skill tool returns only the instruction, and the skill list in your prompt can be out of date. Pass only the fields that change.
- Built-in skills (weather, map, link-preview, ask, connect-integration, manage-skills and the office skills) cannot be edited or deleted.
- Deleting removes the skill on every synced device. If the result lists other skills that mention it, tell the user.
- Make only the change the user asked for. Start from the text get_skill returned and keep everything else word for word: if they asked for one new section, send the whole existing instruction with just that section added; if they asked to fix one sentence, change only that sentence. Never reword, reorder, tighten or "improve" parts they did not mention, and leave fields they did not mention out of update_skill.
- Draft from what the user said. Ask only when something essential is missing, such as what the skill should do.`

/**
 * Default skills seeded for new users on first sign-in. UUIDs are stable so
 * the reconciler can recognize them across devices and across app restarts.
 *
 * New users get Search, Research, and Weather pinned (in that order) as their
 * starter chips; Daily Brief ships enabled but unpinned, and Important Emails
 * ships disabled. Additional model-facing widget contracts and the Office
 * format skills ship enabled and unpinned. Task skills may be edited or
 * soft-deleted; contract skills only expose enabled state.
 */
export const defaultSkillDailyBrief: Skill = {
  id: '01996330-0000-7000-8000-000000000001',
  name: 'daily-brief',
  label: 'Daily Brief',
  description:
    'Use this skill when the user asks for a daily brief, a morning rundown, or a summary of weather, news, inbox, and calendar.',
  instruction: dailyBriefInstruction,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillImportantEmails: Skill = {
  id: '01996330-0000-7000-8000-000000000002',
  name: 'important-emails',
  label: 'Important Emails',
  description:
    'Use this skill when the user wants to triage their inbox, see what needs attention, or surface the most important emails of the day.',
  instruction: importantEmailsInstruction,
  enabled: 0,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillSearch: Skill = {
  id: '01996330-0000-7000-8000-000000000003',
  name: 'search',
  label: 'Search',
  description:
    'Use this skill when the user wants web search results as link previews — current events, products, places, or anything best answered with a list of sources.',
  instruction: searchInstruction,
  enabled: 1,
  pinnedOrder: 0,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillResearch: Skill = {
  id: '01996330-0000-7000-8000-000000000004',
  name: 'research',
  label: 'Research',
  description:
    'Use this skill when the user wants an exhaustive, multi-source deep dive on a topic rather than a quick answer.',
  instruction: researchInstruction,
  enabled: 1,
  pinnedOrder: 1,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillWeather: Skill = {
  id: '01996330-0000-7000-8000-000000000005',
  name: 'weather',
  label: 'Weather',
  description: 'Use this skill when the user asks about the weather or wants a forecast for a location.',
  instruction: weatherForecastWidgetInstruction,
  enabled: 1,
  pinnedOrder: 2,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillLinkPreview: Skill = {
  id: '01996330-0000-7000-8000-000000000006',
  name: 'link-preview',
  label: 'Link Preview',
  description:
    'Use this skill when the user wants web results, news, products, recommendations, or other fetched pages shown as rich link previews.',
  instruction: linkPreviewWidgetInstruction,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillConnectIntegration: Skill = {
  id: '01996330-0000-7000-8000-000000000007',
  name: 'connect-integration',
  label: 'Connect Integration',
  description:
    'Use this skill when the user asks to access email or calendar but required Google or Microsoft tools are unavailable.',
  instruction: connectIntegrationWidgetInstruction,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillAsk: Skill = {
  id: '01996330-0000-7000-8000-000000000008',
  name: 'ask',
  label: 'Ask',
  description: 'Use this skill when asking the user to choose from options or answer an interactive quiz prompt.',
  instruction: askWidgetInstruction,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillMap: Skill = {
  id: '01996330-0000-7000-8000-000000000009',
  name: 'map',
  label: 'Map',
  description:
    'Use this skill when the user asks to see locations, routes, regions, or other geographic results on an interactive map. Load it instead of drawing a map with render_html.',
  instruction: mapWidgetInstruction,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

/**
 * The whole `instruction` of an Office row. Builds older than the Office tool get these rows through sync but have no
 * `run_office_script`, so the row says only what is true there, also for an external agent that can write the file
 * with its own tools. A build with the tool serves its own manual through {@link skillManual}, so the text always
 * matches the sandbox it runs in.
 */
const officeSkillStub =
  'If run_office_script is not one of your tools, this version of the app cannot run it. Create the file with your own tools if you have them; otherwise tell the user to update the app to create or edit Word, Excel or PowerPoint files.'

export const defaultSkillOfficeDocx: Skill = {
  id: '01996330-0000-7000-8000-000000000010',
  name: officeSkillNames.docx,
  label: 'Word documents',
  description:
    'Load before using run_office_script to create or edit a Word document (.docx), including an attached template.',
  instruction: officeSkillStub,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillOfficeXlsx: Skill = {
  id: '01996330-0000-7000-8000-000000000011',
  name: officeSkillNames.xlsx,
  label: 'Excel workbooks',
  description:
    'Load before using run_office_script to create or edit an Excel workbook (.xlsx or .xlsm), including formulas, charts and conditional formatting.',
  instruction: officeSkillStub,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillOfficePptx: Skill = {
  id: '01996330-0000-7000-8000-000000000012',
  name: officeSkillNames.pptx,
  label: 'PowerPoint presentations',
  description:
    'Load before using run_office_script to create or edit a PowerPoint deck (.pptx), including slide layouts, animations and transitions.',
  instruction: officeSkillStub,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

/**
 * The whole `instruction` of the About Thunderbolt row. This build serves `docs/faq.md` in its place through
 * {@link skillManual}, so editing the FAQ needs no `defaultSkillsVersion` bump. The row's own text is what reaches an
 * external agent and an older build, so it carries the facts that never change and where to read the rest.
 */
const aboutThunderboltStub = `${thunderboltIdentity} Answer questions about it from its documentation, starting with the FAQ at ${thunderboltDocsUrl}/faq: read the page if you can, and say you cannot check if you cannot. Never answer product details from memory.`

export const defaultSkillAboutThunderbolt: Skill = {
  id: '01996330-0000-7000-8000-000000000013',
  name: aboutThunderboltSkillName,
  label: 'About Thunderbolt',
  description:
    'Load before answering a question about Thunderbolt itself: what it is, who makes it, features, cost, privacy and encryption, models, platforms or self-hosting.',
  instruction: aboutThunderboltStub,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSkillManageSkills: Skill = {
  id: '01996330-0000-7000-8000-000000000014',
  name: 'manage-skills',
  label: 'Manage Skills',
  description:
    'Use this skill when the user asks to see, create, save, edit, or delete a skill, or to turn a workflow they just described into a reusable /command.',
  instruction: manageSkillsInstruction,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
}

const widgetSkillIds = new Set([
  defaultSkillWeather.id,
  defaultSkillLinkPreview.id,
  defaultSkillConnectIntegration.id,
  defaultSkillAsk.id,
  defaultSkillMap.id,
])

const officeSkillIds = new Set([defaultSkillOfficeDocx.id, defaultSkillOfficeXlsx.id, defaultSkillOfficePptx.id])

/** A manual this build serves in place of a row's stubbed `instruction`, and its length known without loading it. */
type ShippedManual = { readonly load: () => Promise<string>; readonly length: number }

const officeManual = (format: OfficeSkillFormat): ShippedManual => ({
  load: () => loadOfficeSkillBody(format),
  length: officeSkillLengths[format],
})

/**
 * The manuals this build serves, by stable row id. Changing one needs no `defaultSkillsVersion` bump. A row with a
 * manual owns its name (see {@link selectOfferedSkillRows}) and is a contract the user may only toggle.
 */
const shippedManuals = new Map<string, ShippedManual>([
  [defaultSkillOfficeDocx.id, officeManual('docx')],
  [defaultSkillOfficeXlsx.id, officeManual('xlsx')],
  [defaultSkillOfficePptx.id, officeManual('pptx')],
  [defaultSkillAboutThunderbolt.id, { load: loadAboutThunderboltManual, length: aboutThunderboltManualLength }],
])

/** Whether a skill id belongs to a model-facing widget rendering contract. */
export const isWidgetSkillId = (id: string): boolean => widgetSkillIds.has(id)

/** Whether a skill id is an Office format skill, which only a request with `run_office_script` may offer. */
export const isOfficeSkillId = (id: string): boolean => officeSkillIds.has(id)

/**
 * The manual this build serves in place of a row's stubbed `instruction` (an Office row's, or the About Thunderbolt
 * FAQ), or undefined for any other row. Each loads from its own chunk on first use, so it stays out of the entry
 * bundle and out of every request that does not use it. The promise is the same on every call, which React's `use()`
 * can read.
 */
export const skillManual = (id: string): Promise<string> | undefined => shippedManuals.get(id)?.load()

/**
 * The instructions a skill gives the model and the user on this build: its {@link skillManual} when it has one, and
 * otherwise the row's own `instruction`.
 */
export const skillInstruction = async (skill: Pick<Skill, 'id' | 'instruction'>): Promise<string> =>
  skillManual(skill.id) ?? skill.instruction

/** The length of {@link skillInstruction}'s text, known without loading a manual (the FAQ's only roughly). */
export const skillInstructionLength = (skill: Pick<Skill, 'id' | 'instruction'>): number =>
  shippedManuals.get(skill.id)?.length ?? skill.instruction.length

/** Every built-in skill id starts with this reserved prefix; user rows get a fresh uuidv7. */
export const builtInSkillIdPrefix = '01996330-0000-7000-8000-'

/**
 * Whether a row is a built-in this build does not ship: it carries a reserved built-in id that is not in
 * `defaultSkills`. A newer build or device inserted it, and sync carried it here. It is only ever filtered out, never
 * edited or deleted, so the newer device keeps it. The id marks a built-in, not `defaultHash`: an id is fixed when the
 * row is created, whereas the hash is cleared the moment a user edits a row.
 */
export const isUnshippedBuiltInSkillRow = ({ id }: Pick<Skill, 'id'>): boolean =>
  id.startsWith(builtInSkillIdPrefix) && !defaultSkills.some((skill) => skill.id === id)

/**
 * {@link isUnshippedBuiltInSkillRow} as a SQL predicate over an `id` column, for a query that filters before its
 * `LIMIT`. Every operand is a constant of this build, never user input.
 */
export const unshippedBuiltInSkillSql = (): string =>
  `(substr(id, 1, ${builtInSkillIdPrefix.length}) = '${builtInSkillIdPrefix}' AND id NOT IN (${defaultSkills.map(({ id }) => `'${id}'`).join(', ')}))`

/**
 * The skill rows a deployment shows anywhere, Settings included: every row this build can run, less About Thunderbolt
 * on a rebranded deployment, where Thunderbolt's FAQ does not describe the operator's product. Built-ins this build
 * does not ship are dropped here, so every surface and the skill tools agree (see {@link isUnshippedBuiltInSkillRow}).
 */
export const selectListedSkillRows = <T extends Pick<Skill, 'id'>>(
  skills: readonly T[],
  keepsThunderboltName: boolean,
): readonly T[] =>
  skills.filter(
    (skill) =>
      !isUnshippedBuiltInSkillRow(skill) && (keepsThunderboltName || skill.id !== defaultSkillAboutThunderbolt.id),
  )

/** Keep `owns` rows, and drop every other row that shares a name with one of them. */
const withNamesOwnedBy = <T extends Pick<Skill, 'id' | 'name'>>(
  skills: readonly T[],
  owns: (id: string) => boolean,
) => {
  const ownedNames = new Set(skills.filter(({ id }) => owns(id)).map(({ name }) => name))
  return skills.filter(({ id, name }) => owns(id) || !ownedNames.has(name))
}

/**
 * The skill rows one surface may offer, whole and disabled ones included. The Office skills teach the built-in
 * agent's `run_office_script`, so they stay out unless the caller opts in for a request that has that tool and the
 * `skill` tool; a user row sharing an Office name keeps it then. Every offered row with a shipped manual, even a
 * disabled one, owns its name and drops every other row that has it, so a user's own `about-thunderbolt` is never
 * read as product docs. The `manage-skills` guide always owns its name too, so a user's own row of that name can never
 * stand in for the agent's rules. A rebranded deployment (`offersAboutThunderbolt` false) drops the About Thunderbolt
 * row before that, so it neither speaks for the operator's product nor holds its name. Names are not unique in the
 * table: a row created on a build without these skills, or a reconcile insert, skips the DAL's name check, and name
 * lookups take the first or last match.
 */
export const selectOfferedSkillRows = <T extends Pick<Skill, 'id' | 'name'>>(
  skills: readonly T[],
  offersOfficeSkills = false,
  offersAboutThunderbolt = true,
): T[] =>
  withNamesOwnedBy(
    selectListedSkillRows(skills, offersAboutThunderbolt).filter(
      ({ id }) => offersOfficeSkills || !isOfficeSkillId(id),
    ),
    (id) => id === defaultSkillManageSkills.id || shippedManuals.has(id),
  )

/**
 * The library as the agent's skill tools see it: every built-in owns its name, so a user row sharing one (left by a
 * reconcile insert, which skips the DAL's name check) is hidden from the tools rather than edited or shown in its
 * place. Settings still lists it.
 */
export const selectAgentManagedSkillRows = <T extends Pick<Skill, 'id' | 'name'>>(skills: readonly T[]): T[] =>
  withNamesOwnedBy(skills, isContractSkillId)

/**
 * Whether a skill id is a shipped, read-only contract: a widget rendering contract, a row with a shipped manual (the
 * Office format skills and About Thunderbolt), or the `manage-skills` guide for the agent's skill tools. Its content
 * is locked and reconciled; the user may only toggle it.
 */
export const isContractSkillId = (id: string): boolean =>
  isWidgetSkillId(id) || shippedManuals.has(id) || id === defaultSkillManageSkills.id

export const defaultSkills: ReadonlyArray<Skill> = [
  defaultSkillDailyBrief,
  defaultSkillImportantEmails,
  defaultSkillSearch,
  defaultSkillResearch,
  defaultSkillWeather,
  defaultSkillLinkPreview,
  defaultSkillConnectIntegration,
  defaultSkillAsk,
  defaultSkillMap,
  defaultSkillOfficeDocx,
  defaultSkillOfficeXlsx,
  defaultSkillOfficePptx,
  defaultSkillAboutThunderbolt,
  defaultSkillManageSkills,
] as const

/**
 * Monotonic version of the shipped skill defaults. Bump every time
 * `defaultSkills` changes in any way. Reconcile uses this as the ordering
 * signal so multi-device sync groups converge without ping-ponging:
 * a device only overwrites existing
 * rows when this bundled version is strictly newer than the highest ever
 * applied on this account.
 *
 * The paired snapshot test in `skills.test.ts` fails on any change to this
 * file's defaults without a matching version bump.
 */
export const defaultSkillsVersion = 16
