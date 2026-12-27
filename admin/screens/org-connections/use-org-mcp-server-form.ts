/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { I18n } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type KeyboardEvent, useState } from 'react'
import { mcpServerFormGates, urlEnterAction } from '@/hooks/mcp-server-form-gates'
import { type ProbeServer, useAddServerForm, type UseAddServerFormResult } from '@/hooks/use-add-server-form'
import type { MCPTransportType } from '@/lib/mcp-transport'
import type { OrgMcpServer, UpdateOrgMcpServerBody } from '@shared/org-connections'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

type Options = {
  /** The server an edit opens with; none to add one. */
  server?: OrgMcpServer
  onSaved: (id: string) => void
  /** Called on every field change, so the page can guard the draft. */
  onDirty: () => void
}

const sseTakesNoKey = msg`SSE servers can't use a key.`
const sseDropsStoredKey = msg`SSE servers can't use a key. Saving removes the stored key.`

/** The hint under Transport: none for HTTP; for SSE, that it takes no key and drops a stored one. */
const transportHintFor = (i18n: I18n, { isSse, hasStoredKey }: { isSse: boolean; hasStoredKey: boolean }) => {
  if (!isSse) {
    return undefined
  }
  return i18n._(hasStoredKey ? sseDropsStoredKey : sseTakesNoKey)
}

/** Whether two URLs name the same endpoint as the server compares them: parsed, without trailing slashes. */
const isSameOrgEndpoint = (a: string, b: string) => {
  const key = (url: string) => (URL.canParse(url) ? new URL(url).href.replace(/\/+$/, '') : url)
  return key(a.trim()) === key(b.trim())
}

/** Drops the fields an update leaves as they are; an update with none changes nothing. */
const changedFields = (body: UpdateOrgMcpServerBody) =>
  Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined)) as UpdateOrgMcpServerBody

/**
 * The org MCP server form: the shared add-server form, probed and saved through the admin API, so a
 * stored key never reaches this device. An SSE server never takes a key: choosing SSE hides the
 * field, and saving clears a key the server had; switching back to HTTP keeps it again. An edit
 * sends only what changed from the server as the form opened with it, so a refetch that brings
 * another admin's edit mid-way never sends that edit back.
 */
export const useOrgMcpServerForm = ({ server, onSaved, onDirty }: Options) => {
  const { i18n, t } = useLingui()
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [opened] = useState(server)
  // Whether choosing SSE cleared the stored key, so choosing HTTP again restores it.
  const [isKeyClearedForSse, setIsKeyClearedForSse] = useState(false)

  const probeServer: ProbeServer = async ({ url, transport, token, useStoredCredential }) => {
    const result = await api.orgMcpServers.test({
      type: transport,
      url,
      token,
      serverId: useStoredCredential ? opened?.id : undefined,
    })
    if (result.ok) {
      return result.tools
    }
    // A 401 shape, so the form tells a refused key from a failed connection.
    throw Object.assign(new Error(result.reason), result.reason === 'unauthorized' ? { status: 401 } : {})
  }

  const base = useAddServerForm({
    deps: { probeServer },
    allowIroh: false,
    initiallyOpen: opened
      ? {
          server: { id: opened.id, name: opened.name, url: opened.url, type: opened.type },
          bearerToken: opened.credential.set ? { heldByServer: true } : null,
          credentialType: opened.credential.set ? 'bearer' : 'none',
        }
      : 'add',
  })
  const isSse = base.transport === 'sse'
  const hasStoredKey = opened?.credential.set === true

  const markingDirty =
    <Args extends unknown[]>(change: (...args: Args) => void) =>
    (...args: Args) => {
      change(...args)
      onDirty()
    }
  const form: UseAddServerFormResult = {
    ...base,
    changeName: markingDirty(base.changeName),
    changeUrl: markingDirty(base.changeUrl),
    changeToken: markingDirty(base.changeToken),
    toggleClearStoredToken: markingDirty(base.toggleClearStoredToken),
    changeTransport: markingDirty((value: MCPTransportType) => {
      base.changeTransport(value)
      if (value === 'sse') {
        if (base.token) {
          base.changeToken('')
        }
        if (base.hasStoredBearerToken && !base.isClearingStoredToken) {
          base.toggleClearStoredToken()
          setIsKeyClearedForSse(true)
        }
        return
      }
      if (isKeyClearedForSse) {
        if (base.isClearingStoredToken) {
          base.toggleClearStoredToken()
        }
        setIsKeyClearedForSse(false)
      }
    }),
  }
  const gates = mcpServerFormGates(form)

  const save = useMutation({
    mutationFn: async () => {
      const type = isSse ? 'sse' : 'http'
      const url = form.url.trim()
      const token = isSse ? undefined : form.token.trim() || undefined
      if (!opened) {
        return api.orgMcpServers.create({ name: form.resolveServerName(), type, url, token })
      }
      // A key never goes to SSE, and one left behind at the old URL can't follow the new one. The
      // server compares URLs without a trailing slash, so a slash alone leaves the key where it is.
      const isLeftBehind = form.isStoredCredentialLeftBehind && !isSameOrgEndpoint(opened.url, url)
      const clearsKey = hasStoredKey && !token && (isSse || form.isClearingStoredToken || isLeftBehind)
      const body = changedFields({
        name: form.resolveServerName() === opened.name ? undefined : form.resolveServerName(),
        type: type === opened.type ? undefined : type,
        url: url === opened.url ? undefined : url,
        expectedUrl: token ? opened.url : undefined,
        token: token ?? (clearsKey ? null : undefined),
      })
      return Object.keys(body).length === 0 ? opened : api.orgMcpServers.update(opened.id, body)
    },
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgMcpServers.all })
      onSaved(saved.id)
    },
  })
  const submit = () => {
    if (gates.isSaveReady && !save.isPending) {
      save.mutate()
    }
  }

  const onUrlKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter') {
      return
    }
    event.preventDefault()
    const action = urlEnterAction(form, gates)
    if (action === 'test') {
      void form.testConnection()
    } else if (action === 'add' || action === 'update') {
      submit()
    }
  }

  return {
    form,
    gates,
    submit,
    onUrlKeyDown,
    isSavePending: save.isPending,
    hideTokenField: isSse,
    transportHint: transportHintFor(i18n, { isSse, hasStoredKey }),
    errorPanel: save.error
      ? { title: t`Could not save the server`, body: i18n._(getAdminErrorMessage(save.error)) }
      : null,
  }
}
