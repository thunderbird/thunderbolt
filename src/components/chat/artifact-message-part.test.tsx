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
import { ChatGeneratingContext } from './chat-generating-context'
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

  const bodyRows = (container: HTMLElement) => container.querySelector('.grid')?.className ?? ''
  const previews = (container: HTMLElement) =>
    [...container.querySelectorAll('iframe')].filter((frame) => !frame.closest('[data-page-host]'))

  it('shows no preview once the call is complete, and opens the card only when the live page is measured', async () => {
    const html = '<body><h1>Hi</h1></body>'
    const view = renderPart(toolPart({ toolCallId: 'a2c', state: 'input-available', html }))
    expect(previews(view.container)).toHaveLength(0)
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
    // The live page is loading, out of sight in a collapsed card.
    expect(usePageStore.getState().sessions).toHaveLength(1)
    expect(previews(view.container)).toHaveLength(0)
    expect(bodyRows(view.container)).toContain('grid-rows-[0fr]')

    act(() => usePageStore.getState().update(usePageStore.getState().sessions[0].id, { painted: true, height: 480 }))
    expect(bodyRows(view.container)).toContain('grid-rows-[1fr]')
    expect(previews(view.container)).toHaveLength(0)
  })

  it('shows a stand-in of the measured height while the card is held back, then hands over to the live page', async () => {
    const html = '<body><h1>Hi</h1></body>'
    const page = { id: 'held', title: 'Held', source: { kind: 'html' as const, html } }
    const card = (holdLive: boolean) => (
      <ContentViewProvider>
        <InlineArtifactCard html={html} title="Held" page={page} holdLive={holdLive} />
      </ContentViewProvider>
    )
    const view = render(card(true))
    await act(async () => {
      await getClock().tickAsync(1000)
    })
    const session = () => usePageStore.getState().sessions[0]
    // Loaded and measured out of sight; nothing is shown yet.
    expect(session().concealed).toBe(true)
    // The stand-in is already loading inside the collapsed card, so it is ready when the card opens.
    expect(previews(view.container)).toHaveLength(1)
    expect(bodyRows(view.container)).toContain('grid-rows-[0fr]')

    act(() => usePageStore.getState().update(session().id, { painted: true, height: 480 }))
    expect(bodyRows(view.container)).toContain('grid-rows-[1fr]')
    expect(previews(view.container)).toHaveLength(1)
    expect(previews(view.container)[0].getAttribute('sandbox')).toBe('')
    expect(previews(view.container)[0].parentElement?.style.height).toBe('480px')
    expect(session().concealed).toBe(true)

    view.rerender(card(false))
    // The thread is still settling, so the stand-in stays and the live page stays out of sight a moment longer.
    expect(previews(view.container)).toHaveLength(1)
    expect(session().concealed).toBe(true)
    await act(async () => {
      await getClock().tickAsync(600)
    })
    expect(previews(view.container)).toHaveLength(0)
    expect(session().concealed).toBe(false)
    expect(bodyRows(view.container)).toContain('grid-rows-[1fr]')
  })

  it('keeps a finished artifact out of the way while another turn in the chat is generating', async () => {
    // A native view lags the thread as it scrolls to follow a reply, so every artifact waits for the reply to settle.
    Object.assign(window, { isTauri: true, __TAURI_OS_PLUGIN_INTERNALS__: { platform: 'macos' } })
    try {
      const html = '<body><h1>Hi</h1></body>'
      const part = toolPart({ toolCallId: 'held', state: 'output-available', output: { ok: true }, html })
      const view = render(
        <ContentViewProvider>
          <ChatGeneratingContext value>
            <ArtifactMessagePart part={part} />
          </ChatGeneratingContext>
        </ContentViewProvider>,
      )
      await act(async () => {
        await getClock().tickAsync(1000)
      })
      expect(usePageStore.getState().sessions[0].concealed).toBe(true)
      view.rerender(
        <ContentViewProvider>
          <ChatGeneratingContext value={false}>
            <ArtifactMessagePart part={part} />
          </ChatGeneratingContext>
        </ContentViewProvider>,
      )
      await act(async () => {
        await getClock().tickAsync(600)
      })
      expect(usePageStore.getState().sessions[0].concealed).toBe(false)
    } finally {
      Reflect.deleteProperty(window, 'isTauri')
      Reflect.deleteProperty(window, '__TAURI_OS_PLUGIN_INTERNALS__')
    }
  })

  it('shows a load error even though the page was never measured', async () => {
    const { container } = renderPart(toolPart({ toolCallId: 'a2e', state: 'output-available', output: { ok: true } }))
    await act(async () => {
      await getClock().tickAsync(1000)
    })
    act(() => usePageStore.getState().update(usePageStore.getState().sessions[0].id, { error: 'Boom' }))
    expect(bodyRows(container)).toContain('grid-rows-[1fr]')
    expect(container.textContent).toContain('Boom')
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
