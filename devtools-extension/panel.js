/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const api = globalThis.browser ?? globalThis.chrome
const bufferKey = '__thunderboltEspTraffic'
const slowMs = 1000
// The page keeps 500; the panel holds a few reloads' worth, so a long session cannot grow without bound.
const maxRecords = 2000
const pollMs = 500

const records = []
/** The newest record read, so each poll asks the page only for what came after it. */
let cursor = { pageLoad: null, seq: 0 }
let paused = false
let selected = null
const rows = document.getElementById('rows')
const detail = document.getElementById('detail')
const filter = document.getElementById('filter')

/** Reads a message's shape the way the protocol's classifier does: a method and an id is a request. */
const describe = (message) => {
  if (!message || typeof message !== 'object') {
    return { kind: 'invalid', label: '' }
  }
  const hasId = message.id !== undefined && message.id !== null
  if (typeof message.method === 'string') {
    return { kind: hasId ? 'request' : 'notification', label: message.method }
  }
  if (message.error) {
    return { kind: 'failure', label: `error ${message.error.code}: ${message.error.message}` }
  }
  if ('result' in message) {
    return { kind: 'success', label: summarize(message.result) }
  }
  return { kind: 'invalid', label: '' }
}

/** A one-line preview of a reply's `result`: its value, its length, or the first few keys of an object. */
const summarize = (result) => {
  if (result === null || typeof result !== 'object') {
    return String(result)
  }
  return Array.isArray(result) ? `[${result.length}]` : `{ ${Object.keys(result).slice(0, 6).join(', ')} }`
}

/** The round trip of a reply: the request it answers went the other way, with the same id, in the same session. */
const takenMs = (record) => {
  const request = records.findLast(
    (earlier) =>
      earlier.pageLoad === record.pageLoad &&
      earlier.seq < record.seq &&
      earlier.sessionId === record.sessionId &&
      earlier.direction !== record.direction &&
      earlier.message?.id === record.message?.id &&
      typeof earlier.message?.method === 'string',
  )
  return request ? record.at - request.at : null
}

/** A timestamp as `HH:MM:SS.mmm` in the user's locale, since adjacent messages differ by milliseconds. */
const clock = (at) => {
  const date = new Date(at)
  return `${date.toLocaleTimeString([], { hour12: false })}.${String(date.getMilliseconds()).padStart(3, '0')}`
}

/** Appends a `td` to `row`. The text goes in as text, never markup, because payloads are untrusted. */
const cell = (row, text, className) => {
  const td = document.createElement('td')
  td.textContent = text
  if (className) {
    td.className = className
  }
  row.append(td)
}

/** Whether a record passes the filter box: a case-insensitive match on its label, id or JSON. */
const matches = (record, label) => {
  const query = filter.value.trim().toLowerCase()
  return (
    !query || `${label} ${record.message?.id ?? ''} ${JSON.stringify(record.message)}`.toLowerCase().includes(query)
  )
}

/** Rebuilds the table from `records`, applying the filter. */
const render = () => {
  rows.replaceChildren()
  let shown = 0
  for (const record of records) {
    const { kind, label } = describe(record.message)
    if (!matches(record, label)) {
      continue
    }
    shown += 1
    const took = record.took ?? null
    const row = document.createElement('tr')
    row.className = `row ${record.direction === 'host→guest' ? 'out' : 'in'} ${kind}${took > slowMs ? ' slow' : ''}${record === selected ? ' selected' : ''}`
    cell(row, clock(record.at))
    cell(row, record.direction === 'host→guest' ? '→' : '←', 'arrow')
    cell(row, `${record.surface ?? '?'} ${record.sessionId.slice(0, 6)}`)
    cell(row, kind)
    cell(row, label)
    cell(row, record.message?.id ?? '')
    cell(row, took === null ? '' : `${took} ms`, 'took')
    row.addEventListener('click', () => {
      selected = record
      detail.textContent = JSON.stringify(record.message, null, 2)
      render()
    })
    rows.append(row)
  }
  document.getElementById('count').textContent = `${shown} / ${records.length}`
}

/** The round trip of a reply record, or null for anything that is not a reply. */
const replyTime = (record) => {
  const { kind } = describe(record.message)
  return kind === 'success' || kind === 'failure' ? takenMs(record) : null
}

/** Keeps a record, timing it, and drops the oldest past `maxRecords`. */
const add = (record) => {
  // Measured here, not at render: rendering must not search the history for every reply.
  record.took = replyTime(record)
  records.push(record)
  if (records.length > maxRecords) {
    records.shift()
  }
}

let renderQueued = false
/** Coalesces a burst of messages into one rebuild of the table. */
const scheduleRender = () => {
  if (renderQueued) {
    return
  }
  renderQueued = true
  requestAnimationFrame(() => {
    renderQueued = false
    render()
  })
}

document.getElementById('clear').addEventListener('click', () => {
  records.length = 0
  selected = null
  detail.textContent = 'Select a message.'
  render()
})
document.getElementById('pause').addEventListener('click', (event) => {
  paused = !paused
  event.target.textContent = paused ? 'Resume' : 'Pause'
})
filter.addEventListener('input', render)

/** Runs `expression` in the inspected page and settles with `{ result, exception }` in either browser's API form. */
const evaluate = (expression) => {
  // Firefox's `browser` namespace returns a Promise of [result, exceptionInfo]; Chrome's takes a callback.
  if (api === globalThis.browser) {
    return api.devtools.inspectedWindow.eval(expression).then(
      ([result, exception]) => ({ result, exception }),
      (exception) => ({ result: undefined, exception }),
    )
  }
  return new Promise((resolve) =>
    api.devtools.inspectedWindow.eval(expression, (result, exception) => resolve({ result, exception })),
  )
}

/**
 * Whether `record` has the fields the panel reads, with the types it relies on. The page wrote the record, so
 * nothing about it is trusted, and in particular its `seq` and `pageLoad` become the next poll's cursor.
 */
const isRecord = (record) =>
  typeof record === 'object' &&
  record !== null &&
  typeof record.pageLoad === 'string' &&
  Number.isFinite(record.seq) &&
  Number.isFinite(record.at) &&
  typeof record.sessionId === 'string' &&
  (record.direction === 'host→guest' || record.direction === 'guest→host')

/** JSON that is also safe inside evaluated code: the characters that can end a script or a string early are escaped. */
const jsLiteral = (value) =>
  JSON.stringify(value).replace(/[<>\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)

/**
 * Reads what the app published since `cursor` straight out of its own ring buffer, with `inspectedWindow.eval`.
 * Nothing runs inside the page for this, so it needs no content script and no host permission, and it works on
 * any address. A new load of the app has a new `pageLoad`, which returns that load's buffer from the start.
 *
 * The cursor is passed as one JSON literal, never spliced in piece by piece, and `isRecord` guarantees its parts
 * are a string and a finite number. The panel outlives navigation, so a value taken from one site's page must
 * never become code evaluated in the next.
 */
const readNew = async () => {
  const expression = `((cursor) => JSON.stringify((window.${bufferKey} ?? []).filter((record) => record.pageLoad !== cursor.pageLoad || record.seq > cursor.seq)))(${jsLiteral(cursor)})`
  const { result, exception } = await evaluate(expression)
  // An info object can accompany a success, so only a flagged exception counts as a failure.
  if (exception?.isException || exception?.isError || typeof result !== 'string') {
    return []
  }
  const parsed = JSON.parse(result)
  return Array.isArray(parsed) ? parsed.filter(isRecord) : []
}

let polling = false
const poll = async () => {
  // A slow eval must not let the next tick read from the same cursor, which would list a message twice.
  if (paused || polling) {
    return
  }
  polling = true
  try {
    const fresh = await readNew()
    if (fresh.length === 0) {
      return
    }
    fresh.forEach(add)
    const newest = fresh[fresh.length - 1]
    cursor = { pageLoad: newest.pageLoad, seq: newest.seq }
    scheduleRender()
  } finally {
    polling = false
  }
}

poll()
setInterval(poll, pollMs)
