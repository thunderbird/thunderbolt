/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { docxMime, pptxMime, xlsmMime, xlsxMime } from '@/files/transformers'
import { withoutBidiControls } from '@/lib/safe-file-name'
import { FileSpreadsheet, FileText, Presentation, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { DeferredPdfThumbnail } from './deferred-pdf-thumbnail'
import { DeferredDocxThumbnail } from './deferred-docx-thumbnail'
import { ImageThumbnail } from './image-thumbnail'
import { MarkdownThumbnail } from './markdown-thumbnail'
import { isTextualAttachment, TextSnippet } from './text-snippet'

type FileCardProps = {
  localFileId: string
  filename: string
  mimeType: string
  /** When set, the card is clickable to open the file (sent message in chat). */
  onOpen?: () => void
  /** When set, shows a remove affordance (pending composer attachment). */
  onRemove?: () => void
  /** Non-native delivery mode applied by remediation — shown as a small badge for transparency. */
  deliverAs?: 'text' | 'images'
  /** Alternative delivery modes this file can be resent as (renders a resend control). */
  resendTargets?: readonly ('text' | 'images')[]
  /** Re-deliver this file as the chosen mode and re-run the turn. */
  onResend?: (target: 'text' | 'images') => void
  /** A control in the top-right corner, such as a download button. */
  action?: ReactNode
  /** A short line under the card, such as why the file can't be opened here. */
  note?: ReactNode
}

/** The icon a card shows while it has no preview, by file type. */
const placeholderIcons = new Map([
  [pptxMime, Presentation],
  [xlsxMime, FileSpreadsheet],
  [xlsmMime, FileSpreadsheet],
])

/** Human label for a non-native delivery mode. */
const deliverAsLabel = {
  text: msg`Sent as text`,
  images: msg`Sent as images`,
} satisfies Record<'text' | 'images', MessageDescriptor>

/** Label for a resend control option. A whole message per mode rather than the
 *  mode name interpolated into "Resend as …" — a bare noun dropped into a
 *  translated frame gets the grammar wrong in most languages. */
const resendAsLabel = {
  text: msg`Resend as text`,
  images: msg`Resend as images`,
} satisfies Record<'text' | 'images', MessageDescriptor>

/** Short type badge from the file extension, falling back to the mime type. */
const typeBadge = (filename: string, mimeType: string): string => {
  const ext = filename.includes('.') ? filename.split('.').pop()?.toUpperCase() : undefined
  if (ext && ext.length > 0 && ext.length <= 4) {
    return ext
  }
  return mimeType === 'application/pdf' ? 'PDF' : 'FILE'
}

/**
 * Claude-Desktop-style attachment card: a first-page preview thumbnail with a
 * type badge + filename overlaid along the bottom. Used for pending composer
 * attachments (`onRemove`) and for sent attachments in chat (`onOpen`). The
 * PDF and DOCX thumbnails load when the card approaches the viewport.
 */
export const FileCard = ({
  localFileId,
  filename: rawFilename,
  mimeType,
  onOpen,
  onRemove,
  deliverAs,
  resendTargets,
  onResend,
  action,
  note,
}: FileCardProps) => {
  const { i18n, t } = useLingui()
  const filename = withoutBidiControls(rawFilename)
  const ext = filename.split('.').pop()?.toLowerCase()
  const PlaceholderIcon = placeholderIcons.get(mimeType) ?? FileText
  const isPdf = mimeType === 'application/pdf'
  const isImage = mimeType.startsWith('image/')
  const isMarkdown = mimeType === 'text/markdown' || ext === 'md' || ext === 'markdown'
  const isDocx = mimeType === docxMime
  // Plain text (txt / csv / …) gets the raw mini-page; md and docx get formatted thumbnails.
  const isPlainText = !isPdf && !isImage && !isMarkdown && !isDocx && isTextualAttachment(filename, mimeType)

  const preview = (
    <div className="relative flex h-36 w-28 items-center justify-center overflow-hidden rounded-xl border bg-muted [--thumb-scale:0.2333] sm:h-44 sm:w-36 sm:[--thumb-scale:0.3]">
      {/* Placeholder shown until (and unless) a real preview renders on top. */}
      <PlaceholderIcon className="size-7 text-muted-foreground sm:size-8" aria-hidden="true" />
      {isPdf && <DeferredPdfThumbnail localFileId={localFileId} />}
      {isImage && <ImageThumbnail localFileId={localFileId} alt={filename} />}
      {isMarkdown && <MarkdownThumbnail localFileId={localFileId} />}
      {isDocx && <DeferredDocxThumbnail localFileId={localFileId} title={filename} />}
      {isPlainText && <TextSnippet localFileId={localFileId} />}
      {deliverAs && (
        <span className="absolute left-1.5 top-1.5 rounded bg-black/65 px-1.5 py-px text-[length:var(--font-size-xs)] font-medium text-white">
          {i18n._(deliverAsLabel[deliverAs])}
        </span>
      )}
      <div className="absolute inset-x-0 bottom-0 flex items-center gap-1.5 bg-gradient-to-t from-black/65 to-transparent px-2 pb-1.5 pt-5">
        <span className="shrink-0 rounded bg-white/90 px-1 py-px text-[length:var(--font-size-xs)] font-semibold text-black">
          {typeBadge(filename, mimeType)}
        </span>
        <span className="min-w-0 truncate text-[length:var(--font-size-xs)] text-white">{filename}</span>
      </div>
    </div>
  )

  return (
    <div className="group relative">
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          title={filename}
          className="cursor-pointer rounded-xl outline-none transition hover:ring-2 hover:ring-ring focus-visible:ring-2 focus-visible:ring-ring"
        >
          {preview}
        </button>
      ) : (
        preview
      )}
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={t`Remove ${filename}`}
          className="absolute -right-1.5 -top-1.5 cursor-pointer rounded-full border bg-background p-0.5 text-muted-foreground shadow-sm hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      )}
      {action && <div className="absolute right-0 top-0">{action}</div>}
      {note && <p className="mt-1 w-28 text-[length:var(--font-size-xs)] text-muted-foreground sm:w-36">{note}</p>}
      {onResend && resendTargets && resendTargets.length > 0 && (
        <div className="mt-1 flex flex-wrap items-center justify-end gap-1">
          {resendTargets.map((target) => (
            <button
              key={target}
              type="button"
              onClick={() => onResend(target)}
              className="cursor-pointer rounded-md px-1.5 py-0.5 text-[length:var(--font-size-xs)] text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {i18n._(resendAsLabel[target])}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
