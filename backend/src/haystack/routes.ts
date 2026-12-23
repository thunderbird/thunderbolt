/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/elysia-plugin'
import { createWsSessionGuard, wsCloseAuthUnavailable, wsCloseUnauthorized } from '@/auth/ws-bearer-auth'
import { createStandaloneLogger } from '@/config/logger'
import { isAgentAllowed, type Settings } from '@/config/settings'
import type { QueryableDatabase } from '@/db/client'
import { canUseOrgResource } from '@/org/access'
import { createDeploymentConnectionReader, type DeploymentConnectionReader } from '@/org/deployment-connections'
import { findUsableDeploymentAgent } from '@/org/deployment-agents'
import { createOrgUpstreamFetch } from '@/org/upstream'
import { safeErrorHandler } from '@/middleware/error-handling'
import { overflowsPreConnectQueue, preConnectQueueBytes, wsCloseCodes } from '@/proxy/ws'
import { isBoundedWsJson } from '@/utils/ws-message'
import type { User } from '@shared/types/auth'
import { wsCarrierSubprotocol } from '@shared/ws-bearer'
import { Elysia, t } from 'elysia'
import { HaystackAcpServer, haystackWorkspaceUrl, type HaystackAcpDeps, type HaystackUpstream } from './acp-server'

/** Per-socket state. */
type HaystackSocketState = {
  /** Set once the bearer check passes; until then frames wait in `pending`, under the proxy relay's caps. */
  server: HaystackAcpServer | null
  pending: string[]
  pendingBytes: number
  closing: boolean
  guard: ReturnType<typeof createWsSessionGuard> | null
}

/** Stashed on `ws.data`, the upgrade context, so the key is prefixed to stay clear of its fields. */
type HaystackSocketData = { __haystack?: HaystackSocketState }

const haystackSocketData = (ws: { data: unknown }): HaystackSocketData => ws.data as HaystackSocketData

/** Stop taking frames and drop the ones still waiting for the bearer check. */
const stopAccepting = (state: HaystackSocketState) => {
  state.closing = true
  state.guard?.stop()
  state.pending = []
  state.pendingBytes = 0
}

const refuse = (
  ws: { close: (code?: number, reason?: string) => void },
  state: HaystackSocketState,
  code: number,
  reason: string,
) => {
  stopAccepting(state)
  ws.close(code, reason)
}

export type CreateHaystackRoutesOptions = {
  settings: Settings
  auth: Auth
  database: QueryableDatabase
  /** The deployment's provider connections; defaults to reading them from `database` per request. */
  deploymentConnections?: DeploymentConnectionReader
  deps?: HaystackAcpDeps
}

/**
 * Mount the Haystack ACP adapter routes.
 *
 *  - Exposes `WS /v1/haystack/ws?service={id}`, by the service's public slug, for the ACP wire. Services are the deployment org
 *    agents imported at startup, which members get through `GET /v1/org/resources`, not agent discovery.
 *  - Exposes `GET /v1/haystack/files/:fileId`, on the stored Haystack connection.
 *
 * Auth: the signed bearer token carried as a `Sec-WebSocket-Protocol` entry of
 * the form `thunderbolt.bearer.<token>`. It is first validated in `open()` (NOT
 * `beforeHandle`, which Elysia/Bun invokes more than once per upgrade) via the
 * same Better Auth path REST uses — HMAC signature check + DB session lookup.
 * Anonymous users are rejected. Live sessions share a one-second validation window
 * for client frames and receive a forced poll every five seconds. `open()` is called
 * once per accepted socket by Bun.
 *
 * The carrier subprotocol echo happens in the `upgrade` hook, which Elysia
 * runs once per upgrade attempt before `server.upgrade()` and is purely
 * idempotent (sets a response header). The auth-bearing bearer subprotocol is
 * intentionally NOT echoed so it never lands on `WebSocket.protocol` or in
 * proxy response logs.
 */
export const createHaystackRoutes = ({ settings, auth, database, deps, ...options }: CreateHaystackRoutesOptions) => {
  const fetchFn = createOrgUpstreamFetch({ fetchFn: deps?.fetchFn, dnsLookup: deps?.dnsLookup })
  const log = createStandaloneLogger(settings)
  const deploymentConnections = options.deploymentConnections ?? createDeploymentConnectionReader(database, log)

  /**
   * The imported agent behind a public slug and the Haystack connection it runs on, or null. `ENABLED_AGENTS`
   * filters it, the admin's switches on the agent and its connection gate it, and the user needs access: anonymous
   * users were refused here before, and the identity plugin refuses any session without access. Every refusal reads
   * as an unknown service, to keep the error surface tight.
   */
  const resolveService = async (userId: string, slug: string) => {
    const agent = isAgentAllowed(settings, slug) ? await findUsableDeploymentAgent(database, slug) : null
    if (!agent) {
      return null
    }
    const { adapter } = await auth.$context
    if (!(await canUseOrgResource({ adapter, database }, userId, { type: 'agent', id: agent.id }))) {
      return null
    }
    const connection = await deploymentConnections('haystack')
    return connection ? { agent, connection } : null
  }

  /**
   * The service's Haystack connection, resolved again before each turn, so an admin turning off the service or its
   * connection, changing the connection, or taking the user's access away reaches a socket already open.
   */
  const loadServiceUpstream = async (userId: string, slug: string): Promise<HaystackUpstream> => {
    const resolved = await resolveService(userId, slug)
    if (!resolved) {
      throw new Error('This service is off or no longer available')
    }
    const { connection } = resolved
    return { baseUrl: connection.url, workspace: connection.workspace, apiKey: connection.key }
  }

  /** `resolveService`, or `'unavailable'` when a lookup throws, logged by its error's class and the slug only. */
  const lookUpService = async (userId: string, slug: string) => {
    try {
      return await resolveService(userId, slug)
    } catch (error) {
      log.error(
        {
          event: 'haystack_service_lookup_failed',
          errorName: error instanceof Error ? error.name : 'UnknownError',
          serviceSlug: slug,
        },
        'haystack service lookup failed',
      )
      return 'unavailable' as const
    }
  }

  return new Elysia({ name: 'haystack-routes', prefix: '/haystack' })
    .onError(safeErrorHandler)
    .derive(async ({ request }) => {
      const session = await auth.api.getSession({ headers: request.headers })
      // Better Auth populates `session.user` with `additionalFields` (`isAnonymous`).
      const sessionUser = session?.user as User | undefined
      return { authedUser: sessionUser ?? null }
    })
    .get(
      '/files/:fileId',
      async ({ params, set, authedUser }) => {
        if (!authedUser) {
          set.status = 401
          return { error: 'Unauthorized' }
        }
        if (authedUser.isAnonymous) {
          set.status = 403
          return { error: 'Forbidden', code: 'ANONYMOUS_FILE_FORBIDDEN' }
        }

        const connection = await deploymentConnections('haystack')
        if (!connection) {
          log.error(
            { event: 'deployment_connection_unavailable', provider: 'haystack' },
            'The Haystack connection is off or removed',
          )
          set.status = 503
          return { error: 'Haystack is not configured' }
        }
        const url = `${haystackWorkspaceUrl({ baseUrl: connection.url, workspace: connection.workspace })}/files/${encodeURIComponent(params.fileId)}`
        const upstream = await fetchFn(url, {
          method: 'GET',
          headers: {
            ...(connection.key ? { authorization: `Bearer ${connection.key}` } : {}),
            accept: '*/*',
          },
        })

        if (!upstream.ok) {
          // Auth failures upstream indicate a misconfigured server-side key, not a
          // client problem — surface as 502 so the client doesn't try to re-login.
          if (upstream.status === 401 || upstream.status === 403) {
            log.error({ status: upstream.status, fileId: params.fileId }, 'haystack file upstream auth failed')
            set.status = 502
            return { error: 'upstream auth failed' }
          }
          set.status = upstream.status
          return { error: `upstream ${upstream.status} ${upstream.statusText}` }
        }

        // Stream the body straight back. We don't buffer — Deepset files can be
        // multi-MB and the Response constructor accepts a ReadableStream directly.
        const headers: Record<string, string> = { 'x-content-type-options': 'nosniff' }
        const contentType = upstream.headers.get('content-type')
        if (contentType) {
          headers['content-type'] = contentType
        }
        const contentLength = upstream.headers.get('content-length')
        if (contentLength) {
          headers['content-length'] = contentLength
        }
        const contentDisposition = upstream.headers.get('content-disposition')
        if (contentDisposition) {
          headers['content-disposition'] = contentDisposition
        }
        return new Response(upstream.body, { status: 200, headers })
      },
      {
        // Restrict to a conservative charset — Deepset file ids are UUID-like
        // (`[\w-]+`). Anything else is rejected before we make the upstream call.
        params: t.Object({ fileId: t.String({ pattern: '^[\\w-]+$' }) }),
      },
    )
    .ws('/ws', {
      upgrade({ request, set }) {
        // Echo the carrier subprotocol so strict WS clients (Bun, browsers) see
        // the offer was accepted. The auth-bearing `thunderbolt.bearer.*`
        // subprotocol is intentionally NOT echoed — keeping it off the response
        // header means it never lands in `WebSocket.protocol` (page JS) or
        // proxy response logs. This hook is idempotent — setting a response
        // header has no observable side effect if called more than once.
        const subprotocolHeader = request.headers.get('sec-websocket-protocol')
        if (subprotocolHeader?.split(',').some((entry) => entry.trim() === wsCarrierSubprotocol)) {
          set.headers['sec-websocket-protocol'] = wsCarrierSubprotocol
        }
      },
      async open(ws) {
        const data = ws.data as unknown as { request?: Request }
        // Attached before the bearer check awaits: Bun can deliver frames together with the
        // upgrade, and `message()` must queue them rather than find no state and drop them.
        const state: HaystackSocketState = { server: null, pending: [], pendingBytes: 0, closing: false, guard: null }
        haystackSocketData(ws).__haystack = state

        // Validate the bearer on open, then recheck the live session. Doing this in
        // `beforeHandle` instead is unsafe because Bun's adapter can call it
        // more than once per upgrade. The bearer rides a subprotocol entry
        // (browsers can't set `Authorization` on `new WebSocket()`); it is
        // verified via the same Better Auth path REST uses (HMAC + DB lookup).
        const subprotocolHeader = data.request?.headers.get('sec-websocket-protocol') ?? null
        state.guard = createWsSessionGuard(auth, subprotocolHeader, (code, reason) => {
          refuse(ws, state, code, reason)
          state.server?.dispose()
        })
        const authorization = await state.guard.authorize()
        if (!authorization.ok) {
          if (!state.closing) {
            refuse(ws, state, authorization.closeCode, authorization.closeReason)
          }
          return
        }
        const { user } = authorization
        if (state.closing) {
          state.guard.stop()
          return
        }

        const url = new URL(data.request?.url ?? 'http://localhost/haystack/ws')
        const serviceSlug = url.searchParams.get('service')
        if (!serviceSlug) {
          refuse(ws, state, wsCloseUnauthorized, 'missing service parameter')
          return
        }

        // Fails closed: a lookup that throws refuses the socket rather than leave it open with no server.
        const resolved = await lookUpService(user.id, serviceSlug)
        if (resolved === 'unavailable') {
          refuse(ws, state, wsCloseAuthUnavailable, 'unavailable')
          return
        }
        if (!resolved) {
          refuse(ws, state, wsCloseUnauthorized, 'unknown service')
          return
        }
        const { agent } = resolved
        const descriptor = agent.config
        // A row imported before services have no `deploymentId`; say so rather than call `/deployments/undefined`.
        if (!descriptor.deploymentId) {
          log.error({ serviceSlug }, 'haystack service has no deploymentId; update its configuration')
          refuse(ws, state, wsCloseUnauthorized, 'service is not configured with a deploymentId')
          return
        }

        // The client closed, or overflowed the queue, while the bearer check ran.
        if (state.closing) {
          return
        }

        const server = new HaystackAcpServer({
          userId: user.id,
          send: (payload) => {
            if (!state.closing) {
              ws.send(payload)
            }
          },
          deploymentId: descriptor.deploymentId,
          supportsFiles: descriptor.supportedContent.files,
          loadUpstream: () => loadServiceUpstream(user.id, serviceSlug),
          deps,
        })
        if (!(await state.guard.check()) || state.closing) {
          return
        }
        state.server = server
        log.debug({ serviceSlug, deploymentId: descriptor.deploymentId, userId: user.id }, 'haystack ws opened')
        const queued = state.pending
        state.pending = []
        state.pendingBytes = 0
        // Started in arrival order, before any later frame, which now goes straight to the server.
        await Promise.all(queued.map((text) => server.handleMessage(text)))
      },
      async message(ws, message) {
        const state = haystackSocketData(ws).__haystack
        if (!state || state.closing) {
          return
        }
        // ACP uses text frames; serializing native binary can expand it beyond the byte budget.
        if (
          typeof message === 'object' &&
          (message instanceof ArrayBuffer ||
            ArrayBuffer.isView(message) ||
            !isBoundedWsJson(message, state.server ? undefined : preConnectQueueBytes - state.pendingBytes))
        ) {
          refuse(
            ws,
            state,
            state.server ? wsCloseCodes.messageTooLarge : wsCloseCodes.queueOverflow,
            'JSON message limit exceeded',
          )
          return
        }
        const text = typeof message === 'string' ? message : JSON.stringify(message)
        if (state.server) {
          if (!(await state.guard?.check()) || state.closing) {
            return
          }
          await state.server.handleMessage(text)
          return
        }
        const bytes = Buffer.byteLength(text, 'utf-8')
        if (overflowsPreConnectQueue(state, bytes)) {
          refuse(ws, state, wsCloseCodes.queueOverflow, 'pre-connect queue overflow')
          return
        }
        state.pending.push(text)
        state.pendingBytes += bytes
      },
      close(ws) {
        const state = haystackSocketData(ws).__haystack
        if (!state) {
          return
        }
        stopAccepting(state)
        state.server?.dispose()
      },
    })
}
