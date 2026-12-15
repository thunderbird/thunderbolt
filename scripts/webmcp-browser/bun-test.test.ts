/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The browser stand-in for `bun:test`. A stand-in whose assertions cannot fail
 * would report every native run as passing, so these pin the failures as
 * carefully as the passes, for each matcher shape the WebMCP contract uses.
 */

import { describe as bunDescribe, expect as bunExpect, test } from 'bun:test'

import { describe, expect, it, spyOn, takeTestCases } from './bun-test'

const domException = (name: string) => new DOMException('message', name)

bunDescribe('expect', () => {
  test.each([
    ['toBe', () => expect(1).toBe(2)],
    ['toEqual', () => expect({ a: 1 }).toEqual({ a: 2 })],
    ['not.toBe', () => expect('same').not.toBe('same')],
    ['toMatchObject', () => expect({ a: 1 }).toMatchObject({ a: 2 })],
    ['toBeInstanceOf', () => expect({}).toBeInstanceOf(AbortSignal)],
    ['toBeDefined', () => expect(undefined).toBeDefined()],
  ] as const)('%s fails on a mismatch', (_, assertion) => {
    bunExpect(assertion).toThrow()
  })

  test('rejects.toEqual(objectContaining) passes on a matching rejection', async () => {
    await expect(Promise.reject(domException('InvalidStateError'))).rejects.toEqual(
      expect.objectContaining({ name: 'InvalidStateError' }),
    )
  })

  test.each([
    ['a resolved promise', () => Promise.resolve('fine')],
    ['the wrong DOMException', () => Promise.reject(domException('NotFoundError'))],
  ])('rejects.toEqual(objectContaining) fails on %s', async (_, promise) => {
    await bunExpect(
      expect(promise()).rejects.toEqual(expect.objectContaining({ name: 'InvalidStateError' })),
    ).rejects.toThrow()
  })

  test('rejects.toBe fails on a different reason', async () => {
    await bunExpect(expect(Promise.reject(new Error('a'))).rejects.toBe(new Error('a'))).rejects.toThrow()
  })

  test('rejects.toThrow fails on a resolved promise', async () => {
    await bunExpect(expect(Promise.resolve()).rejects.toThrow()).rejects.toThrow()
  })

  test('rejects.toBeInstanceOf passes on a rejection of that class', async () => {
    await expect(Promise.reject(new TypeError('bad'))).rejects.toBeInstanceOf(TypeError)
  })

  test.each([
    ['a resolved promise', () => Promise.resolve('fine')],
    ['a rejection of another class', () => Promise.reject(new RangeError('bad'))],
  ])('rejects.toBeInstanceOf fails on %s', async (_, promise) => {
    await bunExpect(expect(promise()).rejects.toBeInstanceOf(TypeError)).rejects.toThrow()
  })

  /** The contract's check that a failing tool's own message never leaks out of `executeTool`. */
  test('rejects.not.toEqual(objectContaining) passes when the rejection lacks the property', async () => {
    await expect(Promise.reject(domException('OperationError'))).rejects.not.toEqual(
      expect.objectContaining({ message: 'secret detail' }),
    )
  })

  test('rejects.not.toEqual(objectContaining) fails when the rejection carries the property', async () => {
    await bunExpect(
      expect(Promise.reject(new Error('secret detail'))).rejects.not.toEqual(
        expect.objectContaining({ message: 'secret detail' }),
      ),
    ).rejects.toThrow()
  })

  test('rejects.not.toEqual(objectContaining) fails on a resolved promise', async () => {
    await bunExpect(
      expect(Promise.resolve('fine')).rejects.not.toEqual(expect.objectContaining({ message: 'secret detail' })),
    ).rejects.toThrow()
  })
})

bunDescribe('spyOn', () => {
  test('replaces and restores a method', () => {
    const target = { greet: () => 'real' }
    const spy = spyOn(target, 'greet').mockImplementation(() => 'fake')

    bunExpect(target.greet()).toBe('fake')
    spy.mockRestore()
    bunExpect(target.greet()).toBe('real')
  })
})

bunDescribe('registration', () => {
  test('names a test with its describe path and fills it.each placeholders', () => {
    describe('outer', () => {
      describe('inner', () => {
        it('plain', () => {})
        it.each(['', 'has space'])('rejects %p', () => {})
      })
    })

    bunExpect(takeTestCases().map((testCase) => testCase.name)).toEqual([
      'outer › inner › plain',
      'outer › inner › rejects ""',
      'outer › inner › rejects "has space"',
    ])
  })

  test('passes each row to its test and empties the queue once taken', async () => {
    const seen: string[] = []
    it.each(['a', 'b'])('row %s', (row) => {
      seen.push(row)
    })

    for (const testCase of takeTestCases()) {
      await testCase.run()
    }

    bunExpect(seen).toEqual(['a', 'b'])
    bunExpect(takeTestCases()).toEqual([])
  })
})
