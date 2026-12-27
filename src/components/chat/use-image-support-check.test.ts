/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clearImageSupportCache, getCachedImageSupport, setCachedImageSupport } from '@/ai/image-support'
import { useConfigStore } from '@/api/config-store'
import { seedConfigModels } from '@/test-utils/config-models'
import { buildAttachmentPart } from '@/lib/attachments'
import { getClock } from '@/testing-library'
import { createQueryTestWrapper } from '@/test-utils/react-query'
import type { AttachmentData, Model, ThunderboltUIMessage } from '@/types'
import {
  defaultModelDeepSeekV41Flash,
  defaultModelGlm53,
  defaultModelId,
  defaultModels,
  defaultModelsVersion,
} from '@shared/defaults/models'
import { type ImageSupport } from '@shared/models'
import { focusManager } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { isImageAttachment, useImageSupportCheck } from './use-image-support-check'

const model = {
  id: 'm1',
  name: 'Local VLM',
  provider: 'custom',
  model: 'llava',
  url: 'http://localhost:11434/v1',
} as Model

const attachment = (mimeType: string): AttachmentData => ({ localFileId: mimeType, filename: 'file', mimeType })
const image = attachment('image/jpeg')

/** A thread whose one user message carried an image. */
const threadWithImage = [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'look' }, buildAttachmentPart(image)] },
] as ThunderboltUIMessage[]

const flush = () =>
  act(async () => {
    await getClock().runAllAsync()
  })

/** A detect call whose verdict the test settles by hand. */
const deferredDetect = () => {
  const settle: { resolve?: (support: ImageSupport) => void; reject?: (error: Error) => void } = {}
  const detect = mock(
    () =>
      new Promise<ImageSupport>((resolve, reject) => {
        settle.resolve = resolve
        settle.reject = reject
      }),
  )
  return { detect, settle }
}

const renderCheck = (options: Partial<Parameters<typeof useImageSupportCheck>[0]>) =>
  renderHook(
    () =>
      useImageSupportCheck({ model, attachments: [image], messages: [], hasDraft: true, enabled: true, ...options }),
    {
      wrapper: createQueryTestWrapper(),
    },
  )

describe('isImageAttachment', () => {
  it('matches images sent as raw bytes', () => {
    expect(isImageAttachment(attachment('image/png'))).toBe(true)
    expect(isImageAttachment(attachment('image/webp'))).toBe(true)
  })

  it('ignores documents and text-delivered files', () => {
    expect(isImageAttachment(attachment('application/pdf'))).toBe(false)
    expect(isImageAttachment(attachment('text/plain'))).toBe(false)
  })
})

describe('useImageSupportCheck', () => {
  beforeEach(() => {
    clearImageSupportCache()
  })

  const originalConfig = useConfigStore.getState().config

  afterEach(() => {
    cleanup()
    useConfigStore.setState({ config: originalConfig })
  })

  it('does nothing without an image in the draft or the thread', () => {
    const { detect } = deferredDetect()
    const { result } = renderCheck({ attachments: [attachment('application/pdf')], detect })
    expect(result.current.notice).toBeUndefined()
    expect(detect).not.toHaveBeenCalled()
  })

  it('does nothing for agents that deliver files themselves', () => {
    const { detect } = deferredDetect()
    const { result } = renderCheck({ enabled: false, detect })
    expect(result.current.notice).toBeUndefined()
    expect(detect).not.toHaveBeenCalled()
  })

  it('holds the send while checking, then clears it for a model that reads images', async () => {
    const { detect, settle } = deferredDetect()
    const { result } = renderCheck({ detect })
    await flush()
    expect(result.current.notice).toBe('checking')
    expect(detect).toHaveBeenCalledTimes(1)

    settle.resolve?.('supported')
    await flush()
    expect(result.current.notice).toBeUndefined()
  })

  it('answers immediately from this device’s cache', () => {
    setCachedImageSupport(model, 'unsupported')
    const { detect } = deferredDetect()
    const { result } = renderCheck({ detect })
    expect(result.current.notice).toBe('unsupported')
    expect(detect).not.toHaveBeenCalled()
  })

  it('lets the send go ahead when the check can’t reach a verdict', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const { detect, settle } = deferredDetect()
    const { result } = renderCheck({ detect })
    await flush()

    settle.reject?.(new Error('Invalid JSON response containing secret-provider-key'))
    await flush()
    expect(result.current.notice).toBeUndefined()
    expect(warn.mock.calls.flat().map(String).join(' ')).not.toContain('secret-provider-key')
    warn.mockRestore()
  })

  it('doesn’t re-run a failed check when the window regains focus', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const detect = mock(async (): Promise<ImageSupport> => {
      throw new Error('Probe failed with status 500')
    })
    renderCheck({ detect })
    await flush()
    expect(detect).toHaveBeenCalledTimes(1)

    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await flush()
    expect(detect).toHaveBeenCalledTimes(1)
    focusManager.setFocused(undefined)
    warn.mockRestore()
  })

  describe('thread history', () => {
    it('waits for the user to start a message before checking a thread’s earlier images', async () => {
      const { detect } = deferredDetect()
      const { result } = renderCheck({ attachments: [], messages: threadWithImage, hasDraft: false, detect })
      await flush()
      expect(detect).not.toHaveBeenCalled()
      expect(result.current.notice).toBeUndefined()
    })

    it('checks a thread’s earlier images once the user starts a message', async () => {
      const { detect } = deferredDetect()
      const { result } = renderCheck({ attachments: [], messages: threadWithImage, hasDraft: true, detect })
      await flush()
      expect(detect).toHaveBeenCalledTimes(1)
      expect(result.current.notice).toBe('checking')
    })

    it('doesn’t block a text-only send for a model that can’t read the earlier images', () => {
      setCachedImageSupport(model, 'unsupported')
      const { result } = renderCheck({ attachments: [], messages: threadWithImage })
      expect(result.current.notice).toBeUndefined()
    })
  })

  it('checks again when the user switches to a model that hasn’t been checked', async () => {
    setCachedImageSupport(model, 'supported')
    const other = { ...model, id: 'm2', name: 'Other VLM', model: 'qwen-vl' } as Model
    const { detect } = deferredDetect()
    const { result, rerender } = renderHook(
      ({ selected }: { selected: Model }) =>
        useImageSupportCheck({
          model: selected,
          attachments: [image],
          messages: [],
          hasDraft: true,
          enabled: true,
          detect,
        }),
      { wrapper: createQueryTestWrapper(), initialProps: { selected: model } },
    )
    await flush()
    expect(result.current.notice).toBeUndefined()
    expect(detect).not.toHaveBeenCalled()

    rerender({ selected: other })
    await flush()
    expect(detect).toHaveBeenCalledTimes(1)
    expect(detect).toHaveBeenCalledWith(expect.objectContaining({ model: 'qwen-vl' }), expect.any(Function))
    expect(result.current.notice).toBe('checking')
  })

  describe('try anyway', () => {
    it('lets the user overrule a detected verdict, and remembers it', async () => {
      setCachedImageSupport(model, 'unsupported')
      const { result } = renderCheck({})
      expect(result.current.notice).toBe('unsupported')

      act(() => {
        result.current.tryAnyway?.()
      })
      await flush()
      expect(result.current.notice).toBeUndefined()
      expect(getCachedImageSupport(model)).toBe('supported')
    })

    it('isn’t offered when a fixed rule rules images out', () => {
      seedConfigModels()
      const glm53 = { id: 'glm', name: 'GLM 5.3', provider: 'tinfoil', model: 'glm-5-3', url: null } as Model
      const { result } = renderCheck({ model: glm53 })
      expect(result.current.notice).toBe('unsupported')
      expect(result.current.tryAnyway).toBeUndefined()
    })
  })

  describe('a newer lineup arriving with /config', () => {
    beforeEach(() => {
      seedConfigModels()
    })

    const declare = (modelId: string, support: ImageSupport) =>
      act(async () => {
        useConfigStore.setState({
          config: {
            defaults: {
              models: {
                version: defaultModelsVersion + 1,
                defaultModelId,
                data: [...defaultModels],
                imageSupport: { [modelId]: support },
              },
            },
          },
        })
      })

    // Detection disagrees with the new declaration, so only the declaration can produce the expected result.
    it('lifts the block when it declares a bundled-unsupported model supported', async () => {
      const detect = mock(async (): Promise<ImageSupport> => 'unsupported')
      const { result } = renderCheck({ model: defaultModelGlm53 as Model, detect })
      expect(result.current.notice).toBe('unsupported')

      await declare(defaultModelGlm53.id, 'supported')

      expect(result.current.notice).toBeUndefined()
    })

    it('blocks without an override when it declares a bundled-supported model unsupported', async () => {
      const detect = mock(async (): Promise<ImageSupport> => 'supported')
      const { result } = renderCheck({ model: defaultModelDeepSeekV41Flash as Model, detect })
      expect(result.current.notice).toBeUndefined()

      await declare(defaultModelDeepSeekV41Flash.id, 'unsupported')

      expect(result.current.notice).toBe('unsupported')
      expect(result.current.tryAnyway).toBeUndefined()
    })
  })
})
