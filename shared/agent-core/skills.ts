/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Skill data needed by progressive disclosure, independent of its data source. */
export type SkillDefinition = {
  readonly name: string
  readonly description: string
  readonly instruction: string
}

/** ACP extension namespace owned by Thunderbolt. */
export const thunderboltAcpMetaKey = 'thunderbird.net/thunderbolt'

/** ACP agent-capability metadata advertising wire-delivered skills support. */
export const skillsCapabilityMeta = {
  [thunderboltAcpMetaKey]: { skills: true },
} as const

type AcpMeta = Readonly<Record<string, unknown>> | null | undefined

/** Narrow unknown ACP metadata values to plain records. */
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Validate one complete skill definition received through ACP metadata. */
const isSkillDefinition = (value: unknown): value is SkillDefinition =>
  isRecord(value) &&
  typeof value.name === 'string' &&
  typeof value.description === 'string' &&
  typeof value.instruction === 'string'

/**
 * Detect Thunderbolt's custom ACP skills capability.
 *
 * @param meta - agent capability metadata from initialize response
 * @returns whether agent accepts skills on session lifecycle requests
 */
export const supportsWireSkills = (meta: AcpMeta): boolean => {
  const thunderbolt = meta?.[thunderboltAcpMetaKey]
  return isRecord(thunderbolt) && thunderbolt.skills === true
}

/**
 * Build ACP session metadata containing full skill definitions.
 *
 * @param skills - enabled skills disclosed to agent
 * @returns namespaced ACP metadata payload
 */
export const buildWireSkillsMeta = (skills: readonly SkillDefinition[]): Record<string, unknown> => ({
  [thunderboltAcpMetaKey]: { skills },
})

/**
 * Read valid skill definitions from Thunderbolt ACP session metadata.
 *
 * @param meta - metadata received on session/new or session/resume
 * @returns wire-delivered skills, excluding malformed entries
 */
export const readWireSkills = (meta: AcpMeta): SkillDefinition[] => {
  const thunderbolt = meta?.[thunderboltAcpMetaKey]
  if (!isRecord(thunderbolt) || !Array.isArray(thunderbolt.skills)) {
    return []
  }
  return thunderbolt.skills.filter(isSkillDefinition)
}

/**
 * Build compact skill catalog entries without tool-specific guidance.
 *
 * @param skills - enabled skills available to current agent
 * @returns one name and description per line, or undefined when empty
 */
export const buildSkillCatalog = (skills: readonly SkillDefinition[]): string | undefined => {
  if (skills.length === 0) {
    return undefined
  }
  return skills.map(({ name, description }) => `- ${name}: ${description.replace(/\s+/g, ' ').trim()}`).join('\n')
}

/**
 * Build complete inline skill guidance for agents without skill-loading support.
 *
 * @param skills - enabled skills available to current agent
 * @returns compact catalog plus full instruction bodies, or undefined when empty
 */
export const buildFallbackSkillDisclosure = (skills: readonly SkillDefinition[]): string | undefined => {
  const catalog = buildSkillCatalog(skills)
  if (!catalog) {
    return undefined
  }
  const instructions = skills.map(({ name, instruction }) => `### ${name}\n${instruction}`).join('\n\n')
  return `## Skills\n${catalog}\n\nFull skill instructions:\n\n${instructions}`
}

/**
 * Build compact system-prompt guidance for available skills.
 *
 * @param skills - enabled skills available to the current agent
 * @returns prompt section containing names and descriptions, or undefined when empty
 */
export const buildSkillListing = (skills: readonly SkillDefinition[]): string | undefined => {
  const catalog = buildSkillCatalog(skills)
  if (!catalog) {
    return undefined
  }
  return `## Skills
Use the \`skill\` tool to load full instructions before using a relevant skill. A \`/name\` token means its instructions are already loaded.
${catalog}`
}

/**
 * Resolve a skill by bare name or slash-prefixed slug.
 *
 * @param skills - enabled skills available to the current agent
 * @param requestedName - name supplied to the skill tool or slash resolver
 * @returns matching skill, or null when unavailable
 */
export const resolveSkill = <T extends SkillDefinition>(skills: readonly T[], requestedName: string): T | null => {
  const name = requestedName.trim().replace(/^\//, '')
  return skills.find((skill) => skill.name === name) ?? null
}

/**
 * Slash-token grammar: `/` followed by one or more `[a-z0-9-_]` chars,
 * matched only when *preceded* by whitespace or start-of-input AND
 * terminated by whitespace or end-of-input. Mirrors the AgentSkills spec
 * name field — the parser intentionally does **not** match tokens followed
 * by punctuation (`/foo.`) so a sentence-final period in prose doesn't
 * accidentally consume the trailing char of the name.
 *
 * The lookbehind prevents `/slug` matches inside URLs or paths
 * (e.g. `docs/meeting-notes`, `example.com/meeting-notes`) — without it,
 * the parser would silently inject skill instructions for tokens the user
 * never actually typed as commands. The composer and the CLI menu
 * already require whitespace before `/`, so this keeps every surface in
 * agreement.
 *
 * The captured group is the bare slug (no leading `/`), which is also how
 * skills are stored (the `/` is display only).
 */
export const skillTokenRegex = /(?<=^|\s)\/([\w-]+)(?=\s|$)/g

/**
 * Resolve a bare slug to a skill's instruction text, or `null` if the slug
 * doesn't name an enabled skill in the user's library.
 */
export type SkillResolver = (slug: string) => { instruction: string } | null

export type ParsedSkills = {
  /** The user's original text, untouched — sent to the model verbatim. */
  text: string
  /**
   * One ephemeral system message per unique resolved skill, in first-seen
   * order. Each message's content is the skill's `instruction`. Unresolved
   * tokens (unknown or disabled) contribute nothing — they remain part of
   * `text` and reach the model as literal characters.
   */
  systemMessages: string[]
}

/**
 * Parse slash tokens out of a user message, dedupe by slug, and produce one
 * system message per unique resolved skill.
 *
 * Per the Skills v1 spec, this runs at every send / regenerate: nothing
 * about the resolution is persisted; the user's original text carries the
 * slash tokens forward and re-resolution picks up whatever the user's
 * library looks like at replay time.
 *
 * @see {@link https://github.com/thunderbird/thunderbolt-spec/blob/spec/skillsv1/specs/skills-v1.md#4-chat-skill-resolution-on-send Skills v1 §4}
 */
export const parseSkillTokens = (text: string, resolve: SkillResolver): ParsedSkills => {
  const seen = new Set<string>()
  const systemMessages: string[] = []
  for (const match of text.matchAll(skillTokenRegex)) {
    const slug = match[1]
    if (!slug || seen.has(slug)) {
      continue
    }
    seen.add(slug)
    const resolved = resolve(slug)
    if (resolved) {
      systemMessages.push(resolved.instruction)
    }
  }
  return { text, systemMessages }
}
