export type Health = {
  api: 'ok'
  database: 'ok' | 'starting' | 'down'
  identity: 'ok' | 'starting' | 'down'
  identityUrl: string
}

export type ActivityRow = {
  id: string
  actor: string
  action: string
  target: string | null
  occurred_at: string
}

export type OverviewResponse = {
  counts: {
    users: number
    groups: number
    content: number
    connections: number
    jobs: number
  }
  services: {
    database: 'ok' | 'down'
    identity: 'ok' | 'starting' | 'down'
  }
  activity: ActivityRow[]
}

export type ChangeRow = {
  id: string
  entity_type: string
  entity_id: string
  action: 'created' | 'updated' | 'deleted'
  field_name: string | null
  old_value: unknown
  new_value: unknown
  label: string | null
  detected_at: string
}

export type ChangeTrackingCategory = 'Items' | 'Groups' | 'Members'
export type ChangeTrackingInventoryStatus = 'verified' | 'incomplete' | 'unknown'

// What happened, as the API classifies it; the page labels, colours, and filters by it.
export type GroupChangeKind =
  | 'groupCreated'
  | 'groupDeleted'
  | 'detailsChanged'
  | 'ownerChanged'
  | 'memberAdded'
  | 'memberRemoved'
  | 'itemAdded'
  | 'itemRemoved'

export type ChangeTrackingEvent = {
  eventId: string
  // group: the group itself; group_member: a member added or removed;
  // group_share: an item shared with or removed from the group.
  entityType: 'group' | 'group_member' | 'group_share'
  entityId: string
  name: string | null
  // The group affected, and the member or item when the event is about one of them.
  groupId: string | null
  groupName: string | null
  subjectId: string | null
  subjectName: string | null
  changeType: string
  changeKind: GroupChangeKind
  changedField: string | null
  oldValue: unknown
  newValue: unknown
  detectedAt: string
  occurredAt: string | null
  runId: string
}

export type ChangeTrackingEventsResponse = {
  organization: { id: string; name: string }
  period: { from: string; to: string; timezone: string }
  events: ChangeTrackingEvent[]
  pagination: {
    page: number
    pageSize: number
    total: number
    totalPages: number
  }
}

export type ChangeTrackingCheck = {
  name: string
  expected: number | null
  actual: number | null
  ok: boolean | null
  checkedAt: string
  coverage: {
    sourceTotalBefore: number | null
    sourceTotalAfter: number | null
    sourceTotalCapped: boolean | null
    fullView: boolean | null
    verifiedComplete: boolean | null
    successfulGroupCount: number | null
    failedGroupCount: number | null
  }
}

export type ChangeTrackingCoverageGap = {
  runId: string | null
  source: string
  severity: string | null
  reason: string | null
  startedAt: string
  endedAt: string | null
  resolvedAt: string | null
}

export type ChangeTrackingRun = {
  runId: string
  startedAt: string
  finishedAt: string | null
  status: string
  // Sanitized reasons a failed run recorded; empty for any other run.
  failureReasons: { section: string; message: string }[]
  coverageValid: boolean
  groupInventory: ChangeTrackingInventoryStatus
  trackingStarted: boolean | null
  checks: ChangeTrackingCheck[]
  gaps: Omit<ChangeTrackingCoverageGap, 'runId'>[]
}

export type ChangeTrackingRunsResponse = {
  organization: { id: string; name: string }
  period: { from: string; to: string; timezone: string }
  runs: ChangeTrackingRun[]
  nearestBefore: ChangeTrackingRun | null
  nearestAfter: ChangeTrackingRun | null
  coverageGaps: ChangeTrackingCoverageGap[]
}

export type OrgSummary = {
  organization: {
    org_id: string
    name: string
    url: string
    region: string | null
    culture: string | null
    portal_version: string | null
    is_enterprise: boolean | null
    last_fetched_at: string | null
  } | null
  lastRun?: {
    status: 'running' | 'succeeded' | 'failed'
    started_at: string
    finished_at: string | null
    signed_in_username: string | null
    signed_in_role: string | null
    summary: {
      full_view?: boolean
      changes?: number
      gaps?: number
      tracking_started?: boolean
      inventory_completeness?: { groups?: 'verified' | 'incomplete' | 'unknown'; items?: 'verified' | 'incomplete' | 'unknown' }
    } | null
    error_details: { section: string; error: string }[] | null
  } | null
  members?: number | null
  subscription?: { type: string | null; state: string | null; expires_at: string | null; max_members: number | null } | null
  credits?: number | null
  storage?: { used_bytes: number | null; quota_bytes: number | null } | null
  totals?: { groups: number; items: number; views: number; hosted_services: number; invitations: number }
  userTypes?: { id: string; name: string; assigned_count: number | null; purchased_seats: number | null }[]
  roles?: { id: string; name: string; member_count: number | null }[]
  licenses?: { license_name: string; license_kind: string; assigned_count: number | null }[]
  changes?: ChangeRow[]
  health?: {
    users: number
    inactive: number
    never_logged_in: number
    disabled: number
    inactive_days: number | null
    empty_groups: number
    single_member_groups: number
    stale_groups: number
    stale_days: number
  }
  itemHealth?: {
    items: number
    deprecated: number
    never_modified: number
    owner_disabled: number
    empty: number
    depends_on_empty: number
    no_usage: number
    dependencies_read: number
    empty_read: number
    empty_checkable: number
    usage_read: number
  }
}

export type UserRow = {
  id: string
  org_id: string
  username: string
  full_name: string
  user_type: string | null
  role_name: string | null
  disabled: boolean
  last_login_at: string | null
  activity_status: 'active' | 'inactive' | 'never_logged_in' | 'unknown'
  items_owned: number
  owned_groups: { group_id: string; title: string }[]
  portal_url: string
}

export type GroupRow = {
  id: string
  org_id: string
  group_id: string
  title: string
  access: string | null
  owner_username: string | null
  member_count: number
  item_count: number
  modified_at: string | null
  days_since_modified: number | null
  portal_url: string
}

export type ReportSheet = {
  name: string
  columns: string[]
  rows: unknown[][]
  total: number
}

export type ContentRow = {
  id: string
  org_id: string
  item_id: string
  title: string
  type: string
  description: string | null
  snippet: string | null
  tags: string[] | null
  owner_username: string | null
  access: string | null
  modified_at: string | null
  views: number | null
  size_bytes: number | null
  completeness_score: number | null
  usage_30d: number | null
  share_count: number
  dependency_count: number | null
  referenced_count: number
  is_empty: boolean | null
  deprecated: boolean
  owner_disabled: boolean
  portal_url: string
  arcgis_username: string | null
  arcgis_is_admin: boolean | null
}

export type DependencyItem = {
  id: string
  title: string | null
  type: string | null
  owner_username: string | null
  is_empty: boolean | null
  in_org: boolean
}

export type ItemDependencies = {
  item: { item_id: string; title: string; type: string; owner_username: string | null; is_empty: boolean | null }
  check: { ok: boolean; error: string | null; checked_at: string } | null
  uses: DependencyItem[]
  usedBy: DependencyItem[]
}

export type GroupDetails = {
  group: {
    group_id: string
    title: string
    owner: string | null
    access: string | null
    created_at: string | null
    modified_at: string | null
    member_count: number
    item_count: number
    days_since_modified: number | null
    fetched_at: string | null
    details: Record<string, unknown> | null
    portal_url: string
  }
  members: {
    username: string
    full_name: string | null
    member_role: string | null
    joined_at: string | null
    in_org: boolean
    disabled: boolean
  }[]
  statistics: {
    total_members: number
    total_admins: number
    additional_admins: number
    regular_members: number
    admin_usernames: string[]
  }
  items: {
    item_id: string
    title: string
    type: string | null
    owner: string | null
    access: string | null
    views: number | null
    modified_at: string | null
    snippet: string | null
    in_org: boolean
    item: Record<string, unknown> | null
  }[]
  lastError: { reason: string; gap_start: string } | null
}

export type ConnectionRow = {
  id: string
  name: string
  kind: string
  portal_url: string
  username: string
  status: string
  created_at: string
}

export type JobRow = {
  id: string
  name: string
  status: string
  created_at: string
}

export type ListResponse<T> = {
  items: T[]
}
