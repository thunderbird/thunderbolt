/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { docxMime } from '@/files/transformers'
import * as attachmentStorage from '@/lib/file-blob-storage'
import { stubAppServer } from '@/test-utils/app-server'
import { expectSampleDocxPreview, waitForPreviewFrame } from '@/test-utils/docx-preview'
import { sampleDocx } from '@/test-utils/sample-docx'
import { parseXmlWithXmlDom } from '@/test-utils/xml-dom-parser'
import { getClock } from '@/testing-library'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test'
import { FileCard } from './file-card'

const observers: VisibilityObserver[] = []

class VisibilityObserver implements IntersectionObserver {
  readonly disconnect = mock()
  readonly root = null
  readonly rootMargin = ''
  readonly scrollMargin = '0px'
  readonly thresholds = []
  readonly takeRecords = () => []
  readonly unobserve = mock()
  private readonly callback: IntersectionObserverCallback
  private target?: Element

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
    observers.push(this)
  }

  observe(target: Element) {
    this.target = target
  }

  emit(isIntersecting: boolean) {
    this.callback([{ isIntersecting, target: this.target } as IntersectionObserverEntry], this)
  }
}

const flush = () => act(async () => void (await getClock().runAllAsync()))

describe('deferred DOCX thumbnails', () => {
  parseXmlWithXmlDom()
  let originalObserver: typeof IntersectionObserver
  let attachment: Mock<typeof attachmentStorage.getAttachment>

  beforeEach(async () => {
    const blob = await sampleDocx()
    stubAppServer()
    originalObserver = globalThis.IntersectionObserver
    globalThis.IntersectionObserver = VisibilityObserver
    attachment = spyOn(attachmentStorage, 'getAttachment').mockResolvedValue({
      id: 'docx-1',
      filename: 'report.docx',
      mimeType: docxMime,
      size: blob.size,
      createdAt: 0,
      blob,
    })
  })

  afterEach(() => {
    cleanup()
    globalThis.IntersectionObserver = originalObserver
    observers.length = 0
    mock.restore()
  })

  it('does not read a DOCX that has not come on screen, and keeps its card usable', async () => {
    const onOpen = mock()
    render(<FileCard localFileId="docx-1" filename="report.docx" mimeType={docxMime} onOpen={onOpen} />)
    await flush()

    expect(attachment).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTitle('report.docx'))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('reads the DOCX once it comes near the viewport and keeps the preview after it scrolls away', async () => {
    const card = <FileCard localFileId="docx-1" filename="report.docx" mimeType={docxMime} />
    const { container, rerender } = render(card)
    await flush()
    expect(attachment).not.toHaveBeenCalled()

    await act(async () => observers[0].emit(true))
    const frame = await waitForPreviewFrame(() => container.querySelector('iframe'))
    expectSampleDocxPreview(frame.srcdoc)
    expect(attachment).toHaveBeenCalledTimes(1)
    expect(attachment).toHaveBeenCalledWith('docx-1')

    await act(async () => observers[0].emit(false))
    rerender(card)
    await flush()
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(attachment).toHaveBeenCalledTimes(1)
  })
})
