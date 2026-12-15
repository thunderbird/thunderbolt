/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useShowSideview } from '@/content-view/context'
import type { AttachmentData } from '@/types'
import { buildDocumentSideviewId } from '@/types/citation'
import { FileCard } from './file-card'

/**
 * Files on an assistant message, such as the images an imported ChatGPT conversation generated. Assistant replies the
 * app streams carry files as `created_files` instead, so this only shows attachment parts that arrived with imported
 * history. Laid out at the start of the reply, mirroring the user bubble's row at the end.
 */
export const AssistantAttachments = ({ attachments }: { attachments: readonly AttachmentData[] }) => {
  const showSideview = useShowSideview()
  return (
    <div className="mt-6 flex max-w-3/4 flex-wrap gap-2 px-4">
      {attachments.map(({ localFileId, filename, mimeType }) => (
        <FileCard
          key={localFileId}
          localFileId={localFileId}
          filename={filename}
          mimeType={mimeType}
          onOpen={
            showSideview
              ? () => showSideview('local-file', buildDocumentSideviewId({ fileId: localFileId, fileName: filename }))
              : undefined
          }
        />
      ))}
    </div>
  )
}
