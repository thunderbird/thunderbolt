/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { ScrollText } from 'lucide-react'
import { startTransition, useDeferredValue, useOptimistic } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { EmptyState } from '@/components/ui/empty-state'
import { useDebounce } from '@/hooks/use-debounce'
import { matchAuditActions } from '../../api/audit-action-search'
import { auditLogPath, parseAuditLogSearch, type AuditLogFilters } from '../../api/audit-log-url'
import { searchDebounceMs } from '../../api/search-debounce'
import { AdminPage } from '../../components/admin-page'
import { AuditEventList, useAuditEventList } from '../../components/audit-event-list'
import { useResourcePageState } from '../../components/use-resource-page-state'
import { AuditEventPanel } from './audit-event-panel'
import { AuditLogFilterChips, AuditLogFiltersButton } from './audit-log-filters'

/**
 * The org's audit log, newest first. The search and filters live in the URL, so other screens can link
 * to a view. The search box owns `q`; the filter controls own the rest and leave it as it is. The open
 * event is component state, as every admin screen's open item is.
 */
export const AuditLogPage = () => {
  const { t, i18n } = useLingui()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const page = useResourcePageState()
  // The router applies a new URL in a transition. Until it lands, show and build on the search just written.
  const [search, setWritten] = useOptimistic(parseAuditLogSearch(params))
  const { q, ...filters } = search
  const searched = useDebounce(q, searchDebounceMs)
  // The server knows action codes, not the labels this locale shows, so the search's matching codes go with it.
  const query = { ...filters, q: searched, qActions: searched ? matchAuditActions(i18n, searched) : undefined }
  const go = (next: AuditLogFilters) =>
    startTransition(() => {
      setWritten(next)
      navigate(auditLogPath(next), { replace: true })
    })
  const setFilters = (next: AuditLogFilters) => go({ ...next, q })
  const setSearch = (value: string) => go({ ...filters, q: value.trim() || undefined })
  const isFiltered = Object.values(query).some(Boolean)
  const list = useAuditEventList(query)
  // The rows are slow to render, so they wait until the typed key or the picked filter is on screen.
  const rows = useDeferredValue(
    <AuditEventList
      filters={query}
      selection={{ selectedId: page.selectedId, onSelect: page.requestSelect }}
      empty={
        isFiltered ? (
          <SettingsNoResults>
            <Trans>No matching events.</Trans>
          </SettingsNoResults>
        ) : (
          <EmptyState icon={ScrollText} title={t`No events yet`} />
        )
      }
    />,
  )

  return (
    <AdminPage
      title={t`Audit Log`}
      search={{ placeholder: t`Search people, resources or events`, onSearch: setSearch, defaultValue: q }}
      isEmpty={!isFiltered && list.isEmpty}
      action={<AuditLogFiltersButton filters={filters} onChange={setFilters} />}
      onClose={page.close}
      panel={
        page.selectedId && <AuditEventPanel key={page.selectedId} eventId={page.selectedId} onClose={page.close} />
      }
    >
      <AuditLogFilterChips filters={filters} onChange={setFilters} />
      {rows}
    </AdminPage>
  )
}
