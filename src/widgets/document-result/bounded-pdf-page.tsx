/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useState } from 'react'
import { Page, type PageProps } from 'react-pdf'
import { pagePixelRatio } from '@/files/pdf-limits'

type BoundedPdfPageProps = Omit<PageProps, 'devicePixelRatio' | 'renderMode' | 'onLoadSuccess'> & {
  width: number
  /** The most pixels this page's canvas may hold. */
  maxPixels: number
}

/**
 * react-pdf's Page with its canvas kept within `maxPixels`. It loads the page without drawing it, which gives
 * the page's height at `width`, then draws it at the pixel ratio that fits.
 */
export const BoundedPdfPage = ({ maxPixels, ...props }: BoundedPdfPageProps) => {
  const [pixelRatio, setPixelRatio] = useState<number>()
  return (
    <Page
      {...props}
      renderMode={pixelRatio === undefined ? 'none' : 'canvas'}
      devicePixelRatio={pixelRatio}
      onLoadSuccess={(page) =>
        setPixelRatio(pagePixelRatio(page.width, page.height, window.devicePixelRatio, maxPixels))
      }
    />
  )
}
