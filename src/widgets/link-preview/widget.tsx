/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { usePrivateSources } from '@/components/chat/private-sources-context'
import { Card, CardHeader } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { useHttpClient } from '@/contexts'
import { useMessageCache } from '@/hooks/use-message-cache'
import { publicWebMediaUrl } from '@/integrations/standalone-search/url-policy'
import { getActiveLocale } from '@/i18n/active-locale'
import { acceptLanguageFor } from '@shared/i18n/accept-language'
import { loadPreviewMetadata } from './metadata'
import { useLocalProviders, useServerAuthentication } from '@/hooks/use-local-providers'
import { useLocalStorage } from '@/hooks/use-local-storage'
import { useSettings } from '@/hooks/use-settings'
import { useQuery } from '@tanstack/react-query'
import { fetchLinkPreview } from '@/integrations/thunderbolt-pro/api'
import { hasProAccess } from '@/integrations/thunderbolt-pro/utils'
import { findSourceByIndex } from '@/lib/source-utils'
import { isTauri } from '@/lib/platform'
import { computeEffectiveProxyEnabled } from '@/lib/proxy-fetch'
import { useFetch } from '@/lib/proxy-fetch-context'
import { useSearchProviderStore } from '@/stores/search-provider-store'
import { useOnScreen } from '@/hooks/use-on-screen'
import { useEffect, useRef, useState } from 'react'
import { loadCachedPreview } from './cached-preview'
import { loadDevicePreviewImage } from './device-image'
import { publisherFetch, withPreviewEndpointErrors } from './preview-unavailable'
import { previewThumbnail } from './thumbnail'
import type { LinkPreviewData } from '@/integrations/thunderbolt-pro/schemas'
import type { SourceMetadata } from '@/types/source'
import { LinkPreview } from './display'
import { getHostname } from './utils'

type LinkPreviewWidgetProps = {
  url: string
  source?: string
  sourceMetadata?: SourceMetadata[]
  messageId: string
  fetchPreviewFn?: (params: { url: string }) => Promise<LinkPreviewData>
}

export const LinkPreviewSkeleton = () => {
  return (
    <div className="my-4">
      <Card className="flex-row flex p-0 gap-0 rounded-lg overflow-hidden">
        <Skeleton className="h-24 w-24 flex-shrink-0 rounded-none" />
        <CardHeader className="flex-1 flex flex-col pl-4 py-4">
          <Skeleton className="h-5 w-3/4 mb-2" />
          <Skeleton className="h-2 w-full" />
        </CardHeader>
      </Card>
    </div>
  )
}

/**
 * Whether this session sends non-loopback fetches through the universal proxy.
 * The same rule `createProxyFetch` uses for the session: local providers stay off it, web is on,
 * and desktop and mobile follow Use Cloud Proxy. Loopback is decided per URL inside the fetch,
 * and a preview URL is refused earlier when it is not a public page.
 */
const useProxyHop = (): boolean => {
  const localProviders = useLocalProviders()
  const [storedProxy] = useLocalStorage('proxy_enabled', 'false')
  return !localProviders && computeEffectiveProxyEnabled(isTauri, () => storedProxy)
}

type PreviewFetchMode = 'universal-proxy' | 'preview-endpoint' | 'off'

/**
 * How a card with no stored metadata may read the page. The device never fetches it itself.
 * Every mode needs a signed-in session, Pro access, and Cloud integrations on.
 * - `universal-proxy`: this session proxies, so the page loads through `/v1/proxy`.
 * - `preview-endpoint`: Use Cloud Proxy is off. As on main, the page is fetched by
 *   `POST /v1/preview`, and only when the search selection is Thunderbolt's (`auto` or `cloud`).
 *   A link the model invents must not make the device contact that address.
 * - `off`: a check failed, errored, or has not settled. The card shows the hostname.
 */
const usePreviewFetchMode = (): PreviewFetchMode => {
  const authenticated = useServerAuthentication()
  const proxyHop = useProxyHop()
  const selection = useSearchProviderStore((state) => state.selection)
  const { integrationsProIsEnabled } = useSettings({ integrations_pro_is_enabled: false })
  const proAccess = useQuery({ queryKey: ['pro-access'], queryFn: hasProAccess })
  const settings = integrationsProIsEnabled.query
  const mayFetch = authenticated && (proxyHop || selection === 'auto' || selection === 'cloud')
  const settledOff = (proAccess.isSuccess && !proAccess.data) || (settings.isSuccess && !integrationsProIsEnabled.value)
  const gateError = proAccess.isError || settings.isError
  const logGateFailure = mayFetch && !settledOff && gateError && !proAccess.isPending && !settings.isPending
  useEffect(() => {
    if (logGateFailure) {
      console.error('Link preview gate failed', proAccess.error ?? settings.error)
    }
  }, [logGateFailure, proAccess.error, settings.error])
  if (!mayFetch || !proAccess.data || !settings.isSuccess || !integrationsProIsEnabled.value) {
    return 'off'
  }
  return proxyHop ? 'universal-proxy' : 'preview-endpoint'
}

/**
 * Load a preview image and expose it as a blob URL.
 * The universal fetch chooses the hop: the backend proxy when this session uses it, native HTTP
 * on desktop and mobile when Use Cloud Proxy is off. That choice does not depend on which search
 * provider found the link, and it does not wait on Pro or the integrations setting. Those checks
 * gate the page fetch, which opens a URL on the user's behalf. The thumbnail is an address the
 * card already has. The card shows the bytes from a blob URL, so the webview never has to
 * allow the publisher. The thumbnail is cached on this device (`cached-preview.ts`), so a reload or a
 * reopened chat makes no request, and a failed image is not asked for again for 12 hours. The query is
 * per image, so the record lists the message whose card loaded it first in this session; deleting that
 * chat clears the record, and another message showing the image fetches it once more. Nothing is
 * requested until the card is on or near screen (`onScreen`), so a long chat loads only what is seen. A browser with no cloud session cannot read those bytes across
 * origins, so it keeps the publisher URL, which an image tag can load. A missing or unsafe URL, and a
 * failed fetch, leave the placeholder. The object URL is revoked when the bytes change or the card unmounts.
 */
const useProxiedPreviewImage = (remoteUrl: string | null, messageId: string, onScreen: boolean): string | null => {
  const fetchImage = useFetch()
  const proxyHop = useProxyHop()
  const localProviders = useLocalProviders()
  const authenticated = useServerAuthentication()
  const safeUrl = publicWebMediaUrl(remoteUrl)
  const directPublisher = !isTauri() && (localProviders || !authenticated)
  const { data: blob } = useQuery({
    queryKey: ['link-preview-image', safeUrl],
    enabled: safeUrl !== null && !directPublisher && onScreen,
    retry: false,
    staleTime: Infinity,
    queryFn: ({ signal }) => {
      if (!safeUrl) {
        throw new Error('Missing preview image URL')
      }
      const download = async () =>
        previewThumbnail(await loadDevicePreviewImage(safeUrl, publisherFetch(fetchImage, proxyHop), signal))
      return loadCachedPreview('images', safeUrl, messageId, download, signal)
    },
  })
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    if (directPublisher || !blob) {
      setSrc(null)
      return
    }
    const objectUrl = URL.createObjectURL(blob)
    setSrc(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [blob, directPublisher])
  if (directPublisher) {
    return safeUrl
  }
  return src
}

/** Renders collected metadata while preserving the source's passive-image policy. */
const InstantLinkPreview = ({ sourceData, messageId }: { sourceData: SourceMetadata; messageId: string }) => {
  const privateSources = usePrivateSources([sourceData])
  const ref = useRef<HTMLDivElement>(null)
  const onScreen = useOnScreen(ref)
  const image = useProxiedPreviewImage(privateSources ? null : (sourceData.image ?? null), messageId, onScreen)
  return (
    <div ref={ref}>
      <LinkPreview
        title={sourceData.title || getHostname(sourceData.url)}
        description={sourceData.description ?? null}
        url={sourceData.url}
        image={image}
      />
    </div>
  )
}

/** Matches the page identity without letting URL fragments bypass a saved privacy policy. */
const pageUrl = (value: string) => {
  if (!URL.canParse(value)) {
    return value
  }
  const url = new URL(value)
  url.hash = ''
  return url.href
}

export const LinkPreviewWidget = ({
  url,
  source,
  sourceMetadata,
  messageId,
  fetchPreviewFn,
}: LinkPreviewWidgetProps) => {
  const privateSources = usePrivateSources(sourceMetadata)
  const sourceData =
    (sourceMetadata && findSourceByIndex(sourceMetadata, Number(source))) ??
    sourceMetadata?.find((entry) => pageUrl(entry.url) === pageUrl(url))
  if (sourceData) {
    return <InstantLinkPreview sourceData={sourceData} messageId={messageId} />
  }
  // A model can omit or invent a source reference. Such markup cannot authorize a
  // fresh cloud request when the message's evidence was gathered privately.
  if (privateSources) {
    return <LinkPreview title={getHostname(url)} description={null} url={url} image={null} />
  }
  if (fetchPreviewFn) {
    return <FetchLinkPreview url={url} messageId={messageId} fetchPreviewFn={fetchPreviewFn} />
  }
  return <ProviderLinkPreview url={url} messageId={messageId} />
}

/** Passive metadata follows the session's hop, not the search provider that found the link. */
const ProviderLinkPreview = ({ url, messageId }: Pick<LinkPreviewWidgetProps, 'url' | 'messageId'>) => {
  const mode = usePreviewFetchMode()
  const httpClient = useHttpClient()
  if (mode === 'off') {
    return <LinkPreview title={getHostname(url)} description={null} url={url} image={null} />
  }
  if (mode === 'preview-endpoint') {
    return (
      <FetchLinkPreview
        url={url}
        messageId={messageId}
        fetchPreviewFn={withPreviewEndpointErrors((params) => fetchLinkPreview(params, httpClient))}
      />
    )
  }
  return <FetchLinkPreview url={url} messageId={messageId} />
}

/** Whether a preview has nothing to show beyond the hostname. */
const isEmptyPreview = (data: LinkPreviewData): boolean =>
  !data.title && !data.summary && !data.previewImageUrl && !data.siteName

type FetchedPreviewBodyProps = {
  url: string
  data: LinkPreviewData | undefined
  isLoading: boolean
  error: Error | null
  image: string | null
}

/** The skeleton, the hostname fallback, or the fetched card. */
const FetchedPreviewBody = ({ url, data, isLoading, error, image }: FetchedPreviewBodyProps) => {
  if (isLoading) {
    return <LinkPreviewSkeleton />
  }

  if (error || !data) {
    if (error) {
      console.warn('Link preview failed:', url)
    }
    return <LinkPreview title={getHostname(url)} description={null} url={url} image={null} />
  }

  if (isEmptyPreview(data)) {
    return <LinkPreview title={getHostname(url)} description={null} url={url} image={null} />
  }

  const displayTitle = data.title || data.siteName || getHostname(url)

  return <LinkPreview title={displayTitle} description={data.summary} url={url} image={image} />
}

/**
 * Fetches link preview data via the message cache, which syncs. On a miss there, the device's own
 * cache (`cached-preview.ts`) is checked by URL, so the same link in another message makes no request,
 * and a page that failed in the last 12 hours is not asked for again.
 *
 * An empty preview is kept out of the message cache. Older builds saved one whenever `POST /v1/preview`
 * could not read the page, which left the card on its hostname for good; such a message now fetches once
 * more. A page that really has no metadata is then answered from the device cache, so it costs no further
 * request and does not rewrite the synced message on every reload.
 */
const FetchLinkPreview = ({
  url,
  messageId,
  fetchPreviewFn,
}: {
  url: string
  messageId: string
  fetchPreviewFn?: (params: { url: string }) => Promise<LinkPreviewData>
}) => {
  const fetchPage = useFetch()
  const proxyHop = useProxyHop()
  const ref = useRef<HTMLDivElement>(null)
  const onScreen = useOnScreen(ref)
  const { data, isLoading, error } = useMessageCache<LinkPreviewData>({
    messageId,
    cacheKey: ['linkPreview', url],
    shouldCache: (preview) => !isEmptyPreview(preview),
    fetchFn: () =>
      loadCachedPreview('pages', url, messageId, () => {
        if (fetchPreviewFn) {
          return fetchPreviewFn({ url })
        }
        return loadPreviewMetadata(url, publisherFetch(fetchPage, proxyHop), acceptLanguageFor(getActiveLocale()))
      }),
  })
  const image = useProxiedPreviewImage(data?.previewImageUrl ?? null, messageId, onScreen)

  return (
    <div ref={ref}>
      <FetchedPreviewBody url={url} data={data} isLoading={isLoading} error={error} image={image} />
    </div>
  )
}
