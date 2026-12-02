/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { usePrivateSources } from '@/components/chat/private-sources-context'
import { Card, CardHeader } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { useMessageCache } from '@/hooks/use-message-cache'
import { publicWebMediaUrl } from '@/integrations/standalone-search/url-policy'
import { getActiveLocale } from '@/i18n/active-locale'
import { acceptLanguageFor } from '@shared/i18n/accept-language'
import { loadPreviewMetadata } from './metadata'
import { useLocalProviders, useServerAuthentication } from '@/hooks/use-local-providers'
import { useLocalStorage } from '@/hooks/use-local-storage'
import { useSettings } from '@/hooks/use-settings'
import { useQuery } from '@tanstack/react-query'
import { hasProAccess } from '@/integrations/thunderbolt-pro/utils'
import { findSourceByIndex } from '@/lib/source-utils'
import { isTauri } from '@/lib/platform'
import { computeEffectiveProxyEnabled } from '@/lib/proxy-fetch'
import { useFetch } from '@/lib/proxy-fetch-context'
import { useEffect, useState } from 'react'
import { loadDevicePreviewImage } from './device-image'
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

type CloudLinkPreview = 'pending' | 'cloud' | 'off'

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

/**
 * Whether a passive preview may ask Thunderbolt to fetch the page.
 * The hop is the universal proxy, not the search provider that found the link, and not
 * `POST /v1/preview`. A signed-out session, integrations off, or no Pro access is `off`.
 * `pending` means a check that could still allow the proxy has not settled.
 */
const useCloudLinkPreview = (): CloudLinkPreview => {
  const authenticated = useServerAuthentication()
  const proxyHop = useProxyHop()
  const { integrationsProIsEnabled } = useSettings({ integrations_pro_is_enabled: false })
  const proAccess = useQuery({ queryKey: ['pro-access'], queryFn: hasProAccess })
  const mayUseCloud = authenticated && proxyHop
  const settings = integrationsProIsEnabled.query
  const proSettledOff = proAccess.isSuccess && !proAccess.data
  const settingsSettledOff = settings.isSuccess && !integrationsProIsEnabled.value
  const gateFailed = proAccess.isError || settings.isError
  const checksSettled = !proAccess.isPending && !settings.isPending
  useEffect(() => {
    if (!mayUseCloud || proSettledOff || settingsSettledOff || !gateFailed || !checksSettled) {
      return
    }
    console.error('Link preview gate failed', proAccess.error ?? settings.error)
  }, [mayUseCloud, proSettledOff, settingsSettledOff, gateFailed, checksSettled, proAccess.error, settings.error])
  if (!mayUseCloud || proSettledOff || settingsSettledOff) {
    return 'off'
  }
  if (!proAccess.isSuccess || !settings.isSuccess) {
    return 'pending'
  }
  return 'cloud'
}

type PreviewFetchMode = 'pending' | 'cloud' | 'local' | 'off'

/**
 * Where a card with no stored metadata reads the page.
 * `cloud` fetches through the universal proxy. `local` is desktop and mobile when this session
 * will not proxy: the same fetch runs on the device, and it does not wait on Pro or integrations.
 * Proxy on without permission to use it stays `off`, so the device does not contact the
 * publisher directly. `pending` has not settled that permission yet.
 */
const usePreviewFetchMode = (): PreviewFetchMode => {
  const cloudPreview = useCloudLinkPreview()
  const proxyHop = useProxyHop()
  if (cloudPreview === 'pending') {
    return 'pending'
  }
  if (cloudPreview === 'cloud') {
    return 'cloud'
  }
  if (isTauri() && !proxyHop) {
    return 'local'
  }
  return 'off'
}

/**
 * Load a preview image and expose it as a blob URL.
 * The universal fetch chooses the hop: the backend proxy when this session uses it, native HTTP
 * on desktop and mobile when Use Cloud Proxy is off. That choice does not depend on which search
 * provider found the link, and it does not wait on Pro or the integrations setting. Those checks
 * gate the page fetch, which opens a URL on the user's behalf. The thumbnail is an address the
 * card already has. The card shows the bytes from a blob URL, so the webview never has to
 * allow the publisher. A browser with no cloud session cannot read those bytes across origins, so
 * it keeps the publisher URL, which an image tag can load. A missing or unsafe URL, and a failed
 * fetch, leave the placeholder. The object URL is revoked when the bytes change or the card unmounts.
 */
const useProxiedPreviewImage = (remoteUrl: string | null): string | null => {
  const fetchImage = useFetch()
  const localProviders = useLocalProviders()
  const authenticated = useServerAuthentication()
  const safeUrl = publicWebMediaUrl(remoteUrl)
  const directPublisher = !isTauri() && (localProviders || !authenticated)
  const { data: blob } = useQuery({
    queryKey: ['link-preview-image', safeUrl],
    enabled: safeUrl !== null && !directPublisher,
    retry: false,
    staleTime: 10 * 60 * 1000,
    queryFn: ({ signal }) => {
      if (!safeUrl) {
        throw new Error('Missing preview image URL')
      }
      return loadDevicePreviewImage(safeUrl, fetchImage, signal)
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
const InstantLinkPreview = ({ sourceData }: { sourceData: SourceMetadata }) => {
  const privateSources = usePrivateSources([sourceData])
  const image = useProxiedPreviewImage(privateSources ? null : (sourceData.image ?? null))
  return (
    <LinkPreview
      title={sourceData.title || getHostname(sourceData.url)}
      description={sourceData.description ?? null}
      url={sourceData.url}
      image={image}
    />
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
    return <InstantLinkPreview sourceData={sourceData} />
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

/** Passive metadata uses the preview fetch, not the search provider that found the link. */
const ProviderLinkPreview = ({ url, messageId }: Pick<LinkPreviewWidgetProps, 'url' | 'messageId'>) => {
  const mode = usePreviewFetchMode()
  if (mode !== 'cloud' && mode !== 'local') {
    return <LinkPreview title={getHostname(url)} description={null} url={url} image={null} />
  }
  return <FetchLinkPreview url={url} messageId={messageId} />
}

/** Fallback component that fetches link preview data via the message cache */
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
  const { data, isLoading, error } = useMessageCache<LinkPreviewData>({
    messageId,
    cacheKey: ['linkPreview', url],
    fetchFn: () => {
      if (fetchPreviewFn) {
        return fetchPreviewFn({ url })
      }
      return loadPreviewMetadata(url, fetchPage, acceptLanguageFor(getActiveLocale()))
    },
  })
  const image = useProxiedPreviewImage(data?.previewImageUrl ?? null)

  if (isLoading) {
    return <LinkPreviewSkeleton />
  }

  if (error || !data) {
    if (error) {
      console.warn('Link preview failed:', url)
    }
    return <LinkPreview title={getHostname(url)} description={null} url={url} image={null} />
  }

  const isEmpty = !data.title && !data.summary && !data.previewImageUrl && !data.siteName
  if (isEmpty) {
    return <LinkPreview title={getHostname(url)} description={null} url={url} image={null} />
  }

  const displayTitle = data.title || data.siteName || getHostname(url)

  return <LinkPreview title={displayTitle} description={data.summary} url={url} image={image} />
}
