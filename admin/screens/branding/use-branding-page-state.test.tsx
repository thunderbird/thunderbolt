/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useConfigStore } from '@/api/config-store'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { BrandingResponse } from '@shared/admin-api'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { modePath, themePath } from './branding-draft'
import { opacityText, splitLength, stepLength, toRatio, useBrandingPageState } from './use-branding-page-state'

const saved: BrandingResponse = {
  branding: { appName: 'Acme', cssVars: { light: { primary: '#ff0000' } } },
  fontStatus: {},
}

const setup = async (respond?: (request: FakeRequest) => FakeReply | Promise<FakeReply>) => {
  const harness = createAdminTestHarness(
    (request) =>
      respond?.(request) ?? {
        body:
          request.method === 'GET' ? saved : { ...saved, branding: (request.body as { branding: object }).branding },
      },
  )
  const view = renderHook(() => useBrandingPageState(), { wrapper: harness.wrapper })
  await flush()
  return { ...view, harness }
}

describe('useBrandingPageState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
    useConfigStore.getState().setBrandingPreview(undefined)
  })

  it('shows the saved values, clean', async () => {
    const { result } = await setup()
    expect(result.current.text('appName')).toBe('Acme')
    expect(result.current.dirty).toBe(false)
    expect(result.current.canSave).toBe(false)
    expect(result.current.hasValues('colors')).toBe(true)
    expect(result.current.hasValues('links')).toBe(false)
  })

  it('an edit makes it dirty and previews the draft in the editing mode', async () => {
    const { result } = await setup()
    act(() => result.current.setText('appName', 'Globex'))
    await flush()
    expect(result.current.dirty).toBe(true)
    expect(result.current.canSave).toBe(true)
    const preview = useConfigStore.getState().brandingPreview
    expect(preview?.branding.appName).toBe('Globex')
    act(() => result.current.setEditingMode('dark'))
    await flush()
    expect(useConfigStore.getState().brandingPreview?.mode).toBe('dark')
  })

  it('discard drops the draft and returns to the saved values', async () => {
    const { result } = await setup()
    act(() => result.current.setText('appName', 'Globex'))
    act(() => result.current.discard())
    expect(result.current.text('appName')).toBe('Acme')
    expect(result.current.dirty).toBe(false)
  })

  it('an invalid value has an error under its path and blocks saving', async () => {
    const { result } = await setup()
    act(() => result.current.setText(result.current.colorPath('primary'), 'not a color'))
    expect(result.current.errors[result.current.colorPath('primary')]).toBeDefined()
    expect(result.current.canSave).toBe(false)
    expect(result.current.validText(result.current.colorPath('primary'))).toBeUndefined()
  })

  it('resets a section, and everything', async () => {
    const { result } = await setup()
    act(() => result.current.resetSection('colors'))
    expect(result.current.hasValues('colors')).toBe(false)
    expect(result.current.text('appName')).toBe('Acme')
    act(() => result.current.resetAll())
    expect(result.current.values).toEqual({})
    expect(result.current.dirty).toBe(true)
  })

  it('saves the draft with the logos it keeps, then is clean', async () => {
    const withLogo: BrandingResponse = {
      ...saved,
      branding: { ...saved.branding, logo: { light: { file: 'l.png', type: 'image/png', name: 'l.png', size: 1 } } },
    }
    const { result, harness } = await setup((request) => ({
      body: request.method === 'GET' ? withLogo : { ...withLogo, branding: { appName: 'Globex' } },
    }))
    act(() => result.current.setText('appName', 'Globex'))
    await act(async () => {
      await result.current.save()
    })
    await flush()
    const put = harness.requests.find((request) => request.method === 'PUT')
    expect(put?.path).toBe('admin/branding')
    expect(put?.body).toMatchObject({ branding: { appName: 'Globex' }, logo: { light: { file: 'l.png' } } })
    expect(result.current.dirty).toBe(false)
  })

  it('sends a chosen logo as base64', async () => {
    const { result, harness } = await setup()
    const file = new File(['abc'], 'new.png', { type: 'image/png' })
    act(() => result.current.selectLogo('dark', file))
    expect(result.current.logo('dark')?.name).toBe('new.png')
    await act(async () => {
      await result.current.save()
    })
    await flush()
    const put = harness.requests.find((request) => request.method === 'PUT')
    expect(put?.body).toMatchObject({ logo: { dark: { name: 'new.png', type: 'image/png', data: 'YWJj' } } })
  })

  it('refuses a logo of the wrong type and says so beside the buttons', async () => {
    const { result } = await setup()
    act(() => result.current.selectLogo('light', new File(['x'], 'a.gif', { type: 'image/gif' })))
    expect(result.current.footerNotice).toContain("That file can't be used")
    expect(result.current.footerError).toBeNull()
    expect(result.current.logo('light')).toBeUndefined()
  })

  it('refuses a dark logo without a light one until a light one is chosen', async () => {
    const { result } = await setup()
    act(() => result.current.selectLogo('dark', new File(['x'], 'd.png', { type: 'image/png' })))
    expect(result.current.footerNotice).toBe('Add a light logo to use a dark one.')
    expect(result.current.canSave).toBe(false)
    act(() => result.current.selectLogo('light', new File(['x'], 'l.png', { type: 'image/png' })))
    expect(result.current.footerNotice).toBeUndefined()
    expect(result.current.canSave).toBe(true)
  })

  it('shows a refused logo issue and a failed request in the footer, not on a field', async () => {
    const refusal = (body: object, status: number) =>
      setup((request) => (request.method === 'GET' ? { body: saved } : { status, body }))
    const logoRefused = await refusal(
      { code: 'BRANDING_INVALID', message: 'no', issues: ['logo.light: unsupported type'] },
      422,
    )
    act(() => logoRefused.result.current.setText('appName', 'Globex'))
    await act(async () => {
      logoRefused.result.current.save()
    })
    await flush()
    expect(logoRefused.result.current.footerError).not.toBeNull()
    expect(logoRefused.result.current.errors.appName).toBeUndefined()
    cleanup()

    const failed = await refusal({ code: 'SERVER_ERROR', message: 'Boom' }, 500)
    act(() => failed.result.current.setText('appName', 'Globex'))
    await act(async () => {
      failed.result.current.save()
    })
    await flush()
    expect(failed.result.current.footerError).not.toBeNull()
    expect(failed.result.current.errors).toEqual({})
  })

  it('keeps a save going when the admin edits while it is in flight', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { result } = await setup(async (request) => {
      if (request.method === 'GET') {
        return { body: saved }
      }
      await gate
      return { body: { ...saved, branding: (request.body as { branding: object }).branding } }
    })
    act(() => result.current.setText('appName', 'Globex'))
    act(() => result.current.save())
    await flush()
    expect(result.current.isSaving).toBe(true)
    act(() => result.current.setText('appName', 'Initech'))
    expect(result.current.isSaving).toBe(true)
    release()
    await flush()
    expect(result.current.isSaving).toBe(false)
    expect(result.current.text('appName')).toBe('Initech')
    expect(result.current.dirty).toBe(true)
  })

  it('discards the draft once a save with no later edits succeeds', async () => {
    let current = saved
    const { result } = await setup((request) => {
      if (request.method !== 'GET') {
        current = { ...saved, branding: (request.body as { branding: object }).branding }
      }
      return { body: current }
    })
    act(() => result.current.setText('appName', 'Globex'))
    await act(async () => {
      result.current.save()
    })
    await flush()
    expect(result.current.text('appName')).toBe('Globex')
    expect(result.current.dirty).toBe(false)
  })

  it('keeps the draft when the saved values are read again', async () => {
    const { result, harness } = await setup()
    act(() => result.current.setText('appName', 'Globex'))
    await act(async () => {
      await harness.queryClient.invalidateQueries()
    })
    await flush()
    expect(result.current.text('appName')).toBe('Globex')
    expect(result.current.dirty).toBe(true)
  })

  it('reads theme tokens a pasted export repeats under light or dark, and moves them on edit', async () => {
    const { result } = await setup((request) => ({
      body: {
        branding: { cssVars: { light: { radius: '0.5rem', 'font-sans': 'system-ui, Inter' } } },
        fontStatus: request.method === 'GET' ? { Inter: 'failed' } : {},
      },
    }))
    expect(result.current.text(themePath('radius'))).toBe('0.5rem')
    expect(result.current.fontStatusFor('font-sans')).toBe('failed')
    expect(result.current.dirty).toBe(false)
    act(() => result.current.setText(themePath('radius'), '1rem'))
    expect(result.current.values.cssVars?.light?.radius).toBeUndefined()
    expect(result.current.values.cssVars?.theme?.radius).toBe('1rem')
  })

  it('maps a refused save to its fields, and tells anything else in the footer', async () => {
    const { result } = await setup((request) =>
      request.method === 'GET'
        ? { body: saved }
        : { status: 422, body: { code: 'BRANDING_INVALID', message: 'no', issues: ['appName: too long'] } },
    )
    act(() => result.current.setText('appName', 'Globex'))
    await act(async () => {
      await result.current.save()
    })
    await flush()
    expect(result.current.errors.appName).toBeDefined()
    expect(result.current.footerError).toBeNull()
  })

  it('clears the preview and revokes chosen logos on unmount', async () => {
    const revoked: string[] = []
    const original = URL.revokeObjectURL
    URL.revokeObjectURL = (url: string) => void revoked.push(url)
    try {
      const { result, unmount } = await setup()
      act(() => result.current.selectLogo('light', new File(['x'], 'a.png', { type: 'image/png' })))
      expect(useConfigStore.getState().brandingPreview).toBeDefined()
      unmount()
      expect(useConfigStore.getState().brandingPreview).toBeUndefined()
      expect(revoked).toHaveLength(1)
    } finally {
      URL.revokeObjectURL = original
    }
  })

  it('tells a refusal no field shows in the footer, even beside a field issue', async () => {
    const { result } = await setup((request) =>
      request.method === 'GET'
        ? { body: saved }
        : {
            status: 422,
            body: {
              code: 'BRANDING_INVALID',
              message: 'no',
              issues: ['branding: must be 256 KB or smaller', "cssVars.light.shadow-nope: can't be set here"],
            },
          },
    )
    act(() => result.current.setText('appName', 'Globex'))
    await act(async () => {
      await result.current.save()
    })
    await flush()
    expect(result.current.footerError).not.toBeNull()
    expect(result.current.errors).toEqual({})
  })

  it('says why Save is off when the invalid value is in the other editing mode', async () => {
    const { result } = await setup()
    act(() => result.current.setText(modePath('dark', 'primary'), 'nope'))
    expect(result.current.editingMode).toBe('light')
    expect(result.current.canSave).toBe(false)
    expect(result.current.footerNotice).toBe('Fix the invalid value in Colors (dark mode) before saving.')
    act(() => result.current.setText(modePath('dark', 'primary'), '#000'))
    expect(result.current.footerNotice).toBeUndefined()
  })

  it('does not upload a logo again when an edit lands during its save', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let current = saved
    const { result, harness } = await setup(async (request) => {
      if (request.method === 'GET') {
        return { body: current }
      }
      await gate
      current = {
        branding: {
          ...(request.body as { branding: object }).branding,
          logo: { light: { file: 'l.png', type: 'image/png', name: 'new.png', size: 1 } },
        },
        fontStatus: {},
      }
      return { body: current }
    })
    act(() => result.current.selectLogo('light', new File(['abc'], 'new.png', { type: 'image/png' })))
    act(() => result.current.save())
    await flush()
    act(() => result.current.setText('appName', 'Initech'))
    release()
    await flush()
    await act(async () => {
      result.current.save()
    })
    await flush()
    const puts = harness.requests.filter((request) => request.method === 'PUT')
    expect(puts).toHaveLength(2)
    expect(puts[1].body).toMatchObject({ logo: { light: { file: 'l.png' } } })
  })

  it('keeps a removal of a logo whose first upload is still saving', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let current = saved
    const { result } = await setup(async (request) => {
      if (request.method === 'GET') {
        return { body: current }
      }
      await gate
      current = {
        branding: {
          ...(request.body as { branding: object }).branding,
          logo: { light: { file: 'l.png', type: 'image/png', name: 'new.png', size: 1 } },
        },
        fontStatus: {},
      }
      return { body: current }
    })
    act(() => result.current.selectLogo('light', new File(['abc'], 'new.png', { type: 'image/png' })))
    act(() => result.current.save())
    await flush()
    act(() => result.current.removeLogo('light'))
    release()
    await flush()
    expect(result.current.logo('light')).toBeUndefined()
    expect(result.current.dirty).toBe(true)
  })

  it('reads a font status only for a family the server listed', async () => {
    const body = JSON.parse(
      JSON.stringify({ branding: { cssVars: { theme: { 'font-sans': '__proto__' } } }, fontStatus: {} }),
    )
    const { result } = await setup(() => ({ body }))
    expect(result.current.fontStatusFor('font-sans')).toBeUndefined()
  })
})

describe('length conversion helpers', () => {
  it('turns a typed percentage into the stored ratio, and keeps what it cannot read', () => {
    expect(toRatio('10')).toBe('0.1')
    expect(toRatio(' 12.5 ')).toBe('0.125')
    expect(toRatio('')).toBeUndefined()
    expect(toRatio('abc')).toBe('abc')
  })

  it('shows a stored opacity as a percentage, or what was typed while it still matches', () => {
    expect(opacityText('0.1', undefined)).toBe('10')
    expect(opacityText(undefined, undefined)).toBe('')
    expect(opacityText('0.1', '10.0')).toBe('10.0')
    expect(opacityText('0.1', '20')).toBe('10')
    expect(opacityText('junk', undefined)).toBe('junk')
  })

  it('splits a stored length into its number and unit, longest unit first', () => {
    expect(splitLength('0.5rem', ['rem', 'px'])).toEqual({ text: '0.5', unit: 'rem' })
    expect(splitLength('-0.05em', ['em', 'rem', 'px'])).toEqual({ text: '-0.05', unit: 'em' })
    expect(splitLength('3', ['px'])).toEqual({ text: '3' })
    expect(splitLength(undefined, ['px'])).toEqual({ text: '' })
  })

  it('steps within the bounds of the active unit', () => {
    expect(stepLength('-1', 1, 'letter-spacing', 'px')).toBe('-0.92')
    expect(stepLength('-1.6', -1, 'letter-spacing', 'px')).toBe('-1.6')
    expect(stepLength('-0.1', -1, 'letter-spacing', 'em')).toBe('-0.1')
    expect(stepLength('3.2', 1, 'letter-spacing', 'px')).toBe('3.2')
    expect(stepLength('1.9', 1, 'radius', 'rem')).toBe('2')
    expect(stepLength('', 1, 'radius', 'px')).toBe('12')
    expect(stepLength('95', 1, 'shadow-opacity', '%')).toBe('100')
    expect(stepLength('x', 1, 'shadow-blur', 'px')).toBe('4')
  })
})
