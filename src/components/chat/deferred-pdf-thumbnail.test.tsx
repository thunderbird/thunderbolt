/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as attachmentStorage from '@/lib/file-blob-storage'
import { stubAppServer } from '@/test-utils/app-server'
import { controlIntersectionObserver } from '@/test-utils/mock-intersection-observer'
import { waitForElement } from '@/test-utils/powersync-reactivity-test'
import { getClock } from '@/testing-library'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test'
import { FileCard } from './file-card'

const flush = () => act(async () => void (await getClock().runAllAsync()))

describe('deferred PDF thumbnails', () => {
  let visibility: ReturnType<typeof controlIntersectionObserver>
  let attachment: Mock<typeof attachmentStorage.getAttachment>

  beforeEach(() => {
    visibility = controlIntersectionObserver()
    attachment = spyOn(attachmentStorage, 'getAttachment').mockResolvedValue(null)
  })

  afterEach(() => {
    cleanup()
    visibility.restore()
    mock.restore()
  })

  it('keeps offscreen file actions usable without reading or decoding the PDF', async () => {
    const onOpen = mock()
    const onRemove = mock()
    const onResend = mock()
    render(
      <FileCard
        localFileId="offscreen-pdf"
        filename="report.pdf"
        mimeType="application/pdf"
        onOpen={onOpen}
        onRemove={onRemove}
        onResend={onResend}
        resendTargets={['text']}
      />,
    )
    await flush()

    expect(visibility.observers).toHaveLength(1)
    expect(visibility.observers[0].rootMargin).toBe('300px 0px')
    expect(attachment).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTitle('report.pdf'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove report.pdf' }))
    fireEvent.click(screen.getByRole('button', { name: 'Resend as text' }))
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(onResend).toHaveBeenCalledWith('text')
  })

  it('loads once near the viewport and retains the preview after scrolling away', async () => {
    stubAppServer()
    const card = <FileCard localFileId="visible-pdf" filename="report.pdf" mimeType="application/pdf" />
    const { rerender, unmount } = render(card)
    await flush()
    expect(attachment).not.toHaveBeenCalled()

    const [observer] = visibility.observers
    await act(async () => observer.emit(true))
    await waitForElement(() => (attachment.mock.calls.length ? document.body : null))
    expect(attachment).toHaveBeenCalledTimes(1)
    expect(attachment).toHaveBeenCalledWith('visible-pdf')
    expect(observer.disconnect).toHaveBeenCalledTimes(1)

    await act(async () => observer.emit(false))
    rerender(card)
    await flush()
    expect(attachment).toHaveBeenCalledTimes(1)

    unmount()
    expect(observer.disconnect).toHaveBeenCalledTimes(2)
  })
})
