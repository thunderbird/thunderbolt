/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useMutation } from '@tanstack/react-query'
import type { EditModelFormViewState } from '@/settings/models/edit-model-form-view'
import type { OrgModelTestResult } from '@shared/org-models'
import { getAdminErrorMessage } from '../../api/error-messages'
import { useAdminApi } from '../../api/use-admin-api'
import { providerTestFailureMessage } from '../org-connections/org-connection-test-copy'

/**
 * "Test model" on a connection, run on the server with its stored key, in the shape the member's
 * test section reads. `run` takes a callback for its own answer only, so a reset or a newer run drops
 * an older answer; `testedModel` is the model the shown result is for.
 */
export const useOrgModelTest = (providerConnectionId: string) => {
  const { i18n } = useLingui()
  const api = useAdminApi()
  const test = useMutation({
    mutationFn: (model: string) => api.orgModels.test({ providerConnectionId, model }),
  })
  const failure = test.data && !test.data.ok ? providerTestFailureMessage(i18n, test.data.reason) : null
  const error = test.isError ? i18n._(getAdminErrorMessage(test.error)) : failure
  const connection: EditModelFormViewState['connection'] = {
    isTesting: test.isPending,
    isLoadingModel: false,
    status: test.data?.ok ? 'success' : error ? 'error' : 'idle',
    error,
    toolSupport: test.data?.ok ? test.data.toolSupport : null,
  }
  return {
    connection,
    testedModel: test.variables,
    run: (model: string, onResult?: (result: OrgModelTestResult, testedModel: string) => void) =>
      test.mutate(model.trim(), { onSuccess: (result, testedModel) => onResult?.(result, testedModel) }),
    reset: test.reset,
  }
}
