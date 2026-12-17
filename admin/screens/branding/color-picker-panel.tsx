/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useState } from 'react'
import { HexColorInput, HslaColorPicker, type HslaColor } from 'react-colorful'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  colorFormatOf,
  colorFormats,
  formatColor,
  hslaToRgba,
  isColorFormat,
  neutralColor,
  parseColor,
  rgbaToHsla,
} from './color-format'

type ColorPickerPanelProps = {
  value?: string
  onChange?: (value: string) => void
}

// Color notation, like the length units: not translated.
const formatLabels = { hex: 'Hex', rgb: 'RGB', hsl: 'HSL' } as const

const channelInputClass =
  'h-8 w-full min-w-0 rounded-md border border-border bg-transparent px-1 text-center text-sm tabular-nums outline-none focus:border-border-strong dark:bg-input'

type ChannelInputProps = {
  /** The short notation shown under the field, such as R or H. */
  caption: string
  label: string
  value: number
  max: number
  onChange: (value: number) => void
}

/** One whole-number channel. Keeps what is typed until blur, so the field can be cleared and retyped. */
const ChannelInput = ({ caption, label, value, max, onChange }: ChannelInputProps) => {
  const [draft, setDraft] = useState<string>()

  return (
    <div className="flex min-w-0 flex-1 flex-col items-center gap-1">
      <input
        type="text"
        inputMode="numeric"
        autoComplete="off"
        aria-label={label}
        value={draft ?? String(Math.round(value))}
        onChange={(event) => {
          const text = event.target.value
          const number = Number(text)
          setDraft(text)
          if (text.trim() !== '' && Number.isFinite(number)) {
            onChange(Math.min(max, Math.max(0, number)))
          }
        }}
        onBlur={() => setDraft(undefined)}
        className={channelInputClass}
      />
      <span aria-hidden className="text-[length:var(--font-size-xs)] text-muted-foreground">
        {caption}
      </span>
    </div>
  )
}

/** The color with new RGB channels, keeping its opacity and, for a gray, its hue. */
const withRgb = (color: HslaColor, rgb: { r: number; g: number; b: number }): HslaColor => {
  const next = rgbaToHsla({ ...rgb, a: color.a })
  return next.s === 0 ? { ...next, h: color.h } : next
}

/**
 * The picker behind a color swatch: a saturation area with hue and opacity sliders, and the same color
 * as Hex, RGB or HSL channels. Every change is written back in the chosen format.
 */
export const ColorPickerPanel = ({ value, onChange }: ColorPickerPanelProps) => {
  const { t } = useLingui()
  const [format, setFormat] = useState(() => colorFormatOf(value))
  // Held as HSL so a gray keeps the hue it was given.
  const [color, setColor] = useState(() => parseColor(value) ?? neutralColor)

  const update = (next: HslaColor) => {
    setColor(next)
    onChange?.(formatColor(next, format))
  }
  const { r, g, b } = hslaToRgba(color)

  const opacity = (
    <ChannelInput
      caption="A"
      label={t`Opacity`}
      value={color.a * 100}
      max={100}
      onChange={(a) => update({ ...color, a: a / 100 })}
    />
  )

  const channels = {
    hex: (
      <div className="flex min-w-0 flex-[3] flex-col items-center gap-1">
        <HexColorInput
          prefixed
          aria-label={t`Hex value`}
          color={formatColor({ ...color, a: 1 }, 'hex')}
          onChange={(hex) => update({ ...(parseColor(hex) ?? color), a: color.a })}
          className={channelInputClass}
        />
        <span aria-hidden className="text-[length:var(--font-size-xs)] text-muted-foreground">
          {formatLabels.hex}
        </span>
      </div>
    ),
    rgb: (
      <>
        <ChannelInput
          caption="R"
          label={t`Red`}
          value={r}
          max={255}
          onChange={(red) => update(withRgb(color, { r: red, g, b }))}
        />
        <ChannelInput
          caption="G"
          label={t`Green`}
          value={g}
          max={255}
          onChange={(green) => update(withRgb(color, { r, g: green, b }))}
        />
        <ChannelInput
          caption="B"
          label={t`Blue`}
          value={b}
          max={255}
          onChange={(blue) => update(withRgb(color, { r, g, b: blue }))}
        />
      </>
    ),
    hsl: (
      <>
        <ChannelInput caption="H" label={t`Hue`} value={color.h} max={360} onChange={(h) => update({ ...color, h })} />
        <ChannelInput
          caption="S"
          label={t`Saturation`}
          value={color.s}
          max={100}
          onChange={(s) => update({ ...color, s })}
        />
        <ChannelInput
          caption="L"
          label={t`Lightness`}
          value={color.l}
          max={100}
          onChange={(l) => update({ ...color, l })}
        />
      </>
    ),
  }

  return (
    <div className="flex w-56 flex-col gap-3">
      <HslaColorPicker color={color} onChange={update} style={{ width: '100%', height: 160 }} />
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        value={format}
        aria-label={t`Color format`}
        onValueChange={(next) => {
          // Radix reports '' when the active item is clicked again — ignore it.
          if (!isColorFormat(next)) {
            return
          }
          setFormat(next)
          if (parseColor(value)) {
            onChange?.(formatColor(color, next))
          }
        }}
        className="w-full"
      >
        {colorFormats.map((option) => (
          <ToggleGroupItem key={option} value={option} className="cursor-pointer">
            {formatLabels[option]}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <div className="flex gap-1.5">
        {channels[format]}
        {opacity}
      </div>
    </div>
  )
}
