/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Edit a project's emoji, name, description, shared instructions, and the
 * agent, model and effort new chats in it start with.
 * The host owns the panel header and close affordance (close behaves as Cancel).
 */

import { Trans, useLingui } from '@lingui/react/macro'
import { useReducer } from 'react'
import { useQuery } from '@powersync/tanstack-react-query'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useAsyncAttempt } from '@/hooks/use-async-attempt'

import { EffortControls, useEffortChoices } from '@/components/chat/effort-selector'
import { AgentSelector } from '@/components/ui/agent-selector'
import { Button } from '@/components/ui/button'
import { FormFooter } from '@/components/ui/form-footer'
import { Input } from '@/components/ui/input'
import { ModelSelector } from '@/components/ui/model-selector'
import { ResponsiveModalCancel } from '@/components/ui/responsive-modal'
import { Textarea } from '@/components/ui/textarea'
import { useDatabase } from '@/contexts'
import { useAllAgents } from '@/dal'
import { getAvailableModels } from '@/dal/models'
import { maxProjectInstructionsLength, maxProjectNameLength } from '@/dal/projects'
import { isBuiltInAgent } from '@/defaults/agents'
import { isModelReady } from '@/settings/models/model-policy'
import { EmojiPicker } from './emoji-picker'

export type ProjectFormValues = {
  icon: string | null
  name: string
  description: string
  instructions: string
  agentId: string | null
  modelId: string | null
  reasoningEffort: string | null
}

type ProjectFormState = ProjectFormValues & { isPending: boolean; submitError: string | null }

type ProjectFormAction =
  | { type: 'FIELD_CHANGED'; field: 'name' | 'description' | 'instructions'; value: string }
  | { type: 'ICON_CHANGED'; icon: string | null }
  | { type: 'AGENT_CHANGED'; agentId: string | null; builtIn: boolean }
  | { type: 'MODEL_CHANGED'; modelId: string }
  | { type: 'EFFORT_CHANGED'; effort: string }
  | { type: 'SUBMIT_STARTED' }
  | { type: 'SUBMIT_FAILED'; message: string }

const projectFormReducer = (state: ProjectFormState, action: ProjectFormAction): ProjectFormState => {
  switch (action.type) {
    case 'FIELD_CHANGED':
      // Clearing the error on edit means a failed submit doesn't keep shouting
      // while the user fixes the thing it complained about.
      return { ...state, [action.field]: action.value, submitError: null }
    case 'ICON_CHANGED':
      return { ...state, icon: action.icon, submitError: null }
    case 'AGENT_CHANGED':
      // Model and effort only apply to the built-in agent; keeping them for another would store a default that is ignored.
      return {
        ...state,
        agentId: action.agentId,
        ...(action.builtIn ? {} : { modelId: null, reasoningEffort: null }),
        submitError: null,
      }
    case 'MODEL_CHANGED':
      if (action.modelId === state.modelId) {
        return state
      }
      return { ...state, modelId: action.modelId, reasoningEffort: null, submitError: null }
    case 'EFFORT_CHANGED':
      return { ...state, reasoningEffort: action.effort, submitError: null }
    case 'SUBMIT_STARTED':
      return { ...state, isPending: true, submitError: null }
    case 'SUBMIT_FAILED':
      return { ...state, isPending: false, submitError: action.message }
  }
}

type ProjectFormProps = {
  initialValues: ProjectFormValues
  onCancel: () => void
  /** May reject; the form catches and shows the message rather than letting the
   *  rejection escape a handler React does not await. */
  onSubmit: (values: ProjectFormValues) => Promise<void>
  onSuccess?: () => void
}

export const ProjectForm = ({ initialValues, onCancel, onSubmit, onSuccess }: ProjectFormProps) => {
  const { t } = useLingui()
  const db = useDatabase()
  const [
    { icon, name, description, instructions, agentId, modelId, reasoningEffort, isPending, submitError },
    dispatch,
  ] = useReducer(projectFormReducer, { ...initialValues, isPending: false, submitError: null })

  // Same list the chat header offers. An agent or model that no longer exists shows as unset.
  const agents = useAllAgents().filter((agent) => agent.enabled === 1)
  const { data: availableModels = [] } = useQuery({
    queryKey: ['models', 'available'],
    query: toCompilableQuery(getAvailableModels(db)),
  })
  const models = availableModels.filter((model) => isModelReady(model))
  const selectedAgent = agents.find((agent) => agent.id === agentId) ?? null
  const selectedModel = models.find((model) => model.id === modelId) ?? null
  const builtIn = !!selectedAgent && isBuiltInAgent(selectedAgent)
  const { choices: effortChoices } = useEffortChoices(selectedModel, builtIn)

  const submission = useAsyncAttempt()
  const canSave = name.trim().length > 0 && !isPending

  const handleSubmit = async () => {
    if (!canSave) {
      return
    }
    const attempt = submission.begin()
    if (!attempt) {
      return
    }
    dispatch({ type: 'SUBMIT_STARTED' })
    try {
      await onSubmit({ icon, name, description, instructions, agentId, modelId, reasoningEffort })
      if (attempt.isCurrent()) {
        onSuccess?.()
      }
    } catch (error) {
      const fallback = t`Could not save the project.`
      if (attempt.isCurrent()) {
        dispatch({ type: 'SUBMIT_FAILED', message: error instanceof Error ? error.message : fallback })
      }
    } finally {
      attempt.finish()
    }
  }

  const fieldId = (field: string) => `edit-project-${field}`

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="flex flex-col gap-2">
        <label className="text-[length:var(--font-size-sm)] font-medium" htmlFor={fieldId('name')}>
          <Trans>Name</Trans>
        </label>
        <EmojiPicker
          value={icon}
          label={name || t`this project`}
          onChange={(next) => dispatch({ type: 'ICON_CHANGED', icon: next })}
        >
          <Input
            id={fieldId('name')}
            maxLength={maxProjectNameLength}
            placeholder={t`Q3 planning`}
            value={name}
            onChange={(event) => dispatch({ type: 'FIELD_CHANGED', field: 'name', value: event.target.value })}
            className="flex-1"
          />
        </EmojiPicker>
      </div>

      <div className="flex flex-col gap-2">
        <label className="text-[length:var(--font-size-sm)] font-medium" htmlFor={fieldId('description')}>
          <Trans>Description (optional)</Trans>
        </label>
        <Input
          id={fieldId('description')}
          placeholder={t`What is this project for?`}
          value={description}
          onChange={(event) => dispatch({ type: 'FIELD_CHANGED', field: 'description', value: event.target.value })}
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <label className="text-[length:var(--font-size-sm)] font-medium" htmlFor={fieldId('instructions')}>
          <Trans>Instructions</Trans>
        </label>
        <Textarea
          id={fieldId('instructions')}
          maxLength={maxProjectInstructionsLength}
          placeholder={t`Shared instructions for project chats`}
          value={instructions}
          onChange={(event) => dispatch({ type: 'FIELD_CHANGED', field: 'instructions', value: event.target.value })}
          className="min-h-48 resize-none md:min-h-48"
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-[length:var(--font-size-sm)] font-medium">
          <Trans>Defaults for new chats</Trans>
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <AgentSelector
            selectedAgent={selectedAgent}
            agents={agents}
            onSelect={(agent) => dispatch({ type: 'AGENT_CHANGED', agentId: agent.id, builtIn: isBuiltInAgent(agent) })}
            noDefault={{
              label: t`No default`,
              onSelect: () => dispatch({ type: 'AGENT_CHANGED', agentId: null, builtIn: false }),
            }}
            align="start"
          />
          {builtIn && (
            <ModelSelector
              models={models}
              selectedModel={selectedModel}
              chatThread={null}
              onModelChange={(id) => dispatch({ type: 'MODEL_CHANGED', modelId: id })}
              align="start"
            />
          )}
        </div>
        {effortChoices.length > 0 && (
          <EffortControls
            choices={effortChoices}
            value={reasoningEffort ?? undefined}
            choose={(effort) => dispatch({ type: 'EFFORT_CHANGED', effort })}
            busy={false}
            error={null}
          />
        )}
      </div>

      <FormFooter>
        {submitError && (
          <p role="alert" className="min-w-0 flex-1 truncate text-sm text-destructive">
            {submitError}
          </p>
        )}
        <ResponsiveModalCancel onClick={onCancel} className="dark:hover:bg-accent" />
        <Button isLoading={isPending} loadingLabel={t`Saving…`} disabled={!canSave} onClick={handleSubmit}>
          <Trans>Save changes</Trans>
        </Button>
      </FormFooter>
    </section>
  )
}
