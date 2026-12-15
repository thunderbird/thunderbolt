/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { PreviewLoadErrorNotice } from './preview-load-error-notice'

describe('PreviewLoadErrorNotice', () => {
  afterEach(cleanup)

  it('says why the page failed and tries again', () => {
    const onRetry = mock()
    render(<PreviewLoadErrorNotice error="certificate" onRetry={onRetry} />)

    expect(screen.getByRole('alert').textContent).toContain('This site’s certificate isn’t valid')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('offers no retry for a page that would fail the same way', () => {
    render(<PreviewLoadErrorNotice error="dangerous" onRetry={mock()} />)

    expect(screen.getByRole('alert').textContent).toContain('This site may be harmful')
    expect(screen.queryByRole('button')).toBeNull()
  })
})
