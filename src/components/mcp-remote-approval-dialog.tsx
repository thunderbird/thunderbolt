/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { useRef, useSyncExternalStore } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { answerApproval, getPendingApproval, subscribe } from '@/mcp-server/remote-approvals'

/**
 * Asks the user to approve a new remote Thunderbolt MCP peer. Global, because a peer can connect from any screen.
 * Deny is the default focus; Escape also denies.
 */
export const McpRemoteApprovalDialog = () => {
  const nodeId = useSyncExternalStore(subscribe, getPendingApproval)
  // The last prompt shown, so a click during the close animation answers that prompt and not a newer one.
  const shownNodeId = useRef(nodeId)
  if (nodeId !== null) {
    shownNodeId.current = nodeId
  }
  const answer = (allowed: boolean) => shownNodeId.current !== null && answerApproval(shownNodeId.current, allowed)

  return (
    <AlertDialog open={nodeId !== null} onOpenChange={(open) => (open ? undefined : answer(false))}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <Trans>Allow this device to read your Thunderbolt data?</Trans>
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="grid gap-3">
              <p>
                <Trans>
                  An AI tool is asking for read-only access to your chats, projects, tasks, skills and memory. Allow it
                  only if this matches <code>thunderbolt iroh id</code> on the computer running the AI tool.
                </Trans>
              </p>
              <p className="break-all rounded-md bg-muted p-2 font-mono text-[length:var(--font-size-sm)] text-foreground">
                {shownNodeId.current}
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>
            <Trans>Deny</Trans>
          </AlertDialogCancel>
          <AlertDialogAction onClick={() => answer(true)}>
            <Trans>Allow</Trans>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
