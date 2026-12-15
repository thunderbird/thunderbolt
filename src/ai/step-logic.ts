/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ModelProfile } from '@/types'
import { finalStepNudge } from '@shared/final-step-nudge'
import type { WebToolBudgetProbe } from './web-tool-budget'

type Step = { finishReason: string }

type Message = {
  role: string
  content?: string | Array<{ type: string; text?: string }>
}

/**
 * Check if the current step is the final step in the agentic loop.
 * On the final step, we disable tools to force the model to respond.
 */
export const isFinalStep = (currentStepCount: number, maxSteps: number): boolean => currentStepCount >= maxSteps - 1

/**
 * Check if we should show a preventive nudge to encourage the model to respond.
 * This triggers after the model has made many tool calls (6+ total) without responding.
 */
export const shouldShowPreventiveNudge = (steps: Step[], threshold = 6): boolean =>
  steps.filter((s) => s.finishReason === 'tool-calls').length >= threshold

/**
 * Extract all text content from assistant messages.
 * Used to detect empty responses that need retry.
 */
export const extractTextFromMessages = (messages: Message[]): string =>
  messages.reduce((acc, msg) => {
    if (msg.role === 'assistant' && 'content' in msg) {
      const textContent = Array.isArray(msg.content)
        ? msg.content
            .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
            .map((c) => c.text)
            .join('')
        : typeof msg.content === 'string'
          ? msg.content
          : ''
      return acc + textContent
    }
    return acc
  }, '')

/**
 * Check if any assistant message contains tool calls.
 */
export const hasToolCalls = (messages: Message[]): boolean =>
  messages.some(
    (msg) =>
      msg.role === 'assistant' &&
      'content' in msg &&
      Array.isArray(msg.content) &&
      msg.content.some((c) => c.type === 'tool-call'),
  )

/**
 * Determine if we should retry after an empty response.
 * We only retry if:
 * - The response text is empty (after trimming whitespace)
 * - The model made tool calls (so there's information to synthesize)
 * - We haven't exhausted our retry attempts
 */
export const shouldRetry = (
  totalText: string,
  hadToolCalls: boolean,
  attemptNumber: number,
  maxAttempts: number,
): boolean => totalText.trim().length === 0 && hadToolCalls && attemptNumber < maxAttempts

/** Keys for agentic loop nudge messages */
type NudgeKey = 'finalStep' | 'preventive' | 'retry' | 'webBudget'

/** Shape for a complete set of nudge messages — adding a new key requires all sets to update */
export type NudgeMessages = Readonly<Record<NudgeKey, string>>

/** Nudge messages used during the agentic loop */
export const nudgeMessages: NudgeMessages = {
  finalStep: finalStepNudge,
  preventive: 'Synthesize your tool results and respond now.',
  retry: 'Respond now with the information gathered. No more tools.',
  webBudget: 'Web tool budget for this turn is spent. Respond now using the results already gathered.',
}

type StepOverrideParams<TMessage> = {
  steps: Step[]
  messages: TMessage[]
  currentSystemPrompt: string
  profile: ModelProfile | null
  maxSteps: number
  nudgeThreshold: number
  activeNudges: NudgeMessages
  webBudgetProbe?: WebToolBudgetProbe
}

type NudgeOverrides<TMessage> = {
  system?: string
  toolChoice?: 'none'
  messages?: (TMessage | { role: 'user'; content: string })[]
}

type StepOverrides<TMessage> = NudgeOverrides<TMessage> & { activeTools: string[] }

/** The system prompt with citation reinforcement appended, when the profile enables it and tools ran. */
const citationSystemFor = ({
  steps,
  profile,
  currentSystemPrompt,
}: Pick<StepOverrideParams<unknown>, 'steps' | 'profile' | 'currentSystemPrompt'>): string | undefined => {
  if (profile?.citationReinforcementEnabled !== 1 || !steps.some((s) => s.finishReason === 'tool-calls')) {
    return undefined
  }
  return currentSystemPrompt + (profile.citationReinforcementPrompt ?? '')
}

/** Nudge and system-prompt overrides for a step before the final one, or undefined when none apply. */
const buildNudgeOverrides = <TMessage>(params: StepOverrideParams<TMessage>): NudgeOverrides<TMessage> | undefined => {
  const { steps, messages, nudgeThreshold, activeNudges, webBudgetProbe } = params
  const citationSystem = citationSystemFor(params)

  if (webBudgetProbe?.isExhausted && webBudgetProbe.exhaustedAttempts > 0) {
    return {
      system: citationSystem,
      toolChoice: 'none',
      messages: [...messages, { role: 'user', content: activeNudges.webBudget }],
    }
  }

  if (shouldShowPreventiveNudge(steps, nudgeThreshold)) {
    return {
      system: citationSystem,
      messages: [...messages, { role: 'user', content: activeNudges.preventive }],
    }
  }

  if (citationSystem) {
    return { system: citationSystem }
  }
}

/**
 * Compute the prepareStep result for a single step of the agentic loop.
 *
 * Owns `activeTools`: the given set on every step except the final one, which
 * disables every tool so the model answers instead of ending on a tool call.
 */
export const buildStepOverrides = <TMessage>({
  activeTools,
  ...params
}: StepOverrideParams<TMessage> & { activeTools: string[] }): StepOverrides<TMessage> => {
  if (isFinalStep(params.steps.length, params.maxSteps)) {
    return {
      system: citationSystemFor(params),
      activeTools: [],
      messages: [...params.messages, { role: 'user', content: params.activeNudges.finalStep }],
    }
  }
  return { activeTools, ...buildNudgeOverrides(params) }
}

/** Default inference config applied when no profile override exists */
export const inferenceDefaults = {
  temperature: 0.2,
  maxSteps: 20,
  maxAttempts: 2,
  nudgeThreshold: 6,
} as const

/** Get the appropriate nudge messages from a model profile, falling back to code defaults */
export const getNudgeMessagesFromProfile = (profile: ModelProfile | null): NudgeMessages => {
  const hasNudgeOverrides = profile && (profile.nudgeFinalStep || profile.nudgePreventive || profile.nudgeRetry)
  if (!hasNudgeOverrides) {
    return nudgeMessages
  }
  return {
    finalStep: profile.nudgeFinalStep ?? nudgeMessages.finalStep,
    preventive: profile.nudgePreventive ?? nudgeMessages.preventive,
    retry: profile.nudgeRetry ?? nudgeMessages.retry,
    webBudget: nudgeMessages.webBudget,
  }
}
