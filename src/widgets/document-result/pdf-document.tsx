/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useRef, useState } from 'react'
import { Document, type DocumentProps, pdfjs } from 'react-pdf'
import { pdfDocumentOptions } from '@/files/pdf-limits'

/** How long an unmounted document's worker gets to answer its clean-up before it is stopped. */
export const pdfWorkerBackstopMs = 10_000

// Vite's `new URL(..., import.meta.url)` pattern ships the worker as its own bundle, resolved relative to the build.
pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString()

const createPdfWorker = () => pdfjs.PDFWorker.create({})

/** The part of a loaded pdfjs document the clean-up uses. */
type LoadedPdf = { loadingTask: { destroy(): Promise<void> } }

/**
 * The app's pdfjs options with a worker of the caller's own, and the `onLoad` to pass the loaded document to. After
 * unmount the worker is stopped once the document's clean-up is done, which needs the worker to answer and is what
 * unloads the PDF's fonts, or at {@link pdfWorkerBackstopMs} if a worker busy with the PDF never does. `options` is
 * undefined until the worker exists.
 */
export const usePdfDocumentOptions = <Worker extends { destroy(): void }>(createWorker: () => Worker) => {
  const [options, setOptions] = useState<typeof pdfDocumentOptions & { worker: Worker }>()
  const loaded = useRef<LoadedPdf>(undefined)
  useEffect(() => {
    const worker = createWorker()
    setOptions({ ...pdfDocumentOptions, worker })
    return () => {
      const backstop = new Promise<void>((resolve) => setTimeout(resolve, pdfWorkerBackstopMs))
      // The same clean-up react-pdf starts on unmount: pdfjs hands every caller one promise.
      void Promise.race([loaded.current?.loadingTask.destroy(), backstop]).finally(() => worker.destroy())
    }
  }, [createWorker])
  const onLoad = (pdf: LoadedPdf) => {
    loaded.current = pdf
  }
  return { options, onLoad }
}

/**
 * react-pdf's Document with the app's limits and a pdfjs worker of its own. react-pdf's clean-up asks the worker to
 * finish and waits for an answer a worker busy with a hostile PDF never gives, so without this the worker would run on
 * after the document is gone.
 */
export const PdfDocument = ({ onLoadSuccess, ...props }: Omit<DocumentProps, 'options'>) => {
  const { options, onLoad } = usePdfDocumentOptions(createPdfWorker)
  if (!options) {
    return null
  }
  return (
    <Document
      {...props}
      options={options}
      onLoadSuccess={(pdf) => {
        onLoad(pdf)
        onLoadSuccess?.(pdf)
      }}
    />
  )
}
