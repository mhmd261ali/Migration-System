import {
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react'
import { Link } from 'react-router-dom'
import { api, useApi } from '../api'
import { PAGE_SIZE, PageHeader, Pager } from '../components/ui'
import type { ConnectionRow, ContentRow, GroupRow, ListResponse, UserRow } from '../types'

const SPLIT_KEY = 'migration.studio.split'
const MIN = 10
const MAX = 90

const scopes = [
  { id: 'all', label: 'Migrate all' },
  { id: 'users', label: 'Migrate users' },
  { id: 'groups', label: 'Migrate groups' },
  { id: 'items', label: 'Migrate items' },
] as const

type Scope = (typeof scopes)[number]['id']

const migrateModes = ['all', 'multiple', 'single'] as const

type MigrateMode = (typeof migrateModes)[number]

function modeLabel(mode: MigrateMode, scope: Scope) {
  const kind =
    scope === 'users' ? 'User' : scope === 'groups' ? 'Group' : scope === 'items' ? 'Item' : 'Item'
  if (mode === 'all') return `All ${kind}s`
  if (mode === 'multiple') return `Multiple ${kind}s`
  return `Single ${kind}`
}

function wizardSteps(scope: Scope) {
  const kind = scope === 'users' ? 'users' : scope === 'groups' ? 'groups' : 'items'
  return [
    { id: 1, label: `Choose ${kind}` },
    { id: 2, label: 'Keep or change' },
    { id: 3, label: 'Review properties' },
  ] as const
}

type UserFields = {
  username: string
  full_name: string
  email: string
  user_type: string
  role_name: string
  disabled: boolean
}

type GroupFields = {
  title: string
  access: string
  owner_username: string
  tags: string
  type_keywords: string
}

type ItemFields = {
  title: string
  type: string
  owner_username: string
  access: string
  url: string
  tags: string
  type_keywords: string
}

function fieldsFromUser(user: UserRow): UserFields {
  return {
    username: user.username,
    full_name: user.full_name,
    email: user.email ?? '',
    user_type: user.user_type ?? '',
    role_name: user.role_name ?? '',
    disabled: user.disabled,
  }
}

function fieldsFromGroup(group: GroupRow): GroupFields {
  return {
    title: group.title,
    access: group.access ?? '',
    owner_username: group.owner_username ?? '',
    tags: (group.tags ?? []).join(', '),
    type_keywords: (group.type_keywords ?? []).join(', '),
  }
}

function fieldsFromItem(item: ContentRow): ItemFields {
  return {
    title: item.title,
    type: item.type,
    owner_username: item.owner_username ?? '',
    access: item.access ?? '',
    url: item.url ?? '',
    tags: (item.tags ?? []).join(', '),
    type_keywords: (item.type_keywords ?? []).join(', '),
  }
}

export function StudioPage() {
  const [split, setSplit] = useState(() => clamp(Number(localStorage.getItem(SPLIT_KEY)) || 50))
  const [dragging, setDragging] = useState(false)
  const [source, setSource] = useState(false)
  const [target, setTarget] = useState(false)
  const [scope, setScope] = useState<Scope>()
  const [pickingScope, setPickingScope] = useState(true)
  const [mode, setMode] = useState<MigrateMode>()
  const [picked, setPicked] = useState<string[]>([])
  const [matchCount, setMatchCount] = useState(0)
  const [selectedUsers, setSelectedUsers] = useState<UserRow[]>([])
  const [selectedGroups, setSelectedGroups] = useState<GroupRow[]>([])
  const [selectedItems, setSelectedItems] = useState<ContentRow[]>([])
  const [step, setStep] = useState(1)
  const [changeProperties, setChangeProperties] = useState<boolean>()
  const [userDrafts, setUserDrafts] = useState<Record<string, UserFields>>({})
  const [groupDrafts, setGroupDrafts] = useState<Record<string, GroupFields>>({})
  const [itemDrafts, setItemDrafts] = useState<Record<string, ItemFields>>({})
  const [activeId, setActiveId] = useState<string>()
  const [note, setNote] = useState<string>()
  const container = useRef<HTMLDivElement>(null)
  const connections = useApi<ListResponse<ConnectionRow>>('/connections')
  const ready = source && target
  const wizardFlow = scope === 'users' || scope === 'groups' || scope === 'items'
  const visibleScopes = !scope || pickingScope ? scopes : scopes.filter((option) => option.id === scope)
  const selectionReady =
    !!scope &&
    !!mode &&
    (mode === 'single' ? picked.length === 1 : picked.length > 0)
  const canAdvance =
    wizardFlow
      ? step === 1
        ? selectionReady
        : step === 2
          ? changeProperties != null
          : true
      : selectionReady

  useEffect(() => {
    localStorage.setItem(SPLIT_KEY, String(split))
  }, [split])

  useEffect(() => {
    if (!ready) {
      setScope(undefined)
      setPickingScope(true)
      resetFlow()
    }
  }, [ready])

  useEffect(() => {
    resetFlow()
  }, [scope])

  useEffect(() => {
    setPicked([])
    setSelectedUsers([])
    setSelectedGroups([])
    setSelectedItems([])
    setNote(undefined)
    if (step !== 1) setStep(1)
    setChangeProperties(undefined)
    setUserDrafts({})
    setGroupDrafts({})
    setItemDrafts({})
    setActiveId(undefined)
  }, [mode])

  function resetFlow() {
    setMode(undefined)
    setPicked([])
    setMatchCount(0)
    setSelectedUsers([])
    setSelectedGroups([])
    setSelectedItems([])
    setStep(1)
    setChangeProperties(undefined)
    setUserDrafts({})
    setGroupDrafts({})
    setItemDrafts({})
    setActiveId(undefined)
    setNote(undefined)
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    if (!dragging || !container.current) return
    const box = container.current.getBoundingClientRect()
    setSplit(clamp(((event.clientX - box.left) / box.width) * 100))
  }

  function key(event: KeyboardEvent<HTMLDivElement>) {
    const stepSize = event.shiftKey ? 10 : 2
    if (event.key === 'ArrowLeft') setSplit((value) => clamp(value - stepSize))
    else if (event.key === 'ArrowRight') setSplit((value) => clamp(value + stepSize))
    else if (event.key === 'Home') setSplit(MIN)
    else if (event.key === 'End') setSplit(MAX)
    else return
    event.preventDefault()
  }

  function goNext() {
    if (!canAdvance || !scope || !mode) return
    if (wizardFlow) {
      if (step === 1) {
        if (scope === 'users') {
          setUserDrafts(Object.fromEntries(selectedUsers.map((user) => [user.id, fieldsFromUser(user)])))
        } else if (scope === 'groups') {
          setGroupDrafts(Object.fromEntries(selectedGroups.map((group) => [group.id, fieldsFromGroup(group)])))
        } else {
          setItemDrafts(Object.fromEntries(selectedItems.map((item) => [item.id, fieldsFromItem(item)])))
        }
        setActiveId(undefined)
        setStep(2)
        setNote(undefined)
        return
      }
      if (step === 2) {
        if (scope === 'users') {
          setUserDrafts(Object.fromEntries(selectedUsers.map((user) => [user.id, fieldsFromUser(user)])))
          setActiveId(mode === 'single' || selectedUsers.length === 1 ? selectedUsers[0]?.id : undefined)
        } else if (scope === 'groups') {
          setGroupDrafts(Object.fromEntries(selectedGroups.map((group) => [group.id, fieldsFromGroup(group)])))
          setActiveId(mode === 'single' || selectedGroups.length === 1 ? selectedGroups[0]?.id : undefined)
        } else {
          setItemDrafts(Object.fromEntries(selectedItems.map((item) => [item.id, fieldsFromItem(item)])))
          setActiveId(mode === 'single' || selectedItems.length === 1 ? selectedItems[0]?.id : undefined)
        }
        setStep(3)
        setNote(undefined)
        return
      }
      const count =
        scope === 'users' ? selectedUsers.length : scope === 'groups' ? selectedGroups.length : selectedItems.length
      const label = scope === 'users' ? 'user' : scope === 'groups' ? 'group' : 'item'
      setNote(`Ready to migrate ${count} ${label}${count === 1 ? '' : 's'}. Migration is not wired up yet.`)
      return
    }
    const count = mode === 'all' ? matchCount : picked.length
    setNote(`Ready to migrate ${count} ${scope}. Migration is not wired up yet.`)
  }

  function goBack() {
    if (!wizardFlow || step <= 1) return
    setNote(undefined)
    setActiveId(undefined)
    if (step === 3) {
      setUserDrafts({})
      setGroupDrafts({})
      setItemDrafts({})
      setChangeProperties(undefined)
      setStep(2)
      return
    }
    setChangeProperties(undefined)
    setUserDrafts({})
    setGroupDrafts({})
    setItemDrafts({})
    setPicked([])
    setSelectedUsers([])
    setSelectedGroups([])
    setSelectedItems([])
    setMode(undefined)
    setMatchCount(0)
    setStep(1)
  }

  function updateUserDraft(id: string, patch: Partial<UserFields>) {
    setUserDrafts((previous) => ({ ...previous, [id]: { ...previous[id], ...patch } }))
  }

  function updateGroupDraft(id: string, patch: Partial<GroupFields>) {
    setGroupDrafts((previous) => ({ ...previous, [id]: { ...previous[id], ...patch } }))
  }

  function updateItemDraft(id: string, patch: Partial<ItemFields>) {
    setItemDrafts((previous) => ({ ...previous, [id]: { ...previous[id], ...patch } }))
  }

  const rows = connections.data?.items ?? []
  const multiUsers = mode === 'multiple' || mode === 'all' || selectedUsers.length > 1
  const multiGroups = mode === 'multiple' || mode === 'all' || selectedGroups.length > 1
  const multiItems = mode === 'multiple' || mode === 'all' || selectedItems.length > 1
  const steps = scope && wizardFlow ? wizardSteps(scope) : []

  return (
    <div>
      <PageHeader
        title="Migration Studio"
        description="Connect a source and a target, then choose which users, groups, and content move."
      />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="What to migrate">
          {visibleScopes.map((option) => (
            <button
              key={option.id}
              type="button"
              disabled={!ready}
              onClick={() => {
                setScope(option.id)
                setPickingScope(false)
              }}
              aria-pressed={scope === option.id}
              className={`rounded-lg border px-3 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                scope === option.id
                  ? 'border-teal bg-teal text-white'
                  : 'border-line bg-card text-ink enabled:hover:border-teal enabled:hover:text-teal'
              }`}
            >
              {option.label}
            </button>
          ))}
          {scope && !pickingScope && (
            <button
              type="button"
              onClick={() => setPickingScope(true)}
              className="rounded-lg border border-line px-3 py-2 text-sm font-medium text-ink hover:border-teal hover:text-teal"
            >
              Change migration type
            </button>
          )}
          {!ready && <span className="text-sm text-muted">Connect both the source and the target to choose.</span>}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {wizardFlow && step > 1 && (
            <button
              type="button"
              onClick={goBack}
              className="rounded-lg border border-line px-4 py-2 text-sm font-medium text-ink hover:border-teal hover:text-teal"
            >
              Back step
            </button>
          )}
          <button
            type="button"
            disabled={!canAdvance}
            onClick={goNext}
            className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {wizardFlow && step < 3 ? 'Next step' : 'Start migration'}
          </button>
        </div>
      </div>
      {note && <p className="mb-3 text-sm text-muted">{note}</p>}

      {wizardFlow && steps.length > 0 && (
        <ol className="mb-3 flex flex-wrap gap-2 rounded-xl border border-line bg-card px-4 py-3">
          {steps.map((item) => (
            <li key={item.id} className="flex min-w-0 items-center gap-2 text-sm">
              <span
                className={`grid h-6 w-6 place-items-center rounded-full text-xs font-semibold ${
                  step === item.id
                    ? 'bg-teal text-white'
                    : step > item.id
                      ? 'bg-teal-soft text-teal'
                      : 'bg-paper text-muted'
                }`}
              >
                {item.id}
              </span>
              <span className={step === item.id ? 'font-medium text-ink' : 'text-muted'}>{item.label}</span>
              {item.id < steps.length && <span className="mx-1 hidden text-muted sm:inline">→</span>}
            </li>
          ))}
        </ol>
      )}

      {wizardFlow && scope && step === 1 && (
        <div className="mb-3 rounded-xl border border-line bg-card px-4 py-3">
          <p className="mb-2 text-[11px] font-medium uppercase tracking-[0.14em] text-muted">What to migrate</p>
          <div className="flex flex-wrap gap-2" role="group" aria-label="How many to migrate">
            {migrateModes.map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => setMode(option)}
                aria-pressed={mode === option}
                className={`rounded-lg border px-3 py-2 text-sm font-medium transition ${
                  mode === option
                    ? 'border-teal bg-teal text-white'
                    : 'border-line text-ink hover:border-teal hover:text-teal'
                }`}
              >
                {modeLabel(option, scope)}
              </button>
            ))}
          </div>
        </div>
      )}

      <div
        ref={container}
        onPointerMove={wizardFlow && step > 1 ? undefined : move}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        className={`flex h-[calc(100vh-17rem)] min-h-[420px] rounded-xl border border-line bg-card ${dragging ? 'cursor-col-resize select-none' : ''}`}
      >
        <div
          style={{ width: wizardFlow && step > 1 ? '100%' : `${split}%` }}
          className="min-w-0 overflow-x-hidden overflow-y-auto"
        >
          <Side
            label="Source"
            storageKey="migration.studio.source"
            connections={rows}
            state={connections}
            scope={scope}
            mode={mode}
            picked={picked}
            step={wizardFlow ? step : 1}
            onPicked={setPicked}
            onMatchCount={setMatchCount}
            onSelectedUsers={setSelectedUsers}
            onSelectedGroups={setSelectedGroups}
            onSelectedItems={setSelectedItems}
            onConnected={setSource}
            wizardStep={
              wizardFlow && step > 1 ? (
                step === 2 ? (
                  <KeepOrChange
                    kind={scope === 'groups' ? 'group' : scope === 'items' ? 'item' : 'user'}
                    value={changeProperties}
                    onChange={setChangeProperties}
                  />
                ) : scope === 'groups' ? (
                  <GroupReviewStep
                    groups={selectedGroups}
                    drafts={groupDrafts}
                    editable={changeProperties === true}
                    multi={multiGroups}
                    activeId={activeId}
                    onActive={setActiveId}
                    onChange={updateGroupDraft}
                  />
                ) : scope === 'items' ? (
                  <ItemReviewStep
                    items={selectedItems}
                    drafts={itemDrafts}
                    editable={changeProperties === true}
                    multi={multiItems}
                    activeId={activeId}
                    onActive={setActiveId}
                    onChange={updateItemDraft}
                  />
                ) : (
                  <UserReviewStep
                    users={selectedUsers}
                    drafts={userDrafts}
                    editable={changeProperties === true}
                    multi={multiUsers}
                    activeId={activeId}
                    onActive={setActiveId}
                    onChange={updateUserDraft}
                  />
                )
              ) : undefined
            }
          />
        </div>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize source and target"
          aria-valuemin={MIN}
          aria-valuemax={MAX}
          aria-valuenow={Math.round(split)}
          aria-hidden={wizardFlow && step > 1}
          tabIndex={wizardFlow && step > 1 ? -1 : 0}
          onPointerDown={(event) => {
            if (wizardFlow && step > 1) return
            event.currentTarget.setPointerCapture(event.pointerId)
            setDragging(true)
          }}
          onDoubleClick={() => setSplit(50)}
          onKeyDown={key}
          title="Drag to resize · double-click to reset"
          className={`group relative flex w-4 shrink-0 cursor-col-resize items-center justify-center outline-none ${
            wizardFlow && step > 1 ? 'hidden' : ''
          }`}
        >
          <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-line" aria-hidden="true" />
          <span
            className={`relative z-10 grid h-20 w-8 place-items-center rounded-full border-2 bg-card shadow-md transition group-hover:border-teal group-focus-visible:border-teal ${
              dragging ? 'border-teal' : 'border-line'
            }`}
          >
            <svg viewBox="0 0 8 16" className="h-8 w-4 fill-muted" aria-hidden="true">
              <circle cx="2" cy="4" r="1" />
              <circle cx="6" cy="4" r="1" />
              <circle cx="2" cy="8" r="1" />
              <circle cx="6" cy="8" r="1" />
              <circle cx="2" cy="12" r="1" />
              <circle cx="6" cy="12" r="1" />
            </svg>
          </span>
        </div>
        <div
          style={{ width: `${100 - split}%` }}
          className={`min-w-0 overflow-x-hidden overflow-y-auto ${wizardFlow && step > 1 ? 'hidden' : ''}`}
          aria-hidden={wizardFlow && step > 1}
        >
          <Side
            label="Target"
            storageKey="migration.studio.target"
            connections={rows}
            state={connections}
            scope={scope}
            onConnected={setTarget}
          />
        </div>
      </div>
    </div>
  )
}

function KeepOrChange({
  kind,
  value,
  onChange,
}: {
  kind: 'user' | 'group' | 'item'
  value?: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">Do you want to change any {kind} properties before migrating?</p>
      <div className="flex flex-wrap gap-2" role="group" aria-label={`Keep or change ${kind}s`}>
        <button
          type="button"
          onClick={() => onChange(false)}
          aria-pressed={value === false}
          className={`rounded-lg border px-3 py-2 text-sm font-medium transition ${
            value === false ? 'border-teal bg-teal text-white' : 'border-line text-ink hover:border-teal hover:text-teal'
          }`}
        >
          No, keep the same
        </button>
        <button
          type="button"
          onClick={() => onChange(true)}
          aria-pressed={value === true}
          className={`rounded-lg border px-3 py-2 text-sm font-medium transition ${
            value === true ? 'border-teal bg-teal text-white' : 'border-line text-ink hover:border-teal hover:text-teal'
          }`}
        >
          Yes, change properties
        </button>
      </div>
    </div>
  )
}

function UserReviewStep({
  users,
  drafts,
  editable,
  multi,
  activeId,
  onActive,
  onChange,
}: {
  users: UserRow[]
  drafts: Record<string, UserFields>
  editable: boolean
  multi: boolean
  activeId?: string
  onActive: (id?: string) => void
  onChange: (id: string, patch: Partial<UserFields>) => void
}) {
  const active = users.find((user) => user.id === activeId)
  const draft = active ? drafts[active.id] : undefined

  if (!multi) {
    const user = users[0]
    if (!user || !drafts[user.id]) return <p className="text-sm text-muted">No user selected.</p>
    return (
      <UserPropertiesForm
        value={drafts[user.id]}
        disabled={!editable}
        onChange={(patch) => onChange(user.id, patch)}
      />
    )
  }

  if (active && draft) {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <p className="truncate text-sm text-ink">
            {editable ? 'Editing' : 'Viewing'} <span className="font-medium">{draft.username}</span>
          </p>
          <button
            type="button"
            onClick={() => onActive(undefined)}
            className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink hover:border-teal hover:text-teal"
          >
            Done
          </button>
        </div>
        <UserPropertiesForm value={draft} disabled={!editable} onChange={(patch) => onChange(active.id, patch)} />
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <p className="text-sm text-muted">
        {editable ? 'Click a user to edit properties.' : 'Click a user to view properties.'}
      </p>
      <ul className="divide-y divide-line rounded-lg border border-line">
        {users.map((user) => {
          const fields = drafts[user.id]
          return (
            <li key={user.id}>
              <button
                type="button"
                onClick={() => onActive(user.id)}
                className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-paper"
              >
                <span className="min-w-0 truncate">
                  <span className="text-ink">{fields?.username ?? user.username}</span>
                  <span className="text-muted"> - {fields?.email || user.email || '—'}</span>
                </span>
                <span className="shrink-0 text-xs text-teal">{editable ? 'Edit' : 'View'}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function UserPropertiesForm({
  value,
  disabled,
  onChange,
}: {
  value: UserFields
  disabled: boolean
  onChange: (patch: Partial<UserFields>) => void
}) {
  const field =
    'mt-1.5 w-full rounded-lg border border-line bg-card px-3 py-2 text-sm text-ink disabled:bg-paper disabled:opacity-60'
  return (
    <div className="space-y-3 rounded-lg border border-line bg-paper/50 px-4 py-3">
      <label className="block">
        <span className="text-sm text-muted">Username</span>
        <input
          className={field}
          value={value.username}
          disabled={disabled}
          onChange={(event) => onChange({ username: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Full name</span>
        <input
          className={field}
          value={value.full_name}
          disabled={disabled}
          onChange={(event) => onChange({ full_name: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Email</span>
        <input
          type="email"
          className={field}
          value={value.email}
          disabled={disabled}
          onChange={(event) => onChange({ email: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">User type</span>
        <input
          className={field}
          value={value.user_type}
          disabled={disabled}
          onChange={(event) => onChange({ user_type: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Role</span>
        <input
          className={field}
          value={value.role_name}
          disabled={disabled}
          onChange={(event) => onChange({ role_name: event.target.value })}
        />
      </label>
      <label className="flex items-center gap-2 text-sm text-ink">
        <input
          type="checkbox"
          checked={value.disabled}
          disabled={disabled}
          onChange={(event) => onChange({ disabled: event.target.checked })}
          className="h-4 w-4 accent-teal disabled:opacity-60"
        />
        Disabled account
      </label>
    </div>
  )
}

function GroupReviewStep({
  groups,
  drafts,
  editable,
  multi,
  activeId,
  onActive,
  onChange,
}: {
  groups: GroupRow[]
  drafts: Record<string, GroupFields>
  editable: boolean
  multi: boolean
  activeId?: string
  onActive: (id?: string) => void
  onChange: (id: string, patch: Partial<GroupFields>) => void
}) {
  const active = groups.find((group) => group.id === activeId)
  const draft = active ? drafts[active.id] : undefined

  if (!multi) {
    const group = groups[0]
    if (!group || !drafts[group.id]) return <p className="text-sm text-muted">No group selected.</p>
    return (
      <GroupPropertiesForm
        value={drafts[group.id]}
        disabled={!editable}
        onChange={(patch) => onChange(group.id, patch)}
      />
    )
  }

  if (active && draft) {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <p className="truncate text-sm text-ink">
            {editable ? 'Editing' : 'Viewing'} <span className="font-medium">{draft.title}</span>
          </p>
          <button
            type="button"
            onClick={() => onActive(undefined)}
            className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink hover:border-teal hover:text-teal"
          >
            Done
          </button>
        </div>
        <GroupPropertiesForm value={draft} disabled={!editable} onChange={(patch) => onChange(active.id, patch)} />
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <p className="text-sm text-muted">
        {editable ? 'Click a group to edit properties.' : 'Click a group to view properties.'}
      </p>
      <ul className="divide-y divide-line rounded-lg border border-line">
        {groups.map((group) => {
          const fields = drafts[group.id]
          return (
            <li key={group.id}>
              <button
                type="button"
                onClick={() => onActive(group.id)}
                className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-paper"
              >
                <span className="min-w-0 truncate">
                  <span className="text-ink">{fields?.title ?? group.title}</span>
                  <span className="text-muted"> - {fields?.owner_username || group.owner_username || '—'}</span>
                </span>
                <span className="shrink-0 text-xs text-teal">{editable ? 'Edit' : 'View'}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function GroupPropertiesForm({
  value,
  disabled,
  onChange,
}: {
  value: GroupFields
  disabled: boolean
  onChange: (patch: Partial<GroupFields>) => void
}) {
  const field =
    'mt-1.5 w-full rounded-lg border border-line bg-card px-3 py-2 text-sm text-ink disabled:bg-paper disabled:opacity-60'
  return (
    <div className="space-y-3 rounded-lg border border-line bg-paper/50 px-4 py-3">
      <label className="block">
        <span className="text-sm text-muted">Title</span>
        <input
          className={field}
          value={value.title}
          disabled={disabled}
          onChange={(event) => onChange({ title: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Access</span>
        <input
          className={field}
          value={value.access}
          disabled={disabled}
          onChange={(event) => onChange({ access: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Owner</span>
        <input
          className={field}
          value={value.owner_username}
          disabled={disabled}
          onChange={(event) => onChange({ owner_username: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Tags</span>
        <input
          className={field}
          value={value.tags}
          disabled={disabled}
          onChange={(event) => onChange({ tags: event.target.value })}
          placeholder="Comma-separated"
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Type keywords</span>
        <input
          className={field}
          value={value.type_keywords}
          disabled={disabled}
          onChange={(event) => onChange({ type_keywords: event.target.value })}
          placeholder="Comma-separated"
        />
      </label>
    </div>
  )
}

function ItemReviewStep({
  items,
  drafts,
  editable,
  multi,
  activeId,
  onActive,
  onChange,
}: {
  items: ContentRow[]
  drafts: Record<string, ItemFields>
  editable: boolean
  multi: boolean
  activeId?: string
  onActive: (id?: string) => void
  onChange: (id: string, patch: Partial<ItemFields>) => void
}) {
  const active = items.find((item) => item.id === activeId)
  const draft = active ? drafts[active.id] : undefined

  if (!multi) {
    const item = items[0]
    if (!item || !drafts[item.id]) return <p className="text-sm text-muted">No item selected.</p>
    return (
      <ItemPropertiesForm
        value={drafts[item.id]}
        disabled={!editable}
        onChange={(patch) => onChange(item.id, patch)}
      />
    )
  }

  if (active && draft) {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <p className="truncate text-sm text-ink">
            {editable ? 'Editing' : 'Viewing'} <span className="font-medium">{draft.title}</span>
          </p>
          <button
            type="button"
            onClick={() => onActive(undefined)}
            className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink hover:border-teal hover:text-teal"
          >
            Done
          </button>
        </div>
        <ItemPropertiesForm value={draft} disabled={!editable} onChange={(patch) => onChange(active.id, patch)} />
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <p className="text-sm text-muted">
        {editable ? 'Click an item to edit properties.' : 'Click an item to view properties.'}
      </p>
      <ul className="divide-y divide-line rounded-lg border border-line">
        {items.map((item) => {
          const fields = drafts[item.id]
          return (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => onActive(item.id)}
                className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-paper"
              >
                <span className="min-w-0 truncate">
                  <span className="text-ink">{fields?.title ?? item.title}</span>
                  <span className="text-muted"> - {fields?.type || item.type || '—'}</span>
                </span>
                <span className="shrink-0 text-xs text-teal">{editable ? 'Edit' : 'View'}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function ItemPropertiesForm({
  value,
  disabled,
  onChange,
}: {
  value: ItemFields
  disabled: boolean
  onChange: (patch: Partial<ItemFields>) => void
}) {
  const field =
    'mt-1.5 w-full rounded-lg border border-line bg-card px-3 py-2 text-sm text-ink disabled:bg-paper disabled:opacity-60'
  return (
    <div className="space-y-3 rounded-lg border border-line bg-paper/50 px-4 py-3">
      <label className="block">
        <span className="text-sm text-muted">Title</span>
        <input
          className={field}
          value={value.title}
          disabled={disabled}
          onChange={(event) => onChange({ title: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Type</span>
        <input
          className={field}
          value={value.type}
          disabled={disabled}
          onChange={(event) => onChange({ type: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Owner</span>
        <input
          className={field}
          value={value.owner_username}
          disabled={disabled}
          onChange={(event) => onChange({ owner_username: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Access</span>
        <input
          className={field}
          value={value.access}
          disabled={disabled}
          onChange={(event) => onChange({ access: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">URL</span>
        <input
          className={field}
          value={value.url}
          disabled={disabled}
          onChange={(event) => onChange({ url: event.target.value })}
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Tags</span>
        <input
          className={field}
          value={value.tags}
          disabled={disabled}
          onChange={(event) => onChange({ tags: event.target.value })}
          placeholder="Comma-separated"
        />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Type keywords</span>
        <input
          className={field}
          value={value.type_keywords}
          disabled={disabled}
          onChange={(event) => onChange({ type_keywords: event.target.value })}
          placeholder="Comma-separated"
        />
      </label>
    </div>
  )
}

function Side({
  label,
  storageKey,
  connections,
  state,
  scope,
  mode,
  picked,
  step = 1,
  onPicked,
  onMatchCount,
  onSelectedUsers,
  onSelectedGroups,
  onSelectedItems,
  onConnected,
  wizardStep,
}: {
  label: string
  storageKey: string
  connections: ConnectionRow[]
  state: { loading: boolean; error?: string }
  scope?: Scope
  mode?: MigrateMode
  picked?: string[]
  step?: number
  onPicked?: (ids: string[]) => void
  onMatchCount?: (count: number) => void
  onSelectedUsers?: (users: UserRow[]) => void
  onSelectedGroups?: (groups: GroupRow[]) => void
  onSelectedItems?: (items: ContentRow[]) => void
  onConnected: (connected: boolean) => void
  wizardStep?: ReactNode
}) {
  const [selectedId, setSelectedId] = useState(() => localStorage.getItem(storageKey) ?? '')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [connected, setConnected] = useState<string>()
  const [connectionOpen, setConnectionOpen] = useState(true)
  const [listOpen, setListOpen] = useState(true)
  const usable = connections.filter((row) => row.username)
  const selected = usable.find((row) => row.id === selectedId) ?? usable[0]
  const listScope = scope === 'users' || scope === 'groups' || scope === 'items' ? scope : undefined
  const listTitle = listScope === 'users' ? 'Users' : listScope === 'groups' ? 'Groups' : listScope === 'items' ? 'Items' : ''
  const showChooser = !(label === 'Source' && (scope === 'users' || scope === 'groups' || scope === 'items') && step > 1)

  useEffect(() => {
    if (selected) localStorage.setItem(storageKey, selected.id)
  }, [selected, storageKey])

  function choose(id: string) {
    setSelectedId(id)
    setPassword('')
    setError(undefined)
    setConnected(undefined)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!selected) return
    setBusy(true)
    setError(undefined)
    try {
      await api(`/connections/${selected.id}/connect`, {
        method: 'POST',
        body: JSON.stringify({ password }),
      })
      setConnected(selected.id)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not connect.')
    } finally {
      setPassword('')
      setBusy(false)
    }
  }

  const isConnected = selected != null && connected === selected.id

  useEffect(() => {
    onConnected(isConnected)
    if (isConnected) setConnectionOpen(false)
    else setConnectionOpen(true)
  }, [isConnected, onConnected])

  const connectionBody = (
    <div className="rounded-lg border border-line bg-paper/50 px-4 py-3">
      {state.loading && <p className="text-sm text-muted">Loading connections…</p>}
      {state.error && <p className="text-sm text-danger">{state.error}</p>}
      {!state.loading && !state.error && !selected && (
        <p className="text-sm text-muted">
          No saved connection yet.{' '}
          <Link to="/connections" className="font-medium text-teal">
            Add one
          </Link>
        </p>
      )}
      {selected && (
        <form onSubmit={submit} className="space-y-3">
          <label className="block min-w-0">
            <span className="text-sm text-muted">URL</span>
            <select
              value={selected.portal_url}
              disabled={isConnected}
              onChange={(event) => {
                const next = usable.find((row) => row.portal_url === event.target.value)
                if (next) choose(next.id)
              }}
              className="mt-1.5 w-full truncate rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink disabled:opacity-60"
            >
              {[...new Set(usable.map((row) => row.portal_url))].map((portal) => (
                <option key={portal} value={portal}>
                  {portal}
                </option>
              ))}
            </select>
          </label>
          <label className="block min-w-0">
            <span className="text-sm text-muted">Username</span>
            <select
              value={selected.id}
              disabled={isConnected}
              onChange={(event) => choose(event.target.value)}
              className="mt-1.5 w-full truncate rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink disabled:opacity-60"
            >
              {usable
                .filter((row) => row.portal_url === selected.portal_url)
                .map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.username}
                  </option>
                ))}
            </select>
          </label>
          {isConnected ? (
            <div className="py-2">
              <button
                type="button"
                onClick={() => setConnected(undefined)}
                className="rounded-lg border border-red-600 bg-red-600 px-3 py-2 text-sm font-medium text-white transition hover:bg-red-700"
              >
                Disconnect
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2 py-2">
              <input
                required
                type="password"
                name="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                placeholder="Password"
                aria-label={`${label} password`}
                className="min-w-0 flex-1 basis-40 rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink"
              />
              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
              >
                {busy ? 'Connecting…' : 'Connect'}
              </button>
            </div>
          )}
          {error && <p className="text-sm leading-relaxed text-danger">{error}</p>}
        </form>
      )}
    </div>
  )

  return (
    <section className="h-full space-y-3 px-5 py-4" aria-label={label}>
      <div className="flex items-center justify-end gap-1.5 text-xs text-muted">
        <span className={`h-2 w-2 rounded-full ${isConnected ? 'bg-green-600' : 'bg-red-600'}`} />
        <span className="ml-1.5 truncate">{isConnected ? 'Connected' : 'Not connected'}</span>
      </div>

      {isConnected && listScope && selected ? (
        <>
          <Expandable title={label} open={connectionOpen} onToggle={() => setConnectionOpen((value) => !value)}>
            {connectionBody}
          </Expandable>
          {wizardStep ? (
            <Expandable
              title={step === 2 ? 'Keep or change' : 'Review properties'}
              open
              onToggle={() => undefined}
            >
              {wizardStep}
            </Expandable>
          ) : (
            showChooser && (
              <Expandable title={listTitle} open={listOpen} onToggle={() => setListOpen((value) => !value)}>
                {listScope === 'users' && (
                  <RecordList<UserRow>
                    key={`users-${selected.portal_url}-${mode ?? 'none'}`}
                    plural="users"
                    path={`/users?portal=${encodeURIComponent(selected.portal_url)}`}
                    placeholder="Search id, username, email…"
                    name={(row) => row.username}
                    detail={(row) => row.email}
                    searchText={(row) => [row.id, row.username, row.email]}
                    mode={label === 'Source' ? mode : undefined}
                    picked={label === 'Source' ? picked : undefined}
                    onPicked={label === 'Source' ? onPicked : undefined}
                    onMatchCount={label === 'Source' ? onMatchCount : undefined}
                    onSelectedRows={label === 'Source' ? onSelectedUsers : undefined}
                  />
                )}
                {listScope === 'groups' && (
                  <RecordList<GroupRow>
                    key={`groups-${selected.portal_url}-${mode ?? 'none'}`}
                    plural="groups"
                    path={`/groups?portal=${encodeURIComponent(selected.portal_url)}`}
                    placeholder="Search id, title, tags, type keywords…"
                    name={(row) => row.title}
                    detail={(row) => row.owner_username}
                    searchText={(row) => [row.group_id, row.title, ...(row.tags ?? []), ...(row.type_keywords ?? [])]}
                    mode={label === 'Source' ? mode : undefined}
                    picked={label === 'Source' ? picked : undefined}
                    onPicked={label === 'Source' ? onPicked : undefined}
                    onMatchCount={label === 'Source' ? onMatchCount : undefined}
                    onSelectedRows={label === 'Source' ? onSelectedGroups : undefined}
                  />
                )}
                {listScope === 'items' && (
                  <RecordList<ContentRow>
                    key={`items-${selected.portal_url}-${mode ?? 'none'}`}
                    plural="items"
                    path={`/content?portal=${encodeURIComponent(selected.portal_url)}`}
                    placeholder="Search id, title, type, tags, type keywords, url, owner…"
                    name={(row) => row.title}
                    detail={(row) => row.type}
                    searchText={(row) => [
                      row.item_id,
                      row.title,
                      row.type,
                      row.owner_username,
                      row.url,
                      ...(row.tags ?? []),
                      ...(row.type_keywords ?? []),
                    ]}
                    mode={label === 'Source' ? mode : undefined}
                    picked={label === 'Source' ? picked : undefined}
                    onPicked={label === 'Source' ? onPicked : undefined}
                    onMatchCount={label === 'Source' ? onMatchCount : undefined}
                    onSelectedRows={label === 'Source' ? onSelectedItems : undefined}
                  />
                )}
              </Expandable>
            )
          )}
        </>
      ) : (
        <>
          <h2 className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted">{label}</h2>
          {connectionBody}
        </>
      )}
    </section>
  )
}

function Expandable({
  title,
  open,
  onToggle,
  children,
}: {
  title: string
  open: boolean
  onToggle: () => void
  children: ReactNode
}) {
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 text-left text-[11px] font-medium uppercase tracking-[0.14em] text-muted hover:text-ink"
      >
        <span className="truncate">{title}</span>
        <svg
          viewBox="0 0 24 24"
          className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && <div className="mt-2">{children}</div>}
    </div>
  )
}

function RecordList<T extends { id: string }>({
  plural,
  path,
  placeholder,
  name,
  detail,
  searchText,
  mode,
  picked = [],
  onPicked,
  onMatchCount,
  onSelectedRows,
}: {
  plural: string
  path: string
  placeholder: string
  name: (row: T) => string
  detail: (row: T) => string | null
  searchText: (row: T) => (string | null | undefined)[]
  mode?: MigrateMode
  picked?: string[]
  onPicked?: (ids: string[]) => void
  onMatchCount?: (count: number) => void
  onSelectedRows?: (rows: T[]) => void
}) {
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const { data, error, loading, reload } = useApi<ListResponse<T>>(path)
  const all = (data?.items ?? []).slice().sort((a, b) => name(a).localeCompare(name(b)))
  const needle = query.trim().toLowerCase()
  const filtered = needle
    ? all.filter((row) =>
        searchText(row).some((value) => value != null && String(value).toLowerCase().includes(needle)),
      )
    : all
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const current = Math.min(page, pageCount)
  const rows = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE)

  const checkable = mode === 'all' || mode === 'multiple'

  useEffect(() => {
    setPage(1)
  }, [path, query])

  useEffect(() => {
    onMatchCount?.(filtered.length)
  }, [filtered.length, onMatchCount])

  // When All is chosen, check every row in the list (once data is loaded).
  useEffect(() => {
    if (mode !== 'all' || !onPicked || all.length === 0) return
    onPicked(all.map((row) => row.id))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, path, all.length])

  const selectedKey = `pick:${picked.join(',')}`

  useEffect(() => {
    if (!onSelectedRows || !mode) return
    onSelectedRows(all.filter((row) => picked.includes(row.id)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, mode, onSelectedRows])

  function runSearch(event?: { preventDefault(): void }) {
    event?.preventDefault()
    setQuery(draft)
  }

  function pickOne(id: string) {
    onPicked?.(picked[0] === id ? [] : [id])
  }

  function toggleMany(id: string) {
    onPicked?.(picked.includes(id) ? picked.filter((value) => value !== id) : [...picked, id])
  }

  return (
    <div>
      <p className="mb-2 text-sm text-muted">
        {data
          ? filtered.length === 0
            ? '0'
            : `${new Intl.NumberFormat().format(filtered.length)}${
                needle && filtered.length !== all.length
                  ? ` of ${new Intl.NumberFormat().format(all.length)}`
                  : ''
              } · ${(current - 1) * PAGE_SIZE + 1}–${Math.min(current * PAGE_SIZE, filtered.length)}`
          : ''}
        {checkable && picked.length > 0 ? ` · ${picked.length} selected` : ''}
        {mode === 'single' && picked.length === 1 ? ' · 1 selected' : ''}
      </p>
      <form onSubmit={runSearch} className="flex gap-2">
        <input
          type="search"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={placeholder}
          aria-label={`Search ${plural}`}
          className="min-w-0 flex-1 rounded-lg border border-line bg-card px-3 py-2.5 text-sm text-ink shadow-sm"
        />
        <button type="submit" className="shrink-0 rounded-lg bg-teal px-4 py-2.5 text-sm font-medium text-white">
          Search
        </button>
      </form>
      {mode === 'single' && (
        <p className="mt-2 text-sm text-muted">Click one row to select it, then Next step.</p>
      )}
      {mode === 'multiple' && (
        <p className="mt-2 text-sm text-muted">Use the checkboxes to choose several, then Next step.</p>
      )}
      {mode === 'all' && (
        <p className="mt-2 text-sm text-muted">All rows are selected. Uncheck any you do not want, then Next step.</p>
      )}
      {loading && !data && <p className="mt-2 text-sm text-muted">Loading {plural}…</p>}
      {error && (
        <p className="mt-2 text-sm text-danger">
          {error}{' '}
          <button type="button" onClick={reload} className="font-medium text-teal">
            Try again
          </button>
        </p>
      )}
      {data && all.length === 0 && (
        <p className="mt-2 text-sm text-muted">
          No {plural} recorded for this portal yet. Use Refresh data on the overview to read them.
        </p>
      )}
      {data && all.length > 0 && filtered.length === 0 && (
        <p className="mt-2 text-sm text-muted">No {plural} match “{needle}”.</p>
      )}
      {rows.length > 0 && (
        <>
          <ul className="mt-2 divide-y divide-line rounded-lg border border-line">
            {rows.map((row) => {
              const active = picked.includes(row.id)
              return (
                <li
                  key={row.id}
                  className={`flex items-center gap-2 px-3 py-2 text-sm ${
                    mode === 'single' && active ? 'bg-teal-soft' : ''
                  }`}
                >
                  {checkable && (
                    <input
                      type="checkbox"
                      checked={active}
                      onChange={() => toggleMany(row.id)}
                      aria-label={`Select ${name(row)}`}
                      className="h-4 w-4 shrink-0 accent-teal"
                    />
                  )}
                  {mode === 'single' ? (
                    <button
                      type="button"
                      onClick={() => pickOne(row.id)}
                      aria-pressed={active}
                      title={`${name(row)} - ${detail(row) ?? '—'}`}
                      className="min-w-0 flex-1 truncate text-left"
                    >
                      <span className="text-ink">{name(row)}</span>
                      <span className="text-muted"> - {detail(row) ?? '—'}</span>
                    </button>
                  ) : (
                    <span className="min-w-0 flex-1 truncate" title={`${name(row)} - ${detail(row) ?? '—'}`}>
                      <span className="text-ink">{name(row)}</span>
                      <span className="text-muted"> - {detail(row) ?? '—'}</span>
                    </span>
                  )}
                </li>
              )
            })}
          </ul>
          <Pager page={current} pageCount={pageCount} onChange={setPage} />
        </>
      )}
    </div>
  )
}

function clamp(value: number) {
  return Math.min(MAX, Math.max(MIN, value))
}
