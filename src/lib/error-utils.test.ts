/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ContextWindowTooSmallError } from '@shared/agent-core/compaction-errors'
import { describe, expect, it } from 'bun:test'
import {
  type ChatErrorKind,
  classifyErrorKind,
  createAgentUnavailableError,
  createHandleError,
  getChatErrorKind,
  getErrorName,
  getErrorRetryable,
  getErrorStatusCode,
  getInferenceQuotaWindow,
  isAgentInstructionsTooLargeError,
  isAgentProviderUnavailableError,
  isAgentRunInProgressError,
  isContentRejectionError,
  isContextOverflowError,
  isRateLimitError,
  isContextWindowTooSmallError,
  isToolSupportRejectionError,
  usageLimitErrorMessage,
} from './error-utils'
import type { HandleErrorCode } from '@/types/handle-errors'

describe('classifyErrorKind', () => {
  const cases: { label: string; error: unknown; expected: ChatErrorKind }[] = [
    {
      label: 'SDK v2 trust rejection during key rotation',
      error: Object.assign(new Error('attestation error: rotated key rejected'), {
        name: 'AttestationError',
        category: 'attestation',
      }),
      expected: 'attestation',
    },
    {
      label: 'SDK trust category without a vendor-specific error name',
      error: { message: 'rejected trust policy', category: 'attestation' },
      expected: 'attestation',
    },
    {
      label: 'SDK network failure while fetching verification material',
      error: { name: 'NetworkError', message: 'network error: could not reach enclave', category: 'network' },
      expected: 'network',
    },
    {
      label: 'wrapped Tinfoil attestation fetch failures',
      error: Object.assign(new Error('Tinfoil attestation failed: TypeError: Failed to fetch'), {
        name: 'TinfoilAttestationError',
        cause: new TypeError('Failed to fetch'),
      }),
      expected: 'attestation',
    },
    {
      label: 'Tinfoil attestation deadline errors',
      error: Object.assign(new Error('Attestation timed out'), { name: 'TinfoilAttestationTimeoutError' }),
      expected: 'timeout',
    },
    {
      label: 'wrapped TrustedRouter attestation failures',
      error: Object.assign(new Error('TrustedRouter attestation failed: AttestationVerificationError: bad'), {
        name: 'TrustedRouterAttestationError',
      }),
      expected: 'attestation',
    },
    {
      label: 'TrustedRouter attestation deadline errors',
      error: Object.assign(new Error('Attestation timed out'), { name: 'TrustedRouterAttestationTimeoutError' }),
      expected: 'timeout',
    },
    {
      label: 'Tinfoil key configuration transport errors',
      error: Object.assign(new Error('Key configuration mismatch'), { name: 'KeyConfigMismatchError' }),
      expected: 'provider',
    },
    {
      label: 'Tinfoil protocol transport errors',
      error: Object.assign(new Error('Protocol failed'), { name: 'ProtocolError' }),
      expected: 'provider',
    },
    {
      label: 'Tinfoil decryption transport errors',
      error: Object.assign(new Error('Decryption failed'), { name: 'DecryptionError' }),
      expected: 'provider',
    },
    {
      label: 'HTTP 429 responses',
      error: { statusCode: 429, message: 'Too many requests' },
      expected: 'rate-limit',
    },
    {
      label: 'HTTP 500 responses',
      error: { status: 500, message: 'Internal Server Error' },
      expected: 'provider',
    },
    {
      label: 'HTTP 502 responses',
      error: { response: { status: 502 }, message: 'Bad Gateway' },
      expected: 'provider',
    },
    {
      label: 'HTTP 408 responses',
      error: { status: 408, message: 'Request Timeout' },
      expected: 'timeout',
    },
    {
      label: 'Tinfoil 504 upstream timeout responses',
      error: { statusCode: 504, responseBody: 'tinfoil upstream timeout' },
      expected: 'timeout',
    },
    {
      label: 'Tinfoil upstream idle timeout stream errors',
      error: new Error('tinfoil upstream idle timeout'),
      expected: 'timeout',
    },
    {
      label: 'bare non-attestation Chrome fetch failures',
      error: new TypeError('Failed to fetch'),
      expected: 'network',
    },
    {
      label: 'Safari fetch failures',
      error: new TypeError('Load failed'),
      expected: 'network',
    },
    {
      label: 'Firefox fetch failures',
      error: new TypeError('NetworkError when attempting to fetch resource.'),
      expected: 'network',
    },
  ]

  for (const { label, error, expected } of cases) {
    it(`classifies ${label}`, () => {
      expect(classifyErrorKind(error)).toBe(expected)
    })
  }

  it('returns undefined for unknown errors', () => {
    expect(classifyErrorKind(new Error('Unknown failure'))).toBeUndefined()
    expect(classifyErrorKind(null)).toBeUndefined()
    expect(
      classifyErrorKind({ name: 'ConfigurationError', message: 'invalid baseURL', category: 'configuration' }),
    ).toBeUndefined()
    expect(classifyErrorKind(new DOMException('cancelled', 'AbortError'))).toBeUndefined()
  })
})

describe('getChatErrorKind', () => {
  it('uses the kind carried by a serialized stream error', () => {
    const error = new Error(JSON.stringify({ error: 'Bad Gateway', status: 502, kind: 'timeout' }))

    expect(getChatErrorKind(error)).toBe('timeout')
  })

  it('marks a send to a disabled or deleted agent as its own kind that is not retried', () => {
    const error = createAgentUnavailableError('agent-1')

    expect(getChatErrorKind(error)).toBe('agent-unavailable')
    expect(getErrorRetryable(error)).toBe(false)
  })

  it('preserves a serialized ACP connection-lost kind', () => {
    const error = new Error(JSON.stringify({ error: 'relay dropped', kind: 'connection-lost' }))

    expect(getChatErrorKind(error)).toBe('connection-lost')
  })

  it('classifies kind-less legacy payloads from their status and message', () => {
    expect(getChatErrorKind(new Error(JSON.stringify({ error: 'Bad Gateway', status: 502 })))).toBe('provider')
    expect(getChatErrorKind(new Error(JSON.stringify({ error: 'tinfoil upstream timeout', statusCode: 504 })))).toBe(
      'timeout',
    )
  })

  it('classifies serialized content rejections for telemetry', () => {
    const errors = [
      new Error('400: invalid file content'),
      new Error(JSON.stringify({ error: 'Bad Request', status: 400 })),
      new Error('openai (422): unsupported file part'),
    ]

    for (const error of errors) {
      const kind = getChatErrorKind(error)
      expect(kind).toBe('provider')
      expect(kind ?? error.name).toBe('provider')
    }
  })

  it('classifies raw browser network errors', () => {
    expect(getChatErrorKind(new TypeError('Failed to fetch'))).toBe('network')
  })

  it('returns undefined for unknown, null, and missing errors', () => {
    expect(getChatErrorKind(new Error('Unknown failure'))).toBeUndefined()
    expect(getChatErrorKind(null)).toBeUndefined()
    expect(getChatErrorKind()).toBeUndefined()
  })

  it('classifies pi-ai errors from embedded HTTP statuses', () => {
    expect(getChatErrorKind(new Error("404: model 'llama3' not found"))).toBeUndefined()
    expect(getChatErrorKind(new Error('attestation error: failed to read the response: bad chunk'))).toBe('attestation')
    expect(getChatErrorKind(new Error('Confidential model attestation failed.'))).toBe('attestation')
    expect(getChatErrorKind(new Error('network error: failed to read the response: cut short'))).toBeUndefined()
    expect(getChatErrorKind(new Error('anthropic (429): rate limited'))).toBe('rate-limit')
    expect(getChatErrorKind(new Error('openai (500): Internal Server Error'))).toBe('provider')
    expect(getChatErrorKind(new Error('openai (408): Request Timeout'))).toBe('timeout')
    expect(getChatErrorKind(new Error('Something went wrong'))).toBeUndefined()
  })
})

describe('getChatErrorKind with org model refusals', () => {
  const body = (code: string) => JSON.stringify({ error: { code } })

  it('reads the org code before any status rule, flattened or serialized', () => {
    for (const message of [
      `502 ${JSON.stringify({ code: 'ORG_MODEL_UPSTREAM_AUTH' })}`,
      `502 ${body('ORG_MODEL_UPSTREAM_AUTH')}`,
      JSON.stringify({ error: body('ORG_MODEL_UPSTREAM_AUTH'), status: 502, kind: 'provider' }),
    ]) {
      expect(getChatErrorKind(new Error(message))).toBe('model-setup')
    }
    expect(
      getChatErrorKind(
        new Error(JSON.stringify({ error: body('ORG_MODEL_UNAVAILABLE'), status: 404, kind: 'provider' })),
      ),
    ).toBe('model-unavailable')
  })

  it('names only the refusals an admin must fix as setup', () => {
    for (const code of ['ORG_MODEL_WRONG_API', 'ORG_MODEL_UPSTREAM_NOT_FOUND', 'ORG_MODEL_UPSTREAM_BLOCKED']) {
      expect(getChatErrorKind(new Error(`502 ${body(code)}`))).toBe('model-setup')
    }
    // A provider that is down is retried, and a rejected request is the member's to change.
    expect(getChatErrorKind(new Error(JSON.stringify({ error: body('ORG_MODEL_UPSTREAM_ERROR'), status: 502 })))).toBe(
      'provider',
    )
    expect(getChatErrorKind(new Error(`422 ${body('ORG_MODEL_UPSTREAM_REJECTED')}`))).not.toBe('model-setup')
    expect(getChatErrorKind(new Error(`429 ${body('ORG_MODEL_RATE_LIMITED')}`))).not.toBe('model-setup')
  })

  it('treats an org context-length refusal as a context overflow', () => {
    expect(isContextOverflowError(new Error(`422 ${body('ORG_MODEL_CONTEXT_LENGTH')}`))).toBe(true)
    expect(isContextOverflowError(new Error(`422 ${body('ORG_MODEL_UPSTREAM_REJECTED')}`))).toBe(false)
  })
})

describe('getErrorName', () => {
  it('returns string names from error-like values', () => {
    expect(getErrorName(new TypeError('failed'))).toBe('TypeError')
    expect(getErrorName({ name: 'SdkError' })).toBe('SdkError')
  })

  it('returns undefined when no string name exists', () => {
    expect(getErrorName({ name: 42 })).toBeUndefined()
    expect(getErrorName(null)).toBeUndefined()
  })
})

describe('getInferenceQuotaWindow', () => {
  it('extracts the 5-hour window from a direct pi-ai flattened quota error', () => {
    const error = new Error('429 {"code":"INFERENCE_QUOTA_EXCEEDED","window":"5h"}')

    expect(getInferenceQuotaWindow(error)).toBe('5h')
  })

  it('extracts the 7-day window from a serialized SecureClient quota error', () => {
    const error = new Error(
      JSON.stringify({
        error: JSON.stringify({ error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: '7d' } }),
        status: 429,
        isRetryable: true,
        kind: 'rate-limit',
      }),
    )

    expect(getInferenceQuotaWindow(error)).toBe('7d')
  })

  it('extracts the window from a direct quota error that keeps its error wrapper (Anthropic SDK path)', () => {
    const error = new Error('429 {"error":{"code":"INFERENCE_QUOTA_EXCEEDED","window":"month"}}')
    expect(getInferenceQuotaWindow(error)).toBe('month')
    expect(isRateLimitError(error)).toBe(true)
  })

  it('extracts the month window from a direct and a serialized quota error', () => {
    expect(getInferenceQuotaWindow(new Error('429 {"code":"INFERENCE_QUOTA_EXCEEDED","window":"month"}'))).toBe('month')
    expect(getInferenceQuotaWindow(new Error(usageLimitErrorMessage))).toBe('month')
  })

  it('does not treat the usage-limit refusal as retryable', () => {
    const error = new Error(usageLimitErrorMessage)

    expect(isRateLimitError(error)).toBe(true)
    expect(isAgentRunInProgressError(error)).toBe(false)
  })

  it('rejects values that are not known quota errors with valid windows', () => {
    const errors = [
      new Error('429 {"code":"RATE_LIMITED","window":"5h"}'),
      new Error('429 {"code":"INFERENCE_QUOTA_EXCEEDED","window":"30d"}'),
      new Error('429 {"code":"INFERENCE_QUOTA_EXCEEDED"}'),
      new Error('429 {invalid json}'),
      new Error(JSON.stringify({ error: 'Rate limited', status: 429 })),
      new Error(
        JSON.stringify({
          error: JSON.stringify({ error: { code: 'INFERENCE_QUOTA_EXCEEDED', window: '5h' } }),
          status: 500,
        }),
      ),
      new Error('Error 429 {"code":"INFERENCE_QUOTA_EXCEEDED","window":"5h"}'),
    ]

    for (const error of errors) {
      expect(getInferenceQuotaWindow(error)).toBeUndefined()
    }
  })
})

describe('isRateLimitError', () => {
  it('detects 429 from JSON response body (DefaultChatTransport path)', () => {
    const error = new Error(JSON.stringify({ error: 'API call failed', statusCode: 429 }))
    expect(isRateLimitError(error)).toBe(true)
  })

  it('detects 429 even when error message text is generic', () => {
    const error = new Error(JSON.stringify({ error: 'Request failed', statusCode: 429 }))
    expect(isRateLimitError(error)).toBe(true)
  })

  it('does not match non-429 status codes', () => {
    const error = new Error(JSON.stringify({ error: 'Server error', statusCode: 500 }))
    expect(isRateLimitError(error)).toBe(false)
  })

  it('falls back to string matching for "too many requests"', () => {
    const error = new Error('Too many requests. Please try again later.')
    expect(isRateLimitError(error)).toBe(true)
  })

  it('string matching is case-insensitive', () => {
    const error = new Error('TOO MANY REQUESTS')
    expect(isRateLimitError(error)).toBe(true)
  })

  it('returns false for unrelated errors', () => {
    expect(isRateLimitError(new Error('Network timeout'))).toBe(false)
  })

  it('content rejection is not a rate limit', () => {
    const error = new Error(JSON.stringify({ error: 'content.str: Input should be a valid string', status: 400 }))
    expect(isRateLimitError(error)).toBe(false)
  })

  it('returns false for null', () => {
    expect(isRateLimitError(null)).toBe(false)
  })

  it('returns false for undefined', () => {
    expect(isRateLimitError(undefined)).toBe(false)
  })

  it('returns false for error with empty message', () => {
    expect(isRateLimitError(new Error(''))).toBe(false)
  })

  it('detects 429 via status field (aiFetchStreamingResponse path)', () => {
    const error = new Error(JSON.stringify({ error: 'Rate limited', status: 429 }))
    expect(isRateLimitError(error)).toBe(true)
  })

  it('detects pi-ai flattened 429 statuses', () => {
    expect(isRateLimitError(new Error('429: Rate limit exceeded'))).toBe(true)
    expect(isRateLimitError(new Error('anthropic (429): Please retry later'))).toBe(true)
  })

  it('detects a pi-ai flattened 429 followed by a JSON body', () => {
    const error = new Error('429 {"code":"INFERENCE_QUOTA_EXCEEDED","window":"5h"}')

    expect(isRateLimitError(error)).toBe(true)
    expect(classifyErrorKind(error)).toBe('rate-limit')
  })

  it('does not match a pi-ai flattened 500 status', () => {
    expect(isRateLimitError(new Error('openai (500): Internal Server Error'))).toBe(false)
  })

  it('does not match status 429 in non-JSON string', () => {
    const error = new Error('status 429 encountered')
    expect(isRateLimitError(error)).toBe(false)
  })

  it('returns false for malformed JSON that does not contain "too many requests"', () => {
    const error = new Error('{invalid json')
    expect(isRateLimitError(error)).toBe(false)
  })

  it('falls through to string match when JSON has no status fields', () => {
    const error = new Error(JSON.stringify({ error: 'too many requests', code: 'RATE_LIMITED' }))
    expect(isRateLimitError(error)).toBe(true)
  })
})

describe('createHandleError', () => {
  it('creates HandleError with required fields only', () => {
    const error = createHandleError('DATABASE_INIT_FAILED', 'Failed to initialize database')

    expect(error).toEqual({
      code: 'DATABASE_INIT_FAILED',
      message: 'Failed to initialize database',
      originalError: undefined,
      stackTrace: undefined,
    })
  })

  it('creates HandleError with originalError when provided', () => {
    const originalError = new Error('Connection timeout')
    const error = createHandleError('MIGRATION_FAILED', 'Migration failed', originalError)

    expect(error.code).toBe('MIGRATION_FAILED')
    expect(error.message).toBe('Migration failed')
    expect(error.originalError).toBe(originalError)
    expect(error.stackTrace).toBe(originalError.stack)
  })

  it('adds stack trace when originalError is an Error instance', () => {
    const originalError = new Error('SQL syntax error')
    const error = createHandleError('MIGRATION_FAILED', 'Migration step 3 failed', originalError)

    expect(error.code).toBe('MIGRATION_FAILED')
    expect(error.message).toBe('Migration step 3 failed')
    expect(error.originalError).toBe(originalError)
    expect(error.stackTrace).toBe(originalError.stack)
  })

  it('handles non-Error originalError without stack trace', () => {
    const originalError = { status: 500, response: 'Internal Server Error' }
    const error = createHandleError('UNKNOWN_ERROR', 'Something went wrong', originalError)

    expect(error).toEqual({
      code: 'UNKNOWN_ERROR',
      message: 'Something went wrong',
      originalError,
      stackTrace: undefined,
    })
  })

  it('handles null originalError', () => {
    const error = createHandleError('TRAY_INIT_FAILED', 'Failed to initialize tray', null)

    expect(error).toEqual({
      code: 'TRAY_INIT_FAILED',
      message: 'Failed to initialize tray',
      originalError: null,
      stackTrace: undefined,
    })
  })

  it('handles undefined originalError', () => {
    const error = createHandleError('APP_DIR_CREATION_FAILED', 'Could not create directory', undefined)

    expect(error).toEqual({
      code: 'APP_DIR_CREATION_FAILED',
      message: 'Could not create directory',
      originalError: undefined,
      stackTrace: undefined,
    })
  })

  it('works with all HandleErrorCode types', () => {
    const codes: HandleErrorCode[] = [
      'MIGRATION_FAILED',
      'DATABASE_INIT_FAILED',
      'RECONCILE_DEFAULTS_FAILED',
      'TRAY_INIT_FAILED',
      'POSTHOG_FETCH_FAILED',
      'APP_DIR_CREATION_FAILED',
      'DATABASE_PATH_FAILED',
      'UNKNOWN_ERROR',
    ]

    codes.forEach((code) => {
      const error = createHandleError(code, `Test error for ${code}`)
      expect(error.code).toBe(code)
      expect(error.message).toBe(`Test error for ${code}`)
    })
  })

  it('preserves Error instance properties in originalError', () => {
    const originalError = new Error('Network error')
    originalError.name = 'NetworkError'
    originalError.cause = 'Connection refused'

    const error = createHandleError('UNKNOWN_ERROR', 'Network operation failed', originalError)

    expect(error.originalError).toBe(originalError)
    expect((error.originalError as Error).name).toBe('NetworkError')
    expect((error.originalError as Error).cause).toBe('Connection refused')
    expect(error.stackTrace).toBe(originalError.stack)
  })

  it('handles Error with custom properties', () => {
    const originalError = new Error('Custom error')
    // @ts-ignore - adding custom property for testing
    originalError.customProperty = 'test value'

    const error = createHandleError('UNKNOWN_ERROR', 'Custom error occurred', originalError)

    expect(error.originalError).toBe(originalError)
    expect((error.originalError as Error & { customProperty: string }).customProperty).toBe('test value')
    expect(error.stackTrace).toBe(originalError.stack)
  })

  it('handles empty string message', () => {
    const error = createHandleError('UNKNOWN_ERROR', '')

    expect(error).toEqual({
      code: 'UNKNOWN_ERROR',
      message: '',
      originalError: undefined,
      stackTrace: undefined,
    })
  })

  it('handles very long error messages', () => {
    const longMessage = 'A'.repeat(1000)
    const error = createHandleError('UNKNOWN_ERROR', longMessage)

    expect(error.message).toBe(longMessage)
    expect(error.message.length).toBe(1000)
  })
})

describe('getErrorStatusCode', () => {
  it('reads `status` from a serialized stream error', () => {
    expect(getErrorStatusCode(new Error(JSON.stringify({ error: 'Bad Request', status: 400 })))).toBe(400)
  })

  it('reads `statusCode` (DefaultChatTransport path)', () => {
    expect(getErrorStatusCode(new Error(JSON.stringify({ error: 'x', statusCode: 422 })))).toBe(422)
  })

  it('is undefined for a non-JSON message (e.g. a bare "Bad Request")', () => {
    expect(getErrorStatusCode(new Error('Bad Request'))).toBeUndefined()
  })

  it('reads pi-ai embedded HTTP status formats', () => {
    expect(getErrorStatusCode(new Error("404: model 'llama3' not found"))).toBe(404)
    expect(getErrorStatusCode(new Error('anthropic (429): rate limited'))).toBe(429)
    expect(getErrorStatusCode(new Error('openai (500): Internal Server Error'))).toBe(500)
    expect(getErrorStatusCode(new Error('openai (408): Request Timeout'))).toBe(408)
  })

  it('reads a pi-ai status followed by a JSON body', () => {
    expect(getErrorStatusCode(new Error('429 {"code":"INFERENCE_QUOTA_EXCEEDED","window":"5h"}'))).toBe(429)
    expect(getErrorStatusCode(new Error('503 [{"code":"INFERENCE_PRICE_UNAVAILABLE"}]'))).toBe(503)
  })

  it('only reads anchored HTTP error statuses followed by valid JSON containers', () => {
    const messages = [
      'Error 429 {"code":"INFERENCE_QUOTA_EXCEEDED"}',
      '429 quota exceeded',
      '429 {invalid json}',
      '429 "quota exceeded"',
      '429{"code":"INFERENCE_QUOTA_EXCEEDED"}',
      '4290 {"code":"INFERENCE_QUOTA_EXCEEDED"}',
      '399 {"code":"REDIRECT"}',
      '600 [{"code":"INVALID_STATUS"}]',
    ]

    for (const message of messages) {
      expect(getErrorStatusCode(new Error(message))).toBeUndefined()
    }
  })

  it('ignores unanchored three-digit numbers', () => {
    expect(getErrorStatusCode(new Error('Error 500 happened'))).toBeUndefined()
    expect(getErrorStatusCode(new Error('retried 404 times'))).toBeUndefined()
  })

  it('ignores embedded codes outside the HTTP error range', () => {
    expect(getErrorStatusCode(new Error('399: Redirect'))).toBeUndefined()
    expect(getErrorStatusCode(new Error('openai (600): Invalid'))).toBeUndefined()
  })

  it('is undefined for plain text without a status', () => {
    expect(getErrorStatusCode(new Error('Something went wrong'))).toBeUndefined()
  })

  it('is undefined for null', () => {
    expect(getErrorStatusCode(null)).toBeUndefined()
  })
})

describe('isContentRejectionError', () => {
  const toolErrorBody =
    '{"message":"tools must not be an empty array","type":"BadRequestError","param":"tools","code":400}'

  it.each([
    `400: ${toolErrorBody}`,
    `400 ${toolErrorBody}`,
    `openai (400): ${toolErrorBody}`,
    `400: {"error":${toolErrorBody}}`,
    JSON.stringify({ error: toolErrorBody, status: 400 }),
    JSON.stringify({ error: JSON.stringify({ error: JSON.parse(toolErrorBody) }), statusCode: 400 }),
  ])('keeps structured tool validation out of remediation and retries: %s', (message) => {
    const error = new Error(message)

    expect(isContentRejectionError(error)).toBe(false)
    expect(getErrorRetryable(error)).toBe(false)
    expect(getChatErrorKind(error)).toBe('provider')
  })

  it.each([
    '400: {"message":"invalid file content","param":"messages"}',
    '400: {"message":"file called tools is invalid"}',
    '400: {"message":"file rejected; \\"param\\":\\"tools\\" appeared in its text"}',
    '400: {"param":"tools",invalid json}',
    '400: {"param":["tools"]}',
    '400: null',
  ])('does not infer a tool validation failure from file text or malformed fields: %s', (message) => {
    expect(isContentRejectionError(new Error(message))).toBe(true)
  })

  it('detects the file-part rejection 400 (e.g. content.str)', () => {
    expect(isContentRejectionError(new Error(JSON.stringify({ error: 'Bad Request', status: 400 })))).toBe(true)
  })

  it('detects a 422 (the tag minted for a file-part UnsupportedFunctionalityError)', () => {
    expect(isContentRejectionError(new Error(JSON.stringify({ error: 'x', statusCode: 422 })))).toBe(true)
  })

  it('detects pi-ai 400 and 422 errors for attachment remediation', () => {
    expect(isContentRejectionError(new Error('400: invalid file content'))).toBe(true)
    expect(isContentRejectionError(new Error('openai (422): unsupported file part'))).toBe(true)
  })

  it('does NOT treat auth (401/403) as a content rejection', () => {
    expect(isContentRejectionError(new Error(JSON.stringify({ error: 'Unauthorized', status: 401 })))).toBe(false)
    expect(isContentRejectionError(new Error(JSON.stringify({ error: 'Forbidden', status: 403 })))).toBe(false)
  })

  it('does NOT treat a timeout (408) or not-found (404) as a content rejection', () => {
    expect(isContentRejectionError(new Error(JSON.stringify({ error: 'Request Timeout', status: 408 })))).toBe(false)
    expect(isContentRejectionError(new Error(JSON.stringify({ error: 'Not Found', status: 404 })))).toBe(false)
  })

  it('does NOT treat a 5xx, rate limit, or context overflow as a content rejection', () => {
    expect(isContentRejectionError(new Error(JSON.stringify({ error: 'Server error', status: 500 })))).toBe(false)
    expect(isContentRejectionError(new Error(JSON.stringify({ error: 'Too many requests', status: 429 })))).toBe(false)
    expect(isContentRejectionError(new Error(JSON.stringify({ error: 'prompt is too long', status: 400 })))).toBe(false)
  })

  it('returns false for null / no status', () => {
    expect(isContentRejectionError(null)).toBe(false)
    expect(isContentRejectionError(new Error('Network timeout'))).toBe(false)
  })
})

describe('getErrorRetryable', () => {
  it('preserves an in-process deterministic failure verdict', () => {
    expect(getErrorRetryable(Object.assign(new Error('Model is no longer enabled'), { isRetryable: false }))).toBe(
      false,
    )
  })

  it('reads the SDK isRetryable verdict from the serialized envelope', () => {
    expect(getErrorRetryable(new Error(JSON.stringify({ error: 'x', status: 400, isRetryable: false })))).toBe(false)
    expect(getErrorRetryable(new Error(JSON.stringify({ error: 'x', status: 408, isRetryable: true })))).toBe(true)
  })

  it('is undefined when no isRetryable field is present', () => {
    expect(getErrorRetryable(new Error(JSON.stringify({ error: 'x', status: 500 })))).toBeUndefined()
    expect(getErrorRetryable(new Error('Network timeout'))).toBeUndefined()
    expect(getErrorRetryable(null)).toBeUndefined()
  })

  it('does not retry deterministic pi-ai 4xx errors', () => {
    expect(getErrorRetryable(new Error("404: model 'llama3' not found"))).toBe(false)
  })

  it('leaves transient pi-ai statuses retryable', () => {
    expect(getErrorRetryable(new Error('anthropic (429): rate limited'))).toBeUndefined()
    expect(getErrorRetryable(new Error('openai (500): Internal Server Error'))).toBeUndefined()
    expect(getErrorRetryable(new Error('openai (408): Request Timeout'))).toBeUndefined()
  })

  it('leaves flattened pi-ai 409 conflicts retryable', () => {
    expect(getErrorRetryable(new Error('409: Conflict'))).toBeUndefined()
    expect(getErrorRetryable(new Error('anthropic (409): Conflict'))).toBeUndefined()
  })

  it('is undefined for pi-ai text without an embedded status', () => {
    expect(getErrorRetryable(new Error('Something went wrong'))).toBeUndefined()
  })
})

describe('isContextOverflowError', () => {
  it("detects Anthropic's 'prompt is too long' overflow", () => {
    const error = new Error(
      JSON.stringify({ error: 'prompt is too long: 250000 tokens > 200000 maximum', status: 400 }),
    )
    expect(isContextOverflowError(error)).toBe(true)
  })

  it("detects OpenAI's context_length_exceeded", () => {
    const error = new Error(JSON.stringify({ error: 'context_length_exceeded', statusCode: 400 }))
    expect(isContextOverflowError(error)).toBe(true)
  })

  it("detects 'maximum context length' phrasing", () => {
    expect(isContextOverflowError(new Error("This model's maximum context length is 128000 tokens"))).toBe(true)
  })

  it('recognizes exhausted compaction so the chat does not retry the same oversized input', () => {
    expect(
      isContextOverflowError(
        new Error(
          'Context length still exceeds the model window after compaction. Reduce the input or choose a larger model.',
        ),
      ),
    ).toBe(true)
  })

  it('does not match a content rejection', () => {
    const error = new Error(JSON.stringify({ error: 'content.str: Input should be a valid string', status: 400 }))
    expect(isContextOverflowError(error)).toBe(false)
  })

  it('does not match a rate limit', () => {
    expect(isContextOverflowError(new Error('Too many requests'))).toBe(false)
  })

  it('returns false for null', () => {
    expect(isContextOverflowError(null)).toBe(false)
  })
})

describe('hosted agent refusals', () => {
  /** A refusal as the managed-http adapter serializes the endpoint's coded response. */
  const agentError = (code: string, status: number) =>
    new Error(JSON.stringify({ error: JSON.stringify({ error: { code } }), status }))

  it('reads a stream error part for an upstream 429 as a plain rate limit, not a run in progress or a spending cap', () => {
    const error = new Error(JSON.stringify({ error: 'Too many requests', status: 429 }))
    expect(isRateLimitError(error)).toBe(true)
    expect(isAgentRunInProgressError(error)).toBe(false)
    expect(getInferenceQuotaWindow(error)).toBeUndefined()
  })

  it('recognizes oversized instructions only on the coded 400', () => {
    expect(isAgentInstructionsTooLargeError(agentError('AGENT_INSTRUCTIONS_TOO_LARGE', 400))).toBe(true)
    expect(isAgentInstructionsTooLargeError(agentError('AGENT_FILES_UNSUPPORTED', 400))).toBe(false)
    expect(isAgentInstructionsTooLargeError(agentError('AGENT_INSTRUCTIONS_TOO_LARGE', 429))).toBe(false)
    expect(isAgentInstructionsTooLargeError(new Error(JSON.stringify({ error: 'Bad Request', status: 400 })))).toBe(
      false,
    )
    expect(isAgentInstructionsTooLargeError(null)).toBe(false)
  })

  it('keeps oversized instructions out of attachment remediation', () => {
    expect(isContentRejectionError(agentError('AGENT_INSTRUCTIONS_TOO_LARGE', 400))).toBe(false)
    expect(isContentRejectionError(agentError('AGENT_FILES_UNSUPPORTED', 400))).toBe(true)
  })

  it('recognizes an unavailable provider only on the coded 503', () => {
    expect(isAgentProviderUnavailableError(agentError('AGENT_PROVIDER_UNAVAILABLE', 503))).toBe(true)
    expect(isAgentProviderUnavailableError(agentError('AGENT_RUN_IN_PROGRESS', 503))).toBe(false)
    expect(isAgentProviderUnavailableError(agentError('AGENT_PROVIDER_UNAVAILABLE', 502))).toBe(false)
    expect(isAgentProviderUnavailableError(null)).toBe(false)
  })

  it('recognizes a run in progress only on the coded 429', () => {
    expect(isAgentRunInProgressError(agentError('AGENT_RUN_IN_PROGRESS', 429))).toBe(true)
    expect(isAgentRunInProgressError(agentError('AGENT_INSTRUCTIONS_TOO_LARGE', 429))).toBe(false)
    expect(isAgentRunInProgressError(agentError('AGENT_RUN_IN_PROGRESS', 400))).toBe(false)
  })
})

describe('context window too small for the instructions and tools', () => {
  const message = new ContextWindowTooSmallError(16_384, 6_500, 17_408).message

  it.each([
    ['plain stream error text', message],
    ['serialized envelope', JSON.stringify({ error: message })],
  ])('recognizes %s', (_label, text) => {
    const error = new Error(text)

    expect(getChatErrorKind(error)).toBe('context-too-small')
    expect(isContextWindowTooSmallError(error)).toBe(true)
    expect(isContextOverflowError(error)).toBe(false)
    expect(isContentRejectionError(error)).toBe(false)
  })

  it('leaves an ordinary context overflow alone', () => {
    const error = new Error('400: prompt is too long: 20000 tokens > 16384 maximum')
    expect(isContextWindowTooSmallError(error)).toBe(false)
    expect(isContextOverflowError(error)).toBe(true)
  })
})

describe('tool-support rejections', () => {
  const ollamaBody = '{"error":{"message":"registry.ollama.ai/library/gemma3:4b does not support tools"}}'
  const vllmBody =
    '{"object":"error","message":"\\"auto\\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set","code":400}'
  const openRouterBody = '{"error":{"message":"No endpoints found that support tool use.","code":404}}'

  it.each([
    [
      'serialized envelope with its kind',
      JSON.stringify({ error: ollamaBody, status: 400, kind: 'tools-unsupported' }),
    ],
    ['legacy JSON without a kind', JSON.stringify({ error: ollamaBody, status: 400 })],
    ['Pi Ollama 400', `400: ${ollamaBody}`],
    ['Pi vLLM 400 with escaped quotes', `400: ${vllmBody}`],
    ['Pi OpenRouter 404', `404: ${openRouterBody}`],
    ['Pi llama.cpp 500', '500: tools param requires --jinja flag'],
    ['prefixed Pi error', `openai (400): ${ollamaBody}`],
  ])('recognizes a %s', (_label, message) => {
    const error = new Error(message)

    expect(getChatErrorKind(error)).toBe('tools-unsupported')
    expect(isToolSupportRejectionError(error)).toBe(true)
    expect(isContentRejectionError(error)).toBe(false)
  })

  it.each([
    ['Ollama', '400: {"error":{"message":"gemma3:4b does not support tools"}}'],
    ['DeepSeek', '400: {"error":{"message":"deepseek-reasoner does not support Function Calling"}}'],
    [
      'OpenAI',
      `400: {"error":{"message":"Unsupported parameter: 'tools' is not supported with this model.","param":"tools","code":"unsupported_parameter"}}`,
    ],
    ['Groq', '400: {"error":{"message":"tool calling is not supported with this model"}}'],
    ['Gemini', '400: {"error":{"message":"Function calling is not enabled for models/gemma-3-27b-it"}}'],
    [
      'Gemini, combined tools',
      '400: {"error":{"message":"Tool use with function calling is unsupported by the model."}}',
    ],
    ['AI SDK client-side refusal', `{"error":"'tools' functionality not supported.","isRetryable":false}`],
    ['contracted', '400: {"error":{"message":"This model doesn\'t support tool calling"}}'],
    ['plural subject', '400: {"error":{"message":"Do not support tools for this model; tools are not supported"}}'],
    ['standalone tool use', '400: {"error":{"message":"tool use is not supported by this deployment"}}'],
  ])('recognizes the %s wording', (_provider, message) => {
    expect(getChatErrorKind(new Error(message))).toBe('tools-unsupported')
  })

  it.each([
    [
      'an unsupported parallel_tool_calls option',
      `400: {"error":{"message":"Unsupported parameter: 'parallel_tool_calls' is not supported with this model."}}`,
    ],
    ['a refused forced tool call', `400: {"error":{"message":"tool_choice 'required' is not supported"}}`],
    [
      'a failed tool call (Groq)',
      '400: {"error":{"code":"tool_use_failed","message":"Failed to call a function. Please adjust your prompt."}}',
    ],
    [
      'an invalid tool schema',
      `400: {"error":{"message":"Invalid schema for function 'search': 'additionalProperties' is required"}}`,
    ],
    ['an unrelated unsupported input', '400: {"error":{"message":"Image input is not supported for this model"}}'],
    ['a tool count limit', '400: {"error":{"message":"maximum number of items is 128","param":"tools"}}'],
    ['one named tool', '400: {"error":{"message":"the code_interpreter tool is not supported with this model"}}'],
    ['a refused tool_choice value in prose', '400: {"error":{"message":"this model does not support tool choice"}}'],
  ])('does not treat %s as a tool-support rejection', (_label, message) => {
    expect(isToolSupportRejectionError(new Error(message))).toBe(false)
  })

  it('classifies a raw provider error before its status code', () => {
    expect(classifyErrorKind({ statusCode: 500, responseBody: 'tools param requires --jinja flag' })).toBe(
      'tools-unsupported',
    )
    expect(classifyErrorKind({ statusCode: 404, responseBody: openRouterBody })).toBe('tools-unsupported')
  })

  it('keeps a rate limit a rate limit even when its body mentions tools', () => {
    expect(classifyErrorKind({ statusCode: 429, responseBody: 'tools are not supported on the free tier' })).toBe(
      'rate-limit',
    )
  })

  it('leaves invalid tool definitions and other rejections alone', () => {
    const toolParameterError = new Error(
      '400: {"message":"tools must not be an empty array","type":"BadRequestError","param":"tools","code":400}',
    )
    const fileRejection = new Error('400: invalid file content')

    expect(isToolSupportRejectionError(toolParameterError)).toBe(false)
    expect(getChatErrorKind(toolParameterError)).toBe('provider')
    expect(isToolSupportRejectionError(fileRejection)).toBe(false)
    expect(isContentRejectionError(fileRejection)).toBe(true)
  })
})
