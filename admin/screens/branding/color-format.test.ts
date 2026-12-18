/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { colorFormatOf, formatColor, hslaToRgba, parseColor, rgbaToHsla } from './color-format'

describe('colorFormatOf', () => {
  it('reads the notation a value is written in, hex for anything else', () => {
    expect(colorFormatOf('rgb(1 2 3)')).toBe('rgb')
    expect(colorFormatOf('RGBA(1, 2, 3, 0.5)')).toBe('rgb')
    expect(colorFormatOf('hsl(0 0% 0%)')).toBe('hsl')
    expect(colorFormatOf('#fff')).toBe('hex')
    expect(colorFormatOf('oklch(0.5 0.1 20)')).toBe('hex')
    expect(colorFormatOf(undefined)).toBe('hex')
  })
})

describe('rgbaToHsla / hslaToRgba', () => {
  it('round trips a color', () => {
    const rgba = { r: 200, g: 100, b: 50, a: 0.5 }
    const back = hslaToRgba(rgbaToHsla(rgba))
    expect(back.r).toBeCloseTo(200, 5)
    expect(back.g).toBeCloseTo(100, 5)
    expect(back.b).toBeCloseTo(50, 5)
    expect(back.a).toBe(0.5)
  })

  it('gives a gray no saturation', () => {
    expect(rgbaToHsla({ r: 128, g: 128, b: 128, a: 1 }).s).toBe(0)
  })
})

describe('parseColor', () => {
  it('parses a valid color to HSLA', () => {
    const color = parseColor('#ff0000')
    expect(color?.h).toBeCloseTo(0, 5)
    expect(color?.s).toBeCloseTo(100, 5)
    expect(color?.l).toBeCloseTo(50, 5)
    expect(color?.a).toBe(1)
  })

  it('is undefined when unset or unevaluable', () => {
    expect(parseColor(undefined)).toBeUndefined()
    expect(parseColor('')).toBeUndefined()
    expect(parseColor('rgb(none 0 0)')).toBeUndefined()
  })
})

describe('formatColor', () => {
  const red = { h: 0, s: 100, l: 50, a: 1 }
  const translucent = { ...red, a: 0.5 }

  it('writes hex, adding alpha bytes only when not opaque', () => {
    expect(formatColor(red, 'hex')).toBe('#ff0000')
    expect(formatColor(translucent, 'hex')).toBe('#ff000080')
  })

  it('writes rgb with a slash alpha when not opaque', () => {
    expect(formatColor(red, 'rgb')).toBe('rgb(255 0 0)')
    expect(formatColor(translucent, 'rgb')).toBe('rgb(255 0 0 / 0.5)')
  })

  it('writes hsl with a slash alpha when not opaque', () => {
    expect(formatColor(red, 'hsl')).toBe('hsl(0 100% 50%)')
    expect(formatColor(translucent, 'hsl')).toBe('hsl(0 100% 50% / 0.5)')
  })
})

describe('unvalidated and out-of-range colors', () => {
  it('does not evaluate text that is not a valid color', () => {
    expect(parseColor('#12345')).toBeUndefined()
    expect(parseColor('foo(1 2 3)')).toBeUndefined()
  })

  it('clamps channels so a hex stays well formed', () => {
    expect(formatColor({ h: 0, s: 150, l: 50, a: 1 }, 'hex')).toMatch(/^#[0-9a-f]{6}$/)
  })
})
