/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import type { DragEvent } from 'react'
import { ImageUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import { brandingLogoMaxBytes, brandingLogoTypes } from '@shared/branding'

export type LogoFile = { src: string; name: string; size: number }

type LogoUploadProps = {
  id: string
  label: string
  /** The surface the logo sits on in the app, so the preview shows it the same way. */
  mode: 'light' | 'dark'
  file?: LogoFile
  onSelect?: (file: File) => void
  onRemove?: () => void
}

/** Dropping a file on a tile chooses it, as the file input does. */
const dropHandlers = (onSelect?: (file: File) => void) => ({
  onDragOver: (event: DragEvent) => event.preventDefault(),
  onDrop: (event: DragEvent) => {
    event.preventDefault()
    const dropped = event.dataTransfer.files[0]
    if (dropped) {
      onSelect?.(dropped)
    }
  },
})

export const logoAccept = Object.keys(brandingLogoTypes).join(',')

const backdropClass = { light: 'bg-white', dark: 'bg-neutral-900' } as const

/** One logo slot: a drop area while empty, a preview with Replace and Remove once a file is chosen. */
export const LogoUpload = ({ id, label, mode, file, onSelect, onRemove }: LogoUploadProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const maxSize = formatters.fileSize(brandingLogoMaxBytes)

  const input = (
    <input
      id={id}
      aria-label={t`Upload ${label}`}
      type="file"
      accept={logoAccept}
      onChange={(event) => {
        const chosen = event.target.files?.[0]
        if (chosen) {
          onSelect?.(chosen)
        }
      }}
      className="sr-only"
    />
  )

  return (
    <div className="flex flex-col gap-2">
      <span className="text-base text-foreground">{label}</span>
      {file ? (
        <div className="flex flex-col gap-3 rounded-xl border border-border p-3" {...dropHandlers(onSelect)}>
          <div className={cn('flex h-20 items-center justify-center rounded-lg px-4', backdropClass[mode])}>
            <img src={file.src} alt={label} className="max-h-12 max-w-full object-contain" />
          </div>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">{file.name}</p>
              <p className="text-[length:var(--font-size-xs)] text-muted-foreground">
                {formatters.fileSize(file.size)}
              </p>
            </div>
            <Button variant="outline" size="sm" asChild className="has-[:focus-visible]:border-border-strong">
              <label htmlFor={id} className="cursor-pointer">
                <Trans>Replace</Trans>
                {input}
              </label>
            </Button>
            <Button variant="ghost" size="sm" aria-label={t`Remove ${label}`} onClick={onRemove}>
              <Trans>Remove</Trans>
            </Button>
          </div>
        </div>
      ) : (
        <label
          htmlFor={id}
          {...dropHandlers(onSelect)}
          className="flex h-[8.5rem] cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-border px-4 text-center transition-colors hover:border-border-strong hover:bg-accent/40 has-[:focus-visible]:border-ring"
        >
          <ImageUp className="size-[var(--icon-size-default)] text-muted-foreground" aria-hidden />
          <span className="text-sm">
            <Trans>
              Drop an image or <span className="font-medium text-primary underline-offset-4">browse</span>
            </Trans>
          </span>
          <span className="text-[length:var(--font-size-xs)] text-muted-foreground">
            <Trans>SVG, PNG, WebP or JPEG, up to {maxSize}</Trans>
          </span>
          {input}
        </label>
      )}
    </div>
  )
}
