/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const api = globalThis.browser ?? globalThis.chrome
const tabId = api.devtools.inspectedWindow.tabId
const bufferKey = '__thunderboltEspTraffic'
const slowMs = 1000
// The page keeps 500; the panel holds a few reloads' worth, so a long session cannot grow without bound.
const maxRecords = 2000

const records = []
/** `pageLoad:seq` of every record held, so a replay and the live feed do not list a message twice. */
const seen = new Set()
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

const clock = (at) => {
  const date = new Date(at)
  return `${date.toLocaleTimeString([], { hour12: false })}.${String(date.getMilliseconds()).padStart(3, '0')}`
}

const cell = (row, text, className) => {
  const td = document.createElement('td')
  td.textContent = text
  if (className) {
    td.className = className
  }
  row.append(td)
}

const matches = (record, label) => {
  const query = filter.value.trim().toLowerCase()
  return (
    !query || `${label} ${record.message?.id ?? ''} ${JSON.stringify(record.message)}`.toLowerCase().includes(query)
  )
}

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

const replyTime = (record) => {
  const { kind } = describe(record.message)
  return kind === 'success' || kind === 'failure' ? takenMs(record) : null
}

const identity = (record) => `${record.pageLoad}:${record.seq}`

const add = (record) => {
  if (seen.has(identity(record))) {
    return
  }
  seen.add(identity(record))
  // Measured here, not at render: rendering must not search the history for every reply.
  record.took = replyTime(record)
  records.push(record)
  if (records.length > maxRecords) {
    seen.delete(identity(records.shift()))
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

api.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== 'esp-traffic' || sender.tab?.id !== tabId || paused) {
    return
  }
  add(message.record)
  scheduleRender()
})

document.getElementById('clear').addEventListener('click', () => {
  records.length = 0
  seen.clear()
  selected = null
  detail.textContent = 'Select a message.'
  render()
})
document.getElementById('pause').addEventListener('click', (event) => {
  paused = !paused
  event.target.textContent = paused ? 'Resume' : 'Pause'
})
filter.addEventListener('input', render)

// Traffic from before the panel opened sits in the app's own ring buffer; the seq numbers merge it with the live feed.
api.devtools.inspectedWindow.eval(`JSON.stringify(window.${bufferKey} ?? [])`, (result, error) => {
  if (error || typeof result !== 'string') {
    return
  }
  JSON.parse(result).forEach(add)
  records.sort((a, b) => a.at - b.at || a.seq - b.seq)
  // A reply that arrived live before this replay returned was timed without its request; time every reply again.
  records.forEach((record) => {
    record.took = replyTime(record)
  })
  render()
})
