/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useQuery } from '@powersync/react'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'

/** A tab owns its unacknowledged writes. Warn before closing it, including while offline. */
export const useCloudUploadProviderState = () => {
  const { data } = useQuery('SELECT 1 FROM ps_crud LIMIT 1')
  const pending = data.length > 0
  const client = useQueryClient()
  useEffect(() => {
    if (!pending) {
      return
    }
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => {
      window.removeEventListener('beforeunload', warn)
      void client.invalidateQueries({ queryKey: ['cloud-history', 0] })
    }
  }, [pending, client])
  return pending
}
