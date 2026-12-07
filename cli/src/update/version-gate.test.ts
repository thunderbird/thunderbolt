/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, test } from 'bun:test'
import { cliVersion } from '../version.ts'
import { appVersionGateResponse } from './test-fixtures.ts'
import {
  AppVersionUnsupportedError,
  appVersionRejection,
  appVersionUnsupportedCode,
  assertSupportedAppVersion,
  detectAppVersionRejection,
  findAppVersionRejection,
  resetAppVersionRejectionForTesting,
  translateAppVersionRejection,
} from './version-gate.ts'

const gateResponse = appVersionGateResponse

afterEach(resetAppVersionRejectionForTesting)

describe('AppVersionUnsupportedError', () => {
  test('names the installed and required versions and the update command', () => {
    const error = new AppVersionUnsupportedError('0.1.170')

    expect(error.headline).toBe(
      `Your Thunderbolt CLI (v${cliVersion}) is out of date. This server needs v0.1.170 or newer.`,
    )
    expect(error.message).toBe(`${error.headline} Run \`thunderbolt update\` to upgrade.`)
  })

  test('still explains the rejection without a minimum version', () => {
    expect(new AppVersionUnsupportedError(null).headline).toBe(
      `Your Thunderbolt CLI (v${cliVersion}) is out of date for this server.`,
    )
  })
})

describe('detectAppVersionRejection', () => {
  test('recognizes the gate, latches it, and leaves the body readable', async () => {
    const response = gateResponse()

    const rejection = await detectAppVersionRejection(response)

    expect(rejection?.minAppVersion).toBe('0.1.170')
    expect(appVersionRejection()).toBe(rejection)
    expect(((await response.json()) as { code: string }).code).toBe(appVersionUnsupportedCode)
  })

  test('keeps the first rejection for the rest of the process', async () => {
    const first = await detectAppVersionRejection(gateResponse('0.1.170'))
    const second = await detectAppVersionRejection(gateResponse('0.1.200'))

    expect(second).toBe(first)
  })

  test.each(['0.2.0', '0.2.0-rc.1', '0.2.0+build.7', '1.0.0-beta.2+exp.sha.5114f85'])(
    'keeps the backend-accepted minimum %s',
    async (minAppVersion) => {
      expect((await detectAppVersionRejection(gateResponse(minAppVersion)))?.minAppVersion).toBe(minAppVersion)
    },
  )

  test.each([
    ['a version with a shell escape', '0.1.170\u001b[2J'],
    ['a suffix with a shell escape', '0.1.170-rc.1\u001b[2J'],
    ['a suffix with spaces', '0.1.170-rc 1'],
    ['a null version', null],
    ['a numeric version', 170],
  ])('drops %s from the message', async (_case, minAppVersion) => {
    expect((await detectAppVersionRejection(gateResponse(minAppVersion)))?.minAppVersion).toBeNull()
  })

  test.each([
    ['an edge proxy 426', 426, '<html>Upgrade Required</html>'],
    ['a relayed provider 426', 426, JSON.stringify({ error: { message: 'upgrade your SDK' } })],
    ['an empty 426', 426, null],
    ['the code on another status', 400, JSON.stringify({ code: appVersionUnsupportedCode })],
    ['a success', 200, JSON.stringify({ ok: true })],
  ] as const)('ignores %s', async (_case, status, body) => {
    expect(await detectAppVersionRejection(new Response(body, { status }))).toBeNull()
    expect(appVersionRejection()).toBeNull()
  })
})

describe('assertSupportedAppVersion', () => {
  test('throws the rejection for the gate', async () => {
    await expect(assertSupportedAppVersion(gateResponse())).rejects.toBeInstanceOf(AppVersionUnsupportedError)
  })

  test('passes every other response through', async () => {
    expect(await assertSupportedAppVersion(new Response(null, { status: 401 }))).toBeUndefined()
  })
})

describe('translateAppVersionRejection', () => {
  test('replaces the gate body with an OpenAI-style error carrying the readable message', async () => {
    const translated = await translateAppVersionRejection(gateResponse())

    expect(translated.status).toBe(426)
    expect(await translated.json()).toEqual({
      error: { message: new AppVersionUnsupportedError('0.1.170').message, code: appVersionUnsupportedCode },
    })
    expect(appVersionRejection()?.minAppVersion).toBe('0.1.170')
  })

  test('returns every other response untouched', async () => {
    const response = new Response('{}', { status: 500 })

    expect(await translateAppVersionRejection(response)).toBe(response)
  })
})

describe('findAppVersionRejection', () => {
  const rejection = new AppVersionUnsupportedError('0.1.170')

  test.each([
    ['the error itself', rejection],
    ['an aggregate member', new AggregateError([new Error('other'), rejection])],
    ['a nested cause', new Error('outer', { cause: new Error('inner', { cause: rejection }) })],
  ])('finds %s', (_case, error) => {
    expect(findAppVersionRejection(error)).toBe(rejection)
  })

  test.each([
    ['a plain error', new Error('426 Upgrade Required')],
    ['a non-error', '426'],
    ['nothing', undefined],
  ])('ignores %s', (_case, error) => {
    expect(findAppVersionRejection(error)).toBeNull()
  })
})
