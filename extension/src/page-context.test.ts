/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { maxPageChars, type RawPage, toPageContext, withPageContext } from './page-context'

const raw = (overrides: Partial<RawPage> = {}): RawPage => ({
  title: 'Docs',
  url: 'https://example.com/docs',
  selection: '',
  text: 'Body text',
  ...overrides,
})

describe('toPageContext', () => {
  it('uses the page text when nothing is selected', () => {
    expect(toPageContext(raw())).toEqual({
      title: 'Docs',
      url: 'https://example.com/docs',
      kind: 'page',
      text: 'Body text',
      truncated: false,
    })
  })

  it('prefers the selection over the page', () => {
    expect(toPageContext(raw({ selection: 'Just this', text: '' }))).toMatchObject({
      kind: 'selection',
      text: 'Just this',
    })
  })

  it('collapses runs of blank lines', () => {
    expect(toPageContext(raw({ text: 'a\n\n\n\n\nb' })).text).toBe('a\n\nb')
  })

  it('truncates long pages and says so', () => {
    const page = toPageContext(raw({ text: 'x'.repeat(maxPageChars + 10) }))
    expect(page.text).toHaveLength(maxPageChars)
    expect(page.truncated).toBe(true)
  })
})

describe('withPageContext', () => {
  it('leaves a question without a page unchanged', () => {
    expect(withPageContext('Hi', undefined)).toBe('Hi')
  })

  it('wraps the page before the question', () => {
    const content = withPageContext('Summarize', toPageContext(raw()))
    expect(content).toBe(
      '<page kind="page" title="Docs" url="https://example.com/docs">\nBody text\n</page>\n\nSummarize',
    )
  })

  it('escapes quotes in attributes and marks truncation', () => {
    const page = { ...toPageContext(raw({ title: 'Say "hi" & bye' })), truncated: true }
    expect(withPageContext('Q', page)).toStartWith('<page kind="page" title="Say &quot;hi&quot; &amp; bye"')
    expect(withPageContext('Q', page)).toContain('truncated="true">')
  })
})
