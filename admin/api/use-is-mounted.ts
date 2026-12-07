/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useEffect, useRef } from 'react'

/**
 * Whether the component using this hook is still mounted, read at call time. A save that finishes
 * after the admin moved on must not navigate, select or reset the form they moved to; the cache
 * refresh still runs.
 */
export const useIsMounted = () => {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return mounted
}
