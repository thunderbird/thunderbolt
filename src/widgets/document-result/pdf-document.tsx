/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createContext, useEffect, useRef, useState } from 'react'
import { Document, type DocumentProps, pdfjs } from 'react-pdf'
import { pdfDocumentOptions } from '@/files/pdf-limits'
import { createPdfRenderer, pdfWorkerUrl, removePdfFonts } from '@/files/pdf-workers'

/** How long an unmounted document's worker gets to answer its clean-up before it is stopped. */
export const pdfWorkerBackstopMs = 10_000

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl

const createPdfWorker = () => pdfjs.PDFWorker.create({})

/**
 * Runs the jobs it is given one at a time, in order. A job that fails hands its turn to the next. Jobs handle the
 * failures they expect, so a failure that reaches the queue is logged.
 */
export const createPdfPageQueue = () => {
  let last = Promise.resolve()
  return (job: () => Promise<void>) => {
    last = last.then(job).catch((error) => console.error('Drawing or reading a PDF page failed', error))
  }
}

/** The queue the pages of the enclosing {@link PdfDocument} take turns in to draw. Outside one, a page draws at once. */
export const PdfPageQueue = createContext<ReturnType<typeof createPdfPageQueue>>((job) => void job())

/** The part of a loaded pdfjs document the clean-up uses. */
type LoadedPdf = { loadingTask: { docId: string; destroy(): Promise<void> } }

/**
 * The app's pdfjs options with a worker and a renderer of the caller's own, and the `onLoad` to pass the loaded
 * document to. On unmount the renderer is stopped at once, ending any page it was drawing. The worker is stopped once
 * the document's clean-up is done, which needs the worker to answer and is what unloads the PDF's fonts, or at
 * {@link pdfWorkerBackstopMs} if a worker busy with the PDF never does; its fonts are then unloaded here. `options` is
 * undefined until the workers exist.
 */
export const usePdfDocumentOptions = <
  Worker extends { promise: Promise<unknown>; destroy(): void },
  Renderer extends { terminate(): void },
>(
  createWorker: () => Worker,
  createRenderer: () => Renderer,
) => {
  const [options, setOptions] = useState<typeof pdfDocumentOptions & { worker: Worker; renderer: Renderer }>()
  const loaded = useRef<LoadedPdf>(undefined)
  useEffect(() => {
    // The renderer first: if it fails to start, no worker is left running.
    const renderer = createRenderer()
    const worker = createWorker()
    // A worker stopped before react-pdf opened the document with it fails its promise, which nothing else reads.
    worker.promise.catch(() => {})
    setOptions({ ...pdfDocumentOptions, worker, renderer })
    return () => {
      renderer.terminate()
      const pdf = loaded.current
      const backstop = new Promise<void>((resolve) => setTimeout(resolve, pdfWorkerBackstopMs))
      // The same clean-up react-pdf starts on unmount: pdfjs hands every caller one promise. A clean-up that fails
      // still stops the worker, and has no one to report to.
      Promise.race([pdf?.loadingTask.destroy(), backstop])
        .finally(() => {
          worker.destroy()
          if (pdf) {
            removePdfFonts(pdf.loadingTask.docId)
          }
        })
        .catch(() => {})
    }
  }, [createWorker, createRenderer])
  const onLoad = (pdf: LoadedPdf) => {
    loaded.current = pdf
  }
  return { options, onLoad }
}

/**
 * react-pdf's Document with the app's limits, and a pdfjs worker and renderer of its own. react-pdf's clean-up asks the
 * worker to finish and waits for an answer a worker busy with a PDF never gives, and pdfjs never stops a renderer it did
 * not start, so without this both would run on after the document is gone. The pages draw in the renderer, one at a
 * time, when they are drawn by `BoundedPdfPage`: pdfjs decodes the whole of each page it works on, so pages drawn all
 * at once hold all their decoded contents at once. `suspense={false}` keeps the `loading` and `error` props working.
 */
export const PdfDocument = ({ onLoadSuccess, ...props }: Omit<DocumentProps, 'options' | 'suspense'>) => {
  const { options, onLoad } = usePdfDocumentOptions(createPdfWorker, createPdfRenderer)
  const [queue] = useState(createPdfPageQueue)
  if (!options) {
    return null
  }
  return (
    <PdfPageQueue.Provider value={queue}>
      <Document
        {...props}
        suspense={false}
        options={options}
        onLoadSuccess={(pdf) => {
          onLoad(pdf)
          onLoadSuccess?.(pdf)
        }}
      />
    </PdfPageQueue.Provider>
  )
}
