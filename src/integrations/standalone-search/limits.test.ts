/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { clampContentLength, clampResultCount } from './limits'

describe('clampResultCount', () => {
  it.each([
    [undefined, 10],
    [0, 10],
    [Number.NaN, 10],
    [-5, 1],
    [3.9, 3],
    [20, 20],
    [100, 20],
  ])('clamps %p to %p', (requested, expected) => {
    expect(clampResultCount(requested)).toBe(expected)
  })
})

describe('clampContentLength', () => {
  it.each([
    [undefined, 16_000],
    [0, 1],
    [-5, 1],
    [500.7, 500],
    [64_000, 64_000],
    [1_000_000, 64_000],
  ])('clamps %p to %p', (requested, expected) => {
    expect(clampContentLength(requested)).toBe(expected)
  })
})
