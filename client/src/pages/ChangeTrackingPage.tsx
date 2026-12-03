import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, useApi } from '../api'
import { NavIcon, PageHeader, PanelMessage } from '../components/ui'
import type {
  ChangeTrackingCategory,
  ChangeTrackingCoverageGap,
  ChangeTrackingEvent,
  ChangeTrackingEventsResponse,
  ChangeTrackingInventoryStatus,
  ChangeTrackingRun,
  ChangeTrackingRunsResponse,
  ConnectionRow,
  GroupChangeKind,
  ListResponse,
} from '../types'

type ActivityMode = 'compare' | 'day' | 'period'
const portalStorageKey = 'change-tracking.portal'
const connectionStorageKey = 'migration.portal'
const categories: ChangeTrackingCategory[] = ['Groups', 'Items', 'Members']
const controlClasses = 'h-10 w-full rounded-lg border border-line bg-paper px-3 text-sm text-ink transition-colors hover:border-teal focus-visible:border-teal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal/20'
const dateFields = new Set(['created', 'modified', 'lastViewed', 'joined', 'startedAt', 'finishedAt'])
const changedFieldLabels: Record<string, string> = {
  access: 'Access',
  description: 'Description',
  isInvitationOnly: 'Invitation only',
  isViewOnly: 'View only',
  owner: 'Owner',
  tags: 'Tags',
  title: 'Title',
}
const sortOptions = [
  { value: 'detectedAt', label: 'Detection time' },
  { value: 'occurredAt', label: 'Occurrence time' },
  { value: 'entityType', label: 'Entity type' },
  { value: 'entityId', label: 'Entity ID' },
  { value: 'changeType', label: 'Change' },
  { value: 'changedField', label: 'Changed field' },
  { value: 'name', label: 'Entity name' },
  { value: 'groupName', label: 'Group' },
]
// Each kind of group change has its own label and colour, and can be filtered on.
const groupChanges: Record<GroupChangeKind, { label: string; classes: string }> = {
  groupCreated: { label: 'Group created', classes: 'bg-emerald-100 text-emerald-800 ring-emerald-200' },
  groupDeleted: { label: 'Group deleted', classes: 'bg-red-100 text-red-800 ring-red-200' },
  detailsChanged: { label: 'Details changed', classes: 'bg-sky-100 text-sky-800 ring-sky-200' },
  ownerChanged: { label: 'Owner changed', classes: 'bg-violet-100 text-violet-800 ring-violet-200' },
  memberAdded: { label: 'Member added', classes: 'bg-teal-soft text-teal ring-teal/20' },
  memberRemoved: { label: 'Member removed', classes: 'bg-orange-100 text-orange-800 ring-orange-200' },
  itemAdded: { label: 'Item added', classes: 'bg-indigo-100 text-indigo-800 ring-indigo-200' },
  itemRemoved: { label: 'Item removed', classes: 'bg-rose-100 text-rose-800 ring-rose-200' },
}
const groupChangeKinds = Object.keys(groupChanges) as GroupChangeKind[]

export function ChangeTrackingPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const connections = useApi<ListResponse<ConnectionRow>>('/connections')
  const connectionsLoading = connections.loading
  const connectionsError = connections.error
  const portals = useMemo(
    () => [...new Set((connections.data?.items ?? []).map((connection) => connection.portal_url))],
    [connections.data?.items],
  )
  const [portal, setPortal] = useState(
    () => searchParams.get('portal') ?? localStorage.getItem(portalStorageKey) ?? '',
  )
  const [mode, setMode] = useState<ActivityMode>('period')
  const [from, setFrom] = useState(() => daysFromToday(-29))
  const [to, setTo] = useState(todayLocalDate)
  const [day, setDay] = useState(todayLocalDate)
  const [timezone, setTimezone] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  )
  const [category, setCategory] = useState<ChangeTrackingCategory>('Groups')
  const [search, setSearch] = useState('')
  const [changeKind, setChangeKind] = useState<GroupChangeKind | ''>('')
  const [settledSearch, setSettledSearch] = useState('')
  const [sort, setSort] = useState('detectedAt')
  const [direction, setDirection] = useState<'asc' | 'desc'>('asc')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [reloadKey, setReloadKey] = useState(0)
  const [events, setEvents] = useState<ChangeTrackingEventsResponse>()
  const [eventsError, setEventsError] = useState<string>()
  const [eventsLoading, setEventsLoading] = useState(false)
  const [runs, setRuns] = useState<ChangeTrackingRunsResponse>()
  const [runsError, setRunsError] = useState<string>()
  const [runsLoading, setRunsLoading] = useState(false)
  // The runs whose events to show: null means every run in the period. The choice
  // belongs to one period, so changing the dates (or portal or timezone) resets it.
  const [runSelection, setRunSelection] = useState<{ period: string | null; ids: string[] | null }>({
    period: null,
    ids: null,
  })

  useEffect(() => {
    if (!connections.data) return
    if (portals.includes(portal)) return

    const queryPortal = searchParams.get('portal')
    const savedPortal = localStorage.getItem(portalStorageKey)
    const savedConnectionId = localStorage.getItem(connectionStorageKey)
    const savedConnectionPortal = connections.data.items.find(
      (connection) => connection.id === savedConnectionId,
    )?.portal_url
    const nextPortal = [queryPortal, savedPortal, savedConnectionPortal, portals[0]]
      .find((candidate): candidate is string => Boolean(candidate && portals.includes(candidate)))
    if (nextPortal) setPortal(nextPortal)
  }, [connections.data, portal, portals, searchParams])

  useEffect(() => {
    const timer = window.setTimeout(() => setSettledSearch(search.trim()), 300)
    return () => window.clearTimeout(timer)
  }, [search])

  const activeFrom = mode === 'day' ? day : from
  const activeTo = mode === 'day' ? day : to
  const validDateRange = Boolean(activeFrom && activeTo && activeFrom <= activeTo)
  const validTimezone = isValidTimezone(timezone)
  const searchIsSettled = settledSearch === search.trim()
  const groupsTab = category === 'Groups'

  const runsPath = useMemo(() => {
    if (!groupsTab || !portal || !validDateRange || !validTimezone) return null
    const query = new URLSearchParams({
      portal,
      from: activeFrom,
      to: activeTo,
      timezone: timezone.trim(),
    })
    return `/organizations/change-tracking/runs?${query.toString()}`
  }, [activeFrom, activeTo, groupsTab, portal, timezone, validDateRange, validTimezone])

  const selectedRunIds = runSelection.period === runsPath ? runSelection.ids : null
  const noRunsSelected = selectedRunIds !== null && selectedRunIds.length === 0

  const eventPath = useMemo(() => {
    if (!groupsTab || !portal || !validDateRange || !validTimezone || noRunsSelected) return null
    const query = new URLSearchParams({
      portal,
      from: activeFrom,
      to: activeTo,
      timezone: timezone.trim(),
      sort,
      direction,
      page: String(page),
      pageSize: String(pageSize),
    })
    if (settledSearch) query.set('search', settledSearch)
    if (changeKind) query.set('change', changeKind)
    if (selectedRunIds) query.set('runs', selectedRunIds.join(','))
    return `/organizations/change-tracking/events?${query.toString()}`
  }, [
    activeFrom,
    activeTo,
    changeKind,
    direction,
    groupsTab,
    noRunsSelected,
    selectedRunIds,
    page,
    pageSize,
    portal,
    settledSearch,
    sort,
    timezone,
    validDateRange,
    validTimezone,
  ])

  useEffect(() => {
    if (!eventPath || !searchIsSettled) {
      setEvents(undefined)
      setEventsError(undefined)
      setEventsLoading(Boolean(eventPath))
      return
    }

    const controller = new AbortController()
    setEvents(undefined)
    setEventsError(undefined)
    setEventsLoading(true)
    api<ChangeTrackingEventsResponse>(eventPath, { signal: controller.signal })
      .then((response) => {
        if (!controller.signal.aborted) setEvents(response)
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setEventsError(reason instanceof Error ? reason.message : 'Could not load change events.')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setEventsLoading(false)
      })
    return () => controller.abort()
  }, [eventPath, reloadKey, searchIsSettled])

  useEffect(() => {
    if (!runsPath) {
      setRuns(undefined)
      setRunsError(undefined)
      setRunsLoading(false)
      return
    }

    const controller = new AbortController()
    setRuns(undefined)
    setRunsError(undefined)
    setRunsLoading(true)
    api<ChangeTrackingRunsResponse>(runsPath, { signal: controller.signal })
      .then((response) => {
        if (!controller.signal.aborted) setRuns(response)
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setRunsError(reason instanceof Error ? reason.message : 'Could not load collection coverage.')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setRunsLoading(false)
      })
    return () => controller.abort()
  }, [reloadKey, runsPath])

  useEffect(() => {
    if (!events) return
    const lastPage = Math.max(1, events.pagination.totalPages)
    if (page > lastPage) setPage(lastPage)
  }, [events, page])

  function choosePortal(nextPortal: string) {
    setPortal(nextPortal)
    setPage(1)
    localStorage.setItem(portalStorageKey, nextPortal)
    const nextParams = new URLSearchParams(searchParams)
    nextParams.set('portal', nextPortal)
    setSearchParams(nextParams, { replace: true })
  }

  function changeMode(nextMode: ActivityMode) {
    setMode(nextMode)
    setPage(1)
  }

  const dateError = !validDateRange ? 'The start date must be on or before the end date.' : ''
  const timezoneError = !validTimezone ? 'Enter a named IANA timezone, such as America/Los_Angeles. Offsets such as +05:00 are not accepted.' : ''
  const currentEvents = searchIsSettled ? events : undefined

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title="Change Tracking"
        description="Explore changes detected across your ArcGIS organization through collection runs."
      />

      <div className="-mt-3 mb-5 flex flex-wrap gap-2" role="tablist" aria-label="Change category">
        {categories.map((value) => (
          <button
            key={value}
            id={`change-category-${value.toLowerCase()}`}
            type="button"
            role="tab"
            aria-selected={category === value}
            aria-controls="change-results"
            onClick={() => {
              setCategory(value)
              setPage(1)
            }}
            className={`inline-flex min-w-28 items-center justify-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal/30 ${
              category === value
                ? 'border-teal bg-teal text-white shadow-sm'
                : 'border-line bg-card text-muted hover:border-teal hover:bg-teal-soft hover:text-teal'
            }`}
          >
            <NavIcon
              name={value === 'Groups' ? 'groups' : value === 'Items' ? 'content' : 'users'}
            />
            {value}
          </button>
        ))}
      </div>

      {/* Items and Members are separate, future work: their tabs stay empty. */}
      {!groupsTab && (
        <section id="change-results" role="tabpanel" aria-labelledby={`change-category-${category.toLowerCase()}`} />
      )}

      {groupsTab && (
      <>
      <section className="mb-5 rounded-xl border border-line bg-card px-4 py-4">
        <div className="grid gap-5 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
          <fieldset className="min-w-0">
            <legend className="text-xs font-semibold uppercase tracking-wide text-muted">
              Organization settings
            </legend>
            <div className="mt-2 grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(10rem,13rem)]">
              <label className="block min-w-0">
                <span className="mb-1 block text-xs font-medium text-ink">Organization / portal</span>
                {connectionsLoading ? (
                  <span className="block py-2 text-sm text-muted">Loading portals…</span>
                ) : connectionsError ? (
                  <span className="block py-2 text-sm text-danger">{connectionsError}</span>
                ) : portals.length ? (
                  <select
                    value={portal}
                    onChange={(event) => choosePortal(event.target.value)}
                    className={controlClasses}
                  >
                    {portals.map((value) => (
                      <option key={value} value={value}>{value}</option>
                    ))}
                  </select>
                ) : (
                  <span className="block py-2 text-sm text-muted">
                    No registered portals. Add one in{' '}
                    <Link to="/connections" className="font-medium text-teal hover:underline">Connections</Link>.
                  </span>
                )}
              </label>

              <label className="block min-w-0">
                <span className="mb-1 block text-xs font-medium text-ink">Timezone</span>
                <input
                  value={timezone}
                  onChange={(event) => {
                    setTimezone(event.target.value)
                    setPage(1)
                  }}
                  placeholder="UTC"
                  autoComplete="off"
                  spellCheck={false}
                  className={controlClasses}
                  aria-invalid={!validTimezone}
                  aria-describedby={timezoneError ? 'change-timezone-error' : undefined}
                />
                {timezoneError && (
                  <span id="change-timezone-error" className="mt-1 block text-xs text-danger">{timezoneError}</span>
                )}
              </label>
            </div>
          </fieldset>

          <fieldset className="min-w-0">
            <legend className="text-xs font-semibold uppercase tracking-wide text-muted">Date selection</legend>
            <div className="mt-2 inline-flex max-w-full flex-wrap gap-1 rounded-lg border border-line bg-paper p-1" role="group" aria-label="Activity view">
              <ModeButton selected={mode === 'compare'} onClick={() => changeMode('compare')}>
                Compare dates
              </ModeButton>
              <ModeButton selected={mode === 'day'} onClick={() => changeMode('day')}>
                Single day
              </ModeButton>
              <ModeButton selected={mode === 'period'} onClick={() => changeMode('period')}>
                Activity over a period
              </ModeButton>
            </div>

            <div className={`mt-3 grid gap-3 ${mode === 'day' ? 'max-w-[18rem] grid-cols-1' : 'grid-cols-1 sm:grid-cols-2'}`}>
              {mode === 'day' ? (
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-ink">Date</span>
                  <input
                    type="date"
                    value={day}
                    onChange={(event) => {
                      setDay(event.target.value)
                      setPage(1)
                    }}
                    className={controlClasses}
                  />
                </label>
              ) : (
                <>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-ink">From</span>
                <input
                  type="date"
                  value={from}
                  max={to}
                  onChange={(event) => {
                    setFrom(event.target.value)
                    setPage(1)
                  }}
                  className={controlClasses}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-ink">To</span>
                <input
                  type="date"
                  value={to}
                  min={from}
                  onChange={(event) => {
                    setTo(event.target.value)
                    setPage(1)
                  }}
                  className={controlClasses}
                />
              </label>
                </>
              )}
            </div>
          </fieldset>
        </div>
        {dateError && <p className="mt-2 text-sm text-danger" role="alert">{dateError}</p>}
      </section>

      <section id="change-results" role="tabpanel" aria-labelledby={`change-category-${category.toLowerCase()}`} className="rounded-xl border border-line bg-card">
        <div className="border-b border-line px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-ink">Group changes</h2>
              <p className="mt-0.5 max-w-3xl text-xs text-muted">
                Groups created or deleted, group details and owner changes, members added to or removed from groups,
                and items shared with or removed from groups. Recorded during collection; not continuous monitoring.
              </p>
            </div>
            {currentEvents && (
              <span className="rounded-full bg-paper px-3 py-1 text-xs font-medium text-muted">
                {currentEvents.pagination.total.toLocaleString()} changes
              </span>
            )}
          </div>

          <div className="mt-4">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Event filters</p>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(14rem,1fr)_minmax(10rem,0.75fr)_minmax(8rem,0.65fr)_minmax(8rem,0.65fr)_minmax(7rem,0.5fr)]">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-ink">Search</span>
              <input
                type="search"
                maxLength={200}
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value)
                  setPage(1)
                }}
                placeholder="Search group, member, item, field…"
                className={controlClasses}
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-ink">Change</span>
              <select
                value={changeKind}
                onChange={(event) => {
                  setChangeKind(event.target.value as GroupChangeKind | '')
                  setPage(1)
                }}
                className={controlClasses}
              >
                <option value="">All changes</option>
                {groupChangeKinds.map((kind) => (
                  <option key={kind} value={kind}>{groupChanges[kind].label}</option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-ink">Sort</span>
              <select
                value={sort}
                onChange={(event) => {
                  setSort(event.target.value)
                  setPage(1)
                }}
                className={controlClasses}
              >
                {sortOptions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-ink">Order</span>
              <select
                value={direction}
                onChange={(event) => {
                  setDirection(event.target.value as 'asc' | 'desc')
                  setPage(1)
                }}
                className={controlClasses}
              >
                <option value="asc">Oldest first</option>
                <option value="desc">Newest first</option>
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-ink">Rows per page</span>
              <select
                value={pageSize}
                onChange={(event) => {
                  setPageSize(Number(event.target.value))
                  setPage(1)
                }}
                className={controlClasses}
              >
                {[25, 50, 100].map((size) => <option key={size} value={size}>{size}</option>)}
              </select>
            </label>
          </div>
          <div className="mt-3 max-w-md">
            <RunPicker
              runs={runs?.runs}
              loading={runsLoading}
              error={Boolean(runsError)}
              selected={selectedRunIds}
              timezone={timezone}
              onChange={(ids) => {
                setRunSelection({ period: runsPath, ids })
                setPage(1)
              }}
            />
          </div>
          </div>
        </div>

        {connectionsLoading && !portal && (
          <p className="px-4 py-5 text-sm text-muted" role="status">Loading registered portals…</p>
        )}
        {!connectionsLoading && !connectionsError && portals.length === 0 && (
          <p className="px-4 py-5 text-sm text-muted">
            Connect a portal before viewing its change history.
          </p>
        )}
        {!dateError && timezoneError && (
          <p className="px-4 py-5 text-sm text-danger" role="alert">{timezoneError}</p>
        )}
        {dateError && <p className="px-4 py-5 text-sm text-danger" role="alert">{dateError}</p>}
        {!portal && portals.length > 0 && (
          <p className="px-4 py-5 text-sm text-muted">Select a portal to load changes.</p>
        )}
        {eventsLoading && (
          <p className="px-4 py-5 text-sm text-muted" role="status">Loading changes…</p>
        )}
        {eventsError && (
          <div className="p-4">
            <PanelMessage
              title="Change events could not be loaded."
              body={eventsError}
              onRetry={() => setReloadKey((value) => value + 1)}
            />
          </div>
        )}
        {noRunsSelected && (
          <p className="px-4 py-5 text-sm text-muted">Select at least one collection run to show its changes.</p>
        )}
        {!eventsLoading && !eventsError && currentEvents && currentEvents.events.length === 0 && (
          <div className="px-5 py-8">
            <p className="text-sm font-medium text-ink">No eligible changes in this period.</p>
            <p className="mt-1 max-w-3xl text-sm leading-relaxed text-muted">
              No eligible events were recorded during collection. This does not prove that nothing changed between runs.
            </p>
          </div>
        )}
        {!eventsLoading && !eventsError && currentEvents && currentEvents.events.length > 0 && (
          <GroupEventTable events={currentEvents.events} timezone={timezone} />
        )}

        {currentEvents && currentEvents.pagination.totalPages > 1 && (
          <nav
            className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3"
            aria-label="Change pages"
          >
            <p className="text-xs text-muted">
              Page {currentEvents.pagination.page} of {currentEvents.pagination.totalPages}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={page <= 1 || eventsLoading}
                onClick={() => setPage((value) => Math.max(1, value - 1))}
                className="rounded-lg border border-line bg-paper px-3 py-1.5 text-sm text-ink disabled:cursor-not-allowed disabled:opacity-50"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={page >= currentEvents.pagination.totalPages || eventsLoading}
                onClick={() => setPage((value) => value + 1)}
                className="rounded-lg border border-line bg-paper px-3 py-1.5 text-sm text-ink disabled:cursor-not-allowed disabled:opacity-50"
              >
                Next
              </button>
            </div>
          </nav>
        )}
      </section>

      <CoveragePanel
        mode={mode}
        from={activeFrom}
        to={activeTo}
        timezone={timezone}
        data={runs}
        loading={runsLoading}
        error={runsError}
        onRetry={() => setReloadKey((value) => value + 1)}
      />
      </>
      )}
    </div>
  )
}

function ModeButton({
  selected,
  onClick,
  children,
}: {
  selected: boolean
  onClick: () => void
  children: string
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal/30 ${
        selected
          ? 'bg-teal text-white shadow-sm'
          : 'text-muted hover:bg-card hover:text-teal'
      }`}
    >
      {children}
    </button>
  )
}

const headerClasses = 'border-b border-line px-3 py-3 text-[11px] font-semibold uppercase tracking-wide'

// Everything about groups in one table: the group itself, and the members and items in it.
function GroupEventTable({ events, timezone }: { events: ChangeTrackingEvent[]; timezone: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[1060px] text-left text-xs">
        <caption className="sr-only">Group changes</caption>
        <thead className="bg-paper/70 text-ink">
          <tr>
            <th scope="col" className={`w-36 ${headerClasses}`}>Date detected</th>
            <th scope="col" className={`min-w-44 ${headerClasses}`}>Group</th>
            <th scope="col" className={`w-32 ${headerClasses}`}>Change</th>
            <th scope="col" className={`min-w-44 ${headerClasses}`}>Member, item, or field</th>
            <th scope="col" className={`w-48 ${headerClasses}`}>Before</th>
            <th scope="col" className={`w-48 ${headerClasses}`}>After</th>
            <th scope="col" className={`w-32 ${headerClasses}`}>Run ID</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {events.map((event) => {
            const showValues = event.entityType === 'group' && event.changeType === 'updated'
            return (
              <tr key={event.eventId} className="align-top transition-colors hover:bg-paper/40">
                <td className="whitespace-nowrap px-3 py-3 text-muted"><DetectedAt event={event} timezone={timezone} /></td>
                <td className="px-3 py-3">
                  <NameWithId name={event.groupName} id={event.groupId ?? event.entityId} />
                </td>
                <td className="px-3 py-3"><ChangeBadge kind={event.changeKind} /></td>
                <td className="px-3 py-3">
                  {event.entityType === 'group_member' || event.entityType === 'group_share' ? (
                    <>
                      <span className="block text-[10px] uppercase tracking-wide text-muted">
                        {event.entityType === 'group_member' ? 'Member' : 'Item'}
                      </span>
                      <NameWithId
                        name={event.subjectName}
                        id={event.subjectId}
                        hideIdWhenSame
                      />
                    </>
                  ) : event.changedField ? (
                    <span className="break-words text-ink" title={event.changedField}>
                      {changedFieldLabels[event.changedField] ?? humanize(event.changedField)}
                    </span>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
                <td className="px-3 py-3">
                  {showValues
                    ? <EventValueCell value={event.oldValue} field={event.changedField} timezone={timezone} phase="before" />
                    : <span className="text-muted">—</span>}
                </td>
                <td className="px-3 py-3">
                  {showValues
                    ? <EventValueCell value={event.newValue} field={event.changedField} timezone={timezone} phase="after" />
                    : <span className="text-muted">—</span>}
                </td>
                <td className="px-3 py-3"><CompactRunId runId={event.runId} /></td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {events.length === 0 && (
        <p className="border-t border-line px-4 py-8 text-sm text-muted">No changes to display.</p>
      )}
    </div>
  )
}

function DetectedAt({ event, timezone }: { event: ChangeTrackingEvent; timezone: string }) {
  return (
    <>
      <time dateTime={event.detectedAt} title={event.detectedAt}>
        {formatTimestamp(event.detectedAt, timezone)}
      </time>
      {event.occurredAt && (
        <span className="mt-1 block text-[11px]">
          Occurred {formatTimestamp(event.occurredAt, timezone)}
        </span>
      )}
    </>
  )
}

function NameWithId({ name, id, hideIdWhenSame = false }: { name: string | null; id: string | null; hideIdWhenSame?: boolean }) {
  const label = name || id || '—'
  return (
    <>
      <p className="max-w-56 break-words font-medium text-ink" title={label}>{label}</p>
      {id && !(hideIdWhenSame && id === label) && (
        <p className="mt-0.5 break-all font-mono text-[10px] text-muted">{id}</p>
      )}
    </>
  )
}

function ChangeBadge({ kind }: { kind: GroupChangeKind }) {
  const change = groupChanges[kind] ?? { label: humanize(kind), classes: 'bg-paper text-muted ring-line' }
  return (
    <span className={`inline-flex whitespace-nowrap rounded-full px-2 py-1 font-medium ring-1 ring-inset ${change.classes}`}>
      {change.label}
    </span>
  )
}

function EventValueCell({
  value,
  field,
  timezone,
  phase,
}: {
  value: unknown
  field: string | null | undefined
  timezone: string
  phase: 'before' | 'after'
}) {
  if (value === null || value === undefined) return <span className="text-muted">—</span>
  const displayValue = readableEventValue(value, field, timezone)
  const text = typeof displayValue === 'string' ? displayValue : JSON.stringify(displayValue, null, 2)
  const preview = eventValuePreview(displayValue)
  return (
    <details className="max-w-48">
      <summary
        className={`max-w-48 cursor-pointer truncate rounded-sm transition-colors hover:text-teal hover:underline ${
          phase === 'after' ? 'text-ink' : 'text-muted'
        }`}
        title={preview}
      >
        {preview}
      </summary>
      <pre className="mt-1 max-h-40 max-w-64 overflow-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[11px] text-ink">
        {text}
      </pre>
    </details>
  )
}

function readableEventValue(value: unknown, field: string | null | undefined, timezone: string): unknown {
  if (dateFields.has(field ?? '') && (typeof value === 'number' || typeof value === 'string')) {
    const numericValue = typeof value === 'number'
      ? value
      : /^\d+$/.test(value) ? Number(value) : Date.parse(value)
    const date = new Date(numericValue)
    if (!Number.isNaN(date.getTime())) return formatTimestamp(date.toISOString(), timezone)
  }
  if (Array.isArray(value)) {
    return value.map((entry) => readableEventValue(entry, field, timezone))
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, readableEventValue(entry, key, timezone)]),
    )
  }
  return value
}

// Choose which collection runs' events to show: all of them, one, or several. Only
// successful runs record changes; failed or unfinished ones are listed but not selectable.
function RunPicker({
  runs,
  loading,
  error,
  selected,
  timezone,
  onChange,
}: {
  runs: ChangeTrackingRun[] | undefined
  loading: boolean
  error: boolean
  selected: string[] | null
  timezone: string
  onChange: (ids: string[] | null) => void
}) {
  const listed = runs ?? []
  const selectable = listed.filter((run) => run.status === 'succeeded' && run.coverageValid)
  const selectableIds = new Set(selectable.map((run) => run.runId))
  const chosen = new Set(selected ?? selectable.map((run) => run.runId))
  const summary = loading
    ? 'Loading runs…'
    : error
      ? 'Runs unavailable'
      : selectable.length === 0
        ? 'No successful runs in this period'
        : selected === null
          ? `All runs (${selectable.length})`
          : `${chosen.size} of ${selectable.length} runs`

  function toggle(runId: string) {
    const next = new Set(chosen)
    if (next.has(runId)) next.delete(runId)
    else next.add(runId)
    const ids = selectable.map((run) => run.runId).filter((id) => next.has(id))
    onChange(ids.length === selectable.length ? null : ids)
  }

  return (
    <div>
      <span className="mb-1 block text-xs font-medium text-ink">Collection runs</span>
      <details className="relative">
        <summary className={`${controlClasses} flex cursor-pointer list-none items-center justify-between gap-2`}>
          <span className="truncate">{summary}</span>
          <span aria-hidden="true" className="text-muted">▾</span>
        </summary>
        {!loading && !error && listed.length > 0 && (
          <div className="absolute z-20 mt-1 w-full min-w-[20rem] rounded-lg border border-line bg-card p-2 shadow-lg">
            <div className="mb-2 flex gap-2 border-b border-line pb-2 text-xs">
              <button
                type="button"
                onClick={() => onChange(null)}
                className="rounded-md border border-line bg-paper px-2.5 py-1 font-medium text-ink hover:border-teal hover:text-teal"
              >
                All runs
              </button>
              <button
                type="button"
                onClick={() => onChange([])}
                className="rounded-md border border-line bg-paper px-2.5 py-1 font-medium text-ink hover:border-teal hover:text-teal"
              >
                Clear
              </button>
            </div>
            <ul className="max-h-64 space-y-0.5 overflow-y-auto text-xs">
              {listed.map((run) => {
                const usable = selectableIds.has(run.runId)
                return (
                  <li key={run.runId}>
                    <label
                      className={`flex items-start gap-2 rounded-md px-2 py-1.5 ${
                        usable ? 'cursor-pointer hover:bg-paper/70' : 'cursor-not-allowed opacity-60'
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 accent-teal"
                        checked={usable && chosen.has(run.runId)}
                        disabled={!usable}
                        onChange={() => toggle(run.runId)}
                      />
                      <span>
                        <span className="block text-ink">{formatTimestamp(run.startedAt, timezone)}</span>
                        <span className="block font-mono text-[10px] text-muted">
                          {run.runId.slice(0, 8)}
                          {!usable && ` · ${run.status === 'succeeded' ? 'invalid timestamps' : humanize(run.status)}, no changes`}
                        </span>
                      </span>
                    </label>
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </details>
    </div>
  )
}

function CompactRunId({ runId }: { runId: string }) {
  return (
    <details className="max-w-32">
      <summary
        className="cursor-pointer truncate font-mono text-[10px] text-teal transition-colors hover:text-ink hover:underline"
        title="Expand to inspect the full run ID"
      >
        {runId.slice(0, 8)}…
      </summary>
      <code className="mt-1 block max-w-48 break-all rounded bg-paper p-1.5 font-mono text-[10px] text-muted select-all">
        {runId}
      </code>
    </details>
  )
}

function eventValuePreview(value: unknown) {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value) || 'Empty value'
  }
  if (Array.isArray(value)) return `${value.length} values`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
    if (!entries.length) return 'No fields'
    const preview = entries.slice(0, 2).map(([key, entry]) => {
      const shortValue = typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean'
        ? String(entry)
        : Array.isArray(entry) ? `${entry.length} values` : entry && typeof entry === 'object' ? 'Details' : '—'
      return `${key}: ${shortValue}`
    })
    return `${preview.join(' · ')}${entries.length > 2 ? ' …' : ''}`
  }
  return 'Recorded value'
}

function CoveragePanel({
  mode,
  from,
  to,
  timezone,
  data,
  loading,
  error,
  onRetry,
}: {
  mode: ActivityMode
  from: string
  to: string
  timezone: string
  data: ChangeTrackingRunsResponse | undefined
  loading: boolean
  error: string | undefined
  onRetry: () => void
}) {
  const inPeriod = data?.runs ?? []
  const runRows: { relation: string; run: ChangeTrackingRun }[] = []
  const seenRuns = new Set<string>()
  const addRun = (run: ChangeTrackingRun | null | undefined, relation: string) => {
    if (!run || seenRuns.has(run.runId)) return
    seenRuns.add(run.runId)
    runRows.push({ relation, run })
  }
  addRun(data?.nearestBefore, 'Nearest before')
  inPeriod.forEach((run) => addRun(run, 'In period'))
  addRun(data?.nearestAfter, 'Nearest after')
  const hasCoverageWarning = inPeriod.some((run) =>
    run.status !== 'succeeded' || !run.coverageValid ||
    run.groupInventory !== 'verified' ||
    run.gaps.length > 0 ||
    run.checks.some((check) => check.ok === false),
  )
  const hasUnknownCoverage = inPeriod.some((run) =>
    run.status !== 'succeeded' || !run.coverageValid ||
    run.groupInventory === 'unknown',
  )
  const coverageState = loading
    ? 'Loading'
    : error
      ? 'Unavailable'
      : !data
        ? 'Unknown'
        : inPeriod.length === 0
          ? 'No run in period'
          : hasUnknownCoverage
            ? 'Incomplete or unknown'
            : hasCoverageWarning
              ? 'Partially collected'
              : 'Fully collected'
  const coverageClass = coverageState === 'Fully collected'
    ? 'bg-teal-soft text-teal'
    : coverageState === 'Partially collected' ||
        coverageState === 'Incomplete or unknown' ||
        coverageState === 'No run in period'
      ? 'bg-amber-100 text-amber-900'
      : coverageState === 'Unavailable'
        ? 'bg-danger/10 text-danger'
      : 'bg-paper text-muted'

  return (
    <details className="mt-4 rounded-xl border border-line bg-card">
      <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-3 transition-colors hover:bg-paper/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal/30">
        <span className="font-medium text-ink">Collection details</span>
        <span className="flex flex-wrap items-center gap-2 text-xs">
          <span className={`rounded-full px-2.5 py-1 font-medium ${coverageClass}`}>{coverageState}</span>
          <span className="text-muted">
            {data ? `${runRows.length} relevant runs · ${inPeriod.length} in period` : 'Run context'}
          </span>
        </span>
        <span className="w-full text-xs text-muted">
          Point-in-time observations · incomplete coverage can affect detection
        </span>
      </summary>
      <div className="border-t border-line px-4 py-3">
        <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-950">
          Collections are point-in-time observations, not continuous monitoring. Incomplete inventories or coverage gaps can prevent changes from being detected; an empty event list does not prove nothing changed.
        </p>

        {loading && <p className="py-2 text-sm text-muted" role="status">Loading collection details…</p>}
      {error && (
        <div className="mb-3">
          <PanelMessage title="Collection coverage could not be loaded." body={error} onRetry={onRetry} />
        </div>
      )}
        {!loading && !error && data && (
          <>
            {inPeriod.length === 0 ? (
              <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm leading-relaxed text-amber-950">
              {mode === 'day'
                ? `No collection run started or overlapped ${from}. Nearby runs are shown when available.`
                : `No collection run started or overlapped ${from === to ? from : `${from} through ${to}`}. Nearby runs are shown when available.`}
              </p>
            ) : hasCoverageWarning ? (
              <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
                One or more runs failed or have incomplete/unknown inventory coverage.
              </p>
            ) : (
              <p className="mb-3 rounded-lg border border-teal/20 bg-teal-soft/60 px-3 py-2 text-sm text-ink">
                A verified group inventory is available for this period.
              </p>
            )}

            <h3 className="mb-2 text-sm font-semibold text-ink">Collection runs</h3>
            {runRows.length ? (
              <CoverageRunTable rows={runRows} timezone={timezone} />
            ) : (
              <p className="py-2 text-sm text-muted">No run context is available.</p>
            )}
            <CoverageGapTable gaps={data.coverageGaps} timezone={timezone} />
          </>
        )}
      </div>
    </details>
  )
}

function CoverageRunTable({
  rows,
  timezone,
}: {
  rows: { relation: string; run: ChangeTrackingRun }[]
  timezone: string
}) {
  return (
    <div className="overflow-x-auto rounded-lg border border-line">
      <table className="w-full min-w-[760px] text-left text-xs">
        <caption className="sr-only">Collection runs and group inventory coverage</caption>
        <thead className="bg-paper/70 text-ink">
          <tr>
            <th scope="col" className="border-b border-line px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide">Observation</th>
            <th scope="col" className="border-b border-line px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide">Started / finished</th>
            <th scope="col" className="border-b border-line px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide">Status</th>
            <th scope="col" className="border-b border-line px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide">Groups</th>
            <th scope="col" className="border-b border-line px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide">Run ID and diagnostics</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map(({ relation, run }) => {
            const invalid = run.status === 'succeeded' && !run.coverageValid
            const status = invalid ? 'Invalid timestamps' : humanize(run.status)
            const statusClass = invalid || run.status === 'failed'
              ? 'bg-danger/10 text-danger'
              : run.status === 'succeeded' && run.coverageValid &&
                  run.groupInventory === 'verified'
                ? 'bg-teal-soft text-teal'
                : 'bg-amber-100 text-amber-900'
            return (
              <tr key={run.runId} className="align-top transition-colors hover:bg-paper/40">
                <td className="whitespace-nowrap px-3 py-2.5 font-medium text-ink">{relation}</td>
                <td className="whitespace-nowrap px-3 py-2.5 text-muted">
                  <span className="block">{formatTimestamp(run.startedAt, timezone)}</span>
                  <span className="mt-0.5 block">
                    {run.finishedAt ? formatTimestamp(run.finishedAt, timezone) : 'Finish unavailable'}
                  </span>
                </td>
                <td className="px-3 py-2.5">
                  <span className={`inline-flex rounded-full px-2 py-1 font-medium ${statusClass}`}>{status}</span>
                  {run.failureReasons.length > 0 && (
                    <span className="mt-1 block max-w-56 break-words text-[11px] text-danger">
                      {run.failureReasons[0].message}
                    </span>
                  )}
                </td>
                <td className="px-3 py-2.5"><InventoryStatus status={run.groupInventory} /></td>
                <td className="px-3 py-2.5">
                  <CompactRunId runId={run.runId} />
                  <RunDiagnostics run={run} />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function RunDiagnostics({ run }: { run: ChangeTrackingRun }) {
  const checks = run.checks.filter((check) =>
    check.expected !== null ||
    check.actual !== null ||
    check.ok !== null ||
    Object.values(check.coverage).some((value) => value !== null),
  )
  const hasDiagnostics = checks.length > 0 || run.gaps.length > 0 || run.trackingStarted !== null ||
    run.failureReasons.length > 0
  if (!hasDiagnostics) return null
  return (
    <details className="mt-1">
      <summary className="cursor-pointer text-teal">Details</summary>
      <div className="mt-2 space-y-2">
        {run.failureReasons.length > 0 && (
          <div className="text-[11px]">
            <p className="font-medium text-ink">Why this run failed</p>
            <ul className="mt-1 space-y-1">
              {run.failureReasons.map((reason, index) => (
                <li key={`${reason.section}-${index}`} className="break-words text-muted">
                  <span className="font-medium text-ink">{reason.section}:</span> {reason.message}
                </li>
              ))}
            </ul>
          </div>
        )}
        {run.trackingStarted !== null && (
          <p className="text-[11px] text-muted">
            Change tracking {run.trackingStarted ? 'started' : 'was already active'} for this run.
          </p>
        )}
        {checks.length > 0 && (
          <div className="overflow-x-auto">
            <table className="min-w-[420px] text-left text-[11px]">
              <thead className="text-muted">
                <tr>
                  <th scope="col" className="pr-3 py-1 font-medium">Check</th>
                  <th scope="col" className="pr-3 py-1 font-medium">Expected / observed</th>
                  <th scope="col" className="pr-3 py-1 font-medium">Result</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {checks.map((check, index) => (
                  <tr key={`${check.name}-${index}`}>
                    <td className="py-1 pr-3">{check.name}</td>
                    <td className="py-1 pr-3 whitespace-nowrap">
                      {check.expected ?? '—'} / {check.actual ?? '—'}
                      {(check.coverage.successfulGroupCount !== null || check.coverage.failedGroupCount !== null) &&
                        ` · groups ${check.coverage.successfulGroupCount ?? '—'} ok, ${check.coverage.failedGroupCount ?? '—'} failed`}
                    </td>
                    <td className="py-1 pr-3">
                      {check.ok === true ? 'Passed' : check.ok === false ? 'Not passed' : 'Unknown'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {run.gaps.length > 0 && (
          <p className="text-[11px] text-muted">
            {run.gaps.length} detailed {run.gaps.length === 1 ? 'gap' : 'gaps'} listed below.
          </p>
        )}
      </div>
    </details>
  )
}

function CoverageGapTable({
  gaps,
  timezone,
}: {
  gaps: ChangeTrackingCoverageGap[]
  timezone: string
}) {
  return (
    <details className="mt-3 border-t border-line pt-2">
      <summary className="cursor-pointer text-sm font-medium text-ink">
        Coverage gaps ({gaps.length})
      </summary>
      {gaps.length === 0 ? (
        <p className="py-2 text-xs text-muted">No recorded coverage gaps.</p>
      ) : (
        <div className="mt-2 overflow-x-auto rounded-lg border border-line">
          <table className="w-full min-w-[700px] text-left text-xs">
            <caption className="sr-only">Collection coverage gaps</caption>
            <thead className="bg-paper/70 text-ink">
              <tr>
                <th scope="col" className="border-b border-line px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide">Source</th>
                <th scope="col" className="border-b border-line px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide">Severity</th>
                <th scope="col" className="border-b border-line px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide">Detected</th>
                <th scope="col" className="border-b border-line px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide">Run ID</th>
                <th scope="col" className="border-b border-line px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide">Diagnostics</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {gaps.map((gap, index) => (
                <tr key={`${gap.runId ?? 'unassigned'}-${gap.source}-${gap.startedAt}-${index}`}>
                  <td className="px-3 py-2 font-medium text-ink">{gap.source}</td>
                  <td className="px-3 py-2 text-muted">{gap.severity || '—'}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-muted">
                    {formatTimestamp(gap.startedAt, timezone)}
                  </td>
                  <td className="px-3 py-2">
                    {gap.runId ? <CompactRunId runId={gap.runId} /> : <span className="text-muted">—</span>}
                  </td>
                  <td className="px-3 py-2">
                    {gap.reason ? (
                      <details className="max-w-64">
                        <summary className="cursor-pointer truncate text-teal" title={gap.reason}>View details</summary>
                        <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words text-[11px] text-muted">
                          {gap.reason}
                        </p>
                      </details>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  )
}

function InventoryStatus({ status }: { status: ChangeTrackingInventoryStatus }) {
  const classes = status === 'verified'
    ? 'text-teal'
    : status === 'incomplete'
      ? 'text-amber-900'
      : 'text-muted'
  const label = status === 'verified' ? 'Verified' : status === 'incomplete' ? 'Incomplete' : 'Unknown'
  return <span className={`whitespace-nowrap font-medium ${classes}`}>{label}</span>
}

function formatTimestamp(value: string, timezone: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: timezone,
    }).format(date)
  } catch {
    return value
  }
}

function humanize(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
}

// A named zone only: the server's database reads bare offsets such as "+05:00"
// with the opposite sign, so they would select a different day.
function isValidTimezone(value: string) {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(value.trim())) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value.trim() }).format(new Date(0))
    return true
  } catch {
    return false
  }
}

function todayLocalDate() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

function daysFromToday(offset: number) {
  const today = todayLocalDate()
  const [year, month, day] = today.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day + offset))
  return date.toISOString().slice(0, 10)
}
