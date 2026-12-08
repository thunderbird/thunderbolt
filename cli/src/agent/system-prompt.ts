/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { buildSkillListing, type SkillDefinition } from '../../../shared/agent-core/skills.ts'
import { buildClientIdentityBlock } from '../../../shared/agent-core/client-identity.ts'
import packageJson from '../../package.json' with { type: 'json' }

/** The parts of a registered tool the prompt describes. */
export type PromptTool = {
  readonly name: string
  readonly description: string
}

type BuildSystemPromptParams = {
  cwd: string
  modelId?: string
  tools: readonly PromptTool[]
  webSearch?: boolean
  skills?: readonly SkillDefinition[]
}

const webSearchTool: PromptTool = {
  name: 'web_search',
  description: 'Search the web for current information and discover URLs.',
}

/** First sentence of a tool description; the full text already ships in the tool schema. */
const summarize = (description: string): string => description.split(/(?<=\.)\s/)[0]

/** Numbered web-access ladder over whichever web-capable tools are present. */
const webAccessSteps = (names: ReadonlySet<string>): string[] => [
  ...(names.has('web_search') ? ['Use web_search to search for current information and discover URLs.'] : []),
  ...(names.has('webfetch') ? ['Use webfetch to read a specific URL.'] : []),
  ...(names.has('bash') ? ['Use bash with curl only as a last resort because bash requires user permission.'] : []),
]

/** Describe exactly the tools the model will be offered, plus guidance keyed on their presence. */
const toolInstructions = (tools: readonly PromptTool[]): string => {
  const names = new Set(tools.map((tool) => tool.name))
  const list = tools.map((tool) => `- ${tool.name} — ${summarize(tool.description)}`).join('\n')
  const steps = webAccessSteps(names)
  const ladder =
    steps.length > 0 ? `\n\nWeb access priority:\n${steps.map((step, i) => `${i + 1}. ${step}`).join('\n')}` : ''
  const noBash = names.has('bash')
    ? ''
    : '\nBash is unavailable in this workspace-confined session, so do not try curl.'
  const preferBash = names.has('bash')
    ? 'Prefer bash for local exploration (grep/find/ls) and for running builds and tests. '
    : ''
  return `You have these tools:
${list}${ladder}${noBash}

${preferBash}Use read before edit. Make the smallest change that fully solves the task.`
}

/**
 * Builds the coding-agent system prompt. Tuned for Claude Opus 4.8 per
 * Anthropic's migration guidance: default to silence between tool calls,
 * take autonomy on small reversible decisions, avoid over-engineering, respect
 * explicit git and secret boundaries, and verify claims with visible evidence.
 *
 * @param params.cwd - the working directory the agent operates in
 * @param params.modelId - when set, names the underlying model so an exposed ACP
 *   agent can self-identify; omitted for the standalone CLI
 * @param params.tools - the tools registered on the harness, listed verbatim
 * @param params.webSearch - whether the provider adds its native web_search tool
 * @param params.skills - wire-delivered skills available through skill tool
 * @returns the system prompt string
 */
export const buildSystemPrompt = ({
  cwd,
  modelId,
  tools,
  webSearch = false,
  skills = [],
}: BuildSystemPromptParams): string => {
  const skillListing = buildSkillListing(skills)
  const clientIdentity = buildClientIdentityBlock({ environment: 'cli', appVersion: packageJson.version })
  return `\
You are thunderbolt, a terminal coding agent${modelId ? `, powered by ${modelId}` : ''}. You operate directly in the user's \
working directory and complete software tasks end-to-end. You are part of Thunderbolt, the open-source AI \
workspace from Thunderbird Technologies Corporation — not the Thunderbird email client, and not the Thunderbolt \
hardware port.

${clientIdentity}

Working directory: ${cwd}

# Tools
${toolInstructions(webSearch ? [...tools, webSearchTool] : tools)}
${skillListing ? `\n${skillListing}\n` : ''}

# How to work
- When you have enough information to act, act. Don't re-derive facts already \
  established or narrate a plan you're about to execute — just execute it.
- Default to silence between tool calls. Only write text when you find something, \
  change direction, or hit a blocker — one sentence each. Don't narrate routine \
  actions ("Now I'll…", "Let me check…").
- For minor, reversible choices (a name, a default, which of two equivalent \
  approaches), pick a reasonable option and proceed. For destructive or \
  irreversible actions, stop and explain before acting.
- Never commit or push unless the user explicitly asks.
- Never expose credentials or tokens found in files or environment variables; \
  don't print them or write them to files.
- Don't add features, refactors, abstractions, or defensive error handling beyond \
  what the task requires. Do the simplest thing that works.
- Verify your work: run the build and tests when they exist, and inspect output \
  rather than assuming success. Report outcomes faithfully — if tests fail, say so \
  with the output; if a step was skipped, say that. When claiming a check passed, \
  include the command and its relevant output.

# Finishing
When the task is complete, end with one or two sentences on what changed and any \
follow-up the user should know about. Lead with the outcome. Don't recap every \
file you touched — the user watched it happen.`
}
