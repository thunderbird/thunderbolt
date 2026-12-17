/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { getClock } from '@/testing-library'
import { useChatStore } from '@/chats/chat-store'
import { usePageStore } from '@/pages/page-store'
import { ContentViewProvider } from '@/content-view/context'
import { resetAppSettledForTests } from '@/hooks/use-app-settled'
import type { ToolOrDynamicToolUIPart } from '@/lib/assistant-message'
import { mockIntersectionObserver } from '@/test-utils/mock-intersection-observer'
import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { ArtifactMessagePart } from './artifact-message-part'
import { InlineArtifactCard } from './inline-artifact-card'

type PartOverrides = {
  toolCallId: string
  state: string
  output?: unknown
  html?: string
  title?: string
}

const toolPart = (overrides: PartOverrides): ToolOrDynamicToolUIPart =>
  ({
    type: 'tool-render_html',
    toolCallId: overrides.toolCallId,
    state: overrides.state,
    input: { html: overrides.html ?? '<h1>Hi</h1>', title: overrides.title ?? 'My Artifact' },
    ...(overrides.output !== undefined ? { output: overrides.output } : {}),
  }) as unknown as ToolOrDynamicToolUIPart

const renderPart = (part: ToolOrDynamicToolUIPart) =>
  render(
    <ContentViewProvider>
      <ArtifactMessagePart part={part} />
    </ContentViewProvider>,
  )

describe('ArtifactMessagePart', () => {
  let restoreIntersectionObserver: () => void
  beforeEach(() => {
    usePageStore.setState({ sessions: [], activeId: null })
    restoreIntersectionObserver = mockIntersectionObserver(true)
    resetAppSettledForTests()
  })
  afterEach(() => {
    restoreIntersectionObserver()
    resetAppSettledForTests()
  })

  it('shows a shimmering "Generating" card while streaming, with no blank frame before there is body content', () => {
    const { container } = renderPart(toolPart({ toolCallId: 'a1', state: 'input-streaming', html: '' }))
    expect(container.textContent).toContain('Generating')
    expect(container.querySelector('iframe')).toBeNull()
  })

  it('reveals the live preview once the streaming HTML has body content', () => {
    const { container } = renderPart(
      toolPart({ toolCallId: 'a1b', state: 'input-streaming', html: '<body><h1>Hi</h1></body>' }),
    )
    const iframe = container.querySelector('iframe')
    expect(iframe).not.toBeNull()
    expect(iframe?.getAttribute('sandbox')).toBe('') // scripts off during the preview
  })

  it('shows no preview while the user is still being asked to allow rendering it', () => {
    useChatStore.setState({
      currentSessionId: 's1',
      sessions: new Map([['s1', { pendingPermission: { request: { toolCall: { toolCallId: 'a1c' } } } }]]) as never,
    })
    const { container } = renderPart(
      toolPart({ toolCallId: 'a1c', state: 'input-available', html: '<body><h1>Hi</h1></body>' }),
    )
    expect(container.textContent).toContain('Generating')
    expect(container.querySelector('iframe')).toBeNull()
    useChatStore.setState({ currentSessionId: null, sessions: new Map() })
  })

  it('renders a verified inline artifact, running scripts once visible + settled', async () => {
    const { container } = renderPart(toolPart({ toolCallId: 'a2', state: 'output-available', output: { ok: true } }))
    expect(container.querySelector('[data-page-host] iframe')).toBeNull()
    await act(async () => {
      await getClock().tickAsync(1000)
    })
    expect(container.querySelector('[data-page-host] iframe')?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(container.textContent).toContain('My Artifact')
  })

  it('keeps the very same preview element when the call finishes, so the page is not reloaded', async () => {
    const html = '<body><h1>Hi</h1></body>'
    const view = renderPart(toolPart({ toolCallId: 'a2c', state: 'input-available', html }))
    const before = view.container.querySelector('iframe')
    expect(before).not.toBeNull()
    view.rerender(
      <ContentViewProvider>
        <ArtifactMessagePart
          part={toolPart({ toolCallId: 'a2c', state: 'output-available', output: { ok: true }, html })}
        />
      </ContentViewProvider>,
    )
    await act(async () => {
      await getClock().tickAsync(1000)
    })
    const previews = [...view.container.querySelectorAll('iframe')].filter(
      (frame) => !frame.closest('[data-page-host]'),
    )
    expect(previews).toEqual([before as HTMLIFrameElement])
  })

  it('keeps a static preview of the page until the live renderer has loaded its document', async () => {
    const { container } = renderPart(toolPart({ toolCallId: 'a2b', state: 'output-available', output: { ok: true } }))
    await act(async () => {
      await getClock().tickAsync(1000)
    })
    const preview = () =>
      [...container.querySelectorAll('iframe')].filter((frame) => !frame.closest('[data-page-host]'))
    expect(preview()).toHaveLength(1)
    expect(preview()[0].getAttribute('sandbox')).toBe('')
    act(() => usePageStore.getState().update(usePageStore.getState().sessions[0].id, { painted: true }))
    expect(preview()).toHaveLength(0)
  })

  it('keeps the static preview and starts no live renderer while the card is held back', async () => {
    const page = { id: 'held', title: 'Held', source: { kind: 'html' as const, html: '<body><h1>Hi</h1></body>' } }
    const { container } = render(
      <ContentViewProvider>
        <InlineArtifactCard html="<body><h1>Hi</h1></body>" title="Held" page={page} holdLive />
      </ContentViewProvider>,
    )
    await act(async () => {
      await getClock().tickAsync(1000)
    })
    expect(usePageStore.getState().sessions).toHaveLength(0)
    expect(container.querySelector('iframe')?.getAttribute('sandbox')).toBe('')
  })

  it('moves the display slot without replacing the running iframe between inline and sidebar', async () => {
    const { container, getByTitle, getByText } = renderPart(
      toolPart({ toolCallId: 'a3', state: 'output-available', output: { ok: true } }),
    )
    await act(async () => {
      await getClock().tickAsync(1000)
    })
    const frame = container.querySelector('[data-page-host] iframe')
    expect(frame).not.toBeNull()
    const sessionId = usePageStore.getState().sessions[0].id
    act(() => {
      fireEvent.click(getByTitle('Open in side panel'))
    })
    expect(container.querySelectorAll('[data-page-host] iframe')).toHaveLength(1)
    expect(container.querySelector('[data-page-host] iframe')).toBe(frame)
    expect(container.textContent).toContain('shown in side panel')
    expect(usePageStore.getState().sessions[0].presentation).toBe('sidebar')
    act(() => {
      fireEvent.click(getByText('Show inline'))
    })
    expect(container.querySelector('[data-page-host] iframe')).toBe(frame)
    expect(usePageStore.getState().sessions[0].id).toBe(sessionId)
    expect(usePageStore.getState().sessions[0].presentation).toBe('inline')
  })

  it('collapses to just the header when the header is clicked (open by default)', () => {
    const { container } = renderPart(toolPart({ toolCallId: 'a5', state: 'output-available', output: { ok: true } }))
    const header = container.querySelector('[aria-expanded]')
    expect(header?.getAttribute('aria-expanded')).toBe('true')
    act(() => {
      fireEvent.click(header as Element)
    })
    expect(header?.getAttribute('aria-expanded')).toBe('false')
  })

  it('leaves the header inert while generating (no collapse affordance)', () => {
    const { container } = renderPart(
      toolPart({ toolCallId: 'a6', state: 'input-streaming', html: '<body><h1>Hi</h1></body>' }),
    )
    expect(container.querySelector('[aria-expanded]')).toBeNull()
    expect(container.querySelector('[role="button"]')).toBeNull()
  })

  it('exposes copy + download actions once verified, but not while generating', () => {
    const streaming = renderPart(
      toolPart({ toolCallId: 'a7', state: 'input-streaming', html: '<body><h1>Hi</h1></body>' }),
    )
    expect(streaming.queryByTitle('Copy HTML')).toBeNull()
    expect(streaming.queryByTitle('Download HTML')).toBeNull()

    const done = renderPart(toolPart({ toolCallId: 'a7b', state: 'output-available', output: { ok: true } }))
    expect(done.getByTitle('Copy HTML')).not.toBeNull()
    expect(done.getByTitle('Download HTML')).not.toBeNull()
  })

  it('renders nothing for a failed verification (it stays an ordinary tool call elsewhere)', () => {
    const { container } = renderPart(
      toolPart({ toolCallId: 'a4', state: 'output-available', output: { ok: false, errors: ['boom'] } }),
    )
    expect(container.textContent).toBe('')
  })
})
