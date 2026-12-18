/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The DOM event the ESP devtools extension (`devtools-extension/`) listens for. */
export const espInspectorEvent = 'thunderbolt:esp-traffic'

/** Strings longer than this are cut in the inspector's copy, so a screenshot cannot flood the panel. */
export const inspectorStringLimit = 2_000

/** The recent-traffic buffer a panel opened late reads with `inspectedWindow.eval`. */
export const inspectorBufferKey = '__thunderboltEspTraffic'
const inspectorBufferSize = 500

export type EspTrafficEntry = {
  /** `host→guest` is a message the host sent; `guest→host` is one it received. */
  direction: 'host→guest' | 'guest→host'
  sessionId: string
  /** The guest's declared surface once it initialized, else null. */
  surface: string | null
  /** Epoch milliseconds. */
  at: number
  message: unknown
}

/**
 * What the panel receives: an entry plus the order it was published in, and which load of the app published
 * it. A reload restarts `seq`, so `seq` alone would let the panel mistake a new load's messages for old ones.
 */
export type EspTrafficRecord = EspTrafficEntry & { seq: number; pageLoad: string }

let sequence = 0
const pageLoad = crypto.randomUUID()

/** A JSON copy of `value` with long strings cut, or null when it cannot be serialized. */
const boundedCopy = (value: unknown): unknown => {
  try {
    return JSON.parse(
      JSON.stringify(value, (_key, item: unknown) =>
        typeof item === 'string' && item.length > inspectorStringLimit
          ? `${item.slice(0, inspectorStringLimit)}…[+${item.length - inspectorStringLimit} chars]`
          : item,
      ),
    )
  } catch {
    // A guest payload can carry a cycle that structured clone allows and JSON does not.
    return null
  }
}

/**
 * Publishes one ESP message to the devtools extension, in dev builds only.
 *
 * The event detail is a JSON string, because a content script runs in an isolated world and cannot read
 * an object detail. Nothing listens in production, and `import.meta.env.DEV` is false there, so the
 * bundler drops the body: page content and model-bound payloads never leave the connection in a release.
 */
export const inspectEspTraffic = (entry: EspTrafficEntry) => {
  if (!import.meta.env.DEV || typeof window === 'undefined') {
    return
  }
  const record: EspTrafficRecord = { ...entry, seq: ++sequence, pageLoad, message: boundedCopy(entry.message) }
  const buffer = ((window as unknown as Record<string, unknown>)[inspectorBufferKey] ??= []) as EspTrafficRecord[]
  buffer.push(record)
  if (buffer.length > inspectorBufferSize) {
    buffer.shift()
  }
  window.dispatchEvent(new CustomEvent(espInspectorEvent, { detail: JSON.stringify(record) }))
}
