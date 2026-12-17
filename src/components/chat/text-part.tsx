/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type ContentPart, type ContentPartsState, parseContentPartsIncremental } from '@/ai/widget-parser'
import { useSmoothText } from '@/hooks/use-smooth-text'
import { findSourceByIndex, sourceToCitation } from '@/lib/source-utils'
import {
  buildDocumentSideviewId,
  type CitationMap,
  type CitationSource,
  type DocumentCitationSource,
} from '@/types/citation'
import type { HaystackReferenceMeta } from '@/types'
import type { SourceMetadata } from '@/types/source'
import { widgetSkeletons, type WidgetName } from '@/widgets'
import { type AskData, AskSequence, Skeleton as AskSkeleton, groupAskSequences, messageAsksOf } from '@/widgets/ask'
import { type TextUIPart } from 'ai'
import { memo, useMemo, useRef } from 'react'
import { CitationPopoverProvider } from './citation-popover'
import { blankNonProse } from './markdown-blocks'
import {
  CitationContext,
  citationMarkdownComponents,
  privateSourceMarkdownComponents,
  privateSourceCitationMarkdownComponents,
} from './markdown-utils'
import { usePrivateSources } from './private-sources-context'
import { MemoizedMarkdown } from './memoized-markdown'
import { WidgetRenderer } from './widget-renderer'

type TextPartProps = {
  part: TextUIPart
  messageId: string
  isStreaming?: boolean
  sources?: SourceMetadata[]
  haystackReferences?: HaystackReferenceMeta[]
  /** Every ask in the owning message, across all its text parts; defaults to this part's own asks. */
  messageAsks?: AskData[]
  /** Index in `messageAsks` of this part's first ask. */
  askOffset?: number
  /** A later message exists in the thread, so the message's ask answers have gone out. */
  hasReply?: boolean
}

/**
 * Matches one or more adjacent [N] citations separated by optional whitespace.
 * Negative lookahead on each [N] prevents matching markdown links [text](url).
 */
const groupedCitationRegex = /\[\d+\](?!\()(?:\s*\[\d+\](?!\())*/g

/** Extracts individual [N] numbers from a matched group */
const individualCitationRegex = /\[(\d+)\]/g

/**
 * Applies `replaceGroup` to each citation group in prose, leaving groups inside code
 * and math verbatim — `arr[1]` in a code block is an index, not a citation.
 */
const replaceCitationGroups = (text: string, replaceGroup: (group: string) => string): string => {
  if (!text.includes('[')) {
    return text
  }
  const prose = blankNonProse(text)
  return text.replace(groupedCitationRegex, (group, offset: number) =>
    prose.startsWith(group, offset) ? replaceGroup(group) : group,
  )
}

/** Normalize URL for dedup: lowercase host, strip trailing slash */
const normalizeUrl = (url: string): string => {
  try {
    const parsed = new URL(url)
    return `${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`
  } catch {
    return url.toLowerCase().replace(/\/$/, '')
  }
}

/** Streaming placeholder for a widget whose opening tag has appeared but whose
 *  payload is still generating — renders that widget's registered skeleton. */
const WidgetLoading = ({ name }: { name: string }) => {
  const Skeleton = widgetSkeletons[name as WidgetName]
  return Skeleton ? <Skeleton /> : null
}

/** Filter out duplicate link-preview widgets, keeping first occurrence */
export const deduplicateLinkPreviews = (parts: ContentPart[]): ContentPart[] => {
  const seen = new Set<string>()
  return parts.filter((part) => {
    if (part.type !== 'widget' || part.widget.widget !== 'link-preview') {
      return true
    }
    const url = normalizeUrl((part.widget.args as { url: string }).url)
    if (seen.has(url)) {
      return false
    }
    seen.add(url)
    return true
  })
}

/**
 * Detects `[N]` citation patterns in text and builds a CitationMap from SourceMetadata[].
 * Each `[N]` matching a source's `index` becomes a `{{CITE:mapKey}}` placeholder.
 * Unknown references are left as-is in the text.
 * @param startKey - Initial key value for the citation map (default 0). Use to avoid key collisions when processing multiple segments.
 * @returns fullText with placeholders, and the corresponding CitationMap
 */
export const buildSourceCitationPlaceholders = (
  text: string,
  sources: SourceMetadata[],
  startKey = 0,
): { fullText: string; citations: CitationMap } => {
  const citations: CitationMap = new Map()
  let nextKey = startKey

  const fullText = replaceCitationGroups(text, (match) => {
    const validSources: CitationSource[] = []
    for (const m of match.matchAll(individualCitationRegex)) {
      const source = findSourceByIndex(sources, parseInt(m[1], 10))
      if (source) {
        validSources.push(sourceToCitation(source, validSources.length === 0))
      }
    }

    if (validSources.length === 0) {
      return match
    }

    const key = nextKey++
    citations.set(key, validSources)
    return `{{CITE:${key}}}`
  })

  return { fullText, citations }
}

/**
 * Detects `[N]` citation patterns and builds a CitationMap from Haystack references.
 * `position` on each reference matches the `[N]` index (1-based) in the text.
 */
export const buildDocumentCitationPlaceholders = (
  text: string,
  references: HaystackReferenceMeta[],
  startKey = 0,
): { fullText: string; citations: CitationMap } => {
  const citations: CitationMap = new Map()
  let nextKey = startKey

  const refsByPosition = new Map(references.map((r) => [r.position, r]))

  const fullText = replaceCitationGroups(text, (match) => {
    const validSources: CitationSource[] = []
    for (const m of match.matchAll(individualCitationRegex)) {
      const n = parseInt(m[1], 10)
      const ref = refsByPosition.get(n)
      if (!ref) {
        continue
      }
      const ext = ref.fileName.split('.').pop()?.toLowerCase() ?? ''
      const source: DocumentCitationSource = {
        id: buildDocumentSideviewId(ref),
        title: ref.fileName,
        url: '',
        siteName: ext.toUpperCase(),
        isPrimary: validSources.length === 0,
        documentMeta: {
          fileId: ref.fileId,
          fileName: ref.fileName,
          pageNumber: ref.pageNumber,
        },
      }
      validSources.push(source)
    }

    if (validSources.length === 0) {
      return match
    }

    const key = nextKey++
    citations.set(key, validSources)
    return `{{CITE:${key}}}`
  })

  return { fullText, citations }
}

// Streaming updates clone unchanged SDK parts; compare the inputs this renderer actually reads.
export const TextPart = memo(
  ({
    part,
    messageId,
    isStreaming = false,
    sources,
    haystackReferences,
    messageAsks,
    askOffset = 0,
    hasReply = false,
  }: TextPartProps) => {
    const isPartStreaming = isStreaming && part.state === 'streaming'
    const revealedText = useSmoothText(part.text, isPartStreaming)
    // The parser strips complete native citations; withhold their unfinished suffix to avoid syntax flashes.
    const text = isPartStreaming ? revealedText.replace(/【(?:\d+(?:†[^】]*)?)?$/, '') : revealedText
    const privateSources = usePrivateSources(sources)
    const hasNewSources = !!sources && sources.length > 0
    const hasDocumentRefs = !!haystackReferences && haystackReferences.length > 0

    // Thread incremental parse state across renders so a streamed part re-scans only
    // its appended tail (marker-free prose) instead of the whole growing string.
    const parseStateRef = useRef<ContentPartsState | null>(null)

    // Build citation data upfront so the hook is always called in the same order
    const { processedParts, citations, hasCitations, hasText } = useMemo(() => {
      if (!text) {
        parseStateRef.current = null
        return {
          processedParts: [] as ContentPart[],
          citations: new Map() as CitationMap,
          hasCitations: false,
          hasText: false,
        }
      }

      const { parts, state } = parseContentPartsIncremental(text, parseStateRef.current)
      parseStateRef.current = state

      // Pick the citation builder based on which source type is active.
      // Document references take priority when both are present.
      const buildPlaceholders = hasDocumentRefs
        ? (text: string, offset: number) => buildDocumentCitationPlaceholders(text, haystackReferences, offset)
        : hasNewSources
          ? (text: string, offset: number) => buildSourceCitationPlaceholders(text, sources, offset)
          : null

      if (buildPlaceholders) {
        let keyOffset = 0
        const mergedCitations: CitationMap = new Map()
        const processedParts: ContentPart[] = parts.map((p) => {
          if (p.type !== 'text') {
            return p
          }
          const { fullText, citations } = buildPlaceholders(p.content, keyOffset)
          for (const [key, value] of citations) {
            mergedCitations.set(key, value)
          }
          keyOffset += citations.size
          return { type: 'text' as const, content: fullText }
        })

        const hasCit = mergedCitations.size > 0
        return {
          processedParts,
          citations: mergedCitations,
          hasCitations: hasCit,
          hasText: parts.some((p) => p.type === 'text' && p.content.length > 0),
        }
      }

      return {
        processedParts: parts,
        citations: new Map() as CitationMap,
        hasCitations: false,
        hasText: parts.some((p) => p.type === 'text'),
      }
    }, [text, hasNewSources, hasDocumentRefs, sources, haystackReferences])

    const renderParts = useMemo(() => groupAskSequences(deduplicateLinkPreviews(processedParts)), [processedParts])
    const asksInMessage = useMemo(() => messageAsks ?? messageAsksOf(renderParts), [messageAsks, renderParts])

    if (!text) {
      return null
    }

    if (hasCitations && hasText) {
      return (
        <CitationPopoverProvider>
          <CitationContext.Provider value={citations}>
            {renderParts.map((part, index) => {
              if (part.type === 'text') {
                return (
                  <div key={`text-${index}`} className="p-4 my-2">
                    <MemoizedMarkdown
                      key={`${messageId}-text-${index}`}
                      id={`${messageId}-${index}`}
                      chatSize
                      content={part.content}
                      components={privateSources ? privateSourceCitationMarkdownComponents : citationMarkdownComponents}
                    />
                  </div>
                )
              }
              if (part.type === 'ask-sequence') {
                return (
                  <div
                    key={`widget-${index}`}
                    className="animate-in slide-in-from-bottom-2 fade-in duration-300 ease-out"
                  >
                    {isStreaming ? (
                      <AskSkeleton />
                    ) : (
                      <AskSequence
                        asks={part.asks}
                        offset={askOffset + part.offset}
                        messageAsks={asksInMessage}
                        messageId={messageId}
                        hasReply={hasReply}
                      />
                    )}
                  </div>
                )
              }
              if (part.type === 'widget-loading') {
                return (
                  <div
                    key={`widget-${index}`}
                    className="animate-in slide-in-from-bottom-2 fade-in duration-300 ease-out"
                  >
                    <WidgetLoading name={part.name} />
                  </div>
                )
              }
              return (
                <div
                  key={
                    part.widget.widget === 'link-preview'
                      ? (part.widget.args as { url: string }).url
                      : `widget-${index}`
                  }
                  className="animate-in slide-in-from-bottom-2 fade-in duration-300 ease-out"
                >
                  <WidgetRenderer widget={part.widget} messageId={messageId} sources={sources} />
                </div>
              )
            })}
          </CitationContext.Provider>
        </CitationPopoverProvider>
      )
    }

    // Default behavior for block-level widgets or no citations
    return (
      <>
        {renderParts.map((contentPart, index) => {
          if (contentPart.type === 'text') {
            return (
              <div key={`text-${index}`} className="p-4 my-2">
                <MemoizedMarkdown
                  key={`${messageId}-text`}
                  id={messageId}
                  chatSize
                  content={contentPart.content}
                  components={privateSources ? privateSourceMarkdownComponents : undefined}
                />
              </div>
            )
          }
          if (contentPart.type === 'ask-sequence') {
            return (
              <div key={`widget-${index}`} className="animate-in slide-in-from-bottom-2 fade-in duration-300 ease-out">
                {isStreaming ? (
                  <AskSkeleton />
                ) : (
                  <AskSequence
                    asks={contentPart.asks}
                    offset={askOffset + contentPart.offset}
                    messageAsks={asksInMessage}
                    messageId={messageId}
                    hasReply={hasReply}
                  />
                )}
              </div>
            )
          }
          if (contentPart.type === 'widget-loading') {
            return (
              <div key={`widget-${index}`} className="animate-in slide-in-from-bottom-2 fade-in duration-300 ease-out">
                <WidgetLoading name={contentPart.name} />
              </div>
            )
          }
          return (
            <div key={`widget-${index}`} className="animate-in slide-in-from-bottom-2 fade-in duration-300 ease-out">
              <WidgetRenderer widget={contentPart.widget} messageId={messageId} sources={sources} />
            </div>
          )
        })}
      </>
    )
  },
  (previous, next) =>
    previous.part.text === next.part.text &&
    previous.part.state === next.part.state &&
    previous.messageId === next.messageId &&
    previous.sources === next.sources &&
    (Boolean(previous.isStreaming) && previous.part.state === 'streaming') ===
      (Boolean(next.isStreaming) && next.part.state === 'streaming') &&
    previous.haystackReferences === next.haystackReferences &&
    // Asks stay placeholders until the whole message stops streaming, so a
    // finished part holding one still re-renders when the message does.
    // A reply locks the answers, so it re-renders them too.
    (!next.part.text.includes('<widget:ask') ||
      (Boolean(previous.isStreaming) === Boolean(next.isStreaming) &&
        Boolean(previous.hasReply) === Boolean(next.hasReply))) &&
    previous.messageAsks === next.messageAsks &&
    previous.askOffset === next.askOffset,
)

TextPart.displayName = 'TextPart'
