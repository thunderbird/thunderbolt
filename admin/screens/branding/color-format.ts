/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HslaColor, RgbaColor } from 'react-colorful'
import { isCssColor, toRgba } from '@shared/branding'

export const colorFormats = ['hex', 'rgb', 'hsl'] as const

export type ColorFormat = (typeof colorFormats)[number]

/** Whether a string names a supported color format. */
export const isColorFormat = (value: string): value is ColorFormat => colorFormats.includes(value as ColorFormat)

/** Where the picker starts when the field is unset or holds a color it can't evaluate. */
export const neutralColor: HslaColor = { h: 0, s: 0, l: 50, a: 1 }

/** The format a value is written in; hex for anything the picker can't write back, such as `oklch()`. */
export const colorFormatOf = (value?: string): ColorFormat => {
  const lower = value?.toLowerCase() ?? ''
  if (lower.startsWith('rgb')) {
    return 'rgb'
  }
  if (lower.startsWith('hsl')) {
    return 'hsl'
  }
  return 'hex'
}

/** RGB channels 0..255 to HSL (hue in degrees, saturation and lightness 0..100). */
export const rgbaToHsla = ({ r, g, b, a }: RgbaColor): HslaColor => {
  const [red, green, blue] = [r / 255, g / 255, b / 255]
  const max = Math.max(red, green, blue)
  const min = Math.min(red, green, blue)
  const lightness = (max + min) / 2
  const delta = max - min
  if (delta === 0) {
    return { h: 0, s: 0, l: lightness * 100, a }
  }
  const saturation = delta / (1 - Math.abs(2 * lightness - 1))
  const sector =
    max === red
      ? ((green - blue) / delta + 6) % 6
      : max === green
        ? (blue - red) / delta + 2
        : (red - green) / delta + 4
  return { h: sector * 60, s: saturation * 100, l: lightness * 100, a }
}

/** HSL to RGB channels 0..255, unrounded so a round trip keeps what was typed. */
export const hslaToRgba = ({ h, s, l, a }: HslaColor): RgbaColor => {
  const saturation = s / 100
  const lightness = l / 100
  const channel = (n: number) => {
    const k = (n + h / 30) % 12
    return (lightness - saturation * Math.min(lightness, 1 - lightness) * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255
  }
  return { r: channel(0), g: channel(8), b: channel(4), a }
}

/** A validated branding color as HSLA, or undefined when unset or unevaluable. */
export const parseColor = (value?: string): HslaColor | undefined => {
  const rgba = value && isCssColor(value) ? toRgba(value) : undefined
  if (!rgba) {
    return undefined
  }
  const [r, g, b, a] = rgba
  return rgbaToHsla({ r: r * 255, g: g * 255, b: b * 255, a })
}

/** Rounds to the given number of decimal places. */
const round = (n: number, places = 0) => Number(n.toFixed(places))

/** A channel value as a two-digit hex byte. */
const toHexByte = (n: number) =>
  Math.round(Math.min(255, Math.max(0, n)))
    .toString(16)
    .padStart(2, '0')

/**
 * A color as CSS text in the given format, adding alpha only when it isn't opaque:
 * `#rrggbbaa`, `rgb(r g b / a)` or `hsl(h s% l% / a)`.
 */
export const formatColor = (color: HslaColor, format: ColorFormat): string => {
  const alpha = color.a < 1 ? ` / ${round(color.a, 2)}` : ''
  if (format === 'hsl') {
    return `hsl(${round(color.h)} ${round(color.s)}% ${round(color.l)}%${alpha})`
  }
  const { r, g, b, a } = hslaToRgba(color)
  if (format === 'rgb') {
    return `rgb(${round(r)} ${round(g)} ${round(b)}${alpha})`
  }
  return `#${[r, g, b].map(toHexByte).join('')}${a < 1 ? toHexByte(a * 255) : ''}`
}
