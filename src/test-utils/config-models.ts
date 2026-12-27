/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useConfigStore } from '@/api/config-store'
import { defaultModelId, defaultModelImageSupport, defaultModels, defaultModelsVersion } from '@shared/defaults/models'

/**
 * Serve the seed lineup through the cached `/config` payload, the way a signed-in device gets its models.
 * Returns a function that puts the previous config back.
 */
export const seedConfigModels = (): (() => void) => {
  const previous = useConfigStore.getState().config
  useConfigStore.setState({
    config: {
      ...previous,
      defaults: {
        ...previous.defaults,
        models: {
          version: defaultModelsVersion,
          defaultModelId,
          data: [...defaultModels],
          imageSupport: { ...defaultModelImageSupport },
        },
      },
    },
  })
  return () => useConfigStore.setState({ config: previous })
}
