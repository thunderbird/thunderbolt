/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { HttpError } from '@/lib/http'
import { finalUrlHeader, targetErrorHeader } from '@shared/proxy-protocol'
import { PreviewUnavailableError, publisherFetch, withPreviewEndpointErrors } from './preview-unavailable'

const relayed = (status: number) =>
  new Response('upstream', { status, headers: { [finalUrlHeader]: 'https://example.com/photo.jpg' } })

describe('publisherFetch', () => {
  it('passes a relayed publisher error through for the loader to judge', async () => {
    const fetchImpl = publisherFetch(async () => relayed(404), true)

    expect((await fetchImpl('https://example.com/photo.jpg')).status).toBe(404)
  })

  it('passes a failure the target caused through, such as a domain that does not exist', async () => {
    const fetchImpl = publisherFetch(
      async () =>
        new Response('Blocked: target could not be validated', {
          status: 400,
          headers: { [targetErrorHeader]: 'true' },
        }),
      true,
    )

    expect((await fetchImpl('https://invented.example/photo.jpg')).status).toBe(400)
  })

  it('throws a plain error for a proxy response our backend produced, such as a 429', async () => {
    const fetchImpl = publisherFetch(async () => new Response('Too many requests', { status: 429 }), true)

    const error = await fetchImpl('https://example.com/photo.jpg').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(PreviewUnavailableError)
  })

  it('throws a plain error for a publisher’s server error or rate limit, so it is retried', async () => {
    for (const status of [503, 429]) {
      const viaProxy = publisherFetch(async () => relayed(status), true)
      const native = publisherFetch(async () => new Response('busy', { status }), false)

      for (const fetchImpl of [viaProxy, native]) {
        const error = await fetchImpl('https://example.com/photo.jpg').catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(PreviewUnavailableError)
      }
    }
  })

  it('passes a 502 the proxy marks as the target’s, such as a redirect loop, through', async () => {
    const fetchImpl = publisherFetch(
      async () => new Response('Too many redirects', { status: 502, headers: { [targetErrorHeader]: 'true' } }),
      true,
    )

    expect((await fetchImpl('https://example.com/loop')).status).toBe(502)
  })

  it('treats every other native response as the publisher’s', async () => {
    const fetchImpl = publisherFetch(async () => new Response('missing', { status: 404 }), false)

    expect((await fetchImpl('https://example.com/photo.jpg')).status).toBe(404)
  })

  it('passes a successful response through', async () => {
    const fetchImpl = publisherFetch(async () => new Response('ok'), true)

    expect((await fetchImpl('https://example.com/photo.jpg')).ok).toBe(true)
  })
})

describe('withPreviewEndpointErrors', () => {
  const failingWith = (response: Response) =>
    withPreviewEndpointErrors(async () => {
      throw new Error('Link preview error', { cause: new HttpError(response) })
    })

  it('turns the endpoint’s unavailable answer into a PreviewUnavailableError', async () => {
    const load = failingWith(
      Response.json({ error: 'Preview unavailable', code: 'PREVIEW_UNAVAILABLE' }, { status: 422 }),
    )

    await expect(load({ url: 'https://example.com' })).rejects.toBeInstanceOf(PreviewUnavailableError)
  })

  it('keeps a 502 carrying the code a plain error, since only a 422 is the endpoint’s answer', async () => {
    const load = failingWith(
      Response.json({ error: 'Preview unavailable', code: 'PREVIEW_UNAVAILABLE' }, { status: 502 }),
    )

    await expect(load({ url: 'https://example.com' })).rejects.not.toBeInstanceOf(PreviewUnavailableError)
  })

  it('keeps a 502 without the code, such as a gateway outage, a plain error', async () => {
    const load = failingWith(new Response('<html>Bad gateway</html>', { status: 502 }))

    const error = await load({ url: 'https://example.com' }).catch((caught: unknown) => caught)
    expect(error).not.toBeInstanceOf(PreviewUnavailableError)
  })

  it('keeps a rate limit a plain error', async () => {
    const load = failingWith(Response.json({ error: 'Too many requests' }, { status: 429 }))

    const error = await load({ url: 'https://example.com' }).catch((caught: unknown) => caught)
    expect(error).not.toBeInstanceOf(PreviewUnavailableError)
  })
})
