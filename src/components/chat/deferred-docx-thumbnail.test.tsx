/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { docxMime } from '@/files/transformers'
import * as attachmentStorage from '@/lib/file-blob-storage'
import { stubAppServer } from '@/test-utils/app-server'
import { expectSampleDocxPreview, waitForPreviewFrame } from '@/test-utils/docx-preview'
import { controlIntersectionObserver } from '@/test-utils/mock-intersection-observer'
import { sampleDocx } from '@/test-utils/sample-docx'
import { parseXmlWithXmlDom } from '@/test-utils/xml-dom-parser'
import { getClock } from '@/testing-library'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test'
import { FileCard } from './file-card'

const flush = () => act(async () => void (await getClock().runAllAsync()))

describe('deferred DOCX thumbnails', () => {
  parseXmlWithXmlDom()
  let visibility: ReturnType<typeof controlIntersectionObserver>
  let attachment: Mock<typeof attachmentStorage.getAttachment>

  beforeEach(async () => {
    const blob = await sampleDocx()
    stubAppServer()
    visibility = controlIntersectionObserver()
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
    visibility.restore()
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

    const [observer] = visibility.observers
    await act(async () => observer.emit(true))
    const frame = await waitForPreviewFrame(() => container.querySelector('iframe'))
    expectSampleDocxPreview(frame.srcdoc)
    expect(attachment).toHaveBeenCalledTimes(1)
    expect(attachment).toHaveBeenCalledWith('docx-1')

    await act(async () => observer.emit(false))
    rerender(card)
    await flush()
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(attachment).toHaveBeenCalledTimes(1)
  })
})
