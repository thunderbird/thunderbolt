/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Children, Fragment, createContext, memo, useContext, useMemo, type ReactNode } from 'react'
import type { Components } from 'react-markdown'

import { markdownComponents, processTextContent } from '@/components/chat/markdown-utils'
import { MemoizedMarkdown } from '@/components/chat/memoized-markdown'
import { skillDisplayName } from './display'
import { skillTokenRegex } from './parse-skill-tokens'
import { useSkillsQuery } from './use-skills'

/** Skill slug → the display name its badge shows. */
const SkillLabelContext = createContext<ReadonlyMap<string, string>>(new Map())

/** Whether `text` holds a `/slug` token that might name a skill, so plain messages never subscribe to skills. */
export const mayContainSkillToken = (text: string): boolean => new RegExp(skillTokenRegex.source).test(text)

/** Inline badge for a skill referenced in a sent message — the read-only twin of the composer's chip. */
const SkillBadge = ({ label }: { label: string }) => (
  <span
    data-slot="skill-badge"
    className="mx-0.5 inline-block rounded-md bg-foreground/10 px-1 py-px align-baseline font-medium leading-snug whitespace-nowrap text-foreground/80"
  >
    {label}
  </span>
)

/**
 * Replace `/slug` tokens that name a known skill with a {@link SkillBadge}, leaving every other
 * string and element child as it was apart from turning `<br>` into line breaks, as the plain
 * markdown components do. Tokens follow the same grammar the composer sends: preceded
 * by whitespace or the start of the text, followed by whitespace or its end.
 */
export const replaceSkillTokens = (children: ReactNode, labels: ReadonlyMap<string, string>): ReactNode => {
  if (labels.size === 0) {
    return children
  }
  return Children.map(children, (child) => {
    if (typeof child !== 'string') {
      return child
    }
    const pieces: ReactNode[] = []
    let cursor = 0
    for (const match of child.matchAll(skillTokenRegex)) {
      const label = labels.get(match[1])
      if (!label) {
        continue
      }
      pieces.push(processTextContent(child.slice(cursor, match.index)), <SkillBadge key={match.index} label={label} />)
      cursor = match.index + match[0].length
    }
    if (cursor === 0) {
      return child
    }
    pieces.push(processTextContent(child.slice(cursor)))
    return <Fragment>{pieces}</Fragment>
  })
}

const SkillParagraph = memo(({ children }: { children?: ReactNode }) => {
  const labels = useContext(SkillLabelContext)
  return <p>{processTextContent(replaceSkillTokens(children, labels))}</p>
})
SkillParagraph.displayName = 'SkillParagraph'

const SkillListItem = memo(({ children }: { children?: ReactNode }) => {
  const labels = useContext(SkillLabelContext)
  return <li>{processTextContent(replaceSkillTokens(children, labels))}</li>
})
SkillListItem.displayName = 'SkillListItem'

const skillBadgeComponents: Components = { ...markdownComponents, p: SkillParagraph, li: SkillListItem }

type SkillBadgeMarkdownProps = { id: string; content: string; chatSize?: boolean }

/** Markdown for a user message that shows the skills it mentions as badges instead of `/slug` text. */
export const SkillBadgeMarkdown = ({ id, content, chatSize }: SkillBadgeMarkdownProps) => {
  // Only enabled skills were injected at send time, so only they badge.
  const { skills } = useSkillsQuery()
  const labels = useMemo(
    () => new Map(skills.filter((skill) => skill.enabled === 1).map((skill) => [skill.name, skillDisplayName(skill)])),
    [skills],
  )

  return (
    <SkillLabelContext.Provider value={labels}>
      <MemoizedMarkdown id={id} content={content} components={skillBadgeComponents} chatSize={chatSize} />
    </SkillLabelContext.Provider>
  )
}
