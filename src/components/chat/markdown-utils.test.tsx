/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { createMemoryRouter, RouterProvider } from 'react-router'

import { ContentViewProvider, useContentView } from '@/content-view/context'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { createTestProvider } from '@/test-utils/test-provider'
import type { CitationMap, CitationSource } from '@/types/citation'
import { CitationPopoverProvider } from './citation-popover'
import {
  CitationContext,
  citationMarkdownComponents,
  ExternalLinkDialogProvider,
  markdownComponents,
  markdownUrlTransform,
  useOpenExternalLink,
} from './markdown-utils'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

const makeSources = (name: string): CitationSource[] => [
  { id: `src-${name}`, title: `${name} Article`, url: `https://${name}.com`, siteName: name, isPrimary: true },
]

describe('markdownComponents', () => {
  describe('basic <br> tag handling', () => {
    test('renders text without <br> tags unchanged', () => {
      const content = 'Simple text without breaks'
      const { container } = render(<ReactMarkdown components={markdownComponents}>{content}</ReactMarkdown>)

      expect(container.textContent).toBe('Simple text without breaks')
      expect(container.querySelectorAll('br')).toHaveLength(0)
    })

    test('converts single <br> tag to line break', () => {
      const content = 'Line 1<br />Line 2'
      const { container } = render(<ReactMarkdown components={markdownComponents}>{content}</ReactMarkdown>)

      expect(container.textContent).toBe('Line 1Line 2')
      expect(container.querySelectorAll('br')).toHaveLength(1)
    })

    test('converts multiple <br> tags to line breaks', () => {
      const content = 'Line 1<br />Line 2<br />Line 3'
      const { container } = render(<ReactMarkdown components={markdownComponents}>{content}</ReactMarkdown>)

      expect(container.textContent).toBe('Line 1Line 2Line 3')
      expect(container.querySelectorAll('br')).toHaveLength(2)
    })

    test('handles various <br> tag formats', () => {
      const content = 'Line 1<br />Line 2<br/>Line 3<br>Line 4'
      const { container } = render(<ReactMarkdown components={markdownComponents}>{content}</ReactMarkdown>)

      expect(container.querySelectorAll('br')).toHaveLength(3)
    })

    test('handles case insensitive <br> tags', () => {
      const content = 'Line 1<BR>Line 2'
      const { container } = render(<ReactMarkdown components={markdownComponents}>{content}</ReactMarkdown>)

      expect(container.textContent).toBe('Line 1Line 2')
      expect(container.querySelectorAll('br')).toHaveLength(1)
    })
  })

  describe('table cells - primary bug fix', () => {
    test('converts <br> tags in table cells with bullet lists', () => {
      const markdown = `
| Column |
|--------|
| • Item 1<br>• Item 2<br>• Item 3 |
`
      const { container } = render(
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {markdown}
        </ReactMarkdown>,
      )

      const td = container.querySelector('td')
      expect(td?.querySelectorAll('br')).toHaveLength(2)
      expect(td?.textContent).toBe('• Item 1• Item 2• Item 3')
    })

    test('handles multiple table cells with <br> tags', () => {
      const markdown = `
| Col 1 | Col 2 |
|-------|-------|
| A<br>B | C<br>D |
`
      const { container } = render(
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {markdown}
        </ReactMarkdown>,
      )

      const cells = container.querySelectorAll('td')
      expect(cells).toHaveLength(2)
      expect(cells[0]?.querySelectorAll('br')).toHaveLength(1)
      expect(cells[1]?.querySelectorAll('br')).toHaveLength(1)
    })

    test('converts <br> tags in table headers', () => {
      const markdown = `
| Header<br>Line 2 |
|------------------|
| Cell |
`
      const { container } = render(
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {markdown}
        </ReactMarkdown>,
      )

      const th = container.querySelector('th')
      expect(th?.querySelectorAll('br')).toHaveLength(1)
      expect(th?.textContent).toBe('HeaderLine 2')
    })
  })

  describe('list items', () => {
    test('converts <br> tags in list items', () => {
      const markdown = `
- Item 1<br>continued
- Item 2<br>continued
`
      const { container } = render(<ReactMarkdown components={markdownComponents}>{markdown}</ReactMarkdown>)

      const listItems = container.querySelectorAll('li')
      expect(listItems).toHaveLength(2)
      expect(listItems[0]?.querySelectorAll('br')).toHaveLength(1)
      expect(listItems[1]?.querySelectorAll('br')).toHaveLength(1)
    })
  })

  describe('edge cases', () => {
    test('handles consecutive <br> tags', () => {
      const content = 'Text<br><br>More text'
      const { container } = render(<ReactMarkdown components={markdownComponents}>{content}</ReactMarkdown>)

      expect(container.querySelectorAll('br')).toHaveLength(2)
    })

    test('preserves other HTML-like text', () => {
      const content = 'Text with <div> tags'
      const { container } = render(<ReactMarkdown components={markdownComponents}>{content}</ReactMarkdown>)

      expect(container.textContent).toContain('Text with')
      expect(container.querySelectorAll('br')).toHaveLength(0)
    })

    test('handles array children with multiple <br> tags without creating nested arrays', () => {
      // This test verifies flatMap correctly flattens results when processing array children
      const markdown = 'Text with <br> breaks'
      const { container } = render(<ReactMarkdown components={markdownComponents}>{markdown}</ReactMarkdown>)

      // Should render flat structure, not nested arrays
      const paragraph = container.querySelector('p')
      expect(paragraph?.childNodes.length).toBeGreaterThan(1)
      expect(container.querySelectorAll('br')).toHaveLength(1)
    })
  })

  describe('real-world scenario from bug report', () => {
    test('handles table with bullet-pointed lists in cells', () => {
      const markdown = `
| Category | Species |
|----------|---------|
| Annuals | • Pansy<br>• Snapdragon<br>• Calendula |
| Perennials | • Hosta<br>• Daylily |
`
      const { container } = render(
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {markdown}
        </ReactMarkdown>,
      )

      const cells = container.querySelectorAll('td')
      const annualsCell = cells[1]
      const perennialsCell = cells[3]

      expect(annualsCell?.querySelectorAll('br')).toHaveLength(2)
      expect(annualsCell?.textContent).toContain('Pansy')
      expect(annualsCell?.textContent).toContain('Snapdragon')
      expect(annualsCell?.textContent).toContain('Calendula')

      expect(perennialsCell?.querySelectorAll('br')).toHaveLength(1)
      expect(perennialsCell?.textContent).toContain('Hosta')
      expect(perennialsCell?.textContent).toContain('Daylily')
    })

    test('handles mixed markdown formatting with <br> tags', () => {
      const markdown = '**Bold text**<br>*Italic text*<br>Regular text'

      const { container } = render(<ReactMarkdown components={markdownComponents}>{markdown}</ReactMarkdown>)

      expect(container.querySelector('strong')).toBeTruthy()
      expect(container.querySelector('em')).toBeTruthy()
      expect(container.querySelectorAll('br')).toHaveLength(2)
    })
  })
})

describe('ExternalLinkDialogProvider (single dialog for multiple links)', () => {
  // The store is a module singleton and suites run --randomize in one process, so
  // pin the behavior these tests assume rather than relying on the default surviving.
  beforeEach(() => {
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'ask')
  })

  afterEach(() => {
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'ask')
  })

  test('renders only one dialog instance; clicking a link shows that URL in the shared dialog', () => {
    const markdown = '[first](https://a.com) [second](https://b.com) [third](https://c.com)'
    const { container, getByRole, getByText } = render(
      <ContentViewProvider>
        <ExternalLinkDialogProvider>
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
            {markdown}
          </ReactMarkdown>
        </ExternalLinkDialogProvider>
      </ContentViewProvider>,
    )

    const links = container.querySelectorAll('a[href]')
    expect(links).toHaveLength(3)

    fireEvent.click(links[0]!)

    const dialog = getByRole('alertdialog')
    expect(dialog).toBeInTheDocument()
    expect(getByText('https://a.com')).toBeInTheDocument()

    const dialogs = document.body.querySelectorAll('[role="alertdialog"]')
    expect(dialogs).toHaveLength(1)
  })

  test('works without ContentViewProvider: no Open in Thunderbolt, Open link does not crash', () => {
    const markdown = '[link](https://example.com)'
    const { container } = render(
      <ExternalLinkDialogProvider>
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {markdown}
        </ReactMarkdown>
      </ExternalLinkDialogProvider>,
    )

    const link = container.querySelector('a[href]')
    if (!link) {
      throw new Error('expected link')
    }
    fireEvent.click(link)

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(screen.getByText('https://example.com')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open in Thunderbolt' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open Link' })).toBeInTheDocument()

    const originalOpen = window.open
    const mockWindowOpen = mock(() => ({}) as Window)
    window.open = mockWindowOpen as typeof window.open
    fireEvent.click(screen.getByRole('button', { name: 'Open Link' }))
    expect(mockWindowOpen).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer')
    window.open = originalOpen
  })
})

describe('SafeLink contact and unsupported links', () => {
  const renderMarkdown = (markdown: string) =>
    render(
      <ExternalLinkDialogProvider>
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents} urlTransform={markdownUrlTransform}>
          {markdown}
        </ReactMarkdown>
      </ExternalLinkDialogProvider>,
    )

  test('a bare email renders a mailto anchor with no target', () => {
    const { container } = renderMarkdown('Write to help@example.com today')
    const link = container.querySelector('a')
    expect(link?.getAttribute('href')).toBe('mailto:help@example.com')
    expect(link?.hasAttribute('target')).toBe(false)
  })

  test('a tel link renders an anchor with no target and opens no dialog', () => {
    const { container } = renderMarkdown('[call](tel:+15551234567)')
    const link = container.querySelector('a')
    expect(link?.getAttribute('href')).toBe('tel:+15551234567')
    expect(link?.hasAttribute('target')).toBe(false)
    fireEvent.click(link!)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  test('a javascript link renders as plain text', () => {
    const { container } = renderMarkdown('[click](javascript:alert(1))')
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).toContain('click')
  })

  test('a source-chat link navigates inside the app without the external-link dialog', () => {
    const path = '/chats/019a79a1-e000-7000-8000-000000000001'
    const router = createMemoryRouter(
      [
        {
          path: '*',
          element: (
            <ExternalLinkDialogProvider>
              <ReactMarkdown
                components={markdownComponents}
                urlTransform={markdownUrlTransform}
              >{`[Earlier planning](${path})`}</ReactMarkdown>
            </ExternalLinkDialogProvider>
          ),
        },
      ],
      { initialEntries: ['/chats/new'] },
    )
    const { container } = render(<RouterProvider router={router} />)
    const link = container.querySelector('a')!
    expect(link.getAttribute('href')).toBe(path)
    expect(link.hasAttribute('target')).toBe(false)
    fireEvent.click(link)
    expect(router.state.location.pathname).toBe(path)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  test.each([
    '/settings/account',
    '//evil.example/chats/019a79a1-e000-7000-8000-000000000001',
    '/chats/not-an-id',
    '/chats/019a79a1-e000-7000-8000-000000000001?delete=true',
  ])('does not enable arbitrary internal navigation for %s', (path) => {
    const { container } = renderMarkdown(`[untrusted](${path})`)
    expect(container.querySelector('a')).toBeNull()
  })

  test('no anchor carries a node attribute', () => {
    const { container } = renderMarkdown('help@example.com and [site](https://example.com)')
    container.querySelectorAll('a').forEach((a) => expect(a.hasAttribute('node')).toBe(false))
  })

  test('an https link keeps its target and opens the dialog', () => {
    const { container } = renderMarkdown('[site](https://example.com)')
    const link = container.querySelector('a')
    expect(link?.getAttribute('target')).toBe('_blank')
    fireEvent.click(link!)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })
})

describe('ExternalLinkDialogProvider — externalLinkBehavior routing', () => {
  test.each(['ask', 'sidebar'] as const)(
    'without the browser panel (Linux, or an unpatched engine), %s keeps confirmation and opens the system browser',
    async (behavior) => {
      useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', behavior)
      const open = stubWindowOpen()
      fireEvent.click(renderLink('https://example.com', { canUseSidePanel: () => false }))
      expect(screen.getByRole('alertdialog')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Open in Sidebar' })).not.toBeInTheDocument()
      expect(screen.getByTestId('preview-state')).toHaveTextContent('none')
      expect(open).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Open Link' }))
      await act(async () => {})
      expect(open).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer')
    },
  )

  const renderLink = (
    url = 'https://example.com',
    { withContentView = true, canUseSidePanel }: { withContentView?: boolean; canUseSidePanel?: () => boolean } = {},
  ) => {
    const markdown = `[link](${url})`
    const content = (
      <ExternalLinkDialogProvider canUseSidePanel={canUseSidePanel}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {markdown}
        </ReactMarkdown>
      </ExternalLinkDialogProvider>
    )
    const view = render(
      withContentView ? (
        <ContentViewProvider>
          {content}
          <PreviewProbe />
        </ContentViewProvider>
      ) : (
        content
      ),
    )
    const link = view.container.querySelector('a[href]')
    if (!link) {
      throw new Error('expected link')
    }
    return link
  }

  /**
   * Reports what the content view is showing. The side panel itself is rendered by
   * the layout, not by ContentViewProvider, so the provider's state is what tells us
   * a link was routed to the sidebar.
   */
  const PreviewProbe = () => {
    const { state } = useContentView()
    return <div data-testid="preview-state">{state.type === 'preview' ? state.data.url : 'none'}</div>
  }

  /** Renders a bare consumer of the exported hook, bypassing SafeLink's own href filtering. */
  const renderHookConsumer = (url: string) => {
    const Consumer = () => {
      const openExternalLink = useOpenExternalLink()
      return <button onClick={() => openExternalLink(url)}>open</button>
    }
    render(
      <ContentViewProvider>
        <ExternalLinkDialogProvider>
          <Consumer />
        </ExternalLinkDialogProvider>
      </ContentViewProvider>,
    )
    return screen.getByRole('button', { name: 'open' })
  }

  const stubWindowOpen = () => {
    const spy = mock(() => ({}) as Window)
    window.open = spy as typeof window.open
    return spy
  }

  const originalOpen = window.open

  afterEach(() => {
    window.open = originalOpen
    cleanup()
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'ask')
  })

  test('ask: shows the confirmation dialog and does not open anything', () => {
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'ask')
    const windowOpen = stubWindowOpen()

    fireEvent.click(renderLink())

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(windowOpen).not.toHaveBeenCalled()
  })

  test('browser: opens immediately with no dialog', async () => {
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'browser')
    const windowOpen = stubWindowOpen()

    fireEvent.click(renderLink())
    // openExternally is async; let the microtask that opens the URL flush.
    await act(async () => {})

    expect(windowOpen).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  test('remembering the in-app choice updates Preferences and bypasses future dialogs', () => {
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'ask')
    const link = renderLink('https://example.com', { canUseSidePanel: () => true })
    fireEvent.click(link)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Remember my choice' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in Thunderbolt' }))
    expect(useLocalSettingsStore.getState().externalLinkBehavior).toBe('sidebar')
    expect(screen.getByTestId('preview-state')).toHaveTextContent('https://example.com')
    fireEvent.click(link)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  test('remembering the browser choice updates Preferences and bypasses future dialogs', async () => {
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'ask')
    const windowOpen = stubWindowOpen()
    const link = renderLink('https://example.com', { canUseSidePanel: () => true })
    fireEvent.click(link)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Remember my choice' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in Browser' }))
    await act(async () => {})
    expect(useLocalSettingsStore.getState().externalLinkBehavior).toBe('browser')
    fireEvent.click(link)
    await act(async () => {})
    expect(windowOpen).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  test('canceling a checked dialog leaves Ask selected and the next checkbox clear', () => {
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'ask')
    const link = renderLink('https://example.com', { canUseSidePanel: () => true })
    fireEvent.click(link)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Remember my choice' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(useLocalSettingsStore.getState().externalLinkBehavior).toBe('ask')
    fireEvent.click(link)
    expect(screen.getByRole('checkbox', { name: 'Remember my choice' })).not.toBeChecked()
  })

  test('sidebar on web: degrades to the dialog because there is no side panel', () => {
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'sidebar')
    const windowOpen = stubWindowOpen()

    fireEvent.click(renderLink())

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(windowOpen).not.toHaveBeenCalled()
  })

  test('sidebar without ContentViewProvider: degrades to the dialog', () => {
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'sidebar')

    fireEvent.click(renderLink('https://example.com', { withContentView: false }))

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  test('sidebar on desktop: renders in the side panel, with no dialog and no external open', () => {
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'sidebar')
    const windowOpen = stubWindowOpen()

    fireEvent.click(renderLink('https://example.com', { canUseSidePanel: () => true }))

    // The side panel is the only thing that should have happened.
    expect(screen.getByTestId('preview-state')).toHaveTextContent('https://example.com')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(windowOpen).not.toHaveBeenCalled()
  })

  test('browser with an unsafe URL: the provider refuses it and explains why', async () => {
    // Reached through the exported hook rather than SafeLink, which filters unsafe
    // hrefs before the provider sees them — this is the guard that backstops a
    // consumer that forgets to validate.
    useLocalSettingsStore.getState().setLocalSetting('externalLinkBehavior', 'browser')
    const windowOpen = stubWindowOpen()

    fireEvent.click(renderHookConsumer('javascript:alert(1)'))
    await act(async () => {})

    expect(windowOpen).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(screen.getByText('This link uses an address the app cannot open.')).toBeInTheDocument()
  })
})

describe('citationMarkdownComponents (citation placeholders via context)', () => {
  const renderWithCitations = (content: string, citations: CitationMap) => {
    const TestProvider = createTestProvider()
    return render(
      <CitationContext.Provider value={citations}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={citationMarkdownComponents}>
          {content}
        </ReactMarkdown>
      </CitationContext.Provider>,
      {
        wrapper: ({ children }) => (
          <TestProvider>
            <ContentViewProvider>
              <ExternalLinkDialogProvider>
                <CitationPopoverProvider>{children}</CitationPopoverProvider>
              </ExternalLinkDialogProvider>
            </ContentViewProvider>
          </TestProvider>
        ),
      },
    )
  }

  test('replaces single citation placeholder with CitationBadge', () => {
    const citations: CitationMap = new Map([[0, makeSources('Nature')]])
    const { container } = renderWithCitations('Climate change is real. {{CITE:0}}', citations)

    const buttons = container.querySelectorAll('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]?.textContent).toContain('Nature')
    expect(container.querySelector('p')?.querySelector('button')).toBeTruthy()
  })

  test('replaces multiple citation placeholders in same paragraph', () => {
    const citations: CitationMap = new Map([
      [0, makeSources('Nature')],
      [1, makeSources('NOAA')],
    ])
    const { container } = renderWithCitations(
      'Ice caps are melting. {{CITE:0}} Oceans are rising. {{CITE:1}}',
      citations,
    )

    const buttons = container.querySelectorAll('button')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]?.textContent).toContain('Nature')
    expect(buttons[1]?.textContent).toContain('NOAA')
  })

  test('renders citation inside list item', () => {
    const citations: CitationMap = new Map([[0, makeSources('Reuters')]])
    const { container } = renderWithCitations('- Breaking news {{CITE:0}}', citations)

    const li = container.querySelector('li')
    expect(li?.querySelector('button')).toBeTruthy()
    expect(li?.textContent).toContain('Reuters')
  })

  test('text without placeholders renders unchanged', () => {
    const citations: CitationMap = new Map([[0, makeSources('Nature')]])
    const { container } = renderWithCitations('No citations here.', citations)

    expect(container.querySelectorAll('button')).toHaveLength(0)
    expect(container.textContent).toBe('No citations here.')
  })

  test('works alongside <br> tag processing', () => {
    const citations: CitationMap = new Map([[0, makeSources('Nature')]])
    const { container } = renderWithCitations('Line 1<br>Line 2 {{CITE:0}}', citations)

    expect(container.querySelectorAll('br')).toHaveLength(1)
    expect(container.querySelectorAll('button')).toHaveLength(1)
    expect(container.querySelector('button')?.textContent).toContain('Nature')
  })

  test('skips placeholder with missing citation data', () => {
    const citations: CitationMap = new Map()
    const { container } = renderWithCitations('Text {{CITE:99}} more text', citations)

    expect(container.querySelectorAll('button')).toHaveLength(0)
    expect(container.textContent).toContain('Text')
    expect(container.textContent).toContain('more text')
  })
})
