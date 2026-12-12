/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { OrgDeploymentAgent } from '@shared/org-agents'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, type FakeReply, type FakeRequest, flush } from '../../test-utils'
import { OrgDeploymentPipelines } from './org-deployment-pipelines'

const hr: OrgDeploymentAgent = {
  id: 'hr-docs',
  name: 'HR Docs',
  description: 'Answers from the HR handbook.',
  enabled: true,
  allowedByEnv: true,
  prices: null,
}
const legal: OrgDeploymentAgent = {
  id: 'legal',
  name: 'Legal',
  description: null,
  enabled: false,
  allowedByEnv: false,
  prices: null,
}

/** The section under a sibling the panel always shows, so an absence is checked against a rendered panel. */
const renderPipelines = async (reply: (request: FakeRequest) => FakeReply | Promise<FakeReply>) => {
  const harness = createAdminTestHarness(reply)
  render(
    <>
      <p>Panel</p>
      <OrgDeploymentPipelines />
    </>,
    { wrapper: harness.wrapper },
  )
  await flush()
  expect(screen.getByText('Panel')).toBeInTheDocument()
  return harness
}

/**
 * A backend holding the pipelines: a PATCH merges its body into the one it names, as the real one does.
 * With `listFailsAfterSave`, every list read after a PATCH answers 500.
 */
const pipelineBackend = (items: OrgDeploymentAgent[], { listFailsAfterSave = false } = {}) => {
  const stored = [...items]
  let saved = false
  return (request: FakeRequest): FakeReply => {
    if (request.method === 'PATCH') {
      saved = true
      const index = stored.findIndex((item) => request.path.endsWith(`/${item.id}`))
      stored[index] = { ...stored[index], ...(request.body as Partial<OrgDeploymentAgent>) }
      return { body: stored[index] }
    }
    return listFailsAfterSave && saved ? { status: 500, body: {} } : { body: { items: stored } }
  }
}

const patches = (requests: FakeRequest[]) => requests.filter((request) => request.method === 'PATCH')

describe('OrgDeploymentPipelines', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('renders nothing while the list loads, so no switch shows a state it does not know', async () => {
    await renderPipelines(() => new Promise<FakeReply>(() => {}))
    expect(screen.queryByText('Pipelines')).not.toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('says the deployment has none when the list is empty', async () => {
    await renderPipelines(() => ({ body: { items: [] } }))
    expect(screen.getByText('Pipelines')).toBeInTheDocument()
    expect(screen.getByText('This deployment has no pipelines.')).toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('shows each pipeline with its switch and description', async () => {
    await renderPipelines(() => ({ body: { items: [hr, legal] } }))
    expect(screen.getByRole('switch', { name: 'HR Docs' })).toBeChecked()
    expect(screen.getByRole('switch', { name: 'Legal' })).not.toBeChecked()
    expect(screen.getByText('Answers from the HR handbook.')).toBeInTheDocument()
    expect(screen.queryByText('This deployment has no pipelines.')).not.toBeInTheDocument()
  })

  it('marks only the pipeline ENABLED_AGENTS hides, with its switch off and locked even when turned on', async () => {
    const hiddenOn = { ...legal, enabled: true }
    await renderPipelines(() => ({ body: { items: [hr, hiddenOn] } }))
    const notes = screen.getAllByText(/Hidden by the deployment's/)
    expect(notes).toHaveLength(1)
    expect(notes[0].closest('li')).toHaveTextContent('Legal')
    expect(screen.getByRole('switch', { name: 'Legal' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: 'Legal' })).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'HR Docs' })).toBeEnabled()
  })

  describe('prices', () => {
    const priced = { ...hr, prices: { input: 2, output: 8 } }
    const open = (name: string) => fireEvent.click(screen.getByRole('button', { name: `Edit prices for ${name}` }))
    const fill = (label: string, value: string) =>
      fireEvent.change(within(screen.getByRole('dialog')).getByLabelText(label), { target: { value } })
    const saveButton = () => within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' })
    const rowOf = (name: string) => screen.getByRole('switch', { name }).closest('li')!

    it('shows the current prices on the row, and a dash for a pipeline with none', async () => {
      await renderPipelines(pipelineBackend([priced, legal]))
      expect(rowOf('HR Docs')).toHaveTextContent('Input 2 · Output 8 USD per 1M tokens')
      expect(rowOf('Legal')).toHaveTextContent('—')
      expect(rowOf('Legal')).not.toHaveTextContent('Input')
    })

    it('opens a dialog filled from the row, with no cache field and Save off until something changes', async () => {
      await renderPipelines(pipelineBackend([priced, legal]))
      open('HR Docs')
      expect(screen.getByRole('dialog')).toHaveTextContent('Prices for HR Docs')
      expect(screen.getByLabelText('Input price')).toHaveValue('2')
      expect(screen.getByLabelText('Output price')).toHaveValue('8')
      expect(screen.queryByLabelText('Cache read price')).not.toBeInTheDocument()
      expect(saveButton()).toBeDisabled()
    })

    it("focuses its own Input price on open, even beside a pipeline whose id ends in '-price-input'", async () => {
      const short = { ...hr, id: 'hr', name: 'HR' }
      const lookalike = { ...hr, id: 'hr-price-input', name: 'HR price input' }
      const harness = await renderPipelines(pipelineBackend([short, lookalike]))
      open('HR')
      await flush()

      expect(within(screen.getByRole('dialog')).getByLabelText('Input price')).toHaveFocus()
      expect(screen.getByRole('switch', { name: 'HR price input', hidden: true })).toBeChecked()
      expect(patches(harness.requests)).toEqual([])
    })

    it('saves with a PATCH that carries prices and no enabled, closes, and shows the new price', async () => {
      const harness = await renderPipelines(pipelineBackend([hr]))
      open('HR Docs')
      fill('Input price', '1.50')
      fill('Output price', '6')
      fireEvent.click(saveButton())
      await flush()

      expect(patches(harness.requests)).toMatchObject([
        { path: 'admin/deployment-agents/hr-docs', body: { prices: { input: 1.5, output: 6 } } },
      ])
      expect(patches(harness.requests)[0].body).not.toHaveProperty('enabled')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(rowOf('HR Docs')).toHaveTextContent('Input 1.5 · Output 6 USD per 1M tokens')
    })

    it('shows the saved price even when the list refetch after the save fails', async () => {
      await renderPipelines(pipelineBackend([hr, legal], { listFailsAfterSave: true }))
      open('HR Docs')
      fill('Input price', '1')
      fill('Output price', '3')
      fireEvent.click(saveButton())
      await flush()

      expect(rowOf('HR Docs')).toHaveTextContent('Input 1 · Output 3 USD per 1M tokens')
      expect(rowOf('Legal')).toHaveTextContent('—')
      expect(screen.getByRole('switch', { name: 'HR Docs' })).toBeChecked()
    })

    it('closes on Cancel without a request, and the next open starts from the row again', async () => {
      const harness = await renderPipelines(pipelineBackend([priced]))
      open('HR Docs')
      fill('Output price', '9')
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
      await flush()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(patches(harness.requests)).toEqual([])

      open('HR Docs')
      expect(screen.getByLabelText('Output price')).toHaveValue('8')
    })

    it('returns focus to the Edit prices button after Escape, Cancel and Save', async () => {
      await renderPipelines(pipelineBackend([hr]))
      const button = screen.getByRole('button', { name: 'Edit prices for HR Docs' })

      open('HR Docs')
      fireEvent.keyDown(screen.getByLabelText('Input price'), { key: 'Escape' })
      await flush()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(button).toHaveFocus()

      open('HR Docs')
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
      await flush()
      expect(button).toHaveFocus()

      open('HR Docs')
      fill('Input price', '1')
      fill('Output price', '2')
      fireEvent.click(saveButton())
      await flush()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(button).toHaveFocus()
    })

    it('sends one PATCH when Save is clicked twice before the answer', async () => {
      const release = Promise.withResolvers<FakeReply>()
      const harness = await renderPipelines((request) =>
        request.method === 'PATCH' ? release.promise : { body: { items: [hr] } },
      )
      open('HR Docs')
      fill('Input price', '1')
      fill('Output price', '2')
      const save = saveButton()
      fireEvent.click(save)
      fireEvent.click(save)
      await flush()
      expect(patches(harness.requests)).toHaveLength(1)

      release.resolve({ body: { ...hr, prices: { input: 1, output: 2 } } })
      await flush()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(patches(harness.requests)).toHaveLength(1)
    })

    it('does not close a reopened dialog when a save from the cancelled one lands late', async () => {
      const release = Promise.withResolvers<FakeReply>()
      const listed = [hr]
      await renderPipelines((request) =>
        request.method === 'PATCH'
          ? release.promise.then((reply) => {
              listed[0] = reply.body as OrgDeploymentAgent
              return reply
            })
          : { body: { items: listed } },
      )
      open('HR Docs')
      fill('Input price', '1')
      fill('Output price', '2')
      fireEvent.click(saveButton())
      await flush()
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
      // Not `flush()`: the clock would run the unobserved, still pending save's cleanup timer for ever.
      await act(async () => {})

      open('HR Docs')
      fill('Input price', '3')
      release.resolve({ body: { ...hr, prices: { input: 1, output: 2 } } })
      await flush()

      expect(screen.getByRole('dialog')).toBeInTheDocument()
      expect(screen.getByLabelText('Input price')).toHaveValue('3')

      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
      await flush()
      expect(rowOf('HR Docs')).toHaveTextContent('Input 1 · Output 2 USD per 1M tokens')
    })

    it('keeps what is typed when the list refreshes behind the dialog', async () => {
      const harness = await renderPipelines(pipelineBackend([priced]))
      open('HR Docs')
      fill('Output price', '9')
      act(() => {
        harness.queryClient.setQueryData(adminQueryKeys.orgDeploymentAgents, [
          { ...hr, prices: { input: 2, output: 10 } },
        ])
      })
      await flush()
      expect(screen.getByLabelText('Output price')).toHaveValue('9')
    })

    it.each(['1,5', '1x5', 'abc', '1e', '-1'])('refuses %s, with the error shown and nothing sent', async (text) => {
      const harness = await renderPipelines(pipelineBackend([hr]))
      open('HR Docs')
      fill('Input price', text)
      fill('Output price', '6')
      expect(screen.getByLabelText('Input price')).toHaveValue(text)
      expect(screen.getByText(/Enter both prices/)).toBeInTheDocument()
      expect(saveButton()).toBeDisabled()
      expect(patches(harness.requests)).toEqual([])
    })

    it('refuses one price alone, and emptying both prices of a priced pipeline', async () => {
      await renderPipelines(pipelineBackend([priced, legal]))
      open('Legal')
      fill('Input price', '1')
      expect(screen.getByText(/Enter both prices/)).toBeInTheDocument()
      expect(saveButton()).toBeDisabled()
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))

      open('HR Docs')
      fill('Input price', '')
      fill('Output price', '')
      expect(screen.getByText(/Enter both prices/)).toBeInTheDocument()
      expect(saveButton()).toBeDisabled()
    })

    it('accepts an exponent, and sends nothing for the same rate spelled with other zeroes', async () => {
      await renderPipelines(pipelineBackend([priced]))
      open('HR Docs')
      fill('Input price', '2.00')
      fill('Output price', '8.0')
      expect(saveButton()).toBeDisabled()
      fill('Output price', '8e-1')
      expect(saveButton()).toBeEnabled()
    })

    it('states the largest price, and ties the error to both inputs', async () => {
      await renderPipelines(pipelineBackend([hr]))
      open('HR Docs')
      const input = screen.getByLabelText('Input price')
      const output = screen.getByLabelText('Output price')
      expect(input).toHaveAttribute('aria-invalid', 'false')
      expect(input).not.toHaveAttribute('aria-describedby')

      fill('Input price', '1000000.01')
      const alert = screen.getByText(/Enter both prices/)
      expect(alert).toHaveTextContent('from 0 to 1,000,000,')
      for (const field of [input, output]) {
        expect(field).toHaveAttribute('aria-invalid', 'true')
        expect(field).toHaveAttribute('aria-describedby', alert.id)
      }
      fill('Input price', '1000000')
      fill('Output price', '5')
      expect(screen.queryByText(/Enter both prices/)).not.toBeInTheDocument()
    })

    it('stays open with the error when the save is refused, and lets the admin try again', async () => {
      const harness = await renderPipelines((request) =>
        request.method === 'PATCH' ? { status: 500, body: {} } : { body: { items: [hr] } },
      )
      open('HR Docs')
      fill('Input price', '1')
      fill('Output price', '2')
      fireEvent.click(saveButton())
      await flush()
      expect(within(screen.getByRole('dialog')).getByRole('alert')).toBeInTheDocument()
      expect(screen.getByLabelText('Input price')).toHaveValue('1')

      fireEvent.click(saveButton())
      await flush()
      expect(patches(harness.requests)).toHaveLength(2)
    })

    it('keeps the switch sending only enabled', async () => {
      const harness = await renderPipelines(pipelineBackend([priced]))
      fireEvent.click(screen.getByRole('switch', { name: 'HR Docs' }))
      await flush()

      expect(patches(harness.requests)).toMatchObject([{ body: { enabled: false } }])
      expect(patches(harness.requests)[0].body).not.toHaveProperty('prices')
    })

    it('renders a pipeline whose id is an inherited object key, beside an ordinary one', async () => {
      await renderPipelines(pipelineBackend([{ ...hr, id: 'constructor', name: 'Constructor' }, legal]))
      expect(screen.getByRole('switch', { name: 'Constructor' })).toBeInTheDocument()
      open('Constructor')
      fill('Input price', '1')
      fill('Output price', '2')
      expect(saveButton()).toBeEnabled()
    })
  })
})
