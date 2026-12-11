/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useOnScreen } from '@/hooks/use-on-screen'
import { useRef } from 'react'
import { DocxThumbnail } from './docx-thumbnail'

/** Read and parse a DOCX only once its card is near the viewport, and keep the preview after it scrolls away. */
export const DeferredDocxThumbnail = ({ localFileId, title }: { localFileId: string; title: string }) => {
  const ref = useRef<HTMLDivElement>(null)
  const isOnScreen = useOnScreen(ref)

  return (
    <div ref={ref} className="pointer-events-none absolute inset-0">
      {isOnScreen && <DocxThumbnail localFileId={localFileId} title={title} />}
    </div>
  )
}
