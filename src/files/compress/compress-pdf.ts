/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** What the compression worker answers: the re-saved PDF, or why pdf-lib could not read it. */
export type CompressPdfReply = { bytes: Uint8Array } | { error: string }

/** The part of a Worker {@link compressPdf} uses, so a test can hand it one that never answers. */
export type CompressPdfWorker = {
  onmessage: ((event: MessageEvent<CompressPdfReply>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  postMessage: (data: ArrayBuffer, transfer: Transferable[]) => void
  terminate: () => void
}

/** How long re-saving a PDF may take before its worker is stopped and the original is kept. */
export const compressPdfTimeoutMs = 15_000

const createCompressPdfWorker = (): CompressPdfWorker =>
  new Worker(new URL('./compress-pdf.worker.ts', import.meta.url), { type: 'module' })

/**
 * Best-effort, lossless PDF shrink: re-save through pdf-lib with object streams.
 * This drops unreferenced objects and incremental-update cruft and compresses
 * the object structure — a real win for structure-heavy or repeatedly-edited
 * PDFs, a no-op for already-optimized or image-dominated ones (pdf-lib does not
 * recompress embedded images). Returns the smaller blob or `null` when the
 * re-save isn't smaller, so the caller keeps the original. Text, fonts, and
 * images are preserved exactly. A digitally signed PDF also returns `null`,
 * since re-saving it would break the signature.
 *
 * pdf-lib runs in a worker of its own. A worker still busy after {@link compressPdfTimeoutMs} is stopped, and the
 * attempt fails.
 */
export const compressPdf = async (
  blob: Blob,
  createWorker: () => CompressPdfWorker = createCompressPdfWorker,
): Promise<Blob | null> => {
  const data = await blob.arrayBuffer()
  const worker = createWorker()
  const reply = Promise.withResolvers<Uint8Array>()
  worker.onmessage = ({ data }) => ('bytes' in data ? reply.resolve(data.bytes) : reply.reject(new Error(data.error)))
  worker.onerror = (event) => reply.reject(new Error(event.message))
  const timer = setTimeout(
    () =>
      reply.reject(
        new Error(`Compressing this PDF took over ${compressPdfTimeoutMs / 1000} seconds, so it was stopped.`),
      ),
    compressPdfTimeoutMs,
  )
  try {
    worker.postMessage(data, [data])
    const out = new Blob([new Uint8Array(await reply.promise)], { type: 'application/pdf' })
    return out.size < blob.size ? out : null
  } finally {
    clearTimeout(timer)
    worker.terminate()
  }
}
