/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ContextWindowTooSmallError } from '@shared/agent-core/compaction-errors'
import { maxRetries } from '@/chats/chat-instance'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createMockHttpClient } from '@/test-utils/http-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { getClock } from '@/testing-library'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import type { ReactElement } from 'react'
import { getFormatters } from '@/i18n/format'
import { usageLimitErrorMessage } from '@/lib/error-utils'
import { nextMonthStartDayUtc } from '@shared/usage-limits'
import { ErrorMessage } from './error-message'

afterEach(cleanup)

describe('ErrorMessage', () => {
  describe('cause-specific errors', () => {
    const cases = [
      {
        kind: 'attestation',
        message: "Couldn't verify the secure AI connection. This is usually temporary — try again in a moment.",
      },
      {
        kind: 'timeout',
        message: 'The AI provider took too long to respond. Try again.',
      },
      {
        kind: 'provider',
        message: 'The AI provider is having trouble right now. Try again in a moment.',
      },
      {
        kind: 'network',
        message: 'Connection problem. Check your internet and try again.',
      },
      {
        kind: 'connection-lost',
        message:
          'The agent connection was lost during the previous turn. Retrying may repeat actions the agent already performed.',
      },
      {
        kind: 'tools-unsupported',
        message: "This model doesn't support tools.",
      },
      {
        kind: 'context-too-small',
        message:
          "This model's context window is too small for the assistant's instructions and tools. Turn off tools, or choose a model with a larger context window.",
      },
      {
        kind: 'agent-unavailable',
        message: 'This agent was disabled or deleted. Choose another agent to continue.',
      },
      {
        kind: 'output-limit',
        message: 'The model ran out of room before it could answer. Try again, or ask for something smaller.',
      },
    ] as const

    for (const { kind, message } of cases) {
      it(`shows ${kind} guidance with Retry`, () => {
        const onRetry = mock(() => {})
        const error = new Error(JSON.stringify({ error: 'Request failed', kind }))

        render(<ErrorMessage retryCount={maxRetries} retriesExhausted={true} error={error} onRetry={onRetry} />)

        expect(screen.getByText(message)).toBeTruthy()
        expect(screen.getByText('Retry')).toBeTruthy()
      })
    }
  })

  describe('org model refusals', () => {
    for (const [code, message] of [
      ['ORG_MODEL_UNAVAILABLE', 'This model is no longer available. Choose another model to continue.'],
      [
        'ORG_MODEL_UPSTREAM_AUTH',
        "This organization model isn't working. Ask your administrator to check it, or choose another model.",
      ],
    ] as const) {
      it(`names ${code} from the backend's code`, () => {
        const status = code === 'ORG_MODEL_UNAVAILABLE' ? 404 : 502
        const error = new Error(`${status} ${JSON.stringify({ error: { code } })}`)
        render(<ErrorMessage retryCount={0} retriesExhausted={true} error={error} />)
        expect(screen.getByText(message)).toBeTruthy()
      })
    }
  })

  describe('rate limit errors', () => {
    beforeAll(setupTestDatabase)
    afterAll(teardownTestDatabase)

    const renderForMember = (element: ReactElement) =>
      render(element, {
        wrapper: createTestProvider({
          authClient: createMockAuthClient({ session: { user: { id: 'member', email: 'member@example.test' } } }),
          httpClient: createMockHttpClient({ usage: null, status: 'available' }),
        }),
      })

    it('keeps the generic rate-limit copy for an unrelated JSON 429', async () => {
      const error = new Error(JSON.stringify({ error: 'Rate limited', status: 429 }))
      renderForMember(<ErrorMessage retryCount={0} retriesExhausted={false} error={error} />)
      await act(async () => getClock().tickAsync(50))
      expect(screen.queryByText('Ask for more')).toBeNull()

      expect(screen.getByText('Too many requests. Please try again in a moment.')).toBeTruthy()
      expect(screen.queryByText('AI usage limit reached')).toBeNull()
    })

    it('should show rate limit message for JSON 429 statusCode', () => {
      const error = new Error(JSON.stringify({ error: 'Rate limited', statusCode: 429 }))
      render(<ErrorMessage retryCount={0} retriesExhausted={false} error={error} />)

      expect(screen.getByText('Too many requests. Please try again in a moment.')).toBeTruthy()
    })

    it('should show rate limit message for "too many requests" string', () => {
      const error = new Error('Too many requests. Please try again later.')
      render(<ErrorMessage retryCount={0} retriesExhausted={false} error={error} />)

      expect(screen.getByText('Too many requests. Please try again in a moment.')).toBeTruthy()
    })

    const quotaCases = [
      {
        label: 'direct pi-ai 5-hour quota error',
        error: new Error('429 {"code":"INFERENCE_QUOTA_EXCEEDED","window":"5h"}'),
        message: "You've reached your AI usage limit for the current 5-hour window. Try again later.",
      },
      {
        label: 'serialized SecureClient 7-day quota error',
        error: new Error(
          JSON.stringify({
            error: JSON.stringify({ error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: '7d' } }),
            status: 429,
            isRetryable: true,
            kind: 'rate-limit',
          }),
        ),
        message: "You've reached your AI usage limit for the current 7-day window. Try again later.",
      },
    ]

    for (const { label, error, message } of quotaCases) {
      it(`shows personalized copy without retry controls for a ${label}`, async () => {
        const onRetry = mock(() => {})
        renderForMember(<ErrorMessage retryCount={1} retriesExhausted={false} error={error} onRetry={onRetry} />)
        await act(async () => getClock().tickAsync(50))
        expect(screen.getByRole('button', { name: 'Ask for more' })).toBeTruthy()

        expect(screen.getByText('AI usage limit reached')).toBeTruthy()
        expect(screen.getByText(message)).toBeTruthy()
        expect(screen.queryByText('Too many requests. Please try again in a moment.')).toBeNull()
        expect(screen.queryByText('Something went wrong. Please try again.')).toBeNull()
        expect(screen.queryByText('Retry')).toBeNull()
        expect(screen.queryByText(/Retrying/)).toBeNull()
      })
    }

    it('shows the plain rate limit with its own copy and without the usage-limit title', () => {
      render(<ErrorMessage retryCount={0} retriesExhausted={false} error={new Error('Too many requests.')} />)

      expect(screen.getByText('Too many requests. Please try again in a moment.')).toBeTruthy()
      expect(screen.queryByText('AI usage limit reached')).toBeNull()
    })

    it('offers a request for the monthly limit even with hidden meters', async () => {
      renderForMember(
        <ErrorMessage retryCount={0} retriesExhausted={false} error={new Error(usageLimitErrorMessage)} />,
      )
      await act(async () => getClock().tickAsync(50))
      expect(screen.getByRole('button', { name: 'Ask for more' })).toBeTruthy()

      expect(screen.getByText('AI usage limit reached')).toBeTruthy()
      expect(screen.queryByText('Too many requests. Please try again in a moment.')).toBeNull()
    })

    it('names the reset date for the monthly usage limit, without retry controls', () => {
      const onRetry = mock(() => {})
      renderForMember(
        <ErrorMessage
          retryCount={1}
          retriesExhausted={false}
          error={new Error(usageLimitErrorMessage)}
          onRetry={onRetry}
        />,
      )

      const date = getFormatters('en').date(nextMonthStartDayUtc(new Date()))
      expect(
        screen.getByText(
          `You've reached your monthly usage limit. It resets on ${date}. Ask your admin if you need more.`,
        ),
      ).toBeTruthy()
      expect(screen.queryByText('Retry')).toBeNull()
      expect(screen.queryByText(/Retrying/)).toBeNull()
    })

    it('names the UTC reset day from a time zone west of UTC', () => {
      const originalTimeZone = process.env.TZ
      process.env.TZ = 'America/Los_Angeles'
      try {
        renderForMember(
          <ErrorMessage
            retryCount={1}
            retriesExhausted={false}
            error={new Error(usageLimitErrorMessage)}
            onRetry={mock(() => {})}
          />,
        )
        const date = getFormatters('en').date(nextMonthStartDayUtc(new Date()))
        expect(screen.getByText(new RegExp(`resets on ${date}\\.`))).toBeTruthy()
      } finally {
        process.env.TZ = originalTimeZone ?? 'UTC'
      }
    })

    it('should not show retry button or spinner for rate limit errors', () => {
      const error = new Error(JSON.stringify({ error: 'Rate limited', status: 429 }))
      const onRetry = mock(() => {})
      render(<ErrorMessage retryCount={1} retriesExhausted={false} error={error} onRetry={onRetry} />)

      expect(screen.queryByText('Retry')).toBeNull()
      expect(screen.queryByText(/Retrying/)).toBeNull()
    })

    it('should take priority over retry state', () => {
      const error = new Error(JSON.stringify({ error: 'Rate limited', status: 429 }))
      render(<ErrorMessage retryCount={2} retriesExhausted={false} error={error} />)

      expect(screen.getByText('Too many requests. Please try again in a moment.')).toBeTruthy()
      expect(screen.queryByText(/Retrying/)).toBeNull()
    })
  })

  describe('hosted agent run in progress', () => {
    // How the managed-http adapter serializes the endpoint's 429.
    const runInProgress = new Error(
      JSON.stringify({ error: JSON.stringify({ error: { code: 'AGENT_RUN_IN_PROGRESS' } }), status: 429 }),
    )

    it('says the agent is still answering while the delayed retry is pending, not a rate limit', () => {
      render(<ErrorMessage retryCount={1} retriesExhausted={false} error={runInProgress} />)

      expect(
        screen.getByText(`The agent is still finishing your previous message. Trying again (1/${maxRetries})…`),
      ).toBeTruthy()
      expect(screen.queryByText('Too many requests. Please try again in a moment.')).toBeNull()
    })

    it('offers Retry with its own copy once the retries are spent', () => {
      const onRetry = mock(() => {})
      render(<ErrorMessage retryCount={maxRetries} retriesExhausted={true} error={runInProgress} onRetry={onRetry} />)

      expect(
        screen.getByText('The agent is still finishing your previous message. Try again in a minute.'),
      ).toBeTruthy()
      fireEvent.click(screen.getByText('Retry'))
      expect(onRetry).toHaveBeenCalledTimes(1)
    })
  })

  it('sends the member to an administrator when the hosted agent has no model provider', () => {
    const unavailable = new Error(
      JSON.stringify({ error: JSON.stringify({ error: { code: 'AGENT_PROVIDER_UNAVAILABLE' } }), status: 503 }),
    )
    render(<ErrorMessage retryCount={0} retriesExhausted={true} error={unavailable} />)

    expect(
      screen.getByText(
        "This agent's model provider isn't set up. Ask your administrator to check it, or choose another agent.",
      ),
    ).toBeTruthy()
  })

  it('names oversized project and skill instructions when the hosted agent refuses them', () => {
    const tooLarge = new Error(
      JSON.stringify({ error: JSON.stringify({ error: { code: 'AGENT_INSTRUCTIONS_TOO_LARGE' } }), status: 400 }),
    )
    render(<ErrorMessage retryCount={0} retriesExhausted={true} error={tooLarge} />)

    expect(
      screen.getByText(
        "The instructions from your skills or project are too long for this agent. Shorten a long skill or the project's instructions, then try again.",
      ),
    ).toBeTruthy()
  })

  describe('auto-retry in progress', () => {
    it('should show retry spinner when retryCount > 0 and retries not exhausted', () => {
      render(<ErrorMessage retryCount={1} retriesExhausted={false} />)

      expect(screen.getByText(`Something went wrong. Retrying (1/${maxRetries})…`)).toBeTruthy()
    })

    it('should update retry count display', () => {
      render(<ErrorMessage retryCount={2} retriesExhausted={false} />)

      expect(screen.getByText(`Something went wrong. Retrying (2/${maxRetries})…`)).toBeTruthy()
    })

    it('should not show retry spinner when retries are exhausted', () => {
      render(<ErrorMessage retryCount={3} retriesExhausted={true} />)

      expect(screen.queryByText(/Retrying/)).toBeNull()
    })
  })

  describe('generic error with retry button', () => {
    it('should show error message and retry button when retries exhausted', () => {
      const onRetry = mock(() => {})
      render(<ErrorMessage retryCount={0} retriesExhausted={true} onRetry={onRetry} />)

      expect(screen.getByText('Something went wrong. Please try again.')).toBeTruthy()
      expect(screen.getByText('Retry')).toBeTruthy()
    })

    it('should show error message when retryCount is 0 (fresh error)', () => {
      render(<ErrorMessage retryCount={0} retriesExhausted={false} />)

      expect(screen.getByText('Something went wrong. Please try again.')).toBeTruthy()
    })

    it('should call onRetry when retry button is clicked', () => {
      const onRetry = mock(() => {})
      render(<ErrorMessage retryCount={0} retriesExhausted={true} onRetry={onRetry} />)

      fireEvent.click(screen.getByText('Retry'))
      expect(onRetry).toHaveBeenCalledTimes(1)
    })

    it('should not show retry button when onRetry is not provided', () => {
      render(<ErrorMessage retryCount={0} retriesExhausted={true} />)

      expect(screen.queryByText('Retry')).toBeNull()
    })
  })

  describe('context overflow', () => {
    it('shows the context-window guidance and no retry/spinner', () => {
      const error = new Error(
        JSON.stringify({ error: 'prompt is too long: 250000 tokens > 200000 maximum', status: 400 }),
      )
      const onRetry = mock(() => {})
      render(<ErrorMessage retryCount={0} retriesExhausted={true} error={error} onRetry={onRetry} />)

      expect(screen.getByText(/too large for the model's context window/i)).toBeTruthy()
      expect(screen.queryByText('Retry')).toBeNull()
      expect(screen.queryByText(/Retrying/)).toBeNull()
    })
  })

  describe('tools unsupported', () => {
    const toolsError = new Error(
      '400: {"error":{"message":"registry.ollama.ai/library/gemma3:4b does not support tools"}}',
    )

    it('offers to turn tools off in place of a Retry that would fail the same way', () => {
      const onTurnOffTools = mock(() => {})
      render(
        <ErrorMessage
          retryCount={0}
          retriesExhausted={true}
          error={toolsError}
          onRetry={mock(() => {})}
          onTurnOffTools={onTurnOffTools}
        />,
      )

      fireEvent.click(screen.getByText('Turn off tools and retry'))

      expect(screen.getByText("This model doesn't support tools.")).toBeTruthy()
      expect(screen.queryByText('Retry')).toBeNull()
      expect(onTurnOffTools).toHaveBeenCalledTimes(1)
    })

    it('disables the button while tools are being turned off', () => {
      render(
        <ErrorMessage
          retryCount={0}
          retriesExhausted={true}
          error={toolsError}
          onTurnOffTools={mock(() => {})}
          isTurningOffTools
        />,
      )

      expect(screen.getByRole('button', { name: 'Turn off tools and retry' }).hasAttribute('disabled')).toBe(true)
    })

    it('keeps Retry and shows no button without a handler, as for an external agent', () => {
      render(<ErrorMessage retryCount={0} retriesExhausted={true} error={toolsError} onRetry={mock(() => {})} />)

      expect(screen.queryByText('Turn off tools and retry')).toBeNull()
      expect(screen.getByText('Retry')).toBeTruthy()
    })

    it('offers to turn tools off when the window is too small for them', () => {
      const error = new Error(new ContextWindowTooSmallError(16_384, 6_500, 17_408).message)
      render(
        <ErrorMessage
          retryCount={0}
          retriesExhausted={true}
          error={error}
          onRetry={mock(() => {})}
          onTurnOffTools={mock(() => {})}
        />,
      )

      expect(screen.getByText(/context window is too small for the assistant's instructions and tools/)).toBeTruthy()
      expect(screen.getByText('Turn off tools and retry')).toBeTruthy()
      expect(screen.queryByText('Retry')).toBeNull()
    })

    it('shows no button for other errors', () => {
      const error = new Error(JSON.stringify({ error: 'Server error', status: 500 }))
      render(<ErrorMessage retryCount={0} retriesExhausted={true} error={error} onTurnOffTools={mock(() => {})} />)

      expect(screen.queryByText('Turn off tools and retry')).toBeNull()
    })
  })

  describe('delivery exhausted', () => {
    it('shows the unreadable-file guidance', () => {
      render(<ErrorMessage retryCount={0} retriesExhausted={true} deliveryExhausted={true} />)

      expect(screen.getByText("This model couldn't read the attached file. Try a different model.")).toBeTruthy()
    })

    it('hides the Retry button even when onRetry is provided (re-running fails identically)', () => {
      const onRetry = mock(() => {})
      render(<ErrorMessage retryCount={0} retriesExhausted={true} deliveryExhausted={true} onRetry={onRetry} />)

      expect(screen.queryByText('Retry')).toBeNull()
    })

    it('still shows Retry for a generic (non-exhausted) error', () => {
      const onRetry = mock(() => {})
      render(<ErrorMessage retryCount={0} retriesExhausted={true} deliveryExhausted={false} onRetry={onRetry} />)

      expect(screen.getByText('Retry')).toBeTruthy()
    })
  })

  describe('edge cases', () => {
    it('should handle null error without crashing', () => {
      render(<ErrorMessage retryCount={0} retriesExhausted={false} error={null} />)

      expect(screen.getByText('Something went wrong. Please try again.')).toBeTruthy()
    })

    it('should handle undefined error without crashing', () => {
      render(<ErrorMessage retryCount={0} retriesExhausted={false} error={undefined} />)

      expect(screen.getByText('Something went wrong. Please try again.')).toBeTruthy()
    })

    it('should handle non-rate-limit error with retry in progress', () => {
      const error = new Error('Network timeout')
      render(<ErrorMessage retryCount={1} retriesExhausted={false} error={error} />)

      expect(screen.getByText(`Something went wrong. Retrying (1/${maxRetries})…`)).toBeTruthy()
    })
  })
})
