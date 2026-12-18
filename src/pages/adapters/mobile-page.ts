/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { invoke } from '@tauri-apps/api/core'
import { z } from 'zod'
import type { PageAction, PageRect } from '@shared/page-protocol'
import { parseNativeMetrics } from '@/artifacts/harness-protocol'
import { pageObservationSchema } from '../page-observation'

export type MobilePageBounds = PageRect & { clip?: { top: number; right: number; bottom: number; left: number } }
const stateSchema = z.object({
  url: z.string().max(8192),
  title: z.string().transform((value) => value.slice(0, 500)),
  isLoading: z.boolean(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  faviconUrls: z.array(z.string()).max(32),
  downloadBlocked: z.boolean().optional(),
  navigation: z.number().optional(),
  downloads: z
    .array(
      z.object({
        id: z.number(),
        url: z.string().max(8192),
        name: z.string().max(500),
        saved: z.boolean(),
        fromLoad: z.boolean(),
        navigation: z.number(),
      }),
    )
    .max(8)
    .optional(),
  error: z.string().nullable().optional(),
})

/** Native bridge endpoints expose fixed operations and never accept page-supplied scripts. */
export const mobilePage = {
  capabilities: () =>
    invoke<{ available: boolean; nativeInput: false; screenshot: false; isolatedSession: boolean }>(
      'plugin:pages|capabilities',
    ),
  create: (label: string, url: string, bounds: MobilePageBounds, hidden: boolean) =>
    invoke<void>('plugin:pages|create', { label, url, bounds, hidden }),
  createArtifact: (label: string, html: string, bounds: MobilePageBounds, hidden: boolean) =>
    invoke<void>('plugin:pages|create_artifact', { label, html, bounds, hidden }),
  measure: async (label: string) => parseNativeMetrics(await invoke('plugin:pages|measure', { label })),
  present: (label: string, bounds: MobilePageBounds, visible: boolean) =>
    invoke<void>('plugin:pages|present', { label, bounds, visible }),
  navigate: (label: string, url: string) => invoke<void>('plugin:pages|navigate', { label, url }),
  action: (label: string, action: 'back' | 'forward' | 'reload' | 'stop') =>
    invoke<void>('plugin:pages|action', { label, action }),
  /** Synthetic input through the fixed page driver; the action is structured data, never a script. */
  act: (label: string, action: PageAction) => invoke<void>('plugin:pages|act', { label, action }),
  /** Drops this page's queued actions after the user stops a turn; one already running finishes. */
  cancelActs: (label: string) => invoke<void>('plugin:pages|cancel_acts', { label }),
  state: async (label: string) => stateSchema.parse(await invoke('plugin:pages|state', { label })),
  close: (label: string) => invoke<void>('plugin:pages|close', { label }),
  snapshot: async (label: string) => pageObservationSchema.parse(await invoke('plugin:pages|snapshot', { label })),
  setPicker: (label: string, enabled: boolean, requestId: string) =>
    invoke<void>('plugin:pages|set_picker', { label, enabled, requestId }),
  setInlineLinks: (label: string, enabled: boolean) =>
    invoke<void>('plugin:pages|set_inline_links', { label, enabled }),
  clearData: () => invoke<void>('plugin:pages|clear_data'),
  pollPicker: (label: string, requestId: string) => invoke<unknown>('plugin:pages|poll_picker', { label, requestId }),
}

/**
 * Read `inset(...)` back from the host's style. Browsers serialize equal values in CSS shorthand
 * (`inset(48px 0px 0px 0px)` comes back as `inset(48px 0px 0px)`), so expand one to four lengths
 * into top, right, bottom, left.
 */
const parseInsetClip = (clipPath: string) => {
  const inner = clipPath.match(/^inset\(([^)]*)\)$/)?.[1]
  const lengths = inner?.match(/^\s*[\d.]+px(?:\s+[\d.]+px){0,3}\s*$/)
    ? inner.trim().split(/\s+/).map(parseFloat)
    : undefined
  if (!lengths) {
    return undefined
  }
  const [top, right = top, bottom = top, left = right] = lengths
  return [top, right, bottom, left]
}

/** Preserve the full page viewport while clipping the native sibling to its DOM slot. */
export const measureMobilePage = (element: HTMLElement): MobilePageBounds => {
  const rect = element.getBoundingClientRect()
  const host = element.closest<HTMLElement>('[data-page-host]')
  const insets = host ? parseInsetClip(host.style.clipPath) : undefined
  const width = Math.max(1, rect.width)
  const height = Math.max(1, rect.height)
  const top = Math.min(height, insets ? insets[0] : Math.max(0, -rect.top))
  const right = Math.min(width, insets ? insets[1] : Math.max(0, rect.right - window.innerWidth))
  const bottom = Math.min(height - top, insets ? insets[2] : Math.max(0, rect.bottom - window.innerHeight))
  const left = Math.min(width - right, insets ? insets[3] : Math.max(0, -rect.left))
  return { x: rect.x, y: rect.y, width, height, clip: { top, right, bottom, left } }
}
