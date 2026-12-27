/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { validateMcpServerUrl } from '@/lib/mcp-url-validation'
import type { UseAddServerFormResult } from './use-add-server-form'

type GatedForm = Pick<
  UseAddServerFormResult,
  | 'url'
  | 'isIroh'
  | 'resolveServerName'
  | 'hasConnectionEdits'
  | 'isClearingBearerOnly'
  | 'isOAuthEdit'
  | 'testResult'
  | 'editingServerId'
>

type McpServerFormGates = {
  urlValidation: ReturnType<typeof validateMcpServerUrl> | null
  isUrlReady: boolean
  isSaveReady: boolean
  /** True when an edit can save without a fresh successful probe. */
  isEditProbeWaived: boolean
}

/**
 * When the MCP server form may test and save. iroh has no probe, and an edit that leaves the
 * connection alone, only clears a bearer, or keeps an OAuth credential needs no fresh test.
 */
export const mcpServerFormGates = (form: GatedForm): McpServerFormGates => {
  const urlValidation = !form.isIroh && form.url ? validateMcpServerUrl(form.url) : null
  const isUrlReady = Boolean(form.url) && urlValidation?.ok === true
  return {
    urlValidation,
    isUrlReady,
    isSaveReady: form.isIroh ? form.resolveServerName().length > 0 : isUrlReady,
    isEditProbeWaived: form.isIroh || !form.hasConnectionEdits || form.isClearingBearerOnly || form.isOAuthEdit,
  }
}

type McpUrlEnterAction = 'add' | 'update' | 'test' | 'add-and-authorize' | null

/** What Enter in the URL field does, by the form's state: save, test, or nothing yet. */
export const urlEnterAction = (form: GatedForm, gates: McpServerFormGates): McpUrlEnterAction => {
  const isEditing = Boolean(form.editingServerId)
  if (form.isIroh && !isEditing) {
    return 'add'
  }
  if (isEditing && gates.isSaveReady && gates.isEditProbeWaived) {
    return 'update'
  }
  if (form.testResult.kind === 'idle' && gates.isUrlReady) {
    return 'test'
  }
  if (form.testResult.kind === 'success') {
    return isEditing ? 'update' : 'add'
  }
  return form.testResult.kind === 'needs-oauth' && !isEditing ? 'add-and-authorize' : null
}
