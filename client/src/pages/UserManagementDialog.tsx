import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { formatWhen } from '../format'
import type { GroupRow, ListResponse, OrgSummary, UserRow } from '../types'
import { DeleteConfirmationDialog, type DeleteTarget } from './DeleteConfirmationDialog'

type DialogMode = 'manage' | 'delete' | 'create' | 'invite' | 'invitations' | 'bulkStatus'
type RowData = Record<string, unknown>
type Inventory = {
  user: RowData
  folders: RowData[]
  items: {
    total: number
    root_items: RowData[]
    folders_items: { folder: RowData; items: RowData[] }[]
  }
  groups: RowData[]
  bundles?: Bundle[]
}
type Bundle = { bundle_id: string; bundle_name: string }
type BatchAssignment = {
  role: string
  userType: string
  groupIds: string[]
  provider: string
  password: string
  idpUsername: string
}
type BatchAssignments = Record<string, BatchAssignment>
type UserChoice = Pick<UserRow, 'id' | 'username' | 'full_name' | 'portal_url'>
type UserOptions = {
  roles: { id: string; name: string }[]
  user_types: { id: string; name: string }[]
  levels: { id: number; name: string }[]
  defaults_supported: boolean
  use_defaults_supported: boolean
  defaults: { role: string | null; user_type: string | null; groups: string[] }
  snapshot_message: string
  defaults_message: string
}
type UserDefaults = Pick<UserOptions, 'defaults_supported' | 'use_defaults_supported' | 'defaults'>
type OwnedItem = { id: string; item: RowData; folder: string }
type ItemDeleteOutcome = { ok: boolean; message: string; deleted_items: { item_id: string }[] }

export function UserManagementDialog({
  mode,
  user,
  users,
  portalUrl,
  onClose,
  onChanged,
}: {
  mode: DialogMode
  user?: UserRow
  users?: UserRow[]
  portalUrl: string
  onClose: () => void
  onChanged: () => void
}) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [disabled, setDisabled] = useState(user?.disabled ?? false)
  const [accountDeleted, setAccountDeleted] = useState(false)
  const [result, setResult] = useState<unknown>()
  const [inventory, setInventory] = useState<Inventory>()
  const [inventoryLoading, setInventoryLoading] = useState(false)
  const [inventoryNotice, setInventoryNotice] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>()
  const [targetUsername, setTargetUsername] = useState('')
  const [selectedItems, setSelectedItems] = useState<Set<string>>(new Set())
  const [selectedGroups, setSelectedGroups] = useState<Set<string>>(new Set())
  const [userOptions, setUserOptions] = useState<UserOptions>()
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [optionsError, setOptionsError] = useState('')
  const [groupChoices, setGroupChoices] = useState<GroupRow[]>([])
  const [availableUsers, setAvailableUsers] = useState<UserChoice[]>([])
  const [deleteChoice, setDeleteChoice] = useState<'delete' | 'reassign'>('delete')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleteQueue, setDeleteQueue] = useState<{ items: OwnedItem[]; index: number }>()
  const [itemDeleteResult, setItemDeleteResult] = useState<ItemDeleteOutcome>()
  const [deleteNotice, setDeleteNotice] = useState('')
  const [bundles, setBundles] = useState<Bundle[]>([])
  const [bundleActions, setBundleActions] = useState<Record<string, string>>({})
  const [invitations, setInvitations] = useState<RowData[]>([])
  const [invitationId, setInvitationId] = useState('')
  const [newUsername, setNewUsername] = useState('')
  const [createMode, setCreateMode] = useState<'single' | 'batch'>('single')
  const [batchUsersJson, setBatchUsersJson] = useState('')
  const [batchAssignments, setBatchAssignments] = useState<BatchAssignments>({})
  const [advancedCreate, setAdvancedCreate] = useState('')
  const [newUser, setNewUser] = useState({
    firstname: '',
    lastname: '',
    email: '',
    newPassword: '',
    role: '',
    userType: '',
    provider: 'arcgis',
    idpUsername: '',
    useDefaults: false,
    groupIds: [] as string[],
  })
  const [inviteForm, setInviteForm] = useState({
    emails: '',
    role: '',
    level: 2,
    provider: 'arcgis',
    mustApprove: false,
    expiration: '1 Day',
    validateEmail: true,
    message: '',
  })
  const [editForm, setEditForm] = useState({
    fullname: '',
    email: '',
    description: '',
    role: '',
    userType: '',
    level: '',
  })
  const [advancedChanges, setAdvancedChanges] = useState('')

  const allGroupIds = Array.from(new Set([
    ...groupChoices.map((group) => group.group_id),
    ...(userOptions?.defaults.groups ?? []),
  ]))
  const resolvedPortal = user?.portal_url || portalUrl
  const itemRows = inventory ? getOwnedItems(inventory) : []
  const groupRows = inventory ? inventory.groups.filter((row) => rowId(row)) : []
  const ownedGroupRows = user && inventory ? getOwnedGroups(inventory, user.username) : []
  const batchUsersPreview = parseJsonRecordsForPreview(batchUsersJson)

  async function operate<T = RowData>(operation: string, args: RowData = {}, showResult = true): Promise<T | null> {
    if (accountDeleted) {
      setError('This account has been deleted. Close this dialog.')
      return null
    }
    if (!resolvedPortal) {
      setError('Select a connected ArcGIS portal before continuing.')
      return null
    }
    if (!password) {
      setError('Enter the ArcGIS account password before continuing.')
      return null
    }
    setBusy(true)
    setError('')
    try {
      const response = await api<T>('/users/operation', {
        method: 'POST',
        body: JSON.stringify({
          portal_url: resolvedPortal,
          password,
          operation,
          args,
        }),
      })
      if (showResult) setResult(response)
      return response
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The ArcGIS user operation failed.')
      return null
    } finally {
      setBusy(false)
    }
  }

  async function loadInventory(successMessage = 'Inventory refreshed.') {
    if (!user) return
    const operation = mode === 'delete' ? 'get_user_deletion_inventory' : 'get_user_inventory'
    setInventoryLoading(true)
    setInventoryNotice('Refreshing the live ArcGIS inventory…')
    try {
      const response = await operate<Inventory>(operation, { username: user.username }, false)
      if (response) {
        setInventory(response)
        if (mode === 'delete') setBundles(response.bundles ?? [])
        if (typeof response.user.disabled === 'boolean') setDisabled(response.user.disabled)
        setSelectedItems(new Set())
        setSelectedGroups(new Set())
        await loadAvailableUsers()
        setInventoryNotice(successMessage)
      } else {
        setInventoryNotice('Inventory refresh failed; the previously loaded list remains visible.')
      }
    } finally {
      setInventoryLoading(false)
    }
  }

  async function loadAvailableUsers() {
    try {
      const response = await api<ListResponse<UserChoice>>(
        `/users?portal=${encodeURIComponent(resolvedPortal)}&compact=true`,
      )
      setAvailableUsers(response.items)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load usernames from the collected organization snapshot.')
    }
  }

  const loadSnapshotOptions = useCallback(async () => {
    setUserOptions(undefined)
    setGroupChoices([])
    setOptionsError('')
    if (!resolvedPortal) {
      setOptionsError('Select a connected ArcGIS portal to load organization options.')
      return
    }

    setOptionsLoading(true)
    try {
      const summary = await api<OrgSummary>(
        `/organizations/summary?portal=${encodeURIComponent(resolvedPortal)}`,
      )
      const roles = (summary.roles ?? []).map(({ id, name }) => ({ id, name }))
      const userTypes = (summary.userTypes ?? []).map(({ id, name }) => ({ id, name }))
      const snapshotMessage = summary.organization
        ? !roles.length || !userTypes.length
          ? 'The collected snapshot does not contain all role and user-type options. Refresh organization data to update it.'
          : 'Role and user-type options were loaded from the collected organization snapshot.'
        : 'No organization snapshot is available for this portal. Connect and refresh organization data.'
      const options: UserOptions = {
        roles,
        user_types: userTypes,
        levels: [{ id: 1, name: 'Level 1' }, { id: 2, name: 'Level 2' }],
        defaults_supported: false,
        use_defaults_supported: false,
        defaults: { role: null, user_type: null, groups: [] },
        snapshot_message: snapshotMessage,
        defaults_message: 'New-member defaults are not stored in the snapshot; load them separately if needed.',
      }
      setUserOptions(options)
      if (mode === 'create' && summary.organization) {
        try {
          const groups = await api<ListResponse<GroupRow>>(`/groups?portal=${encodeURIComponent(resolvedPortal)}`)
          setGroupChoices(groups.items)
        } catch (reason) {
          setOptionsError(reason instanceof Error
            ? reason.message
            : 'Could not load groups from the collected organization snapshot.')
        }
      }
    } catch (reason) {
      setUserOptions(undefined)
      setOptionsError(reason instanceof Error
        ? reason.message
        : 'Could not load role and user-type options from the collected organization snapshot.')
    } finally {
      setOptionsLoading(false)
    }
  }, [mode, resolvedPortal])

  useEffect(() => {
    if (mode === 'create' || mode === 'invite' || mode === 'manage') {
      void loadSnapshotOptions()
    }
  }, [loadSnapshotOptions, mode])

  async function loadNewMemberDefaults() {
    if (!userOptions) {
      setError('Organization snapshot options are still loading.')
      return
    }
    const defaults = await operate<UserDefaults>(
      'get_user_defaults',
      { roles: userOptions.roles },
      false,
    )
    if (defaults) {
      setUserOptions((current) => current ? {
        ...current,
        ...defaults,
        defaults_message: defaults.defaults_supported
          ? defaults.use_defaults_supported
            ? 'Organization new-member defaults are available.'
            : 'Defaults can be read, but this portal version cannot toggle them during creation.'
          : 'This portal does not expose new-member defaults through the installed API.',
      } : current)
    } else {
      setUserOptions((current) => current ? {
        ...current,
        defaults_message: 'New-member defaults could not be read. Snapshot roles and user types remain available; choose them manually.',
      } : current)
    }
  }

  function setUseDefaults(enabled: boolean) {
    if (!enabled) {
      setNewUser({ ...newUser, useDefaults: false })
      return
    }
    if (!userOptions) {
      setError('Load organization options before selecting organization defaults.')
      return
    }
    if (!userOptions.defaults_supported) {
      setError('This ArcGIS deployment does not expose new-member defaults through the installed API. Choose the role, user type, and groups manually.')
      return
    }
    if (!userOptions.use_defaults_supported) {
      setError('This portal can report new-member defaults, but its API version cannot reliably toggle them during creation. Choose the role, user type, and groups manually.')
      return
    }
    setError('')
    setBatchAssignments((current) => Object.fromEntries(
      batchUsersPreview.map((account, index) => {
        const key = batchAssignmentKey(account, index)
        return [key, {
          ...current[key],
          role: userOptions.defaults.role ?? '',
          userType: userOptions.defaults.user_type ?? '',
          groupIds: userOptions.defaults.groups,
          provider: current[key]?.provider ?? newUser.provider,
          password: current[key]?.password ?? '',
          idpUsername: current[key]?.idpUsername ?? '',
        }]
      }),
    ))
    setNewUser({
      ...newUser,
      useDefaults: true,
      role: userOptions.defaults.role ?? '',
      userType: userOptions.defaults.user_type ?? '',
      groupIds: userOptions.defaults.groups,
    })
  }

  function updateBatchUsersJson(value: string) {
    setBatchUsersJson(value)
    const records = parseJsonRecordsForPreview(value)
    setBatchAssignments((current) => Object.fromEntries(
      records.map((record, index) => {
        const key = batchAssignmentKey(record, index)
        return [key, current[key] ?? {
          role: newUser.role,
          userType: newUser.userType,
          groupIds: newUser.groupIds,
          provider: newUser.provider,
          password: '',
          idpUsername: '',
        }]
      }),
    ))
  }

  function updateBatchAssignment(key: string, update: Partial<BatchAssignment>) {
    setBatchAssignments((current) => {
      return {
        ...current,
        [key]: {
          role: current[key]?.role ?? newUser.role,
          userType: current[key]?.userType ?? newUser.userType,
          groupIds: current[key]?.groupIds ?? newUser.groupIds,
          provider: current[key]?.provider ?? newUser.provider,
          password: current[key]?.password ?? '',
          idpUsername: current[key]?.idpUsername ?? '',
        ...update,
        },
      }
    })
  }

  async function checkUsername() {
    const response = await operate<{ exists: boolean }>('check_user_exists', { username: newUsername })
    if (response) setResult({ status: response.exists ? 'taken' : 'available', ...response })
  }

  async function submitCreate(event: FormEvent) {
    event.preventDefault()
    if (createMode === 'batch') {
      let usersToCreate: RowData[]
      try {
        usersToCreate = parseJsonRecords(batchUsersJson, 'Batch users')
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : 'Batch users must be a JSON array of user objects.')
        return
      }
      if (usersToCreate.length === 0) {
        setError('Add at least one user to the batch.')
        return
      }
      if (!userOptions) {
        setError('Load organization options before creating users.')
        return
      }
      try {
        for (const account of usersToCreate) {
          if (['role', 'user_type', 'userLicenseType', 'level', 'groups', 'provider', 'password', 'idp_username'].some((key) => key in account)) {
            throw new Error('Choose credentials, provider, role, user type, and groups using the form controls; do not include these fields in the JSON.')
          }
        }
        const assignments = usersToCreate.map((account, index) => batchAssignments[batchAssignmentKey(account, index)] ?? {
          role: newUser.role,
          userType: newUser.userType,
          groupIds: newUser.groupIds,
          provider: newUser.provider,
          password: '',
          idpUsername: '',
        })
        for (const assignment of assignments) {
          if (!['arcgis', 'enterprise'].includes(assignment.provider)) {
            throw new Error('Choose ArcGIS or Enterprise as the provider for every batch user.')
          }
          if (assignment.provider === 'arcgis' && assignment.password.length < 8) {
            throw new Error('An ArcGIS password of at least 8 characters is required for every batch user.')
          }
          if (assignment.provider === 'enterprise' && !assignment.idpUsername.trim()) {
            throw new Error('An identity-provider username is required for every Enterprise batch user.')
          }
          if (!newUser.useDefaults && (!assignment.role || !assignment.userType)) {
            throw new Error('Choose an organization role and user type for every batch user, or select Use Defaults.')
          }
          if (assignment.role === 'org_admin') {
            throw new Error('New users cannot be created directly with the organization administrator role.')
          }
          if (assignment.role && !userOptions.roles.some((option) => option.id === assignment.role) &&
            !(newUser.useDefaults && assignment.role === userOptions.defaults.role)) {
            throw new Error('Choose a role from the loaded organization role list.')
          }
          if (assignment.userType && !userOptions.user_types.some((option) => option.id === assignment.userType) &&
            !(newUser.useDefaults && assignment.userType === userOptions.defaults.user_type)) {
            throw new Error('Choose a user type from the loaded organization license list.')
          }
          if (assignment.groupIds.some((group) =>
            !groupChoices.some((option) => option.group_id === group) &&
            !userOptions.defaults.groups.includes(group),
          )) {
            throw new Error('Choose groups from the loaded organization group list.')
          }
        }
        usersToCreate = usersToCreate.map((account, index) => ({
          ...account,
          ...(assignments[index].role ? { role: assignments[index].role } : {}),
          ...(assignments[index].userType ? { user_type: assignments[index].userType } : {}),
          groups: assignments[index].groupIds,
          provider: assignments[index].provider,
          ...(assignments[index].provider === 'arcgis'
            ? { password: assignments[index].password }
            : { idp_username: assignments[index].idpUsername.trim() }),
        }))
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : 'Batch user values are not valid for this organization.')
        return
      }
      const response = await operate('create_user', {
        users: usersToCreate,
        use_defaults: newUser.useDefaults,
      })
      if (response) onChanged()
      return
    }

    if (!newUsername.trim()) {
      setError('Username is required.')
      return
    }

    const account: RowData = {
      username: newUsername.trim(),
      firstname: newUser.firstname,
      lastname: newUser.lastname,
      email: newUser.email,
      provider: newUser.provider,
    }
    if (newUser.provider === 'arcgis') {
      if (newUser.newPassword.length < 8) {
        setError('An ArcGIS account password of at least 8 characters is required.')
        return
      }
      account.password = newUser.newPassword
    } else {
      if (!newUser.idpUsername.trim()) {
        setError('An identity-provider username is required for Enterprise accounts.')
        return
      }
      account.idp_username = newUser.idpUsername.trim()
    }
    if (newUser.role) account.role = newUser.role
    if (newUser.userType.trim()) account.user_type = newUser.userType.trim()
    account.groups = newUser.groupIds
    if (!userOptions) {
      setError('Load organization options before creating a user.')
      return
    }
    if (!newUser.useDefaults && (!newUser.role || !newUser.userType)) {
      setError('Choose an organization role and user type, or select Use Defaults.')
      return
    }
    if (newUser.role === 'org_admin') {
      setError('New users cannot be created directly with the organization administrator role.')
      return
    }
    try {
      const extra = parseJsonRecord(advancedCreate, 'Additional create properties')
      if (['username', 'password', 'firstname', 'lastname', 'email', 'role', 'provider', 'idp_username', 'user_type', 'groups'].some((key) => key in extra)) {
        throw new Error('Use the form fields for username, credentials, name, email, role, provider, user type, and groups.')
      }
      Object.assign(account, extra)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Additional create properties must be valid JSON.')
      return
    }

    const response = await operate('create_user', {
      users: account,
      use_defaults: newUser.useDefaults,
    })
    if (response) onChanged()
  }

  async function submitInvite(event: FormEvent) {
    event.preventDefault()
    const emails = inviteForm.emails.split(/[,\n;]/).map((email) => email.trim()).filter(Boolean)
    const response = await operate('invite_user', {
      users: emails,
      role: inviteForm.role,
      level: inviteForm.level,
      provider: inviteForm.provider,
      must_approve: inviteForm.mustApprove,
      expiration: inviteForm.expiration,
      validate_email: inviteForm.validateEmail,
      message_text: inviteForm.message || null,
    })
    if (response) onChanged()
  }

  async function submitUpdate(event: FormEvent) {
    event.preventDefault()
    if (!user) return
    const changes: RowData = {}
    if ((editForm.role || editForm.userType || editForm.level) && !userOptions) {
      setError('Load organization options before changing role, user type, or membership level.')
      return
    }
    if (editForm.role && !userOptions?.roles.some((option) => option.id === editForm.role)) {
      setError('Choose a role from the loaded organization role list.')
      return
    }
    if (editForm.userType && !userOptions?.user_types.some((option) => option.id === editForm.userType)) {
      setError('Choose a user type from the loaded organization license list.')
      return
    }
    if (editForm.level && !userOptions?.levels.some((option) => String(option.id) === editForm.level)) {
      setError('Choose a valid membership level.')
      return
    }
    if (editForm.userType && editForm.level) {
      setError('Choose either a user type or a membership level; ArcGIS does not allow both in one update.')
      return
    }
    for (const key of ['fullname', 'email', 'description', 'role'] as const) {
      if (editForm[key].trim()) changes[key] = editForm[key].trim()
    }
    if (editForm.userType.trim()) changes.user_type = editForm.userType.trim()
    if (editForm.level.trim()) changes.level = Number(editForm.level)
    try {
      const extra = parseJsonRecord(advancedChanges, 'Additional update properties')
      if (['role', 'user_type', 'level', 'userLicenseType'].some((key) => key in extra)) {
        throw new Error('Choose organization role, user type, and membership level using the dropdowns.')
      }
      Object.assign(changes, extra)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Additional update properties must be valid JSON.')
      return
    }
    if (Object.keys(changes).length === 0) {
      setError('Enter at least one profile or organization change.')
      return
    }
    const response = await operate('update_user', { username: user.username, changes })
    if (response) onChanged()
  }

  async function changeStatus(operation: 'enable_user' | 'disable_user') {
    const args = users?.length
      ? { users: users.map((entry) => entry.username) }
      : user
        ? { username: user.username }
        : null
    if (!args) return
    const response = await operate<RowData>(operation, args)
    if (!response) return
    const results = Array.isArray(response.results)
      ? response.results.map(asRecord).filter((entry): entry is RowData => entry !== null)
      : []
    const successful = results.filter((entry) => entry.success === true)
    if (user && successful.some((entry) => entry.username === user.username)) {
      setDisabled(operation === 'disable_user')
    }
    if (successful.length > 0) {
      onChanged()
    }
  }

  async function reassignSelected(event: FormEvent) {
    event.preventDefault()
    if (!user || !targetUsername.trim()) {
      setError('Enter a different target username.')
      return
    }
    if (!selectedItems.size && !selectedGroups.size) {
      setError('Select at least one owned item or group.')
      return
    }
    const itemActions = Object.fromEntries([...selectedItems].map((id) => [
      id,
      { action: 'reassign', target_user: targetUsername.trim() },
    ]))
    const groupActions = Object.fromEntries([...selectedGroups].map((id) => [
      id,
      { action: 'reassign', target_user: targetUsername.trim() },
    ]))
    const response = await operate<RowData>('reassign_user_content', {
      username: user.username,
      item_actions: itemActions,
      group_actions: groupActions,
    })
    if (!response) return
    const itemResults = Array.isArray(response.items)
      ? response.items.map(asRecord).filter((entry): entry is RowData => entry !== null)
      : []
    const groupResults = Array.isArray(response.groups)
      ? response.groups.map(asRecord).filter((entry): entry is RowData => entry !== null)
      : []
    if (
      response.success === true ||
      itemResults.some((entry) => entry.success === true) ||
      groupResults.some((entry) => entry.success === true)
    ) {
      await loadInventory('Inventory refreshed after reassignment.')
    }
  }

  async function submitDeleteUser(event: FormEvent) {
    event.preventDefault()
    if (!user || !inventory) return
    if (!confirmDelete) {
      setError('Confirm that you understand the selected content action and account deletion are irreversible.')
      return
    }
    if (bundles.some((bundle) => !bundleActions[bundle.bundle_id])) {
      setError('Choose an action for every assigned application bundle before continuing.')
      return
    }

    if (deleteChoice === 'reassign') {
      const target = availableUsers.find((candidate) =>
        candidate.portal_url === resolvedPortal &&
        candidate.username.toLowerCase() === targetUsername.toLowerCase(),
      )
      if (!target || target.username.toLowerCase() === user.username.toLowerCase()) {
        setError('Choose a different organization username from the collected user list.')
        return
      }

      const itemActions = Object.fromEntries(itemRows.map(({ id }) => [
        id,
        { action: 'reassign', target_user: target.username },
      ]))
      const groupActions = Object.fromEntries(ownedGroupRows.map((group) => {
        const id = rowId(group)
        return [id ?? '', { action: 'reassign', target_user: target.username }]
      }).filter(([id]) => Boolean(id)))
      if (itemRows.length || ownedGroupRows.length) {
        const transfer = await operate<RowData>('reassign_user_content', {
          username: user.username,
          item_actions: itemActions,
          group_actions: groupActions,
        })
        if (transfer?.success !== true) {
          setDeleteNotice('Content reassignment was incomplete. User deletion was stopped; review the per-item and per-group results.')
          return
        }
      }

      const refreshed = await operate<Inventory>('get_user_deletion_inventory', { username: user.username }, false)
      if (!refreshed) return
      setInventory(refreshed)
      const remainingItems = getOwnedItems(refreshed)
      const remainingGroups = getOwnedGroups(refreshed, user.username)
      if (remainingItems.length || remainingGroups.length) {
        setDeleteNotice(`Reassignment was reported complete, but verification found ${remainingItems.length} items and ${remainingGroups.length} owned groups still present. User deletion was stopped.`)
        return
      }
      await finishDelete(target.username)
      return
    }

    setDeleteNotice('Each owned item will use the existing dependency-aware delete confirmation. The account and owned groups are deleted only after all item deletions succeed.')
    if (itemRows.length) {
      setItemDeleteResult(undefined)
      setDeleteQueue({ items: itemRows, index: 0 })
      return
    }
    await finishDelete()
  }

  function chooseDeleteChoice(choice: 'delete' | 'reassign') {
    setDeleteChoice(choice)
    setBundleActions({})
    setConfirmDelete(false)
  }

  async function finishDelete(reassignTo?: string) {
    if (!user) return
    const actions = Object.fromEntries(
      bundles.map((bundle) => [bundle.bundle_id, { action: bundleActions[bundle.bundle_id] }]),
    )
    const response = await operate<RowData>('delete_user', {
      username: user.username,
      reassign_to: reassignTo ?? null,
      bundle_actions: actions,
    })
    if (!response) return
    if (response.success === true) {
      setAccountDeleted(true)
      setDeleteNotice('The account was deleted. Review the operation results for group and bundle details.')
      onChanged()
      return
    }
    setDeleteNotice(typeof response.message === 'string'
      ? `${response.message} The user account was not confirmed deleted. Review the operation results before retrying.`
      : 'The user account was not confirmed deleted. Review the operation results before retrying.')
  }

  function closeDeleteItemDialog() {
    if (!deleteQueue) return
    const currentItem = deleteQueue.items[deleteQueue.index]
    const outcome = itemDeleteResult
    setItemDeleteResult(undefined)
    if (!outcome?.ok) {
      setDeleteQueue(undefined)
      setDeleteNotice(outcome
        ? `Item deletion did not fully complete. The user account was not deleted. ${outcome.message}`
        : 'Item deletion was cancelled. The user account was not deleted; any earlier item deletions remain in effect.')
      return
    }
    const deletedIds = new Set(outcome.deleted_items.map((item) => item.item_id))
    if (!currentItem || !deletedIds.has(currentItem.id)) {
      setDeleteQueue(undefined)
      setDeleteNotice('ArcGIS did not confirm deletion of the selected item. The user account was not deleted.')
      return
    }
    const remaining = deleteQueue.items
      .slice(deleteQueue.index + 1)
      .filter((item) => !deletedIds.has(item.id))
    if (remaining.length) {
      setDeleteQueue({ items: remaining, index: 0 })
      return
    }
    setDeleteQueue(undefined)
    void finishDelete()
  }

  async function loadInvitations(requestedId?: string) {
    const id = requestedId?.trim()
    const response = await operate<RowData>('get_user_invitations', id ? { invitation_id: id } : {})
    if (response && Array.isArray(response.invitations)) {
      setInvitations(response.invitations.map(asRecord).filter((entry): entry is RowData => entry !== null))
    }
  }

  async function revokeInvitation(id: string) {
    const response = await operate('delete_user_invitation', { invitation_id: id })
    if (response) await loadInvitations()
  }

  function toggleSelection(current: Set<string>, id: string, update: (next: Set<string>) => void) {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    update(next)
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-start justify-center overflow-y-auto bg-ink/30 px-4 py-8"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy && !deleteQueue) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-4xl rounded-xl border border-line bg-card px-5 py-4 shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-ink">{dialogTitle(mode, user)}</h2>
            {user && <p className="mt-1 truncate font-mono text-sm text-muted">{user.username} · {resolvedPortal}</p>}
            {mode === 'bulkStatus' && <p className="mt-1 truncate text-sm text-muted">{users?.length ?? 0} selected · {resolvedPortal}</p>}
            {!user && <p className="mt-1 truncate text-sm text-muted">{resolvedPortal || 'No portal selected'}</p>}
          </div>
          <button type="button" onClick={onClose} disabled={busy || Boolean(deleteQueue)} className="rounded-md border border-line px-3 py-1 text-sm text-muted hover:text-ink disabled:opacity-50">
            Close
          </button>
        </div>

        <div className="mt-4 max-h-[72vh] space-y-4 overflow-y-auto pr-1">
          {mode === 'manage' && user && (
            <section className="rounded-lg border border-line bg-paper p-3">
              <h3 className="font-medium text-ink">Collected snapshot details</h3>
              <dl className="mt-2 grid gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
                <SnapshotField label="Name" value={user.full_name} />
                <SnapshotField label="Username" value={user.username} />
                <SnapshotField label="Role" value={user.role_name} />
                <SnapshotField label="User type" value={user.user_type} />
                <SnapshotField label="Status" value={user.disabled ? 'Disabled' : 'Enabled'} />
                <SnapshotField label="Last login" value={formatWhen(user.last_login_at)} />
                <SnapshotField label="Owned items" value={String(user.items_owned)} />
                <SnapshotField label="Activity" value={user.activity_status.replaceAll('_', ' ')} />
              </dl>
            </section>
          )}

          <section className="rounded-lg border border-line bg-paper p-3">
            <label className="block text-sm text-muted">
              <FormLabel required>ArcGIS account password (used for this operation only)</FormLabel>
              <input
                type="password"
                required
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="mt-1 block w-full rounded-lg border border-line bg-card px-3 py-2 text-sm text-ink"
              />
            </label>
            {mode === 'manage' && (
              <p className="mt-2 text-xs text-muted">
                To load current ArcGIS profile, folders, items, and groups, enter the password and choose <strong>Load inventory</strong>.
              </p>
            )}
            {mode === 'delete' && (
              <p className="mt-2 text-xs text-muted">
                The user table is a collected snapshot. Enter the ArcGIS password and load this account’s current items, groups, and assigned bundles before choosing a delete action.
              </p>
            )}
          </section>

          {(mode === 'create' || mode === 'invite' || mode === 'manage') && (
            <section className="rounded-lg border border-line p-3">
              {optionsLoading && <p className="text-xs text-muted">Loading organization roles and user types from the collected snapshot…</p>}
              {optionsError && <p role="alert" className="text-xs text-danger">{optionsError}</p>}
              {userOptions && !optionsLoading && (
                <div className="mt-2 space-y-1 text-xs text-muted">
                  <p>Loaded {userOptions.roles.length} roles and {userOptions.user_types.length} licensed user types. {userOptions.snapshot_message}</p>
                </div>
              )}
            </section>
          )}

          {mode === 'create' && (
            <section className="rounded-lg border border-line p-4">
              <h3 className="font-medium text-ink">Create user</h3>
              <div className="mt-3 flex gap-2">
                {(['single', 'batch'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={createMode === value}
                    onClick={() => setCreateMode(value)}
                    className={createMode === value ? primaryButton : secondaryButton}
                  >
                    {value === 'single' ? 'Single user' : 'Batch JSON'}
                  </button>
                ))}
              </div>
              <label className="mt-3 flex items-center gap-2 text-sm text-muted">
                <input
                  type="checkbox"
                  checked={newUser.useDefaults}
                  disabled={!userOptions?.defaults_supported || !userOptions.use_defaults_supported}
                  onChange={(event) => setUseDefaults(event.target.checked)}
                />
                Use organization defaults
              </label>
              <button
                type="button"
                disabled={busy || optionsLoading || !password || !userOptions}
                onClick={() => void loadNewMemberDefaults()}
                className={`${secondaryButton} mt-2`}
              >
                Load optional new-member defaults
              </button>
              <p className="mt-1 text-xs text-muted">{userOptions?.defaults_message ?? 'Snapshot roles and user types load automatically; defaults are optional.'}</p>
              {userOptions?.defaults_supported && (
                <p className="mt-1 text-xs text-muted">
                  Defaults shown in the form:
                  {' '}role {displayOption(userOptions.roles, userOptions.defaults.role)}
                  {' '}· user type {displayOption(userOptions.user_types, userOptions.defaults.user_type)}
                  {' '}· groups {userOptions.defaults.groups.length
                    ? userOptions.defaults.groups.map((id) => groupChoices.find((group) => group.group_id === id)?.title ?? id).join(', ')
                    : 'none configured'}
                </p>
              )}
              {createMode === 'batch' ? (
                <form onSubmit={submitCreate} className="mt-3 grid gap-3">
                  <label className="block text-sm text-muted">
                    <FormLabel required>JSON array of user objects (each object requires username, first name, last name, and email)</FormLabel>
                    <textarea
                      rows={8}
                      required
                      value={batchUsersJson}
                      onChange={(event) => updateBatchUsersJson(event.target.value)}
                      placeholder={'[\n  {"username":"user1","firstname":"First","lastname":"User","email":"user1@example.com"},\n  {"username":"user2","firstname":"Second","lastname":"User","email":"user2@example.com"}\n]'}
                      className={inputClass}
                    />
                  </label>
                  <p className="text-xs text-muted">JSON entries contain identity/profile fields. Enter credentials and choose each account’s provider, role, user type, and groups below. Reordering entries keeps assignments with the username; changing a username resets that row’s fields.</p>
                  {batchUsersPreview.map((account, index) => {
                    const assignmentKey = batchAssignmentKey(account, index)
                    const assignment = batchAssignments[assignmentKey] ?? {
                      role: newUser.role,
                      userType: newUser.userType,
                      groupIds: newUser.groupIds,
                      provider: newUser.provider,
                      password: '',
                      idpUsername: '',
                    }
                    return (
                      <fieldset key={assignmentKey} className="grid gap-3 rounded-md border border-line p-3 sm:grid-cols-2">
                        <legend className="px-1 text-sm font-medium text-ink">
                          {String(account.username ?? account.email ?? `Batch user ${index + 1}`)}
                        </legend>
                        <label className="block text-sm text-muted">
                          <FormLabel required>Provider</FormLabel>
                          <select value={assignment.provider} onChange={(event) => {
                            setError('')
                            updateBatchAssignment(assignmentKey, { provider: event.target.value, password: '', idpUsername: '' })
                          }} className={inputClass}>
                            <option value="arcgis">ArcGIS</option>
                            <option value="enterprise">Enterprise</option>
                          </select>
                        </label>
                        {assignment.provider === 'arcgis' ? (
                          <label className="block text-sm text-muted">
                            <FormLabel required>New account password</FormLabel>
                            <input type="password" required minLength={8} value={assignment.password} onChange={(event) => updateBatchAssignment(assignmentKey, { password: event.target.value })} className={inputClass} />
                          </label>
                        ) : (
                          <label className="block text-sm text-muted">
                            <FormLabel required>Identity-provider username</FormLabel>
                            <input required value={assignment.idpUsername} onChange={(event) => updateBatchAssignment(assignmentKey, { idpUsername: event.target.value })} className={inputClass} />
                          </label>
                        )}
                        <label className="block text-sm text-muted">
                          <FormLabel required={!newUser.useDefaults}>Organization role</FormLabel>
                          <select required={!newUser.useDefaults} disabled={!userOptions} value={assignment.role} onChange={(event) => updateBatchAssignment(assignmentKey, { role: event.target.value })} className={inputClass}>
                            <option value="">{newUser.useDefaults ? 'No role default configured' : 'Select a role'}</option>
                            {assignment.role === 'org_admin' && <option value="org_admin">Administrator (creation is blocked)</option>}
                            {assignment.role && !userOptions?.roles.some((option) => option.id === assignment.role) && (
                              <option value={assignment.role}>{assignment.role} (organization default)</option>
                            )}
                            {userOptions?.roles.filter((option) => option.id !== 'org_admin').map((option) => (
                              <option key={option.id} value={option.id}>{option.name}</option>
                            ))}
                          </select>
                        </label>
                        <label className="block text-sm text-muted">
                          <FormLabel required={!newUser.useDefaults}>User type</FormLabel>
                          <select required={!newUser.useDefaults} disabled={!userOptions} value={assignment.userType} onChange={(event) => updateBatchAssignment(assignmentKey, { userType: event.target.value })} className={inputClass}>
                            <option value="">{newUser.useDefaults ? 'No user-type default configured' : 'Select a user type'}</option>
                            {assignment.userType && !userOptions?.user_types.some((option) => option.id === assignment.userType) && (
                              <option value={assignment.userType}>{assignment.userType} (organization default)</option>
                            )}
                            {userOptions?.user_types.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                          </select>
                        </label>
                        <label className="block text-sm text-muted sm:col-span-2">
                          Groups (optional)
                          <select
                            multiple
                            size={4}
                            value={assignment.groupIds}
                            onChange={(event) => updateBatchAssignment(assignmentKey, {
                              groupIds: Array.from(event.target.selectedOptions, (option) => option.value),
                            })}
                            className={inputClass}
                          >
                            {(userOptions?.defaults.groups ?? [])
                              .filter((id) => !groupChoices.some((group) => group.group_id === id))
                              .map((id) => <option key={id} value={id}>{id} (organization default)</option>)}
                            {groupChoices.map((group) => <option key={group.group_id} value={group.group_id}>{group.title}</option>)}
                          </select>
                        </label>
                        <div className="sm:col-span-2">
                          <p className="text-xs text-muted">Choose any number of groups, or leave none selected. Use Ctrl/Cmd-click to toggle individual choices.</p>
                          <div className="mt-1 flex flex-wrap items-center gap-2">
                            <button type="button" disabled={!allGroupIds.length} onClick={() => updateBatchAssignment(assignmentKey, { groupIds: allGroupIds })} className={secondaryButton}>Select all groups</button>
                            <button type="button" disabled={!assignment.groupIds.length} onClick={() => updateBatchAssignment(assignmentKey, { groupIds: [] })} className={secondaryButton}>Clear groups</button>
                            <span className="text-xs text-muted">{assignment.groupIds.length} selected</span>
                          </div>
                        </div>
                      </fieldset>
                    )
                  })}
                  <button type="submit" disabled={busy || !password} className={primaryButton}>Create users</button>
                </form>
              ) : (
                <>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <label className="block flex-1 text-sm text-muted">
                      <FormLabel required>Username</FormLabel>
                      <input
                        required
                        aria-label="Username"
                        value={newUsername}
                        onChange={(event) => setNewUsername(event.target.value)}
                        placeholder="Username"
                        className="mt-1 block w-full min-w-[14rem] rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink"
                      />
                    </label>
                    <button type="button" disabled={busy || !password} onClick={() => void checkUsername()} className={secondaryButton}>
                      Check username
                    </button>
                  </div>
                  <form onSubmit={submitCreate} className="mt-3 grid gap-3 sm:grid-cols-2">
                    <Input label="First name" value={newUser.firstname} onChange={(value) => setNewUser({ ...newUser, firstname: value })} required />
                    <Input label="Last name" value={newUser.lastname} onChange={(value) => setNewUser({ ...newUser, lastname: value })} required />
                    <Input label="Email" type="email" value={newUser.email} onChange={(value) => setNewUser({ ...newUser, email: value })} required />
                    {newUser.provider === 'arcgis' ? (
                      <Input label="New account password" type="password" value={newUser.newPassword} onChange={(value) => setNewUser({ ...newUser, newPassword: value })} required minLength={8} />
                    ) : (
                      <Input label="Identity-provider username" value={newUser.idpUsername} onChange={(value) => setNewUser({ ...newUser, idpUsername: value })} required />
                    )}
                    <label className="block text-sm text-muted">
                      <FormLabel required={!newUser.useDefaults}>Organization role</FormLabel>
                      <select required={!newUser.useDefaults} disabled={!userOptions} value={newUser.role} onChange={(event) => setNewUser({ ...newUser, role: event.target.value })} className={inputClass}>
                        <option value="">{newUser.useDefaults ? 'No role default configured' : 'Select a role'}</option>
                        {newUser.role === 'org_admin' && (
                          <option value="org_admin">Administrator (organization default; creation is blocked)</option>
                        )}
                        {newUser.role && !userOptions?.roles.some((option) => option.id === newUser.role) && (
                          <option value={newUser.role}>{newUser.role} (organization default)</option>
                        )}
                        {userOptions?.roles.filter((option) => option.id !== 'org_admin').map((option) => (
                          <option key={option.id} value={option.id}>{option.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="block text-sm text-muted">
                      <FormLabel required={!newUser.useDefaults}>User type</FormLabel>
                      <select required={!newUser.useDefaults} disabled={!userOptions} value={newUser.userType} onChange={(event) => setNewUser({ ...newUser, userType: event.target.value })} className={inputClass}>
                        <option value="">{newUser.useDefaults ? 'No user-type default configured' : 'Select a user type'}</option>
                        {newUser.userType && !userOptions?.user_types.some((option) => option.id === newUser.userType) && (
                          <option value={newUser.userType}>{newUser.userType} (organization default)</option>
                        )}
                        {userOptions?.user_types.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                      </select>
                    </label>
                    <label className="block text-sm text-muted">
                      <FormLabel required>Provider</FormLabel>
                      <select value={newUser.provider} onChange={(event) => {
                        setError('')
                        setNewUser({ ...newUser, provider: event.target.value, newPassword: '', idpUsername: '' })
                      }} className={inputClass}>
                        <option value="arcgis">ArcGIS</option>
                        <option value="enterprise">Enterprise</option>
                      </select>
                    </label>
                    <div className="block text-sm text-muted">
                      <label>
                        Groups (optional)
                        <select
                          multiple
                          size={4}
                          value={newUser.groupIds}
                          onChange={(event) => setNewUser({
                            ...newUser,
                            groupIds: Array.from(event.target.selectedOptions, (option) => option.value),
                          })}
                          className={inputClass}
                        >
                          {(userOptions?.defaults.groups ?? [])
                            .filter((id) => !groupChoices.some((group) => group.group_id === id))
                            .map((id) => <option key={id} value={id}>{id} (organization default)</option>)}
                          {groupChoices.map((group) => <option key={group.group_id} value={group.group_id}>{group.title}</option>)}
                        </select>
                      </label>
                      <p className="mt-1 text-xs">Choose any number of groups, or leave none selected. Use Ctrl/Cmd-click to toggle individual choices.</p>
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <button type="button" disabled={!allGroupIds.length} onClick={() => setNewUser({ ...newUser, groupIds: allGroupIds })} className={secondaryButton}>Select all groups</button>
                        <button type="button" disabled={!newUser.groupIds.length} onClick={() => setNewUser({ ...newUser, groupIds: [] })} className={secondaryButton}>Clear groups</button>
                        <span className="text-xs">{newUser.groupIds.length} selected</span>
                      </div>
                    </div>
                    <label className="block text-sm text-muted sm:col-span-2">
                      Additional create properties (JSON; e.g. description, credits, thumbnail, idp_username)
                      <textarea rows={3} value={advancedCreate} onChange={(event) => setAdvancedCreate(event.target.value)} className={inputClass} />
                    </label>
                    <button type="submit" disabled={busy || !password} className={primaryButton}>Create account</button>
                  </form>
                </>
              )}
            </section>
          )}

          {mode === 'invite' && (
            <section className="rounded-lg border border-line p-4">
              <h3 className="font-medium text-ink">Invite users</h3>
              <form onSubmit={submitInvite} className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="block text-sm text-muted sm:col-span-2">
                  <FormLabel required>Email addresses (comma- or line-separated)</FormLabel>
                  <textarea rows={3} required value={inviteForm.emails} onChange={(event) => setInviteForm({ ...inviteForm, emails: event.target.value })} className={inputClass} />
                </label>
                <label className="block text-sm text-muted">
                  <FormLabel required>Organization role</FormLabel>
                  <select required disabled={!userOptions} value={inviteForm.role} onChange={(event) => setInviteForm({ ...inviteForm, role: event.target.value })} className={inputClass}>
                    <option value="">Select a role</option>
                    {userOptions?.roles.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                  </select>
                </label>
                <label className="block text-sm text-muted">
                  <FormLabel required>Membership level</FormLabel>
                  <select required disabled={!userOptions} value={String(inviteForm.level)} onChange={(event) => setInviteForm({ ...inviteForm, level: Number(event.target.value) })} className={inputClass}>
                    {(userOptions?.levels ?? []).map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                  </select>
                  <span className="mt-1 block text-xs">ArcGIS exposes levels 1 and 2 as fixed API values.</span>
                </label>
                <label className="block text-sm text-muted">
                  <FormLabel required>Provider</FormLabel>
                  <select value={inviteForm.provider} onChange={(event) => setInviteForm({ ...inviteForm, provider: event.target.value })} className={inputClass}>
                    <option value="arcgis">ArcGIS</option>
                    <option value="enterprise">Enterprise</option>
                  </select>
                </label>
                <label className="block text-sm text-muted">
                  Expiration
                  <select value={inviteForm.expiration} onChange={(event) => setInviteForm({ ...inviteForm, expiration: event.target.value })} className={inputClass}>
                    {['1 Day', '3 Days', '1 Week', '2 Weeks'].map((value) => <option key={value}>{value}</option>)}
                  </select>
                </label>
                <Input label="Invitation message (optional)" value={inviteForm.message} onChange={(value) => setInviteForm({ ...inviteForm, message: value })} />
                <div className="flex flex-col gap-2 text-sm text-muted">
                  <label className="flex items-center gap-2"><input type="checkbox" checked={inviteForm.mustApprove} onChange={(event) => setInviteForm({ ...inviteForm, mustApprove: event.target.checked })} /> Require approval</label>
                  <label className="flex items-center gap-2"><input type="checkbox" checked={inviteForm.validateEmail} onChange={(event) => setInviteForm({ ...inviteForm, validateEmail: event.target.checked })} /> Validate email addresses</label>
                </div>
                <button type="submit" disabled={busy || !password} className={primaryButton}>Send invitation</button>
              </form>
            </section>
          )}

          {mode === 'invitations' && (
            <section className="rounded-lg border border-line p-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="font-medium text-ink">Organization invitations</h3>
                <button type="button" disabled={busy || !password} onClick={() => void loadInvitations()} className={secondaryButton}>Load live invitations</button>
              </div>
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  void loadInvitations(invitationId)
                }}
                className="mt-3 flex flex-wrap gap-2"
              >
                <input
                  value={invitationId}
                  onChange={(event) => setInvitationId(event.target.value)}
                  placeholder="Invitation ID"
                  aria-label="Invitation ID"
                  className="min-w-[14rem] flex-1 rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink"
                />
                <button type="submit" disabled={busy || !password || !invitationId.trim()} className={secondaryButton}>Find invitation</button>
              </form>
              {invitations.length === 0 && <p className="mt-3 text-sm text-muted">Load invitations to view pending entries.</p>}
              <div className="mt-3 space-y-2">
                {invitations.map((invitation, index) => {
                  const id = rowId(invitation)
                  return (
                    <div key={id || index} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-paper px-3 py-2 text-sm">
                      <span className="min-w-0 break-all text-ink">{String(invitation.email ?? invitation.username ?? id ?? 'Invitation')}</span>
                      <span className="text-xs text-muted">{id}</span>
                      {id && <button type="button" disabled={busy} onClick={() => void revokeInvitation(id)} className={dangerButton}>Revoke</button>}
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {mode === 'manage' && user && (
            <>
              <section aria-busy={inventoryLoading} className="rounded-lg border border-line p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="font-medium text-ink">Live user inventory</h3>
                    <p className="mt-1 text-xs text-muted">Profile, folders, owned items, and group membership are fetched from ArcGIS on demand. Overview tables remain snapshots until the next collection.</p>
                  </div>
                  <button type="button" disabled={busy || inventoryLoading || !password} onClick={() => void loadInventory()} className={secondaryButton}>
                    {inventoryLoading ? 'Refreshing inventory…' : inventory ? 'Refresh inventory' : 'Load inventory'}
                  </button>
                </div>
                {inventoryLoading && <p role="status" className="mt-2 flex items-center gap-2 text-sm text-muted"><span aria-hidden="true" className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-r-transparent" />{inventoryNotice}</p>}
                {!inventoryLoading && inventoryNotice && <p role="status" className="mt-2 text-sm text-muted">{inventoryNotice}</p>}
                {inventory && (
                  <>
                    <pre className="mt-3 max-h-48 overflow-auto rounded-md bg-paper p-3 text-xs text-ink">{JSON.stringify(inventory.user, null, 2)}</pre>
                    <h4 className="mt-3 text-sm font-medium text-ink">Folders ({inventory.folders.length})</h4>
                    <ul className="mt-1 flex flex-wrap gap-2 text-xs text-muted">
                      {inventory.folders.map((folder, index) => <li key={rowId(folder) || index} className="rounded border border-line px-2 py-1">{String(folder.title ?? folder.name ?? 'Root folder')}</li>)}
                    </ul>
                    <h4 className="mt-3 text-sm font-medium text-ink">Groups ({groupRows.length})</h4>
                    <ul className="mt-1 flex flex-wrap gap-2 text-xs text-muted">
                      {groupRows.map((group) => <li key={rowId(group)} className="rounded border border-line px-2 py-1">{String(group.title ?? group.name ?? rowId(group))}</li>)}
                    </ul>
                  </>
                )}
              </section>

              <section className="rounded-lg border border-line p-4">
                <h3 className="font-medium text-ink">Account status and profile</h3>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button type="button" disabled={busy || !password || !disabled} onClick={() => void changeStatus('enable_user')} className={secondaryButton}>Enable user</button>
                  <button type="button" disabled={busy || !password || disabled} onClick={() => void changeStatus('disable_user')} className={secondaryButton}>Disable user</button>
                </div>
                <p className="mt-2 text-xs text-muted">Status changes are sent directly to ArcGIS. The table shows the last collector snapshot and updates after the next collection; per-user operation results appear below.</p>
                <form onSubmit={submitUpdate} className="mt-3 grid gap-3 sm:grid-cols-2">
                  <Input label="Full name" value={editForm.fullname} onChange={(value) => setEditForm({ ...editForm, fullname: value })} />
                  <Input label="Email" type="email" value={editForm.email} onChange={(value) => setEditForm({ ...editForm, email: value })} />
                  <label className="block text-sm text-muted">
                    Role
                    <select disabled={!userOptions} value={editForm.role} onChange={(event) => setEditForm({ ...editForm, role: event.target.value })} className={inputClass}>
                      <option value="">No change</option>
                      {userOptions?.roles.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                    </select>
                  </label>
                  <label className="block text-sm text-muted">
                    User type
                    <select disabled={!userOptions || Boolean(editForm.level)} value={editForm.userType} onChange={(event) => setEditForm({ ...editForm, userType: event.target.value })} className={inputClass}>
                      <option value="">No change</option>
                      {userOptions?.user_types.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                    </select>
                  </label>
                  <label className="block text-sm text-muted">
                    Membership level
                    <select
                      disabled={!userOptions || Boolean(editForm.userType)}
                      value={editForm.level}
                      onChange={(event) => setEditForm({ ...editForm, level: event.target.value })}
                      className={inputClass}
                    >
                      <option value="">No change</option>
                      {userOptions?.levels.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                    </select>
                  </label>
                  <p className="text-xs text-muted sm:col-span-2">
                    ArcGIS permits changing either user type or membership level in one update, not both. Selecting one disables the other; to change both, submit them as separate updates.
                  </p>
                  <Input label="Description" value={editForm.description} onChange={(value) => setEditForm({ ...editForm, description: value })} />
                  <label className="block text-sm text-muted sm:col-span-2">
                    Additional profile properties (JSON; e.g. tags, categories, access, culture, preferred_view)
                    <textarea rows={3} value={advancedChanges} onChange={(event) => setAdvancedChanges(event.target.value)} className={inputClass} />
                  </label>
                  <button type="submit" disabled={busy || !password} className={primaryButton}>Update user</button>
                </form>
              </section>

              {inventory && (
                <section className="rounded-lg border border-line p-4">
                  <h3 className="font-medium text-ink">Owned items and groups</h3>
                  <p className="mt-1 text-xs text-muted">Delete an item using the existing dependency-aware confirmation flow, or select items/groups to reassign.</p>
                  <form onSubmit={reassignSelected} className="mt-3 space-y-3">
                    <label className="block text-sm text-muted">
                      <FormLabel required>Reassign selected to</FormLabel>
                      <select
                        required
                        value={targetUsername}
                        onChange={(event) => {
                          const username = event.target.value
                          setTargetUsername(username)
                        }}
                        className={inputClass}
                      >
                        <option value="">Select an organization user</option>
                        {availableUsers
                          .filter((candidate) => candidate.username.toLowerCase() !== user.username.toLowerCase())
                          .map((candidate) => <option key={candidate.id} value={candidate.username}>{candidate.username} · {candidate.full_name}</option>)}
                      </select>
                    </label>
                    <p className="text-xs text-muted">Items are reassigned to the matching destination folder, creating it when needed; root items remain in the destination user’s root folder.</p>
                    <div className="max-h-64 space-y-1 overflow-auto rounded-md border border-line p-2">
                      {itemRows.map(({ id, item, folder }) => (
                        <div key={id} className="flex flex-wrap items-center gap-2 border-b border-line py-1.5 text-sm last:border-0">
                          <input type="checkbox" checked={selectedItems.has(id)} onChange={() => toggleSelection(selectedItems, id, setSelectedItems)} aria-label={`Select item ${String(item.title ?? id)}`} />
                          <span className="min-w-0 flex-1 truncate text-ink">{String(item.title ?? id)}</span>
                          <span className="text-xs text-muted">{folder}</span>
                          <button type="button" disabled={busy} onClick={() => setDeleteTarget({
                            org_id: user.org_id,
                            item_id: id,
                            title: String(item.title ?? id),
                            portal_url: user.portal_url,
                          })} className={dangerButton}>Delete</button>
                        </div>
                      ))}
                      {ownedGroupRows.map((group) => {
                        const id = rowId(group)
                        if (!id) return null
                        return (
                          <label key={id} className="flex items-center gap-2 border-b border-line py-1.5 text-sm last:border-0">
                            <input type="checkbox" checked={selectedGroups.has(id)} onChange={() => toggleSelection(selectedGroups, id, setSelectedGroups)} />
                            <span className="min-w-0 flex-1 truncate text-ink">{String(group.title ?? group.name ?? id)}</span>
                            <span className="text-xs text-muted">Group</span>
                          </label>
                        )
                      })}
                      {itemRows.length === 0 && ownedGroupRows.length === 0 && <p className="py-2 text-sm text-muted">No owned items or groups found.</p>}
                    </div>
                    <button type="submit" disabled={busy || inventoryLoading || !password} className={primaryButton}>Reassign selected</button>
                  </form>
                </section>
              )}

            </>
          )}

          {mode === 'delete' && user && (
            <section aria-busy={inventoryLoading} className="rounded-lg border border-danger/40 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-medium text-danger">Delete {user.username}</h3>
                  <p className="mt-1 text-xs text-muted">Load the live inventory before choosing. No account or content is changed by loading it.</p>
                </div>
                <button type="button" disabled={busy || inventoryLoading || !password} onClick={() => void loadInventory()} className={secondaryButton}>
                  {inventoryLoading ? 'Refreshing owned content…' : inventory ? 'Refresh owned content' : 'Load owned content'}
                </button>
              </div>
              {inventoryLoading && <p role="status" className="mt-2 flex items-center gap-2 text-sm text-muted"><span aria-hidden="true" className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-r-transparent" />{inventoryNotice}</p>}
              {!inventoryLoading && inventoryNotice && <p role="status" className="mt-2 text-sm text-muted">{inventoryNotice}</p>}
              {inventory && (
                <>
                  <div className="mt-3 rounded-md border border-line bg-paper p-3 text-sm">
                    <p className="font-medium text-ink">Owned items ({itemRows.length})</p>
                    {itemRows.length ? (
                      <ul className="mt-1 list-disc space-y-1 pl-5 text-muted">
                        {itemRows.map(({ id, item, folder }) => (
                          <li key={id}>{String(item.title ?? id)} <span className="text-xs">({folder})</span></li>
                        ))}
                      </ul>
                    ) : <p className="mt-1 text-muted">None</p>}
                    <p className="mt-3 font-medium text-ink">Owned groups ({ownedGroupRows.length})</p>
                    {ownedGroupRows.length ? (
                      <ul className="mt-1 list-disc space-y-1 pl-5 text-muted">
                        {ownedGroupRows.map((group) => <li key={rowId(group)}>{String(group.title ?? group.name ?? rowId(group))}</li>)}
                      </ul>
                    ) : <p className="mt-1 text-muted">None</p>}
                  </div>

                  <form onSubmit={submitDeleteUser} className="mt-4 space-y-3">
                    <fieldset className="space-y-2">
                      <legend className="text-sm font-medium text-ink">What should happen to the owned content?</legend>
                      <label className="flex items-start gap-2 text-sm text-muted">
                        <input type="radio" name="delete-content-choice" checked={deleteChoice === 'delete'} onChange={() => chooseDeleteChoice('delete')} />
                        Permanently delete owned items using the existing dependency-aware confirmation, then remove owned groups.
                      </label>
                      <label className="flex items-start gap-2 text-sm text-muted">
                        <input type="radio" name="delete-content-choice" checked={deleteChoice === 'reassign'} onChange={() => chooseDeleteChoice('reassign')} />
                        Reassign all owned items and groups to another organization user before deleting this account.
                      </label>
                    </fieldset>

                    {deleteChoice === 'reassign' && (
                      <label className="block text-sm text-muted">
                        <FormLabel required>Receiving organization username</FormLabel>
                        <select required value={targetUsername} onChange={(event) => setTargetUsername(event.target.value)} className={inputClass}>
                          <option value="">Select a collected organization user</option>
                          {availableUsers
                            .filter((candidate) => candidate.username.toLowerCase() !== user.username.toLowerCase())
                            .map((candidate) => <option key={candidate.id} value={candidate.username}>{candidate.username} · {candidate.full_name}</option>)}
                        </select>
                        <span className="mt-1 block text-xs">Options come from this portal’s last collected user snapshot; ArcGIS validates the chosen username again before reassignment.</span>
                      </label>
                    )}

                    {bundles.map((bundle) => (
                      <label key={bundle.bundle_id} className="block text-sm text-muted">
                        <FormLabel required>Application bundle: {bundle.bundle_name}</FormLabel>
                        <select required value={bundleActions[bundle.bundle_id] ?? ''} onChange={(event) => setBundleActions({ ...bundleActions, [bundle.bundle_id]: event.target.value })} className={inputClass}>
                          <option value="">Choose an action</option>
                          {deleteChoice === 'reassign' && <option value="transfer">Transfer to receiving user</option>}
                          <option value="revoke">Revoke assignment</option>
                        </select>
                      </label>
                    ))}

                    <p className="rounded-md bg-danger/10 p-3 text-sm text-danger">
                      {deleteChoice === 'delete'
                        ? 'This permanently deletes the listed items (and any dependencies you approve in each confirmation), removes the owned groups and their memberships/shares, then deletes the user. Groups do not contain or own these items; item deletion is handled separately.'
                        : 'This transfers the listed items and group ownership, then deletes the user. Assigned application bundles require a separate transfer or revoke choice. Any partial transfer stops account deletion and is reported below.'}
                    </p>
                    {deleteNotice && <p role="status" className="rounded-md border border-line bg-paper p-3 text-sm text-muted">{deleteNotice}</p>}
                    <label className="flex items-start gap-2 text-sm text-danger">
                      <input type="checkbox" required checked={confirmDelete} onChange={(event) => setConfirmDelete(event.target.checked)} />
                      <span><FormLabel required>I reviewed the listed content and understand deleting {user.username} is irreversible.</FormLabel></span>
                    </label>
                    <button type="submit" disabled={busy || !password || !confirmDelete || !inventory} className={dangerButton}>
                      {deleteChoice === 'delete' ? 'Delete content and user' : 'Reassign content and delete user'}
                    </button>
                  </form>
                </>
              )}
            </section>
          )}

          {mode === 'bulkStatus' && users?.length && (
            <section className="rounded-lg border border-line p-4">
              <h3 className="font-medium text-ink">Bulk account status</h3>
              <p className="mt-1 text-sm text-muted">ArcGIS returns an individual result for each selected account.</p>
              <p className="mt-1 text-xs text-muted">Changes are applied directly to ArcGIS. The table remains on its last collector snapshot until the next collection; successful and failed users are shown in the operation results.</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" disabled={busy || !password} onClick={() => void changeStatus('enable_user')} className={secondaryButton}>Enable selected</button>
                <button type="button" disabled={busy || !password} onClick={() => void changeStatus('disable_user')} className={secondaryButton}>Disable selected</button>
              </div>
            </section>
          )}

          {error && <p role="alert" className="rounded-md bg-danger/10 p-3 text-sm text-danger">{error}</p>}
          {result !== undefined && (
            <section aria-live="polite" className="rounded-lg border border-line bg-paper p-3">
              <h3 className="text-sm font-medium text-ink">Operation result</h3>
              <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs text-ink">{JSON.stringify(result, null, 2)}</pre>
            </section>
          )}
        </div>
        <div className="mt-4 flex justify-end">
          <button type="button" onClick={onClose} disabled={busy || Boolean(deleteQueue)} className={secondaryButton}>Done</button>
        </div>

        {deleteTarget && (
          <DeleteConfirmationDialog
            item={deleteTarget}
            expectedOwner={user?.username}
            onAccessChecked={() => {}}
            onResult={(outcome) => {
              if (outcome.deleted_items.some((item) => item.item_id === deleteTarget.item_id)) {
                void loadInventory('Inventory refreshed after item deletion.')
              }
            }}
            onClose={() => {
              setDeleteTarget(undefined)
            }}
          />
        )}
        {deleteQueue && user && (
          <DeleteConfirmationDialog
            item={{
              org_id: user.org_id,
              item_id: deleteQueue.items[deleteQueue.index].id,
              title: String(deleteQueue.items[deleteQueue.index].item.title ?? deleteQueue.items[deleteQueue.index].id),
              portal_url: user.portal_url,
            }}
            expectedOwner={user.username}
            onAccessChecked={() => {}}
            onResult={(outcome) => setItemDeleteResult({
              ok: outcome.ok,
              message: outcome.message,
              deleted_items: outcome.deleted_items.map(({ item_id }) => ({ item_id })),
            })}
            onClose={closeDeleteItemDialog}
          />
        )}
      </div>
    </div>
  )
}

function dialogTitle(mode: DialogMode, user?: UserRow) {
  if (mode === 'create') return 'Create ArcGIS user'
  if (mode === 'invite') return 'Invite organization users'
  if (mode === 'invitations') return 'Manage organization invitations'
  if (mode === 'bulkStatus') return 'Update selected users'
  if (mode === 'delete') return user ? `Delete ${user.username}` : 'Delete ArcGIS user'
  return user ? `Manage ${user.username}` : 'Manage ArcGIS user'
}

function displayOption(options: { id: string; name: string }[], id: string | null) {
  if (!id) return 'none configured'
  return options.find((option) => option.id === id)?.name ?? `${id} (not in the current option list)`
}

function SnapshotField({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="break-words text-ink">{value || '—'}</dd>
    </div>
  )
}

function getOwnedItems(inventory: Inventory) {
  const rows: { id: string; item: RowData; folder: string }[] = []
  for (const item of inventory.items.root_items) {
    const id = rowId(item)
    if (id) rows.push({ id, item, folder: 'Root' })
  }
  for (const folder of inventory.items.folders_items) {
    const folderName = String(folder.folder.title ?? folder.folder.name ?? 'Folder')
    for (const item of folder.items) {
      const id = rowId(item)
      if (id) rows.push({ id, item, folder: folderName })
    }
  }
  return rows
}

function getOwnedGroups(inventory: Inventory, username: string) {
  return inventory.groups.filter((group) =>
    rowId(group) && String(group.owner ?? '').toLowerCase() === username.toLowerCase(),
  )
}

function rowId(row: RowData) {
  const id = row.id ?? row.itemId ?? row.invitationId
  return typeof id === 'string' && id.trim() ? id.trim() : null
}

function asRecord(value: unknown): RowData | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as RowData
    : null
}

function parseJsonRecord(value: string, label: string): RowData {
  if (!value.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error(`${label} must be valid JSON.`)
  }
  const record = asRecord(parsed)
  if (!record) throw new Error(`${label} must be a JSON object.`)
  return record
}

function parseJsonRecordsForPreview(value: string): RowData[] {
  if (!value.trim()) return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed.map(asRecord).filter((record): record is RowData => record !== null)
  } catch {
    return []
  }
}

function batchAssignmentKey(account: RowData, index: number) {
  const username = account.username
  if (typeof username === 'string' && username.trim()) return `username:${username.trim().toLowerCase()}`
  const email = account.email
  if (typeof email === 'string' && email.trim()) return `email:${email.trim().toLowerCase()}`
  return `row:${index}`
}

function parseJsonRecords(value: string, label: string): RowData[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error(`${label} must be valid JSON.`)
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${label} must be a non-empty JSON array.`)
  }
  const records = parsed.map(asRecord)
  if (records.some((record) => record === null)) {
    throw new Error(`${label} must contain only JSON objects.`)
  }
  return records.filter((record): record is RowData => record !== null)
}

function Input({
  label,
  value,
  onChange,
  type = 'text',
  required = false,
  minLength,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  type?: string
  required?: boolean
  minLength?: number
}) {
  return (
    <label className="block text-sm text-muted">
      <FormLabel required={required}>{label}</FormLabel>
      <input type={type} required={required} minLength={minLength} value={value} onChange={(event) => onChange(event.target.value)} className={inputClass} />
    </label>
  )
}

function FormLabel({ children, required = false }: { children: ReactNode; required?: boolean }) {
  return (
    <>
      {children}
      {required && <span className="ml-1 text-danger" aria-hidden="true">*</span>}
    </>
  )
}

const inputClass = 'mt-1 block w-full rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink'
const secondaryButton = 'cursor-pointer rounded-lg border border-line px-3 py-2 text-sm font-medium text-ink hover:border-teal hover:text-teal disabled:cursor-not-allowed disabled:opacity-60'
const primaryButton = 'cursor-pointer rounded-lg bg-teal px-3 py-2 text-sm font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60'
const dangerButton = 'cursor-pointer rounded-lg border border-danger px-3 py-1.5 text-sm font-medium text-danger hover:bg-danger hover:text-white disabled:cursor-not-allowed disabled:opacity-60'
