/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useChatStore } from '@/chats/chat-store'
import { useObjectView } from '@/content-view/context'
import { useAutoScroll } from '@/hooks/use-auto-scroll'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { type ReasoningGroupItem, type ToolOrDynamicToolUIPart } from '@/lib/assistant-message'
import { parseToolOutput } from '@/lib/tool-output'
import { cn, computeWallClockTime } from '@/lib/utils'
import type { UIMessageMetadata } from '@/types'
import { getToolName, type ReasoningUIPart } from 'ai'
import { CheckIcon, Loader2 } from 'lucide-react'
import { z } from 'zod'
import { Expandable } from '../ui/expandable'
import { ReasoningDisplay } from './reasoning-display'
import { ReasoningGroupTitle } from './reasoning-group-title'
import { ReasoningItem } from './reasoning-item'

const savedSkill = z.object({ skill: z.object({ name: z.string() }) })

/** A create or update result: the tool returns it as JSON text, which the Pi harness wraps in its result envelope. */
const savedSkillOutput = z.union([
  savedSkill,
  z
    .string()
    .transform((text, ctx) => {
      try {
        return JSON.parse(text) as unknown
      } catch {
        ctx.addIssue({ code: 'custom', message: 'not JSON' })
        return z.NEVER
      }
    })
    .pipe(savedSkill),
])

/** The skill a finished skill-tool call read or wrote, which its row opens in the skill panel rather than as raw output. */
const touchedSkillName = (part: ReasoningGroupItem): string | null => {
  if (part.type !== 'tool') {
    return null
  }
  const tool = part.content as ToolOrDynamicToolUIPart
  if (tool.state !== 'output-available') {
    return null
  }
  const name = (value: unknown) => (typeof value === 'string' ? value : null)
  switch (getToolName(tool)) {
    case 'get_skill':
    case 'view_skill':
      return name((tool.input as { name?: unknown } | undefined)?.name)
    // The saved slug, which after a rename is no longer the one the call named.
    case 'create_skill':
    case 'update_skill':
      return parseToolOutput(savedSkillOutput, tool)?.skill.name ?? null
    default:
      return null
  }
}

type ReasoningGroupProps = {
  parts: ReasoningGroupItem[]
  isStreaming: boolean
  isLastPartInMessage: boolean
  /** The part before this group is message text, which already leaves its own space below it. */
  isAfterText?: boolean
  hasTextPart: boolean
  reasoningTime: Record<string, number>
  reasoningStartTimes?: Record<string, number>
  mcpTools?: UIMessageMetadata['mcpTools']
}

export const ReasoningGroup = ({
  parts,
  isStreaming,
  isLastPartInMessage,
  isAfterText = false,
  hasTextPart,
  reasoningTime,
  reasoningStartTimes,
  mcpTools,
}: ReasoningGroupProps) => {
  const { openObjectSidebar } = useObjectView()
  const thinkingTextEnabled = useLocalSettingsStore((s) => s.thinkingTextEnabled)

  const tools = parts.filter((part) => part.type === 'tool').map((part) => part.content) as ToolOrDynamicToolUIPart[]

  const activeTool = tools.findLast((tool) => tool.state === 'input-streaming' || tool.state === 'input-available')

  const currentReasoningPart = parts
    .filter((part) => part.type === 'reasoning')
    .pop() as ReasoningGroupItem<ReasoningUIPart> | null

  const isGroupReasoning =
    (isStreaming && (isLastPartInMessage || !!activeTool)) ||
    (isLastPartInMessage && currentReasoningPart?.content.state === 'streaming')

  const reasoningInstanceKey = currentReasoningPart?.id ?? ''

  const totalDuration = (() => {
    if (!reasoningStartTimes) {
      return parts.reduce((sum, part) => sum + (reasoningTime?.[part.id] ?? 0), 0)
    }

    const intervals = parts.flatMap((part) => {
      const start = reasoningStartTimes[part.id]
      const duration = reasoningTime?.[part.id]
      if (start === undefined || duration === undefined) {
        return []
      }
      return [{ start, end: start + duration }]
    })

    return computeWallClockTime(intervals)
  })()

  const { scrollContainerRef, scrollTargetRef } = useAutoScroll({
    dependencies: [parts.length],
    smooth: true,
    isStreaming: false,
    rootMargin: '0px',
  })

  return (
    <div className={cn('-mb-1', !isAfterText && 'mt-4')}>
      <Expandable
        className="shadow-none tool-invocation-card rounded-xl overflow-hidden transition-colors"
        icon={
          isGroupReasoning ? (
            <Loader2 className={`h-4 w-4 animate-spin text-muted-foreground`} />
          ) : (
            <CheckIcon className="h-4 w-4 text-muted-foreground" />
          )
        }
        defaultOpen={false}
        title={
          <ReasoningGroupTitle
            totalDuration={totalDuration}
            isGroupReasoning={isGroupReasoning}
            activeTool={activeTool}
            stepCount={tools.length}
            mcpTools={mcpTools}
          />
        }
      >
        <div className="max-h-[200px] overflow-y-auto" ref={scrollContainerRef}>
          {parts.map((part, index) => {
            return (
              <ReasoningItem
                key={index}
                part={part}
                onClick={() => {
                  const skillName = touchedSkillName(part)
                  const chatId = useChatStore.getState().currentSessionId
                  if (skillName && chatId && useChatStore.getState().requestSkillView(chatId, skillName)) {
                    return
                  }
                  openObjectSidebar(part.content as ToolOrDynamicToolUIPart | ReasoningUIPart, mcpTools)
                }}
                reasoningTime={reasoningTime?.[part.id]}
                isGroupReasoning={isGroupReasoning}
                mcpTools={mcpTools}
              />
            )
          })}
          <div ref={scrollTargetRef} />
        </div>
      </Expandable>
      {!hasTextPart && thinkingTextEnabled && (
        <ReasoningDisplay
          key={reasoningInstanceKey}
          text={currentReasoningPart?.content.text}
          isStreaming={isStreaming && currentReasoningPart?.content.state === 'streaming'}
        />
      )}
    </div>
  )
}
