/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { createContext, useContext } from 'react'

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/**
 * The `fetch` the admin server's client sends with; tests provide a fake one. Absent, the client
 * uses the global `fetch`.
 */
const AdminFetchContext = createContext<Fetch | undefined>(undefined)

export const AdminFetchProvider = AdminFetchContext.Provider

export const useAdminFetch = () => useContext(AdminFetchContext)
