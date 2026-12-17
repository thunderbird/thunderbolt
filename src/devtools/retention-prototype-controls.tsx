/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ReactNode } from 'react'

import {
  incognitoEntries,
  incognitoLooks,
  incognitoSidebars,
  useRetentionPrototypeFlags,
  type IncognitoEntry,
  type IncognitoLook,
  type IncognitoSidebar,
} from '@/components/chat/retention-prototype/in-app/retention-prototype-flags'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'

// Dev-only surface, excluded from i18n like the rest of `src/devtools`.

const entryNames: Record<IncognitoEntry, string> = {
  switch: 'Switch',
  menu: 'Bubble only',
  button: 'Go incognito',
}

const lookNames: Record<IncognitoLook, string> = {
  strip: 'Strip',
  badge: 'Badge',
}

const sidebarNames: Record<IncognitoSidebar, string> = {
  hidden: 'Hidden (focus)',
  visible: 'Visible',
}

type ChoiceProps<T extends string> = {
  label: string
  description: string
  options: readonly T[]
  names: Record<T, string>
  value: T
  disabled: boolean
  onChange: (value: T) => void
}

/** A labelled single-choice segmented control; ignores the deselect Radix allows. */
const Choice = <T extends string>({
  label,
  description,
  options,
  names,
  value,
  disabled,
  onChange,
}: ChoiceProps<T>) => (
  <Row label={label} description={description}>
    <ToggleGroup
      type="single"
      variant="outline"
      value={value}
      onValueChange={(next) => {
        const option = options.find((candidate) => candidate === next)
        if (option) {
          onChange(option)
        }
      }}
      disabled={disabled}
      className="w-full rounded-lg"
    >
      {options.map((option) => (
        <ToggleGroupItem
          key={option}
          value={option}
          className="flex-1 px-2 text-xs first:rounded-l-lg last:rounded-r-lg"
        >
          {names[option]}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  </Row>
)

const Row = ({ label, description, children }: { label: string; description: string; children: ReactNode }) => (
  <div className="flex flex-col gap-2">
    <div className="flex flex-col gap-0.5">
      <span className="text-sm font-medium">{label}</span>
      <p className="text-xs text-muted-foreground">{description}</p>
    </div>
    {children}
  </div>
)

/**
 * The retention prototype's switches, shared by the sidebar's prototype menu
 * and Dev Settings so both always offer the same choices.
 */
export const RetentionPrototypeControls = () => {
  const flags = useRetentionPrototypeFlags()
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-0.5">
          <label className="text-sm font-medium" htmlFor="retention-prototype">
            Retention prototype
          </label>
          <p className="text-xs text-muted-foreground">
            Per-session retention in the chat header. Choices live in memory, so a reload resets every session to Keep;
            discarding an incognito session deletes the chat.
          </p>
        </div>
        <Switch id="retention-prototype" checked={flags.enabled} onCheckedChange={flags.setEnabled} />
      </div>
      <Choice
        label="Incognito look"
        description="A dark strip with its own Save and close, or an even frame with a header badge where the bubble is the only way in and out."
        options={incognitoLooks}
        names={lookNames}
        value={flags.look}
        disabled={!flags.enabled}
        onChange={flags.setLook}
      />
      <Choice
        label="Incognito entry"
        description={
          flags.look === 'badge'
            ? 'The badge look keeps incognito in the header bubble.'
            : 'Switch above the composer, the header bubble alone, or a Go incognito button beside it.'
        }
        options={incognitoEntries}
        names={entryNames}
        value={flags.look === 'badge' ? 'menu' : flags.entry}
        disabled={!flags.enabled || flags.look === 'badge'}
        onChange={flags.setEntry}
      />
      <Choice
        label="Sidebar while incognito"
        description="Step aside for a focus mode (Claude), or stay put (ChatGPT)."
        options={incognitoSidebars}
        names={sidebarNames}
        value={flags.sidebar}
        disabled={!flags.enabled}
        onChange={flags.setSidebar}
      />
    </div>
  )
}
