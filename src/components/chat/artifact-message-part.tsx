/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useChatGenerating } from './chat-generating-context'
import { artifactPageId } from '@/pages/artifact-page-id'
import { renderHtmlInput, renderHtmlOutput, type RenderHtmlPart } from '@/artifacts/render-html-tool'
import { Button } from '@/components/ui/button'
import { useChatStore } from '@/chats/chat-store'
import { useContentView } from '@/content-view/context'
import { useThrottle } from '@/hooks/use-throttle'
import type { ToolOrDynamicToolUIPart } from '@/lib/assistant-message'
import { Trans, useLingui } from '@lingui/react/macro'
import { PanelRight } from 'lucide-react'
import { InlineArtifactCard } from './inline-artifact-card'
import { useMemo } from 'react'
import { isTauri } from '@/lib/platform'
import { usePageStore } from '@/pages/page-store'
import type { PageDefinition } from '@shared/page-protocol'

/** How often the live streaming preview refreshes, so rapid token updates don't thrash the iframe. */
const artifactPreviewThrottleMs = 120

type ArtifactMessagePartProps = {
  part: ToolOrDynamicToolUIPart
  /** Whether the reply holding this artifact is still streaming in. */
  replyStreaming?: boolean
}

/**
 * Renders a `render_html` tool call as a first-class artifact in the transcript.
 * From the moment the call starts it shows an inline card that streams into place
 * (scripts off) and then becomes the interactive artifact once verified. It lives
 * in exactly one place at a time: inline, OR the side panel — while it's open in
 * the panel the transcript shows a slim placeholder instead. A finished-but-failed
 * call renders nothing here (it stays an ordinary tool call in the group).
 */
export const ArtifactMessagePart = ({ part, replyStreaming = false }: ArtifactMessagePartProps) => {
  const chatGenerating = useChatGenerating()
  const { t } = useLingui()
  const artifactId = part.toolCallId
  const input = renderHtmlInput(part as RenderHtmlPart)
  const title = input.title?.trim() || t`Artifact`

  const streaming = part.state === 'input-streaming' || part.state === 'input-available'
  const verified = part.state === 'output-available' && renderHtmlOutput(part as RenderHtmlPart)?.ok === true

  // Throttle the streaming HTML into the preview iframe; render the exact HTML once verified.
  const throttledHtml = useThrottle(input.html ?? '', artifactPreviewThrottleMs)
  const html = streaming ? throttledHtml : (input.html ?? '')

  const { showArtifact } = useContentView()
  const chatThreadId = useChatStore((state) => state.currentSessionId)
  // The page is held back while the user is still being asked to allow rendering it.
  const awaitingApproval = useChatStore(
    (state) =>
      state.sessions.get(state.currentSessionId ?? '')?.pendingPermission?.request.toolCall?.toolCallId === artifactId,
  )
  const page = useMemo<PageDefinition>(
    () => ({
      id: artifactPageId(artifactId),
      title,
      source: { kind: 'html', html, artifact: { toolCallId: artifactId, chatThreadId } },
    }),
    [artifactId, title, html, chatThreadId],
  )
  const session = usePageStore((state) => state.sessions.find((session) => session.page.id === page.id))
  const shownInPanel = session && session.presentation !== 'inline'

  // Live inline card from the moment the call starts (even before any HTML arrives).
  if (streaming) {
    // The preview is only for watching the page being written; once the call is complete the card waits, header
    // only, while the approved page loads out of sight to be measured.
    return (
      <InlineArtifactCard
        html={html}
        title={title}
        streaming
        composing={part.state === 'input-streaming' && !awaitingApproval}
      />
    )
  }
  // Finished but not verified — it stays an ordinary tool call in the group.
  if (!verified) {
    return null
  }
  // Verified: exactly one of inline or the side panel — never both.
  if (shownInPanel) {
    return (
      <ArtifactPanelBar
        title={title}
        onShowInline={() => session && usePageStore.getState().present(session.id, 'inline')}
      />
    )
  }
  return (
    <InlineArtifactCard
      html={html}
      title={title}
      page={page}
      // A native view is moved by asynchronous calls, so it lags a thread that scrolls as text streams in below it.
      // The preview moves with the page; the live view takes over once the reply has finished.
      holdLive={(replyStreaming || chatGenerating) && isTauri()}
      /* The session rendering this transcript is the one that produced the
         artifact, so it owns any passage picked out of it. Read at click time
         rather than subscribed to: this is an event handler, and re-rendering
         every artifact card on a session change would buy nothing. */
      onOpenInPanel={() =>
        showArtifact({ html, title, artifactId, chatThreadId: useChatStore.getState().currentSessionId })
      }
    />
  )
}

type ArtifactPanelBarProps = {
  title: string
  onShowInline: () => void
}

/** Slim placeholder shown in the transcript while the artifact is open in the side panel. */
const ArtifactPanelBar = ({ title, onShowInline }: ArtifactPanelBarProps) => (
  <div className="my-2 flex items-center gap-2 rounded-xl border border-dashed border-border bg-card/50 px-3 py-2">
    <PanelRight className="size-4 shrink-0 text-muted-foreground" />
    <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
      <Trans>{title} — shown in side panel</Trans>
    </span>
    <Button variant="ghost" size="sm" className="h-7 shrink-0" onClick={onShowInline}>
      <Trans>Show inline</Trans>
    </Button>
  </div>
)
