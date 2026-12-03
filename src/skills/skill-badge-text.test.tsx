/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { render } from '@testing-library/react'

import { mayContainSkillToken, replaceSkillTokens } from './skill-badge-text'

const labels = new Map([
  ['weather', 'Weather'],
  ['research', 'Research'],
])

const renderReplaced = (text: string) => render(<p>{replaceSkillTokens(text, labels)}</p>)

describe('mayContainSkillToken', () => {
  it('detects a slash token at the start or after whitespace', () => {
    expect(mayContainSkillToken('/weather today')).toBe(true)
    expect(mayContainSkillToken('use /weather')).toBe(true)
  })

  it('ignores plain text and mid-word slashes', () => {
    expect(mayContainSkillToken('no skills here')).toBe(false)
    expect(mayContainSkillToken('and/or')).toBe(false)
  })
})

describe('replaceSkillTokens', () => {
  it('renders known skills as badges and keeps the surrounding text', () => {
    const { container } = renderReplaced('/weather then /research the forecast')

    const badges = [...container.querySelectorAll('[data-slot="skill-badge"]')].map((badge) => badge.textContent)
    expect(badges).toEqual(['Weather', 'Research'])
    expect(container.textContent).toBe('Weather then Research the forecast')
  })

  it('leaves unknown slugs as plain text', () => {
    const { container } = renderReplaced('/nope and /weather')

    expect(container.querySelectorAll('[data-slot="skill-badge"]')).toHaveLength(1)
    expect(container.textContent).toBe('/nope and Weather')
  })

  it('keeps turning <br> into line breaks around a badge', () => {
    const { container } = renderReplaced('/weather first<br>second')

    expect(container.querySelectorAll('[data-slot="skill-badge"]')).toHaveLength(1)
    expect(container.querySelectorAll('br')).toHaveLength(1)
    expect(container.textContent).not.toContain('<br>')
  })

  it('returns children untouched when no skills are known', () => {
    expect(replaceSkillTokens('/weather', new Map())).toBe('/weather')
  })
})
