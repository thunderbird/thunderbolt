/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Power, PowerOff, Trash2 } from 'lucide-react'
import { DetailPanel } from '@/components/detail-panel'
import { DetailActionsMenu } from '@/components/settings/detail-actions-menu'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { FormFooter } from '@/components/ui/form-footer'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { orgAgentCategories, type AdminOrgAgent } from '@shared/org-agents'
import { InlineError } from '../../components/inline-error'
import { FormField, describedBy } from '../../components/form-field'
import { PanelSections } from '../../components/panel-sections'
import { RemoveMembershipDialog } from '../../components/remove-membership-dialog'
import type { ResourcePageState } from '../../components/use-resource-page-state'
import { AgentAccessPanel } from './agent-access-panel'
import { AgentCapabilities } from './agent-capabilities'
import { AgentPriceFields } from './agent-price-fields'
import { useAgentEditorState } from './use-agent-editor-state'
import { accessItems, useGrantableGroups } from './use-grantable-groups'

/** Register an org agent, or edit one: its config and groups on Details, its probe on Capabilities. */
export const AgentEditor = ({
  agent,
  page,
  onClose,
}: {
  agent?: AdminOrgAgent
  page: ResourcePageState
  onClose: () => void
}) => {
  const { t, i18n } = useLingui()
  const grantable = useGrantableGroups()
  const access = accessItems(grantable.items, agent?.grants ?? [], t`Unknown group`)
  const editor = useAgentEditorState({ agent, page, targets: access.targets, groups: access.items })
  const { draft } = editor
  const urlError = draft.url.trim() && 'error' in editor.validation ? i18n._(editor.validation.error) : null
  const categoryLabels = { sealed: t`Sealed`, extensible: t`Extensible` }

  return (
    <DetailPanel
      title={agent?.name ?? t`Register Agent`}
      onClose={onClose}
      actions={
        agent && (
          <DetailActionsMenu>
            <DropdownMenuItem
              disabled={editor.setEnabled.isPending}
              onClick={() => editor.setEnabled.mutate({ agentId: agent.id, enabled: !agent.enabled })}
            >
              {agent.enabled ? <PowerOff /> : <Power />}
              {agent.enabled ? <Trans>Turn off agent</Trans> : <Trans>Turn on agent</Trans>}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => page.patch({ removeId: agent.id })}>
              <Trash2 />
              <Trans>Remove agent</Trans>
            </DropdownMenuItem>
          </DetailActionsMenu>
        )
      }
    >
      <InlineError error={editor.setEnabled.error} />
      {agent && (
        <PanelSections
          label={t`Agent sections`}
          sections={[
            { id: 'details', label: t`Details` },
            { id: 'capabilities', label: t`Capabilities` },
          ]}
          value={editor.section}
          onChange={editor.setSection}
        />
      )}
      {editor.section === 'details' && (
        <form
          className="flex flex-1 flex-col gap-5"
          onSubmit={(event) => {
            event.preventDefault()
            if (editor.canSave) {
              editor.save.mutate()
            }
          }}
        >
          <FormField id="admin-agent-name" label={<Trans>Name</Trans>}>
            <Input
              id="admin-agent-name"
              value={draft.name}
              maxLength={100}
              placeholder={agent ? undefined : t`Name from the agent's endpoint`}
              disabled={editor.save.isPending}
              onChange={(event) => editor.patch({ name: event.target.value })}
              className="md:h-9"
            />
          </FormField>
          <FormField id="admin-agent-endpoint" label={<Trans>ACP URL</Trans>} error={urlError}>
            <Input
              id="admin-agent-endpoint"
              required
              value={draft.url}
              maxLength={2048}
              placeholder="wss://agent.example.com/acp"
              disabled={editor.save.isPending}
              onChange={(event) => editor.patch({ url: event.target.value })}
              aria-invalid={!!urlError}
              aria-describedby={describedBy('admin-agent-endpoint', { error: urlError })}
              className="md:h-9"
            />
          </FormField>
          <FormField
            id="admin-agent-category"
            label={<Trans>Category</Trans>}
            tooltip={
              <Trans>
                Sealed agents run only what they came with. Extensible agents can also use members' enabled library
                skills.
              </Trans>
            }
          >
            <Select
              value={draft.category}
              disabled={editor.save.isPending}
              onValueChange={(category) => {
                const picked = orgAgentCategories.find((value) => value === category)
                if (picked) {
                  editor.patch({ category: picked })
                }
              }}
            >
              <SelectTrigger id="admin-agent-category" className="md:h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {orgAgentCategories.map((category) => (
                  <SelectItem key={category} value={category}>
                    {categoryLabels[category]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>
          <FormField id="admin-agent-description" label={<Trans>About</Trans>}>
            <Textarea
              id="admin-agent-description"
              value={draft.description}
              maxLength={2000}
              disabled={editor.save.isPending}
              onChange={(event) => editor.patch({ description: event.target.value })}
            />
          </FormField>
          <AgentPriceFields
            idPrefix="admin-agent-price"
            legend={t`Prices`}
            fields={draft.prices}
            onChange={(prices) => editor.patch({ prices })}
            isInvalid={editor.priceIsInvalid}
            disabled={editor.save.isPending}
          />
          <AgentAccessPanel
            items={access.items}
            selectedKeys={draft.groupKeys}
            error={grantable.error}
            disabled={editor.save.isPending}
            onChange={(groupKeys) => editor.patch({ groupKeys })}
            onRemove={editor.removeGroup}
          />
          {(editor.isDirty || editor.isNew) && (
            <FormFooter>
              <InlineError error={editor.save.error} className="min-w-0 flex-1" />
              <Button type="button" variant="ghost" onClick={editor.isNew ? onClose : editor.discard}>
                {editor.isNew ? <Trans>Cancel</Trans> : <Trans>Discard</Trans>}
              </Button>
              <Button
                type="submit"
                disabled={!editor.canSave}
                isLoading={editor.save.isPending}
                loadingLabel={t`Checking the agent…`}
              >
                {editor.isNew ? <Trans>Register agent</Trans> : <Trans>Save changes</Trans>}
              </Button>
            </FormFooter>
          )}
          <RemoveMembershipDialog
            removal={editor.pendingRemoval}
            description={t`Its members lose access to this agent when you save.`}
            onCancel={editor.cancelRemoval}
            onConfirm={editor.confirmRemoval}
          />
        </form>
      )}
      {agent && editor.section === 'capabilities' && (
        <AgentCapabilities agent={agent} category={draft.category} probe={editor.probe} />
      )}
    </DetailPanel>
  )
}
