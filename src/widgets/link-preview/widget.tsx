/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { usePrivateSources } from '@/components/chat/private-sources-context'
import { Card, CardHeader } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { useHttpClient } from '@/contexts'
import { useMessageCache } from '@/hooks/use-message-cache'
import { fetchLinkPreview, fetchPreviewImage } from '@/integrations/thunderbolt-pro/api'
import { publicWebMediaUrl } from '@/integrations/standalone-search/url-policy'
import { useServerAuthentication } from '@/hooks/use-local-providers'
import { useSettings } from '@/hooks/use-settings'
import { useQuery } from '@tanstack/react-query'
import { hasProAccess } from '@/integrations/thunderbolt-pro/utils'
import { findSourceByIndex } from '@/lib/source-utils'
import { isTauri } from '@/lib/platform'
import { useSearchProviderStore } from '@/stores/search-provider-store'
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
 * Whether a passive preview may contact Thunderbolt Cloud.
 * Auto and Cloud selections do, and only for a signed-in Pro user with integrations enabled.
 * A chosen connection never falls through to Cloud.
 * `pending` means an input that could still allow Cloud has not settled. A known no
 * (signed out, integrations off, no Pro access) is `off` even if another check failed.
 */
const useCloudLinkPreview = (): CloudLinkPreview => {
  const authenticated = useServerAuthentication()
  const { integrationsProIsEnabled } = useSettings({ integrations_pro_is_enabled: false })
  const proAccess = useQuery({ queryKey: ['pro-access'], queryFn: hasProAccess })
  const selection = useSearchProviderStore((state) => state.selection)
  const mayUseCloud = (selection === 'auto' || selection === 'cloud') && authenticated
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

/**
 * Load a preview image and expose it as a blob URL.
 * Cloud previews come from the backend, under the same gate as preview metadata.
 * On desktop and mobile, every other settled card loads the bytes on the device: the webview
 * blocks a publisher URL in an image tag, and the address is not sent to Thunderbolt.
 * The browser keeps the publisher URL, which an image tag can load. While the gate is still
 * loading, the card keeps the placeholder so a Cloud user does not hit the publisher first.
 * A missing or unsafe URL, and a failed fetch, leave the placeholder. The object URL is revoked
 * when the bytes change or the card unmounts.
 */
const useProxiedPreviewImage = (remoteUrl: string | null): string | null => {
  const httpClient = useHttpClient()
  const cloudPreview = useCloudLinkPreview()
  const safeUrl = publicWebMediaUrl(remoteUrl)
  const onDevice = cloudPreview === 'off' && isTauri()
  const { data: blob } = useQuery({
    queryKey: ['link-preview-image', onDevice ? 'device' : 'cloud', safeUrl],
    enabled: safeUrl !== null && (cloudPreview === 'cloud' || onDevice),
    retry: false,
    staleTime: 10 * 60 * 1000,
    queryFn: () => {
      if (!safeUrl) {
        throw new Error('Missing preview image URL')
      }
      if (cloudPreview === 'cloud') {
        return fetchPreviewImage(safeUrl, httpClient)
      }
      return loadDevicePreviewImage(safeUrl)
    },
  })
  const [src, setSrc] = useState<string | null>(null)
  const showBlob = cloudPreview === 'cloud' || onDevice
  useEffect(() => {
    if (!showBlob || !blob) {
      setSrc(null)
      return
    }
    const objectUrl = URL.createObjectURL(blob)
    setSrc(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [blob, showBlob])
  if (cloudPreview === 'pending') {
    return null
  }
  if (!showBlob) {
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

/** Passive previews follow the same provider choice as web tools and never silently use a different server. */
const ProviderLinkPreview = ({ url, messageId }: Pick<LinkPreviewWidgetProps, 'url' | 'messageId'>) => {
  const cloudPreview = useCloudLinkPreview()
  if (cloudPreview !== 'cloud') {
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
  const httpClient = useHttpClient()
  const { data, isLoading, error } = useMessageCache<LinkPreviewData>({
    messageId,
    cacheKey: ['linkPreview', url],
    fetchFn: () => {
      if (fetchPreviewFn) {
        return fetchPreviewFn({ url })
      }
      return fetchLinkPreview({ url }, httpClient)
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
