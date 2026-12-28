/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useRef } from 'react'
import type { SidebarDownload } from '@/content-view/use-sidebar-webview'
import { notifyMobileSave, type MobileSave } from '@/lib/download'
import { usePageStore, type PageSession } from './page-store'

type DownloadNoticeOptions = {
  session: PageSession
  /** What the native view reports as finished, oldest first and numbered. */
  downloads: SidebarDownload[] | undefined
  /** Changes when the native view is recreated, which numbers its downloads from 1 again. */
  resetKey: unknown
  inline: boolean
  platform: MobileSave['platform']
}

/**
 * Reports each download a page's native view finished, once. A page whose own address was a file is remembered, so
 * recreating its view does not download it again. An inline page has no panel to say where a file went, so it gets the
 * app's notice card instead.
 */
export const useDownloadNotices = ({ session, downloads, resetKey, inline, platform }: DownloadNoticeOptions) => {
  const source = session.page.source
  const inlineRef = useRef(inline)
  inlineRef.current = inline
  const lastDownloadId = useRef(0)
  const lastResetKey = useRef(resetKey)
  if (lastResetKey.current !== resetKey) {
    lastResetKey.current = resetKey
    lastDownloadId.current = 0
  }
  useEffect(() => {
    for (const download of downloads ?? []) {
      if (download.id <= lastDownloadId.current) {
        continue
      }
      lastDownloadId.current = download.id
      if (source.kind === 'url' && (download.fromLoad || download.url === source.url)) {
        usePageStore.getState().update(session.id, { downloadedUrl: source.url })
      }
      if (download.saved && inlineRef.current) {
        notifyMobileSave({ name: download.name, platform })
      }
    }
  }, [downloads, source, session.id, platform])
}
