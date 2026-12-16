/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useContext,
  type ReactNode,
  type ComponentProps,
  type MouseEvent,
} from 'react'
import { defaultUrlTransform, type Components } from 'react-markdown'
import { Link } from 'react-router'
import { validate as isUuid } from 'uuid'

import { CitationBadge } from '@/components/chat/citation-badge'
import { ExternalLinkDialog } from '@/components/chat/external-link-dialog'
import { useSetPreviewHidden, useShowPreview } from '@/content-view/context'
import { useExternalLinkDialog } from '@/hooks/use-external-link-dialog'
import { resolveLinkAction } from '@/lib/external-link-behavior'
import { canUseBrowserPanel } from '@/lib/browser-panel'
import { isContactUrl, isSafeUrl } from '@/lib/url-utils'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import type { CitationMap } from '@/types/citation'

// Re-export for consumers that import CitationMap from here
export type { CitationMap }

/**
 * Context for opening the shared external link confirmation dialog.
 * SafeLink reads this context and throws an error if not provided.
 * The ExternalLinkDialogProvider must wrap all markdown content.
 */
type ExternalLinkDialogContextValue = {
  openExternalLink: (url: string) => void
}
const ExternalLinkDialogContext = createContext<ExternalLinkDialogContextValue | undefined>(undefined)

/** Use the shared external link dialog. Throws if not inside ExternalLinkDialogProvider. */
export const useOpenExternalLink = (): ((url: string) => void) => {
  const context = useContext(ExternalLinkDialogContext)
  if (!context) {
    throw new Error(
      'useOpenExternalLink requires ExternalLinkDialogProvider. Wrap the content with <ExternalLinkDialogProvider>.',
    )
  }
  return context.openExternalLink
}

/**
 * Context for passing citation data to markdown components without creating
 * new component types on each render. Components read from this context
 * to render inline CitationBadge elements.
 */
export const CitationContext = createContext<CitationMap | undefined>(undefined)

/**
 * Regex to split on <br> tags (case-insensitive, global)
 */
const brSplitRegex = /<br\s*\/?>/gi

/**
 * Regex to split on citation placeholders like {{CITE:0}}, {{CITE:1}}, etc.
 * The capturing group extracts the citation index number.
 */
const citationPlaceholderRegex = /\{\{CITE:(\d+)\}\}/

/**
 * Processes text content to convert <br> tags into actual React <br /> elements.
 * Models use <br> for line breaks in table cells and lists where Markdown doesn't support native breaks.
 */
export const processTextContent = (children: ReactNode): ReactNode => {
  if (typeof children === 'string') {
    const parts = children.split(brSplitRegex)
    if (parts.length === 1) {
      return children
    }

    return parts.map((part, i) => (
      <Fragment key={i}>
        {part}
        {i < parts.length - 1 && <br />}
      </Fragment>
    ))
  }

  if (Array.isArray(children)) {
    let hasChanges = false
    const processed = children.flatMap((child, i) => {
      if (typeof child === 'string') {
        const parts = child.split(brSplitRegex)
        if (parts.length > 1) {
          hasChanges = true
          return parts.map((part, j) => (
            <Fragment key={`${i}-${j}`}>
              {part}
              {j < parts.length - 1 && <br />}
            </Fragment>
          ))
        }
      }
      return child
    })

    return hasChanges ? processed : children
  }

  return children
}

/**
 * Replaces {{CITE:N}} placeholders in text children with inline CitationBadge components.
 * String.split with a capturing group produces alternating [text, index, text, index, ...].
 */
const processCitationPlaceholders = (children: ReactNode, citations: CitationMap): ReactNode => {
  if (typeof children === 'string') {
    const parts = children.split(citationPlaceholderRegex)
    if (parts.length === 1) {
      return children
    }

    return parts
      .map((part, i) => {
        if (i % 2 === 1) {
          const citationId = parseInt(part, 10)
          const sources = citations.get(citationId)
          return sources ? <CitationBadge key={`cite-${part}`} sources={sources} citationId={citationId} /> : null
        }
        return part || null
      })
      .filter(Boolean)
  }

  if (Array.isArray(children)) {
    let hasChanges = false
    const processed = children.flatMap((child, i) => {
      if (typeof child === 'string') {
        const parts = child.split(citationPlaceholderRegex)
        if (parts.length > 1) {
          hasChanges = true
          return parts
            .map((part, j) => {
              if (j % 2 === 1) {
                const citationId = parseInt(part, 10)
                const sources = citations.get(citationId)
                return sources ? (
                  <CitationBadge key={`cite-${i}-${part}`} sources={sources} citationId={citationId} />
                ) : null
              }
              return part || null
            })
            .filter(Boolean)
        }
      }
      return [child]
    })
    return hasChanges ? processed : children
  }

  return children
}

/**
 * Processes children through citation replacement (if citations exist) then <br> handling.
 * Citation placeholders are processed first so <br> processing can handle the resulting array.
 */
const processChildren = (children: ReactNode, citations?: CitationMap): ReactNode => {
  const afterCitations = citations ? processCitationPlaceholders(children, citations) : children
  return processTextContent(afterCitations)
}

/**
 * Provider that renders a single ExternalLinkDialog for all SafeLinks in the tree.
 * Wrap markdown content with this to avoid N dialog instances for N links.
 *
 * `canUseSidePanel` is injectable (as `ContentViewProvider` does with `trackEvent`)
 * so the sidebar route can be exercised without a real Tauri desktop environment.
 */
export const ExternalLinkDialogProvider = memo(
  ({ children, canUseSidePanel = canUseBrowserPanel }: { children: ReactNode; canUseSidePanel?: () => boolean }) => {
    const {
      dialogOpen,
      pendingUrl,
      openDialog,
      openExternally,
      handleConfirm,
      dismissWithAction,
      setDialogOpen,
      openError,
      isOpening,
      rememberChoice,
      setRememberChoice,
    } = useExternalLinkDialog()

    const showPreview = useShowPreview()
    const setPreviewHidden = useSetPreviewHidden()
    const desktop = canUseSidePanel() && !!showPreview
    const linkBehavior = useLocalSettingsStore((s) => s.externalLinkBehavior)

    const openExternalLink = useCallback(
      (url: string) => {
        const action = resolveLinkAction(linkBehavior, { canUseSidebar: desktop, isSafe: isSafeUrl(url) })
        if (action === 'browser') {
          void openExternally(url)
          return
        }
        if (action === 'sidebar' && showPreview) {
          showPreview(url)
          return
        }
        openDialog(url)
      },
      [desktop, linkBehavior, openDialog, openExternally, showPreview],
    )

    const contextValue = useMemo(() => ({ openExternalLink }), [openExternalLink])

    const handleDialogOpenChange = useCallback(
      (open: boolean) => {
        setDialogOpen(open)
        setPreviewHidden?.(open)
      },
      [setDialogOpen, setPreviewHidden],
    )

    // Reset preview visibility when the component unmounts while dialog is open
    useEffect(() => {
      return () => setPreviewHidden?.(false)
    }, [setPreviewHidden])

    const handleOpenInApp = useCallback(() => {
      if (showPreview) {
        dismissWithAction(showPreview)
      }
    }, [dismissWithAction, showPreview])

    return (
      <ExternalLinkDialogContext.Provider value={contextValue}>
        {children}
        <ExternalLinkDialog
          open={dialogOpen}
          onOpenChange={handleDialogOpenChange}
          url={pendingUrl}
          onConfirm={handleConfirm}
          onOpenInApp={desktop ? handleOpenInApp : undefined}
          openError={openError}
          isOpening={isOpening}
          rememberChoice={rememberChoice}
          onRememberChoiceChange={setRememberChoice}
        />
      </ExternalLinkDialogContext.Provider>
    )
  },
)
ExternalLinkDialogProvider.displayName = 'ExternalLinkDialogProvider'

/**
 * Custom ReactMarkdown component overrides that handle <br> tags in rendered output.
 * Ensures line breaks work correctly in tables, lists, and paragraphs.
 * All components are memoized to prevent unnecessary re-renders during streaming.
 */

/** react-markdown's default URL filter drops `tel:`; keep it so SafeLink can render phone links. */
export const markdownUrlTransform = (url: string): string =>
  url.toLowerCase().startsWith('tel:') ? url : defaultUrlTransform(url)

/** Permit source-chat navigation without opening arbitrary model-generated app routes. */
const isChatHistoryLink = (url: string): boolean => {
  const match = /^\/chats\/([0-9a-f-]{36})$/i.exec(url)
  return match !== null && isUuid(match[1])
}

/**
 * Validates and renders markdown links with external link confirmation.
 * Always uses ExternalLinkDialogContext provided by ExternalLinkDialogProvider.
 * Memoized to prevent unnecessary re-renders during streaming.
 */
const SafeLink = memo((props: ComponentProps<'a'>) => {
  // react-markdown passes `node`; spreading it would put an [object Object] attribute on the anchor
  const { href, children, node: _node, ...restProps } = props as ComponentProps<'a'> & { node?: unknown }
  const context = useContext(ExternalLinkDialogContext)

  if (!context) {
    throw new Error(
      'SafeLink requires ExternalLinkDialogProvider. Wrap your markdown content with <ExternalLinkDialogProvider>.',
    )
  }

  if (href && isChatHistoryLink(href)) {
    return (
      <Link {...restProps} to={href}>
        {children}
      </Link>
    )
  }

  // The global link interceptor opens mailto:/tel: (the browser on web, the OS opener under Tauri)
  if (href && isContactUrl(href)) {
    return (
      <a {...restProps} href={href}>
        {children}
      </a>
    )
  }

  if (!href || !isSafeUrl(href)) {
    return <span>{children}</span>
  }

  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault()
    context.openExternalLink(href)
  }

  return (
    <a {...restProps} href={href} target="_blank" rel="noopener noreferrer" onClick={handleClick}>
      {children}
    </a>
  )
})

SafeLink.displayName = 'SafeLink'

const MemoizedParagraph = memo(({ children }: { children?: ReactNode }) => <p>{processTextContent(children)}</p>)
MemoizedParagraph.displayName = 'MemoizedParagraph'

const MemoizedTableData = memo(({ children }: { children?: ReactNode }) => <td>{processTextContent(children)}</td>)
MemoizedTableData.displayName = 'MemoizedTableData'

const MemoizedTableHeader = memo(({ children }: { children?: ReactNode }) => <th>{processTextContent(children)}</th>)
MemoizedTableHeader.displayName = 'MemoizedTableHeader'

const MemoizedListItem = memo(({ children }: { children?: ReactNode }) => <li>{processTextContent(children)}</li>)
MemoizedListItem.displayName = 'MemoizedListItem'

export const markdownComponents: Components = {
  a: SafeLink,
  p: MemoizedParagraph,
  td: MemoizedTableData,
  th: MemoizedTableHeader,
  li: MemoizedListItem,
}

// --- Citation-aware components (read from CitationContext) ---

const CitationParagraph = memo(({ children }: { children?: ReactNode }) => {
  const citations = useContext(CitationContext)
  return <p>{citations ? processChildren(children, citations) : processTextContent(children)}</p>
})
CitationParagraph.displayName = 'CitationParagraph'

const CitationTableData = memo(({ children }: { children?: ReactNode }) => {
  const citations = useContext(CitationContext)
  return <td>{citations ? processChildren(children, citations) : processTextContent(children)}</td>
})
CitationTableData.displayName = 'CitationTableData'

const CitationTableHeader = memo(({ children }: { children?: ReactNode }) => {
  const citations = useContext(CitationContext)
  return <th>{citations ? processChildren(children, citations) : processTextContent(children)}</th>
})
CitationTableHeader.displayName = 'CitationTableHeader'

const CitationListItem = memo(({ children }: { children?: ReactNode }) => {
  const citations = useContext(CitationContext)
  return <li>{citations ? processChildren(children, citations) : processTextContent(children)}</li>
})
CitationListItem.displayName = 'CitationListItem'

/**
 * Stable markdown component overrides for citation-enabled rendering.
 * These are module-level constants — React never unmounts/remounts them.
 * Citation data flows through CitationContext, which correctly triggers
 * re-renders only when citations change.
 */
export const citationMarkdownComponents: Components = {
  a: SafeLink,
  p: CitationParagraph,
  td: CitationTableData,
  th: CitationTableHeader,
  li: CitationListItem,
}

/** Private search evidence may suggest images, but loading a remote image requires an explicit action. */
const PrivateSourceImage = (props: ComponentProps<'img'> & { node?: unknown }) => {
  const { src, alt, node: _node, ...rest } = props
  const value = src?.trim()
  const target = value?.startsWith('//') ? `https:${value}` : value
  if (target && isSafeUrl(target)) {
    return <SafeLink href={new URL(target).href}>{alt || <Trans>View image</Trans>}</SafeLink>
  }
  return <img {...rest} src={src} alt={alt} />
}

export const privateSourceMarkdownComponents: Components = { ...markdownComponents, img: PrivateSourceImage }
export const privateSourceCitationMarkdownComponents: Components = {
  ...citationMarkdownComponents,
  img: PrivateSourceImage,
}
