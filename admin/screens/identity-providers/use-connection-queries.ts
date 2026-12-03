/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import {
  adminPageSize,
  type AdminConnectionDetail,
  type CreateScimConnectionBody,
  type CreateSsoConnectionBody,
  type UpdateSsoConnectionBody,
} from '@shared/admin-api'
import { adminQueryKeys } from '../../api/query-keys'
import { secretMutationOptions } from '../../api/secret-mutation'
import { useAdminApi } from '../../api/use-admin-api'
import { useCursorList } from '../../api/use-cursor-list'

/** How often a connection whose SCIM side is retiring is read again, until the background job ends. */
export const retiringPollMs = 2000

/** One connection's detail, polled while its SCIM side is retiring. */
export const useConnection = (connectionId: string) => {
  const api = useAdminApi()
  return useQuery({
    queryKey: adminQueryKeys.connections.detail(connectionId),
    queryFn: () => api.connections.get(connectionId),
    refetchInterval: (query) => (query.state.data?.status === 'scim_retiring' ? retiringPollMs : false),
  })
}

/** The groups a connection's SCIM client has pushed, paged by cursor. */
export const useScimGroups = (connectionId: string) => {
  const api = useAdminApi()
  return useCursorList({
    queryKey: adminQueryKeys.connections.scimGroups(connectionId),
    fetchPage: (cursor) => api.connections.listScimGroups(connectionId, { cursor, limit: adminPageSize }),
  })
}

/**
 * Refresh every connection read and the domains that name a connection, and the members too when
 * access may have changed (retiring a side stops counting the sources it admitted).
 */
const useInvalidateConnections = () => {
  const queryClient = useQueryClient()
  return ({ members = false }: { members?: boolean } = {}) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.connections.all }),
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.domains.all }),
      members && queryClient.invalidateQueries({ queryKey: adminQueryKeys.members.all }),
    ])
}

/** Store a returned detail, so the panel shows it without another read. */
const useStoreDetail = () => {
  const queryClient = useQueryClient()
  return (detail: AdminConnectionDetail) =>
    queryClient.setQueryData(adminQueryKeys.connections.detail(detail.id), detail)
}

/**
 * Whether the component using this hook is still mounted, read at call time. A save that finishes
 * after the admin moved on must not navigate or reset the form they moved to.
 */
const useIsMounted = () => {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return mounted
}

/**
 * Creates an SSO connection and stores its returned detail. `onCreated` runs from the mutation
 * itself, so it still fires when storing the detail unmounts the form that started the save, but
 * not when the admin had already left the form.
 */
export const useCreateSsoConnection = (onCreated?: (detail: AdminConnectionDetail) => void) => {
  const api = useAdminApi()
  const invalidate = useInvalidateConnections()
  const store = useStoreDetail()
  const mounted = useIsMounted()
  return useMutation({
    mutationFn: (body: CreateSsoConnectionBody) => api.connections.createSso(body),
    onSuccess: async (detail) => {
      store(detail)
      if (mounted.current) {
        onCreated?.(detail)
      }
      await invalidate()
    },
  })
}

/**
 * Updates an SSO connection and stores its returned detail. `onUpdated` runs from the mutation
 * itself, so an edit that resets the observer mid-save doesn't drop it, but not when the admin had
 * already left the form.
 */
export const useUpdateSsoConnection = (connectionId: string, onUpdated?: (detail: AdminConnectionDetail) => void) => {
  const api = useAdminApi()
  const invalidate = useInvalidateConnections()
  const store = useStoreDetail()
  const mounted = useIsMounted()
  return useMutation({
    mutationFn: (body: UpdateSsoConnectionBody) => api.connections.update(connectionId, body),
    onSuccess: async (detail) => {
      store(detail)
      if (mounted.current) {
        onUpdated?.(detail)
      }
      await invalidate()
    },
  })
}

/** Retires a connection; members are refreshed since the access it admitted stops counting. */
export const useRetireConnection = () => {
  const api = useAdminApi()
  const invalidate = useInvalidateConnections()
  return useMutation({
    mutationFn: (connectionId: string) => api.connections.retire(connectionId),
    onSuccess: () => invalidate({ members: true }),
  })
}

/** Holds a token in its result: show it with `CopyOnceSecret` and `reset()` the mutation on Done. */
export const useCreateScimConnection = () => {
  const api = useAdminApi()
  const invalidate = useInvalidateConnections()
  return useMutation({
    mutationFn: (body: CreateScimConnectionBody) => api.connections.createScim(body),
    onSuccess: () => invalidate(),
    ...secretMutationOptions,
  })
}

/** Holds a token in its result: show it with `CopyOnceSecret` and `reset()` the mutation on Done. */
export const useRotateScimCredential = (connectionId: string) => {
  const api = useAdminApi()
  const invalidate = useInvalidateConnections()
  return useMutation({
    mutationFn: (expiresAt?: string) => api.connections.rotateScimCredential(connectionId, { expiresAt }),
    onSuccess: () => invalidate(),
    ...secretMutationOptions,
  })
}

/** Revokes one of a connection's SCIM credentials. */
export const useRevokeScimCredential = (connectionId: string) => {
  const api = useAdminApi()
  const invalidate = useInvalidateConnections()
  return useMutation({
    mutationFn: (credentialId: string) => api.connections.revokeScimCredential(connectionId, credentialId),
    onSuccess: () => invalidate(),
  })
}

/** Retires a connection's SCIM side; members are refreshed since the access it admitted stops counting. */
export const useRetireScim = (connectionId: string) => {
  const api = useAdminApi()
  const invalidate = useInvalidateConnections()
  return useMutation({
    mutationFn: () => api.connections.retireScim(connectionId),
    onSuccess: () => invalidate({ members: true }),
  })
}
