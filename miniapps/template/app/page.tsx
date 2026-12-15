'use client'

/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * A small order book — the starter app.
 *
 * Deliberately a real thing rather than three buttons wired to a counter
 * (THU-909). The bridge is the point of this template, and a list of `Alpha /
 * Bravo / Charlie` showed the plumbing while hiding what the plumbing is *for*:
 * a mutating tool, a read-only one (both need approval), context
 * worth publishing, and rows worth pointing at. It is still one file and one
 * `useState`.
 *
 * Tools are WebMCP tools: `useRegisterTool` is a thin React wrapper over
 * `window.toolManager.registerTool()`, and the same objects work there as they
 * are. Replace the orders with your own state and the tools with your own verbs.
 */

import { defaultHostOrigin, exposedToHost, useRegisterTool, useThunderbolt } from '@thunderbolt/miniapp-sdk'
import { useEffect, useState } from 'react'

type OrderStatus = 'open' | 'filled' | 'cancelled'

type Order = {
  id: string
  symbol: string
  side: 'buy' | 'sell'
  quantity: number
  price: number
  status: OrderStatus
}

const initialOrders: Order[] = [
  { id: 'A-1041', symbol: 'NVDA', side: 'buy', quantity: 250, price: 118.4, status: 'open' },
  { id: 'A-1042', symbol: 'MSFT', side: 'sell', quantity: 80, price: 431.15, status: 'open' },
  { id: 'A-1043', symbol: 'TSLA', side: 'buy', quantity: 120, price: 244.9, status: 'filled' },
  { id: 'A-1044', symbol: 'AMD', side: 'sell', quantity: 400, price: 162.05, status: 'open' },
  { id: 'A-1045', symbol: 'NVDA', side: 'sell', quantity: 60, price: 121.8, status: 'cancelled' },
]

const statuses: OrderStatus[] = ['open', 'filled', 'cancelled']

/*
 * Grouped by hand rather than through `Intl.NumberFormat`: this renders on the
 * server and again in the browser, and ICU separator output has changed between
 * versions, which React reports as a hydration mismatch and then silently keeps
 * the server's string.
 */
const money = (value: number) => `$${value.toFixed(2).replace(/\B(?=(\d{3})+(?!\d)\.)/g, ',')}`

/**
 * The Thunderbolt origin to connect to.
 *
 * `NEXT_PUBLIC_` because the hook needs it in the browser. Unset falls back to
 * the dev server, matching the default in `next.config.ts` — set both when you
 * deploy: this one decides who the app talks to, that one decides who is
 * allowed to frame it, and getting either wrong is a blank panel.
 */
const hostOrigin = process.env.NEXT_PUBLIC_THUNDERBOLT_HOST_ORIGIN

/**
 * Who may discover the tools. Native WebMCP only exposes a tool across origins
 * to the origins named here, and in the web app Thunderbolt is the parent frame.
 *
 * `exposedToHost` rather than `[origin]`: WebMCP refuses a plain-http origin
 * outright, so a self-hosted `http://thunderbolt.lan` would fail every
 * registration. It returns an empty list for such a host, and the tools still
 * reach Thunderbolt through the bridge.
 */
const exposedTo = exposedToHost(hostOrigin ?? defaultHostOrigin)

const Page = () => {
  const [orders, setOrders] = useState<Order[]>(initialOrders)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const selected = orders.find((order) => order.id === selectedId) ?? null
  const open = orders.filter((order) => order.status === 'open')
  const exposure = open.reduce((total, order) => total + order.quantity * order.price, 0)

  /*
   * `set_order_status` changes data and `summarise_book` only reads, and the
   * annotations say so. Thunderbolt still asks the user before running either:
   * a call can carry arguments the model wrote, which can hold the user's
   * private data, so the app's own word cannot waive the prompt.
   *
   * Both return a sentence for the model. WebMCP serialises whatever `execute`
   * returns, and a caller only learns that a throwing tool failed, so a problem
   * the model could fix (an unknown id) is described in the result instead.
   *
   * Always return a value (a sentence for the model works). A tool that returns
   * nothing is reported as failed, even though it ran.
   */
  useRegisterTool(
    {
      name: 'set_order_status',
      naturalLanguageProperties: {
        title: 'Change an order status',
        description:
          'Fill or cancel one order by its id. Use this when the user asks to act on an order rather than describing what would happen.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Order id, e.g. "A-1041".' },
            status: { type: 'string', enum: statuses, description: 'The status to set.' },
          },
          required: ['id', 'status'],
        },
        outputSchema: { type: 'string' },
        annotations: { readOnlyHint: false },
      },
      // `input` is typed `never` on the contract, so the implementer names its
      // shape here rather than casting inside the body.
      execute: ({ id, status }: { id: string; status: OrderStatus }) => {
        const order = initialOrders.find((entry) => entry.id === id)
        if (!order) {
          return `No order ${id}. Ids are ${initialOrders.map((entry) => entry.id).join(', ')}.`
        }
        if (!statuses.includes(status)) {
          return `"${status}" is not a status. Use one of ${statuses.join(', ')}.`
        }
        setOrders((current) => current.map((entry) => (entry.id === id ? { ...entry, status } : entry)))
        setSelectedId(id)
        return `${id} (${order.side} ${order.quantity} ${order.symbol}) is now ${status}.`
      },
    },
    { exposedTo },
  )

  useRegisterTool(
    {
      name: 'summarise_book',
      naturalLanguageProperties: {
        title: 'Summarise the book',
        description: 'Read back every order with its status, plus the open exposure. Call this before quoting numbers.',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'string' },
        annotations: { readOnlyHint: true },
      },
      // Reads this render's state: the hook always runs the latest `execute`.
      execute: () =>
        [
          `${orders.length} orders, ${open.length} still open, open exposure ${money(exposure)}.`,
          ...orders.map(
            (order) =>
              `${order.id}: ${order.side} ${order.quantity} ${order.symbol} at ${money(order.price)} — ${order.status}.`,
          ),
        ].join(' '),
    },
    { exposedTo },
  )

  /*
   * What the user is looking at, read on demand.
   *
   * The host calls this on every `get_app_context`, so it describes state as it
   * is *now* — there is nothing to publish and nothing to keep in sync. The
   * previous version of this file pushed the same object from an effect with
   * seven dependencies; forget one and the assistant confidently describes a
   * screen the user has left.
   *
   * Not memoised: it closes over live state and the SDK reads it through a ref,
   * so a new function each render costs nothing.
   */
  const getContext = () => ({
    title: selected ? `Order Book — ${selected.id}` : 'Order Book',
    summary: [
      `${orders.length} orders, ${open.length} open, open exposure ${money(exposure)}.`,
      selected
        ? `${selected.id} is selected: ${selected.side} ${selected.quantity} ${selected.symbol} at ${money(selected.price)}, ${selected.status}.`
        : 'No order is selected.',
    ].join(' '),
    data: { orders, selectedId, openExposure: exposure },
    selection: selected ?? undefined,
  })

  const { connected, hostContext } = useThunderbolt('Order Book', { hostOrigin, getContext })

  // Writing to documentElement is a side effect on something outside React's
  // tree, which is what useEffect is actually for.
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', hostContext.theme)
  }, [hostContext.theme])

  const setSelectedStatus = (status: OrderStatus) => {
    if (!selectedId) {
      return
    }
    setOrders((current) => current.map((entry) => (entry.id === selectedId ? { ...entry, status } : entry)))
  }

  return (
    <main>
      <header>
        <h1>Order Book</h1>
        <span className="status">{connected ? 'Connected to Thunderbolt' : 'Running standalone'}</span>
      </header>
      <p className="lede">
        {open.length} of {orders.length} open · exposure {money(exposure)}
      </p>

      <table>
        <thead>
          <tr>
            <th>Order</th>
            <th>Symbol</th>
            <th>Side</th>
            <th className="num">Qty</th>
            <th className="num">Price</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {orders.map((order) => (
            <tr
              key={order.id}
              aria-selected={order.id === selectedId}
              onClick={() => setSelectedId(order.id === selectedId ? null : order.id)}
              /* `data-tb-select` marks a row as pointable, so the user can
                 point at one and ask about it. `data-tb-label` is what the
                 model is told they pointed at. */
              data-tb-select
              data-tb-label={`${order.id}: ${order.side} ${order.quantity} ${order.symbol} at ${money(order.price)}, ${order.status}`}
            >
              <td>
                {/*
                 * A real button, so the row is reachable and selectable from the
                 * keyboard. The row's own `onClick` is a mouse convenience and
                 * nothing more: a `<tr>` cannot take focus, so without this the
                 * Fill / Cancel / Reopen buttons — all disabled until something
                 * is selected — were unusable without a pointer.
                 *
                 * `stopPropagation` because the click would otherwise bubble to
                 * the row handler and toggle the selection straight back off.
                 */}
                <button
                  type="button"
                  className="row-select"
                  aria-pressed={order.id === selectedId}
                  onClick={(event) => {
                    event.stopPropagation()
                    setSelectedId(order.id === selectedId ? null : order.id)
                  }}
                >
                  {order.id}
                </button>
              </td>
              <td>{order.symbol}</td>
              <td className={order.side === 'buy' ? 'side-buy' : 'side-sell'}>{order.side}</td>
              <td className="num">{order.quantity}</td>
              <td className="num">{money(order.price)}</td>
              <td>
                <span className={`pill pill-${order.status}`}>{order.status}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="actions">
        <button type="button" className="primary" disabled={!selected} onClick={() => setSelectedStatus('filled')}>
          Fill
        </button>
        <button type="button" disabled={!selected} onClick={() => setSelectedStatus('cancelled')}>
          Cancel
        </button>
        <button type="button" disabled={!selected} onClick={() => setSelectedStatus('open')}>
          Reopen
        </button>
        <button type="button" disabled={!selected} onClick={() => setSelectedId(null)}>
          Clear selection
        </button>
      </div>

      <p className="hint">
        {connected
          ? 'Pick a row, then use the Chat button to ask about it. The assistant can fill or cancel an order — it will ask you first.'
          : 'Open this app inside Thunderbolt to reach the assistant.'}
      </p>
    </main>
  )
}

export default Page
