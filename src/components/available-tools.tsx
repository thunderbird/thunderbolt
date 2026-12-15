/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Plural, Trans } from '@lingui/react/macro'
import { Check } from 'lucide-react'
import type { FC } from 'react'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion'
import { cn } from '@/lib/utils'

/**
 * Helper type describing a single tool to be surfaced in the AvailableTools
 * component.
 */
export type ToolItem = {
  /**
   * Tool name (unique identifier and primary label).
   */
  name: string
  /**
   * Optional descriptive text that will be rendered under the name.
   */
  description?: string
  /**
   * Indicates if the tool is active/selected for the current context. Defaults
   * to `true`.
   */
  enabled?: boolean
}

export type AvailableToolsProps = {
  /**
   * Collection of tools to display.
   */
  tools: ToolItem[]
  /**
   * Optional class names forwarded to the wrapper element.
   */
  className?: string
}

/**
 * Reusable UI fragment that lists available tools and offers consistent visual
 * presentation across different settings pages.
 */
export const AvailableTools: FC<AvailableToolsProps> = ({ tools, className }) => {
  return (
    <div className={cn(className)}>
      <Accordion type="single" collapsible className="w-full">
        <AccordionItem value="tools" className="border-none">
          <AccordionTrigger className="cursor-pointer py-3 hover:no-underline">
            <div className="flex items-center gap-2">
              <div className="text-sm font-medium text-foreground">
                <Trans>Available Tools</Trans>
              </div>
              <div className="text-xs text-muted-foreground bg-muted px-2 py-1 rounded-full">
                <Plural value={tools.length} one="# tool" other="# tools" />
              </div>
            </div>
          </AccordionTrigger>
          <AccordionContent>
            {/* A read-only status list: the icons say whether agents can use each tool, so they must not look
                like checkboxes, and the state is spelled out for screen readers. */}
            <ul className="grid gap-3 pt-1">
              {tools.map((tool) => (
                <li key={tool.name} className="flex items-start gap-3">
                  {(tool.enabled ?? true) ? (
                    <Check aria-hidden="true" className="h-4 w-4 text-primary flex-shrink-0 mt-1" />
                  ) : (
                    <span aria-hidden="true" className="mt-1 flex size-4 shrink-0 items-center justify-center">
                      <span className="size-1.5 rounded-full bg-muted-foreground" />
                    </span>
                  )}
                  <div className="flex-1">
                    <span className="text-sm font-normal leading-none">{tool.name}</span>
                    <span className="sr-only">
                      {(tool.enabled ?? true) ? <Trans>Available</Trans> : <Trans>Not available</Trans>}
                    </span>
                    {tool.description && <p className="text-xs text-muted-foreground mt-0.5">{tool.description}</p>}
                  </div>
                </li>
              ))}
            </ul>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  )
}
