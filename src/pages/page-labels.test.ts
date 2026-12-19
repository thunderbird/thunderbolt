/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { pageLabels } from './page-labels'

describe('pageLabels', () => {
  it('resolves every word the driver looks up', () => {
    const labels = pageLabels()
    expect(Object.keys(labels).sort()).toEqual(
      [
        'button',
        'element',
        'field',
        'heading',
        'image',
        'link',
        'list',
        'listItem',
        'paragraph',
        'reading',
        'section',
        'table',
        'text',
      ].sort(),
    )
    expect(labels.paragraph).toBe('Paragraph')
    expect(labels.reading).toBe('Agent is reading')
  })

  it('keeps every word short enough for the native side to accept', () => {
    for (const [key, text] of Object.entries(pageLabels())) {
      expect(key.length).toBeLessThanOrEqual(32)
      expect(text.length).toBeGreaterThan(0)
      expect(text.length).toBeLessThanOrEqual(64)
    }
  })
})
