import cors from 'cors'
import express, { type NextFunction, type Request, type Response } from 'express'
import {
  canAdminDelete,
  deleteLiveItem,
  ExpiredTokenError,
  getItemEditPermissions,
  getLiveItem,
  getPortalUser,
  permissionReason,
  previewDependencies,
  runDeletion,
  updateLiveItem,
  type EditItemChanges,
} from './agol.js'
import { requireAuth } from './auth.js'
import { recoverRuns, runReport, runUserOperation, startCollection, UserOperationError } from './collector.js'
import { databaseStatus, ensureOrganization, pool, prepareDatabase } from './db.js'
import { env } from './env.js'
import { identityStatus, prepareKeycloak } from './keycloak.js'
import { prepareDeletionNotifications, sendDeletionNotifications } from './notifications.js'

const app = express()
app.use(cors({ origin: env.webOrigin }))
app.use(express.json())

const deleteTokens = new Map<string, { token: string; expiresAt: number }>()

app.get('/api/health', asyncRoute(async (_req, res) => {
  const [database, identity] = await Promise.all([
    Promise.resolve(databaseStatus()),
    identityStatus(),
  ])
  res.json({
    api: 'ok',
    database,
    identity,
    identityUrl: `${env.keycloakUrl}/realms/${env.keycloakRealm}`,
  })
}))

app.get('/api/overview', requireAuth, asyncRoute(async (_req, res) => {
  const [users, groups, content, connections, jobs, activity, identity] = await Promise.all([
    count('users'),
    count('groups'),
    count('items'),
    count('connections'),
    count('migration_jobs'),
    pool.query<{ id: string; actor: string; action: string; target: string | null; occurred_at: Date }>(
      `select id, actor, action, target, occurred_at
       from activity_events
       order by occurred_at desc
       limit 8`,
    ),
    identityStatus(),
  ])

  res.json({
    counts: {
      users,
      groups,
      content,
      connections,
      jobs,
    },
    services: {
      database: 'ok',
      identity,
    },
    activity: activity.rows,
  })
}))

const staleGroupDays = 365
const emptyCheckTypes = ['Web Map', 'Feature Service', 'Feature Collection', 'CSV', 'Map Service']

const itemFilters: Record<string, string> = {
  deprecated: `i.deprecated`,
  never_modified: `i.never_modified`,
  owner_disabled: `i.owner_disabled`,
  empty: `i.is_empty`,
  depends_on_empty: `i.depends_on_empty`,
  no_usage: `i.usage_30d = 0`,
}

const itemSorts: Record<string, string> = {
  title: `i.title asc`,
  views: `i.views desc nulls last, i.title`,
  oldest: `i.modified_at asc nulls last, i.title`,
  largest: `i.size_bytes desc nulls last, i.title`,
  most_used: `i.usage_30d desc nulls last, i.title`,
  least_used: `(i.usage_30d = 0), i.usage_30d asc nulls last, i.title`,
  dependencies: `i.dependency_count desc nulls last, i.title`,
  referenced: `i.referenced_count desc, i.title`,
  shares: `i.share_count desc, i.title`,
  score_high: `i.completeness_score desc nulls last, i.title`,
  score_low: `i.completeness_score asc nulls last, i.title`,
}

app.get('/api/organizations/summary', requireAuth, asyncRoute(async (req, res) => {
  const portalUrl = readPortalUrl(req.query.portal)
  if (!portalUrl) {
    res.status(400).json({ error: 'A portal URL is required.' })
    return
  }
  const found = await pool.query<{
    org_id: string
    name: string
    url: string
    region: string | null
    culture: string | null
    portal_version: string | null
    is_enterprise: boolean | null
    last_fetched_at: Date | null
  }>(
    `select org_id, name, url, region, culture, portal_version, is_enterprise, last_fetched_at
     from organizations where url = $1`,
    [portalUrl],
  )
  const org = found.rows[0]
  if (!org) {
    res.json({ organization: null })
    return
  }
  const id = org.org_id

  const [
    lastRun, lastSuccess, subscription, credits, storage, totals, userTypes, roles, licenses, changes, health,
    itemHealth,
  ] =
    await Promise.all([
      pool.query(
        `select status, started_at, finished_at, signed_in_username, signed_in_role, summary, error_details
         from report_runs where org_id = $1 order by started_at desc limit 1`,
        [id],
      ),
      pool.query(
        `select summary from report_runs
         where org_id = $1 and status = 'succeeded' order by started_at desc limit 1`,
        [id],
      ),
      pool.query(
        `select type, state, expires_at, max_members from subscriptions where org_id = $1`,
        [id],
      ),
      pool.query(
        `select balance::float as balance from credit_snapshots
         where org_id = $1 and balance is not null order by collected_at desc limit 1`,
        [id],
      ),
      pool.query(
        `select used_bytes::float as used_bytes, quota_bytes::float as quota_bytes
         from storage_snapshots where org_id = $1 order by collected_at desc limit 1`,
        [id],
      ),
      pool.query(
        `select
           (select count(*)::int from groups where org_id = $1) as groups,
           (select count(*)::int from items where org_id = $1) as items,
           (select coalesce(sum(views), 0)::float from items where org_id = $1) as views,
           (select count(*)::int from item_services where org_id = $1 and hosted) as hosted_services,
           (select count(*)::int from invitations where org_id = $1) as invitations`,
        [id],
      ),
      pool.query(
        `select user_type_id as id, name, assigned_count, purchased_seats from user_types
         where org_id = $1 order by assigned_count desc nulls last, name`,
        [id],
      ),
      pool.query(
        `select role_id as id, name, member_count from roles
         where org_id = $1 order by member_count desc nulls last, name`,
        [id],
      ),
      pool.query(
        `select license_name, license_kind, assigned_count from licenses
         where org_id = $1 order by license_kind, license_name`,
        [id],
      ),
      pool.query(
        `select history_id as id, entity_type, entity_id, action, field_name,
                old_value, new_value, details_json->>'label' as label, detected_at
         from change_history where org_id = $1
          and not (entity_type = 'item' and action = 'updated')
         order by detected_at desc limit 8`,
        [id],
      ),
      pool.query(
        `select
           (select count(*)::int from v_users where org_id = $1) as users,
           (select count(*)::int from v_users where org_id = $1 and activity_status = 'inactive') as inactive,
           (select count(*)::int from v_users where org_id = $1 and activity_status = 'never_logged_in') as never_logged_in,
           (select count(*)::int from v_users where org_id = $1 and disabled) as disabled,
           (select max(inactive_days) from v_users where org_id = $1) as inactive_days,
           (select count(*)::int from v_groups where org_id = $1 and item_count = 0) as empty_groups,
           (select count(*)::int from v_groups where org_id = $1 and member_count = 1) as single_member_groups,
           (select count(*)::int from v_groups where org_id = $1 and days_since_modified > $2) as stale_groups`,
        [id, staleGroupDays],
      ),
      pool.query(
        `select
           count(*)::int as items,
           count(*) filter (where ${itemFilters.deprecated})::int as deprecated,
           count(*) filter (where ${itemFilters.never_modified})::int as never_modified,
           count(*) filter (where ${itemFilters.owner_disabled})::int as owner_disabled,
           count(*) filter (where ${itemFilters.empty})::int as empty,
           count(*) filter (where ${itemFilters.depends_on_empty})::int as depends_on_empty,
           count(*) filter (where ${itemFilters.no_usage})::int as no_usage,
           count(i.dependency_count)::int as dependencies_read,
           count(i.is_empty)::int as empty_read,
           count(*) filter (where i.type = any($2))::int as empty_checkable,
           count(i.usage_30d)::int as usage_read
         from v_items i where i.org_id = $1`,
        [id, emptyCheckTypes],
      ),
    ])

  const summary = (lastSuccess.rows[0]?.summary ?? null) as { members?: number } | null
  res.json({
    organization: org,
    lastRun: lastRun.rows[0] ?? null,
    members: typeof summary?.members === 'number' ? summary.members : null,
    subscription: subscription.rows[0] ?? null,
    credits: credits.rows[0]?.balance ?? null,
    storage: storage.rows[0] ?? null,
    totals: totals.rows[0],
    userTypes: userTypes.rows,
    roles: roles.rows,
    licenses: licenses.rows,
    changes: changes.rows,
    health: { ...health.rows[0], stale_days: staleGroupDays },
    itemHealth: itemHealth.rows[0],
  })
}))

const detailQueries: Record<string, string> = {
  settings: `select section, setting_name, setting_value, fetched_at
             from organization_settings where org_id = $1 order by section, setting_name`,
  subscription: `select * from subscriptions where org_id = $1`,
  roles: `select * from roles where org_id = $1 order by member_count desc nulls last, name`,
  userTypes: `select * from user_types where org_id = $1 order by assigned_count desc nulls last, name`,
  licenses: `select * from licenses where org_id = $1 order by license_kind, license_name`,
  invitations: `select invitation_id, invited_email, invited_at, status, role, user_type, expires_at, fetched_at
                from invitations where org_id = $1 order by invited_at desc nulls last`,
  services: `select s.item_id, i.title, s.service_type, s.hosted, s.referenced, s.tiled, s.service_url, s.detected_at
             from item_services s left join items i on i.org_id = s.org_id and i.item_id = s.item_id
             where s.org_id = $1 order by i.title`,
  credits: `select collected_at, balance, budgeting_enabled, default_limit, member_count, sum_of_default_caps
            from credit_snapshots where org_id = $1 order by collected_at desc limit 20`,
  creditUsage: `select period_start, period_end, category, credits_used
                from credit_usage where org_id = $1
                  and run_id = (select run_id from credit_usage where org_id = $1 and run_id is not null
                                order by fetched_at desc limit 1)
                order by credits_used desc nulls last`,
  storage: `select collected_at, used_bytes, quota_bytes, feature_store_percent, feature_store_at
            from storage_snapshots where org_id = $1 order by collected_at desc limit 20`,
  runs: `select started_at, finished_at, status, signed_in_username, signed_in_role, items_processed, errors, summary
         from report_runs where org_id = $1 order by started_at desc limit 20`,
  checks: `select check_name, expected, actual, ok, details, checked_at
           from collection_checks where org_id = $1
             and run_id = (select run_id from collection_checks where org_id = $1
                           order by checked_at desc limit 1)
           order by checked_at, check_name`,
  gaps: `select source_name, severity, reason, gap_start
         from audit_coverage_gaps where org_id = $1
           and run_id = (select run_id from report_runs where org_id = $1 order by started_at desc limit 1)
         order by source_name`,
  changes: `select detected_at, entity_type, entity_id, details_json->>'label' as label, action, field_name,
                   old_value, new_value
            from change_history where org_id = $1
              and not (entity_type = 'item' and action = 'updated')
            order by detected_at desc limit 500`,
}

app.get('/api/organizations/details', requireAuth, asyncRoute(async (req, res) => {
  const portalUrl = readPortalUrl(req.query.portal)
  if (!portalUrl) {
    res.status(400).json({ error: 'A portal URL is required.' })
    return
  }
  const found = await pool.query(`select * from organizations where url = $1`, [portalUrl])
  const organization = found.rows[0]
  if (!organization) {
    res.json({ organization: null, sections: {} })
    return
  }
  const names = Object.keys(detailQueries)
  const results = await Promise.all(names.map((name) => pool.query(detailQueries[name], [organization.org_id])))
  const sections: Record<string, Record<string, unknown>[]> = {}
  names.forEach((name, index) => {
    sections[name] = results[index].rows.map(({ org_id: _org, ...row }) => row)
  })
  res.json({ organization, sections })
}))

async function findOrg(portal: unknown) {
  const portalUrl = readPortalUrl(portal)
  if (!portalUrl) return null
  const found = await pool.query<{ org_id: string; name: string }>(
    `select org_id, name from organizations where url = $1`,
    [portalUrl],
  )
  return found.rows[0] ?? null
}

// Change Tracking covers groups only: the group itself, the members added to or
// removed from it, and the items shared with or removed from it.
const groupEventTypes = ['group', 'group_member', 'group_share']
const eventSortColumns: Record<string, string> = {
  detectedAt: 'detected_at',
  occurredAt: 'occurred_at',
  entityType: 'entity_type',
  entityId: 'entity_id',
  changeType: 'change_kind',
  changedField: 'changed_field',
  name: 'entity_name',
  groupName: 'group_name',
}
// The kinds of group change the page shows and filters by (the change_kind column).
const groupChangeKinds = [
  'groupCreated', 'groupDeleted', 'detailsChanged', 'ownerChanged',
  'memberAdded', 'memberRemoved', 'itemAdded', 'itemRemoved',
]
const groupInventoryCheck = 'Groups listed vs ArcGIS group total'
const groupDetailsCheck = 'Groups whose members and items were read'

// The per-group read evidence a member or item event needs: the list of groups whose
// member list (or content) the account could read in full.
const completeGroupReadKey = `case c.entity_type
                 when 'group_member' then 'member_complete_group_ids'
                 else 'content_complete_group_ids' end`

// A group inventory check that proves its run listed every group: ArcGIS totals,
// counted per creation-time partition before and after the listing, matched the
// listing partition by partition, and the account held the view-all-groups
// privilege. Checks written before partitioning have no view_basis and never qualify.
function verifiedInventory(alias: string): string {
  return `${alias}.ok is true
           and ${alias}.details->>'verified_complete' = 'true'
           and ${alias}.details->>'full_view' = 'true'
           and ${alias}.details->>'view_basis' is not null
           and ${alias}.expected = ${alias}.actual
           and ${alias}.expected >= 0`
}

app.get('/api/organizations/change-tracking/events', requireAuth, asyncRoute(async (req, res) => {
  const portal = readSingleQueryString(req.query.portal)
  const from = readSingleQueryString(req.query.from)
  const to = readSingleQueryString(req.query.to)
  const timezone = readSingleQueryString(req.query.timezone)
  if (!portal || !readPortalUrl(portal) || !from || !to || !timezone ||
      !isValidDate(from) || !isValidDate(to) ||
      from > to || !(await isValidTimezone(timezone))) {
    res.status(400).json({ error: 'Valid portal, from/to dates, and timezone are required.' })
    return
  }

  const searchValue = req.query.search === undefined ? '' : readSingleQueryString(req.query.search)
  if (searchValue === null || searchValue.length > 200) {
    res.status(400).json({ error: 'search must be a string of at most 200 characters.' })
    return
  }
  const runIds = req.query.runs === undefined ? null : readRunIds(req.query.runs)
  if (runIds === undefined) {
    res.status(400).json({ error: 'runs must be a comma-separated list of up to 200 run IDs.' })
    return
  }
  const change = req.query.change === undefined ? null : readSingleQueryString(req.query.change)
  if (change !== null && !groupChangeKinds.includes(change)) {
    res.status(400).json({ error: `change must be one of ${groupChangeKinds.join(', ')}.` })
    return
  }
  const sort = req.query.sort === undefined ? 'detectedAt' : readSingleQueryString(req.query.sort)
  const direction = req.query.direction === undefined ? 'desc' : readSingleQueryString(req.query.direction)
  if (!sort || !Object.hasOwn(eventSortColumns, sort) ||
      (direction !== 'asc' && direction !== 'desc')) {
    res.status(400).json({ error: 'Invalid sort or direction.' })
    return
  }
  const page = readPositiveInteger(req.query.page, 1, 1_000_000)
  const pageSize = readPositiveInteger(req.query.pageSize, 50, 100)
  if (page === null || pageSize === null || !Number.isSafeInteger((page - 1) * pageSize)) {
    res.status(400).json({ error: 'page and pageSize must be valid positive integers (pageSize max 100).' })
    return
  }

  const org = await findOrg(portal)
  if (!org) {
    res.status(404).json({ error: 'Nothing collected for this portal yet.' })
    return
  }

  const sortColumn = eventSortColumns[sort]
  const result = await pool.query<{
    total_count: string
    history_id: string | null
    entity_type: string | null
    entity_id: string | null
    entity_name: string | null
    group_id: string | null
    group_name: string | null
    subject_id: string | null
    subject_name: string | null
    change_type: string | null
    change_kind: string | null
    changed_field: string | null
    old_value: unknown
    new_value: unknown
    detected_at: Date | null
    occurred_at: Date | null
    run_id: string | null
  }>(
    `with bounds as (
       select $2::date::timestamp at time zone $4 as start_at,
              ($3::date + 1)::timestamp at time zone $4 as end_at
     ),
     candidates as (
       select h.history_id, h.entity_type, h.entity_id,
              coalesce(
                h.details_json->>'label',
                case
                  when h.entity_type = 'group' then g.title
                  when h.entity_type = 'group_member'
                    then nullif(concat_ws(' / ', scoped_group.title, split_part(h.entity_id, ':', 2)), '')
                  when h.entity_type = 'group_share'
                    then nullif(concat_ws(' / ', scoped_group.title,
                         coalesce(shared_item.title, split_part(h.entity_id, ':', 2))), '')
                end,
                h.entity_id
              ) as entity_name,
              case
                when h.entity_type = 'group' then h.entity_id
                when h.entity_type in ('group_member', 'group_share') then split_part(h.entity_id, ':', 1)
              end as group_id,
              case
                when h.entity_type = 'group'
                  then coalesce(h.details_json->>'group_title', h.details_json->>'label', g.title, h.entity_id)
                when h.entity_type in ('group_member', 'group_share')
                  then coalesce(h.details_json->>'group_title', scoped_group.title,
                                split_part(h.entity_id, ':', 1))
              end as group_name,
              case
                when h.entity_type in ('group_member', 'group_share') then split_part(h.entity_id, ':', 2)
              end as subject_id,
              case
                when h.entity_type = 'group_member'
                  then coalesce(h.details_json->>'subject', split_part(h.entity_id, ':', 2))
                when h.entity_type = 'group_share'
                  then coalesce(h.details_json->>'subject', shared_item.title, split_part(h.entity_id, ':', 2))
              end as subject_name,
              h.action as change_type, h.field_name as changed_field,
              case
                when h.entity_type = 'group' and h.action = 'created' then 'groupCreated'
                when h.entity_type = 'group' and h.action = 'deleted' then 'groupDeleted'
                when h.entity_type = 'group' and h.field_name = 'owner' then 'ownerChanged'
                when h.entity_type = 'group' then 'detailsChanged'
                when h.entity_type = 'group_member' and h.action = 'created' then 'memberAdded'
                when h.entity_type = 'group_member' then 'memberRemoved'
                when h.action = 'created' then 'itemAdded'
                else 'itemRemoved'
              end as change_kind,
              h.old_value, h.new_value, h.detected_at, h.occurred_at,
              h.run_id, r.started_at as run_started_at, r.finished_at as run_finished_at,
              r.signed_in_username as run_username, r.signed_in_role as run_role,
              previous_run.started_at as previous_run_started_at,
              -- A member or item seen in a group that this run reported as newly
              -- created was added since the previous run; no earlier read is needed.
              (h.entity_type in ('group_member', 'group_share') and h.action = 'created' and exists (
                select 1 from change_history new_group
                where new_group.org_id = h.org_id and new_group.run_id = h.run_id
                  and new_group.entity_type = 'group' and new_group.action = 'created'
                  and new_group.entity_id = split_part(h.entity_id, ':', 1)
                  and jsonb_typeof(new_group.new_value->'created') = 'number'
                  and (new_group.new_value->>'created')::numeric between 1 and 253402300799999
                  and to_timestamp((new_group.new_value->>'created')::double precision / 1000.0)
                      > previous_run.started_at
              )) as in_new_group,
              case
                when jsonb_typeof(h.new_value->'created') = 'number' then
                  case
                    when (h.new_value->>'created')::numeric between 1 and 253402300799999
                    then to_timestamp((h.new_value->>'created')::double precision / 1000.0)
                  end
              end as source_created_at
       from change_history h
       join report_runs r on r.run_id = h.run_id and r.org_id = h.org_id
       cross join bounds b
       -- The latest successful run before this event's run. A group whose ArcGIS
       -- creation time is after that run began did not exist then.
       left join lateral (
         select pr.started_at
         from report_runs pr
         where pr.org_id = h.org_id
           and pr.status = 'succeeded'
           and pr.finished_at is not null
           and pr.finished_at >= pr.started_at
           and pr.finished_at < r.started_at
         order by pr.finished_at desc, pr.started_at desc, pr.run_id desc
         limit 1
       ) previous_run on true
       left join groups g
         on h.entity_type = 'group' and g.org_id = h.org_id and g.group_id = h.entity_id
       left join groups scoped_group
         on h.entity_type in ('group_member', 'group_share')
        and scoped_group.org_id = h.org_id
        and scoped_group.group_id = split_part(h.entity_id, ':', 1)
       left join items shared_item
         on h.entity_type = 'group_share'
        and shared_item.org_id = h.org_id
        and shared_item.item_id = split_part(h.entity_id, ':', 2)
       where h.org_id = $1
         and h.detected_at >= b.start_at and h.detected_at < b.end_at
         and h.entity_type = any($5::text[])
         -- Only the events these runs detected, when specific runs are chosen. The
         -- evidence rules below still look at every earlier run.
         and ($10::uuid[] is null or h.run_id = any($10::uuid[]))
         -- modified changes with every edit; created never changes (ArcGIS only
         -- returns it at different precisions). Neither is a details change.
         and not (h.entity_type = 'group' and h.action = 'updated' and h.field_name in ('modified', 'created'))
         -- A member's role inside a group is not tracked; ownership is a group field.
         and not (h.entity_type = 'group_member' and h.action = 'updated')
         and r.status = 'succeeded'
         and r.finished_at is not null
         and r.finished_at >= r.started_at
     ),
     searched_candidates as (
       select * from candidates
       where ($6::text is null or
         position(lower($6) in lower(concat_ws(
           ' ', entity_name, group_name, subject_name, entity_id, entity_type, change_type, changed_field
         ))) > 0)
         and ($9::text is null or change_kind = $9)
     ),
     creation_evidence as (
       select c.*,
              baseline.finished_at as baseline_finished_at,
              prior_transition.action as prior_action,
              prior_transition.run_id as prior_run_id
       from searched_candidates c
       left join lateral (
         select br.finished_at
         from report_runs br
         join collection_checks bc on bc.run_id = br.run_id and bc.org_id = br.org_id
         where c.change_type = 'created'
           and c.entity_type = 'group'
           and br.org_id = $1
           and br.status = 'succeeded'
           and br.finished_at is not null
           and br.finished_at >= br.started_at
           and br.finished_at < c.run_started_at
           and bc.check_name = '${groupInventoryCheck}'
           and ${verifiedInventory('bc')}
         order by br.finished_at desc, br.started_at desc, br.run_id desc
         limit 1
       ) baseline on c.change_type = 'created' and c.entity_type = 'group'
       left join lateral (
         select ph.action, ph.run_id
         from change_history ph
         join report_runs pr on pr.run_id = ph.run_id and pr.org_id = ph.org_id
         where c.change_type = 'created'
           and c.entity_type = 'group'
           and ph.org_id = $1
           and ph.entity_type = c.entity_type
           and ph.entity_id = c.entity_id
           and ph.action in ('created', 'deleted')
           and pr.status = 'succeeded'
           and pr.finished_at is not null
           and pr.finished_at >= pr.started_at
           and pr.finished_at < c.run_started_at
         order by pr.finished_at desc, pr.started_at desc, pr.run_id desc, ph.history_id desc
         limit 1
       ) prior_transition on c.change_type = 'created' and c.entity_type = 'group'
     ),
     eligible_events as (
       select c.*
       from creation_evidence c
       where (
         c.entity_type <> 'group'
         or c.change_type <> 'deleted'
         or exists (
           select 1 from collection_checks current_check
           where current_check.org_id = $1 and current_check.run_id = c.run_id
             and current_check.check_name = '${groupInventoryCheck}'
             and ${verifiedInventory('current_check')}
         )
         -- A group the run's own account owned, missing from a listing that held
         -- everything that account can see: its owner always sees it, so it was deleted.
         or (
           c.old_value->>'owner' = c.run_username
           and exists (
             select 1 from collection_checks owner_check
             where owner_check.org_id = $1 and owner_check.run_id = c.run_id
               and owner_check.check_name = '${groupInventoryCheck}'
               and owner_check.details->>'listing_complete' = 'true'
           )
         )
       )
       and (
         c.entity_type <> 'group'
         or c.change_type <> 'created'
         or c.source_created_at > c.baseline_finished_at
         or c.source_created_at > c.previous_run_started_at
         or (
           c.prior_action = 'deleted'
           and exists (
             select 1 from collection_checks tombstone_check
             where tombstone_check.org_id = $1 and tombstone_check.run_id = c.prior_run_id
               and tombstone_check.check_name = '${groupInventoryCheck}'
               and ${verifiedInventory('tombstone_check')}
           )
         )
       )
       and (
         c.entity_type not in ('group_member', 'group_share')
         or exists (
           select 1 from collection_checks group_read
           where group_read.org_id = $1 and group_read.run_id = c.run_id
             and group_read.check_name = '${groupDetailsCheck}'
             -- The group was read now; a removal also needs the whole member
             -- list or content, since a partial read cannot show an absence.
             and coalesce(
                   group_read.details->(case when c.change_type = 'deleted'
                     then ${completeGroupReadKey} else 'successful_group_ids' end),
                   '[]'::jsonb
                 ) ? split_part(c.entity_id, ':', 1)
             -- Member lists and group content depend on who reads them: the
             -- earlier complete read must be by the same account, role, and group
             -- view. A member or item of a newly created group needs no earlier read.
             and (c.in_new_group or exists (
               select 1 from collection_checks previous_group_read
               join report_runs previous_group_run
                 on previous_group_run.run_id = previous_group_read.run_id
                and previous_group_run.org_id = previous_group_read.org_id
               where previous_group_read.org_id = $1
                 and previous_group_read.check_name = '${groupDetailsCheck}'
                 and coalesce(previous_group_read.details->(${completeGroupReadKey}), '[]'::jsonb)
                     ? split_part(c.entity_id, ':', 1)
                 and previous_group_run.status = 'succeeded'
                 and previous_group_run.finished_at is not null
                 and previous_group_run.finished_at >= previous_group_run.started_at
                 and previous_group_run.finished_at < c.run_started_at
                 and previous_group_run.signed_in_username = c.run_username
                 and previous_group_run.signed_in_role is not distinct from c.run_role
                 and (
                   previous_group_read.details->>'groups_view_all' is null
                   or group_read.details->>'groups_view_all' is null
                   or (previous_group_read.details->>'groups_view_all')::boolean
                      = (group_read.details->>'groups_view_all')::boolean
                 )
             ))
         )
       )
     ),
     total_count as (
       select count(*)::text as total_count from eligible_events
     ),
     page_rows as (
       select * from eligible_events
       order by ${sortColumn} ${direction} nulls last, detected_at desc, history_id desc
       limit $7 offset $8
     )
     select total_count.total_count, page_rows.history_id, page_rows.entity_type,
            page_rows.entity_id, page_rows.entity_name, page_rows.group_id, page_rows.group_name,
            page_rows.subject_id, page_rows.subject_name, page_rows.change_type, page_rows.change_kind, page_rows.changed_field,
            page_rows.old_value, page_rows.new_value, page_rows.detected_at, page_rows.occurred_at,
            page_rows.run_id
     from total_count left join page_rows on true
     order by page_rows.${sortColumn} ${direction} nulls last,
              page_rows.detected_at desc nulls last, page_rows.history_id desc nulls last`,
    [
      org.org_id,
      from,
      to,
      timezone,
      groupEventTypes,
      searchValue.trim() || null,
      pageSize,
      (page - 1) * pageSize,
      change,
      runIds,
    ],
  )

  const total = Number(result.rows[0]?.total_count ?? 0)
  if (!Number.isSafeInteger(total)) {
    throw new Error('Change-tracking event count exceeds the supported integer range.')
  }
  const events = result.rows
    .filter((row) => row.history_id !== null)
    .map((row) => ({
      eventId: row.history_id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      name: row.entity_name,
      groupId: row.group_id,
      groupName: row.group_name,
      subjectId: row.subject_id,
      subjectName: row.subject_name,
      changeType: row.change_type,
      changeKind: row.change_kind,
      changedField: row.changed_field,
      oldValue: row.old_value,
      newValue: row.new_value,
      detectedAt: row.detected_at,
      occurredAt: row.occurred_at,
      runId: row.run_id,
    }))
  res.json({
    organization: { id: org.org_id, name: org.name },
    period: { from, to, timezone },
    events,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  })
}))

app.get('/api/organizations/change-tracking/runs', requireAuth, asyncRoute(async (req, res) => {
  const portal = readSingleQueryString(req.query.portal)
  const from = readSingleQueryString(req.query.from)
  const to = readSingleQueryString(req.query.to)
  const timezone = readSingleQueryString(req.query.timezone)
  if (!portal || !readPortalUrl(portal) || !from || !to || !timezone ||
      !isValidDate(from) || !isValidDate(to) ||
      from > to || !(await isValidTimezone(timezone))) {
    res.status(400).json({ error: 'Valid portal, from/to dates, and timezone are required.' })
    return
  }

  const org = await findOrg(portal)
  if (!org) {
    res.status(404).json({ error: 'Nothing collected for this portal yet.' })
    return
  }

  const runsResult = await pool.query<{
    run_id: string
    started_at: Date
    finished_at: Date | null
    status: string
    summary: unknown
    error_details: unknown
    relation: 'within' | 'before' | 'after'
    relation_order: number
  }>(
    `with bounds as (
       select $2::date::timestamp at time zone $4 as start_at,
              ($3::date + 1)::timestamp at time zone $4 as end_at
     ),
     in_period as (
       select r.run_id, r.started_at, r.finished_at, r.status, r.summary, r.error_details,
              'within'::text as relation, 1 as relation_order
       from report_runs r cross join bounds b
       where r.org_id = $1 and r.started_at < b.end_at
         and (r.finished_at is null or r.finished_at >= b.start_at)
     ),
     before_period as (
       select r.run_id, r.started_at, r.finished_at, r.status, r.summary, r.error_details,
              'before'::text as relation, 0 as relation_order
       from report_runs r cross join bounds b
       where r.org_id = $1 and r.finished_at < b.start_at
       order by r.finished_at desc, r.started_at desc, r.run_id desc
       limit 1
     ),
     after_period as (
       select r.run_id, r.started_at, r.finished_at, r.status, r.summary, r.error_details,
              'after'::text as relation, 2 as relation_order
       from report_runs r cross join bounds b
       where r.org_id = $1 and r.started_at >= b.end_at
       order by r.started_at, r.finished_at nulls last, r.run_id
       limit 1
     ),
     selected_runs as (
       select * from in_period
       union all select * from before_period
       union all select * from after_period
     )
     select run_id::text, started_at, finished_at, status, summary, error_details, relation, relation_order
     from selected_runs
     order by relation_order, started_at, run_id`,
    [org.org_id, from, to, timezone],
  )

  const runIds = runsResult.rows.map((run) => run.run_id)
  const [checksResult, gapsResult] = await Promise.all([
    runIds.length
      ? pool.query<{
          run_id: string
          check_name: string
          expected: number | null
          actual: number | null
          ok: boolean | null
          checked_at: Date
          source_total_before: string | null
          source_total_after: string | null
          source_total_capped: string | null
          full_view: string | null
          view_basis: string | null
          verified_complete: string | null
          evidence_status: string | null
          successful_group_count: number | null
          failed_group_count: number | null
        }>(
          `select run_id::text, check_name, expected, actual, ok, checked_at,
                  details->>'source_total_before' as source_total_before,
                  details->>'source_total_after' as source_total_after,
                  details->>'source_total_capped' as source_total_capped,
                  details->>'full_view' as full_view,
                  details->>'view_basis' as view_basis,
                  details->>'verified_complete' as verified_complete,
                  details->>'status' as evidence_status,
                  case when jsonb_typeof(details->'successful_group_ids') = 'array'
                    then jsonb_array_length(details->'successful_group_ids') end as successful_group_count,
                  case when jsonb_typeof(details->'failed') = 'array'
                    then jsonb_array_length(details->'failed') end as failed_group_count
           from collection_checks
           where org_id = $1 and run_id = any($2::uuid[])
             and check_name = any($3::text[])
           order by checked_at, check_name`,
          [org.org_id, runIds, [groupInventoryCheck, groupDetailsCheck]],
        )
      : Promise.resolve({ rows: [] }),
    pool.query<{
      run_id: string | null
      source_name: string
      severity: string | null
      reason: string | null
      gap_start: Date
      gap_end: Date | null
      resolved_at: Date | null
    }>(
      `with bounds as (
         select $3::date::timestamp at time zone $5 as start_at,
                ($4::date + 1)::timestamp at time zone $5 as end_at
       )
       select gaps.run_id::text, gaps.source_name, gaps.severity, gaps.reason,
              gaps.gap_start, gaps.gap_end, gaps.resolved_at
       from audit_coverage_gaps gaps cross join bounds b
       where gaps.org_id = $1
         and (
           gaps.run_id = any($2::uuid[])
           or (
             gaps.gap_start < b.end_at
             and coalesce(gaps.gap_end, 'infinity'::timestamptz) >= b.start_at
           )
         )
       order by gaps.gap_start, gaps.source_name`,
      [org.org_id, runIds, from, to, timezone],
    ),
  ])

  const checksByRun = new Map<string, typeof checksResult.rows>()
  for (const check of checksResult.rows) {
    const checks = checksByRun.get(check.run_id) ?? []
    checks.push(check)
    checksByRun.set(check.run_id, checks)
  }
  const gapsByRun = new Map<string, typeof gapsResult.rows>()
  for (const gap of gapsResult.rows) {
    if (!gap.run_id) continue
    const gaps = gapsByRun.get(gap.run_id) ?? []
    gaps.push(gap)
    gapsByRun.set(gap.run_id, gaps)
  }

  const formatRun = (run: typeof runsResult.rows[number]) => {
    const summary = readRecord(run.summary)
    const checks = checksByRun.get(run.run_id) ?? []
    const coverageValid = run.status === 'succeeded' && run.finished_at !== null &&
      run.finished_at.getTime() >= run.started_at.getTime()
    const groupInventoryStatus = () => {
      if (!coverageValid) return 'unknown'
      const summaryValue = readRecord(summary?.inventory_completeness)?.groups
      if (summaryValue === 'verified' || summaryValue === 'incomplete' || summaryValue === 'unknown') {
        return summaryValue
      }
      const check = checks.find((candidate) => candidate.check_name === groupInventoryCheck)
      if (!check) return 'unknown'
      // The same rule the events query uses (verifiedInventory).
      if (
        check.ok === true && check.verified_complete === 'true' && check.full_view === 'true' &&
        check.view_basis !== null && check.expected !== null && check.expected === check.actual &&
        check.expected >= 0
      ) return 'verified'
      if (check.evidence_status === 'incomplete') return 'incomplete'
      return 'unknown'
    }
    return {
      runId: run.run_id,
      startedAt: run.started_at,
      finishedAt: run.finished_at,
      status: run.status,
      // Why a run failed, as the collector recorded it. Succeeded runs report
      // their blocked sections as coverage gaps instead.
      failureReasons: run.status === 'failed' ? readFailureReasons(run.error_details) : [],
      coverageValid,
      groupInventory: groupInventoryStatus(),
      trackingStarted: coverageValid && typeof summary?.tracking_started === 'boolean'
        ? summary.tracking_started
        : null,
      checks: checks.map((check) => ({
        name: check.check_name,
        expected: check.expected,
        actual: check.actual,
        ok: check.ok,
        checkedAt: check.checked_at,
        coverage: {
          sourceTotalBefore: readInteger(check.source_total_before),
          sourceTotalAfter: readInteger(check.source_total_after),
          sourceTotalCapped: readBoolean(check.source_total_capped),
          fullView: readBoolean(check.full_view),
          verifiedComplete: readBoolean(check.verified_complete),
          successfulGroupCount: check.successful_group_count,
          failedGroupCount: check.failed_group_count,
        },
      })),
      gaps: (gapsByRun.get(run.run_id) ?? []).map((gap) => ({
        source: gap.source_name,
        severity: gap.severity,
        reason: gap.reason,
        startedAt: gap.gap_start,
        endedAt: gap.gap_end,
        resolvedAt: gap.resolved_at,
      })),
    }
  }
  const allRuns = runsResult.rows.map(formatRun)
  res.json({
    organization: { id: org.org_id, name: org.name },
    period: { from, to, timezone },
    runs: allRuns.filter((_run, index) => runsResult.rows[index].relation === 'within'),
    nearestBefore: allRuns.find((_run, index) => runsResult.rows[index].relation === 'before') ?? null,
    nearestAfter: allRuns.find((_run, index) => runsResult.rows[index].relation === 'after') ?? null,
    coverageGaps: gapsResult.rows.map((gap) => ({
      runId: gap.run_id,
      source: gap.source_name,
      severity: gap.severity,
      reason: gap.reason,
      startedAt: gap.gap_start,
      endedAt: gap.gap_end,
      resolvedAt: gap.resolved_at,
    })),
  })
}))

app.get('/api/organizations/analysis', requireAuth, asyncRoute(async (req, res) => {
  const org = await findOrg(req.query.portal)
  if (!org) {
    res.status(404).json({ error: 'Nothing collected for this portal yet.' })
    return
  }
  const output = await runReport(org.org_id, 'json', 500)
  res.type('application/json').send(output)
}))

app.get('/api/organizations/report.xlsx', requireAuth, asyncRoute(async (req, res) => {
  const org = await findOrg(req.query.portal)
  if (!org) {
    res.status(404).json({ error: 'Nothing collected for this portal yet.' })
    return
  }
  const output = await runReport(org.org_id, 'xlsx')
  const safeName = org.name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'organization'
  const day = new Date().toISOString().slice(0, 10)
  res
    .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .attachment(`${safeName}_${day}.xlsx`)
    .send(output)
}))

const userFilters: Record<string, string> = {
  attention: `(u.activity_status in ('inactive', 'never_logged_in') or u.disabled)`,
  active: `u.activity_status = 'active'`,
  inactive: `u.activity_status = 'inactive'`,
  never_logged_in: `u.activity_status = 'never_logged_in'`,
  disabled: `u.disabled`,
  enabled: `not u.disabled`,
}

app.get('/api/users', requireAuth, asyncRoute(async (req, res) => {
  const where: string[] = []
  const params: string[] = []
  const filter = userFilters[String(req.query.status ?? '')]
  if (filter) where.push(filter)
  if (req.query.portal) {
    const org = await findOrg(req.query.portal)
    if (!org) {
      res.json({ items: [] })
      return
    }
    params.push(org.org_id)
    where.push(`u.org_id = $${params.length}`)
  }
  const compact = req.query.compact === 'true'
  const ownedGroupsProjection = compact ? '' : `,
       coalesce((
         select json_agg(json_build_object('group_id', g.group_id, 'title', g.title) order by g.title)
         from v_groups g
         where g.org_id = u.org_id and g.owner = u.username
       ), '[]'::json) as owned_groups`
  const whereSql = where.length ? `where ${where.join(' and ')}` : ''
  const result = await pool.query(
    `select
       (u.org_id::text || ':' || u.username) as id,
       u.org_id,
       u.username,
       coalesce(u.full_name, u.username) as full_name,
       ${compact ? '' : `u.user_type,
       u.role_name,
       u.disabled,
       u.last_login_at,
       u.activity_status,
       u.items_owned`}
       ${compact ? '' : `${ownedGroupsProjection},`}
       o.url as portal_url
     from v_users u
     join organizations o on o.org_id = u.org_id
     ${whereSql}
     order by coalesce(u.full_name, u.username) asc, u.username asc, u.org_id asc`,
    params,
  )
  res.json({ items: result.rows })
}))

const userOperations = new Set([
  'get_user_defaults',
  'get_user_deletion_inventory',
  'get_all_users',
  'get_user_inventory',
  'get_disabled_users',
  'get_enabled_users',
  'check_user_exists',
  'get_active_users',
  'get_inactive_users',
  'enable_user',
  'disable_user',
  'create_user',
  'invite_user',
  'get_user_invitations',
  'update_user',
  'get_user_folder',
  'create_user_folder',
  'reassign_user_item',
  'reassign_user_content',
  'delete_user',
  'delete_user_invitation',
])

app.post('/api/users/operation', requireAuth, asyncRoute(async (req, res) => {
  const portalUrl = readPortalUrl(req.body?.portal_url)
  const password = req.body?.password
  const operation = req.body?.operation
  const args = req.body?.args ?? {}
  if (!portalUrl || typeof password !== 'string' || !password) {
    res.status(400).json({ error: 'A valid portal URL and ArcGIS password are required.' })
    return
  }
  if (typeof operation !== 'string' || !userOperations.has(operation)) {
    res.status(400).json({ error: 'Unknown user operation.' })
    return
  }
  if (!isRecord(args)) {
    res.status(400).json({ error: 'Operation arguments must be an object.' })
    return
  }
  if (operation === 'reassign_user_content') {
    const containsDeleteAction = (value: unknown) =>
      isRecord(value) && Object.values(value).some((entry) => isRecord(entry) && entry.action === 'delete')
    if (containsDeleteAction(args.item_actions)) {
      res.status(400).json({ error: 'Delete owned items through the existing dependency-aware item deletion dialog.' })
      return
    }
    if (containsDeleteAction(args.group_actions)) {
      res.status(400).json({ error: 'Group deletion is not implemented; only group reassignment is available.' })
      return
    }
  }

  const found = await pool.query<{ url: string; username: string | null }>(
    `select o.url, coalesce(
       (select signed_in_username from report_runs
        where org_id = o.org_id and status = 'succeeded'
        order by started_at desc limit 1),
       c.username
     ) as username
     from organizations o
     left join connections c on c.id = o.connection_id
     where o.url = $1`,
    [portalUrl],
  )
  const connection = found.rows[0]
  if (!connection?.username) {
    res.status(404).json({ error: 'The ArcGIS account for this portal is unavailable.' })
    return
  }

  try {
    const result = await runUserOperation({
      portalUrl,
      username: connection.username,
      password,
      operation,
      args,
    })
    res.json(result)
  } catch (error) {
    const statusCode = error instanceof UserOperationError ? error.statusCode : 502
    res.status(statusCode).json({
      error: error instanceof Error ? error.message : 'The ArcGIS user operation failed.',
    })
  }
}))

const groupFilters: Record<string, string> = {
  attention: `(g.item_count = 0 or g.member_count = 1 or g.days_since_modified > ${staleGroupDays})`,
  empty: `g.item_count = 0`,
  single_member: `g.member_count = 1`,
  stale: `g.days_since_modified > ${staleGroupDays}`,
}

app.get('/api/groups', requireAuth, asyncRoute(async (req, res) => {
  const where: string[] = []
  const params: string[] = []
  const filter = groupFilters[String(req.query.status ?? '')]
  if (filter) where.push(filter)
  if (req.query.portal) {
    const org = await findOrg(req.query.portal)
    if (!org) {
      res.json({ items: [] })
      return
    }
    params.push(org.org_id)
    where.push(`g.org_id = $${params.length}`)
  }
  const result = await pool.query(
    `select
       (g.org_id::text || ':' || g.group_id) as id,
       g.org_id,
       g.group_id,
       g.title,
       g.access,
       g.owner as owner_username,
       g.member_count,
       g.item_count,
       g.modified_at,
       g.days_since_modified,
       o.url as portal_url
     from v_groups g
     join organizations o on o.org_id = g.org_id
     ${where.length ? `where ${where.join(' and ')}` : ''}
     order by g.title asc`,
    params,
  )
  res.json({ items: result.rows })
}))

app.get('/api/groups/details', requireAuth, asyncRoute(async (req, res) => {
  const orgId = String(req.query.org ?? '')
  const groupId = String(req.query.group ?? '')
  if (!/^[0-9a-f-]{36}$/i.test(orgId) || !groupId) {
    res.status(400).json({ error: 'org and group are required.' })
    return
  }
  const [group, members, items, gap] = await Promise.all([
    pool.query(
      `select g.group_id, g.title, g.owner, g.access, g.created_at, g.modified_at, g.member_count,
              g.item_count, g.days_since_modified, g.fetched_at, gr.details, o.url as portal_url
       from v_groups g
       join groups gr on gr.org_id = g.org_id and gr.group_id = g.group_id
       join organizations o on o.org_id = g.org_id
       where g.org_id = $1 and g.group_id = $2`,
      [orgId, groupId],
    ),
    pool.query(
      `select m.username, coalesce(m.full_name, u.full_name) as full_name, m.member_role, m.joined_at,
              coalesce(u.is_member, false) as in_org, coalesce(u.disabled, false) as disabled
       from group_members m
       left join users u on u.org_id = m.org_id and u.username = m.username
       where m.org_id = $1 and m.group_id = $2
       order by case m.member_role when 'owner' then 0 when 'admin' then 1 else 2 end, m.username`,
      [orgId, groupId],
    ),
    pool.query(
      `select s.item_id,
              coalesce(i.title, s.item->>'title', s.item_id) as title,
              coalesce(i.type, s.item->>'type') as type,
              coalesce(i.owner_username, s.item->>'owner') as owner,
              coalesce(i.access, s.item->>'access') as access,
              coalesce(i.views, (s.item->>'numViews')::int) as views,
              coalesce(i.modified_at, to_timestamp((s.item->>'modified')::bigint / 1000.0)) as modified_at,
              coalesce(i.snippet, s.item->>'snippet') as snippet,
              (i.item_id is not null) as in_org,
              s.item
       from item_group_shares s
       left join items i on i.org_id = s.org_id and i.item_id = s.item_id
       where s.org_id = $1 and s.group_id = $2
       order by coalesce(i.title, s.item->>'title', s.item_id)`,
      [orgId, groupId],
    ),
    pool.query(
      `select reason, gap_start from audit_coverage_gaps
       where org_id = $1 and source_name = $2
         and run_id = (select run_id from report_runs where org_id = $1 and status = 'succeeded'
                       order by started_at desc limit 1)
       limit 1`,
      [orgId, `group_details.${groupId}`],
    ),
  ])
  if (!group.rows[0]) {
    res.status(404).json({ error: 'Group not found.' })
    return
  }
  const owner = group.rows[0].owner as string | null
  const admins = members.rows
    .filter((row) => row.member_role === 'admin' || row.member_role === 'owner')
    .map((row) => row.username as string)
  if (owner && !admins.includes(owner)) admins.push(owner)
  const memberNames = new Set(members.rows.map((row) => row.username as string))
  if (owner) memberNames.add(owner)
  res.json({
    group: group.rows[0],
    members: members.rows,
    statistics: {
      total_members: memberNames.size,
      total_admins: admins.length,
      additional_admins: admins.length - (owner ? 1 : 0),
      regular_members: members.rows.filter((row) => row.member_role === 'member').length,
      admin_usernames: admins.sort(),
    },
    items: items.rows,
    lastError: gap.rows[0] ?? null,
  })
}))

app.get('/api/content', requireAuth, asyncRoute(async (req, res) => {
  const where: string[] = []
  const params: string[] = []
  const status = String(req.query.status ?? '')
  if (status === 'attention') {
    where.push(`(${Object.values(itemFilters).map((filter) => `coalesce(${filter}, false)`).join(' or ')})`)
  } else if (itemFilters[status]) {
    where.push(itemFilters[status])
  }
  if (req.query.portal) {
    const org = await findOrg(req.query.portal)
    if (!org) {
      res.json({ items: [] })
      return
    }
    params.push(org.org_id)
    where.push(`i.org_id = $${params.length}`)
  }
  const order = itemSorts[String(req.query.sort ?? '')] ?? itemSorts.title
  const result = await pool.query(
    `select
       (i.org_id::text || ':' || i.item_id) as id,
       i.org_id,
       i.item_id,
       i.title,
       i.type,
       item_metadata.description,
       item_metadata.snippet,
       item_metadata.tags,
       i.owner_username,
       i.access,
       i.modified_at,
       i.views,
       i.size_bytes::float as size_bytes,
       i.completeness_score::float as completeness_score,
       i.usage_30d,
       i.share_count,
       i.dependency_count,
       i.referenced_count,
       i.is_empty,
       i.deprecated,
       i.owner_disabled,
       o.url as portal_url,
       arcgis.signed_in_username as arcgis_username,
       arcgis.is_admin as arcgis_is_admin
     from v_items i
     join items item_metadata on item_metadata.org_id = i.org_id and item_metadata.item_id = i.item_id
     join organizations o on o.org_id = i.org_id
     left join lateral (
       select
         signed_in_username,
         (summary->>'full_view')::boolean as is_admin
       from report_runs
       where org_id = i.org_id and status = 'succeeded'
       order by started_at desc
       limit 1
     ) arcgis on true
     ${where.length ? `where ${where.join(' and ')}` : ''}
     order by ${order}`,
    params,
  )
  res.json({ items: result.rows })
}))

app.get('/api/content/dependencies', requireAuth, asyncRoute(async (req, res) => {
  const orgId = String(req.query.org ?? '')
  const itemId = String(req.query.item ?? '')
  if (!/^[0-9a-f-]{36}$/i.test(orgId) || !itemId) {
    res.status(400).json({ error: 'org and item are required.' })
    return
  }
  const [item, check, uses, usedBy] = await Promise.all([
    pool.query(
      `select item_id, title, type, owner_username, is_empty from items where org_id = $1 and item_id = $2`,
      [orgId, itemId],
    ),
    pool.query(
      `select ok, error, checked_at from item_checks
       where org_id = $1 and item_id = $2 and check_name = 'dependencies'`,
      [orgId, itemId],
    ),
    pool.query(
      `select d.dependency_item_id as id, i.title, i.type, i.owner_username, i.is_empty,
              (i.item_id is not null) as in_org
       from item_dependencies d
       left join items i on i.org_id = d.org_id and i.item_id = d.dependency_item_id
       where d.org_id = $1 and d.item_id = $2
       order by i.title nulls last, d.dependency_item_id`,
      [orgId, itemId],
    ),
    pool.query(
      `select i.item_id as id, i.title, i.type, i.owner_username, i.is_empty, true as in_org
       from item_dependencies d
       join items i on i.org_id = d.org_id and i.item_id = d.item_id
       where d.org_id = $1 and d.dependency_item_id = $2
       order by i.title`,
      [orgId, itemId],
    ),
  ])
  if (!item.rows[0]) {
    res.status(404).json({ error: 'Item not found.' })
    return
  }
  res.json({ item: item.rows[0], check: check.rows[0] ?? null, uses: uses.rows, usedBy: usedBy.rows })
}))

app.post('/api/content/delete', requireAuth, asyncRoute(async (req, res) => {
  const portalUrl = readPortalUrl(req.body?.portal_url)
  const password = typeof req.body?.password === 'string' ? req.body.password : undefined
  const action = req.body?.action
  const itemId = req.body?.item_id
  const expectedOwner = req.body?.expected_owner
  if (!portalUrl || (req.body?.password !== undefined && typeof req.body.password !== 'string')) {
    res.status(400).json({ error: 'A valid portal URL is required.' })
    return
  }
  if (expectedOwner !== undefined &&
      (typeof expectedOwner !== 'string' || !expectedOwner.trim() || expectedOwner.length > 255)) {
    res.status(400).json({ error: 'A valid expected item owner is required.' })
    return
  }
  if (action !== 'access' && action !== 'preview' && action !== 'delete') {
    res.status(400).json({ error: 'Unknown delete operation.' })
    return
  }
  if (typeof itemId !== 'string' || !/^[0-9a-f]{32}$/i.test(itemId)) {
    res.status(400).json({ error: 'A valid ArcGIS item ID is required.' })
    return
  }

  const found = await pool.query<{ org_id: string; url: string; username: string | null }>(
    `select o.org_id::text, o.url, coalesce(
       (select signed_in_username from report_runs
        where org_id = o.org_id and status = 'succeeded'
        order by started_at desc limit 1),
       c.username
     ) as username
     from organizations o
     left join connections c on c.id = o.connection_id
     where o.url = $1`,
    [portalUrl],
  )
  const org = found.rows[0]
  if (!org || !org.username) {
    res.status(404).json({ error: 'The ArcGIS account for this portal is unavailable.' })
    return
  }
  const itemResult = await pool.query<{ title: string }>(
    `select title from items where org_id = $1 and item_id = $2`,
    [org.org_id, itemId],
  )
  const selected = itemResult.rows[0]
  if (!selected) {
    res.status(404).json({ error: 'Item not found in this inventory.' })
    return
  }

  const tokenKey = `${portalUrl.toLowerCase()}|${org.username.toLowerCase()}`
  try {
    let cached = deleteTokens.get(tokenKey)
    if (!cached || cached.expiresAt <= Date.now() + 30_000) {
      if (!password) {
        res.json({ needs_password: true })
        return
      }
      cached = await generatePortalToken(portalUrl, org.username, password)
    }
    const token = cached.token
    const user = await getPortalUser(portalUrl, token, env.webOrigin)
    const canViewNotificationSummary = user.privileges.includes('portal:admin:viewUsers')
    deleteTokens.set(tokenKey, cached)

    if (action === 'access') {
      const live = await getLiveItem(portalUrl, token, env.webOrigin, itemId)
      const ownerMatches = !expectedOwner || live?.owner.toLowerCase() === expectedOwner.trim().toLowerCase()
      const allowed = live !== null && ownerMatches &&
        (live.owner.toLowerCase() === user.username.toLowerCase() || canAdminDelete(user.privileges))
      const access = {
        item_id: itemId,
        allowed,
        protected: live?.protected ?? null,
        reason: !ownerMatches
          ? 'The item is no longer owned by this user. Refresh the user inventory before continuing.'
          : permissionReason(live, user.username, user.privileges),
        can_view_notification_summary: canViewNotificationSummary,
      }
      res.json({ org_id: org.org_id, access })
      return
    }

    const includeDependencies = action === 'delete' && req.body?.include_dependencies === true
    let dependencyResult: { id: string; title: string | null; type: string | null }[] = []
    const titles: Record<string, string> = { [itemId]: selected.title }
    const types: Record<string, string | null> = {}
    if (action === 'preview' || includeDependencies) {
      const dependencyCheck = await pool.query<{ ok: boolean }>(
        `select ok from item_checks
         where org_id = $1 and item_id = $2 and check_name = 'dependencies'`,
        [org.org_id, itemId],
      )
      if (!dependencyCheck.rows[0]?.ok) {
        res.status(409).json({ error: 'Dependency information is unavailable; no items were deleted.' })
        return
      }
      const dependencies = await pool.query<{ id: string; title: string | null; type: string | null }>(
        `select d.dependency_item_id as id, i.title, i.type
         from item_dependencies d
         left join items i on i.org_id = d.org_id and i.item_id = d.dependency_item_id
         where d.org_id = $1 and d.item_id = $2
         order by i.title nulls last, d.dependency_item_id`,
        [org.org_id, itemId],
      )
      dependencyResult = dependencies.rows
      for (const row of dependencies.rows) {
        titles[row.id] = row.title || row.id
        types[row.id] = row.type
      }
    }
    const dependencyRows: { id: string; title: string | null; type: string | null }[] = dependencyResult
    const dependencyIds = dependencyRows.map((row) => row.id)
    const loadItem = async (id: string) => {
      const live = await getLiveItem(portalUrl, token, env.webOrigin, id)
      if (id === itemId && expectedOwner && live?.owner.toLowerCase() !== expectedOwner.trim().toLowerCase()) {
        return null
      }
      return live
    }
    if (action === 'preview') {
      const preview = await previewDependencies({
        dependencyIds,
        titles,
        types,
        username: user.username,
        privileges: user.privileges,
        load: loadItem,
      })
      res.json(preview)
      return
    }

    const approvedIds = Array.isArray(req.body?.eligible_dependency_ids)
      ? req.body.eligible_dependency_ids.filter((id: unknown): id is string =>
          typeof id === 'string' && dependencyIds.includes(id),
        )
      : []
    const restrictionReasons = (Array.isArray(req.body?.restricted) ? req.body.restricted : [])
      .filter((row: unknown): row is { id: string; reason: string } =>
        typeof row === 'object' && row !== null &&
        'id' in row && typeof row.id === 'string' &&
        'reason' in row && typeof row.reason === 'string',
      )
      .filter((row: { id: string }) => dependencyIds.includes(row.id))
    const restrictedReasons = Object.fromEntries(restrictionReasons.map((row: { id: string; reason: string }) => [row.id, row.reason]))
    const canNotify = canViewNotificationSummary
    let notificationContext: Awaited<ReturnType<typeof prepareDeletionNotifications>> | null = null
    let notificationPreparationError: string | null = null
    if (canNotify) {
      try {
        notificationContext = await prepareDeletionNotifications({
          orgId: org.org_id,
          plannedDeleteIds: [itemId, ...(includeDependencies ? approvedIds : [])],
          portalUrl,
          token,
          referer: env.webOrigin,
        })
      } catch {
        notificationPreparationError = 'Notification preparation failed unexpectedly.'
      }
    }
    const result = await runDeletion({
      selectedId: itemId,
      selectedTitle: selected.title,
      includeDependencies,
      eligibleDependencyIds: includeDependencies ? approvedIds : [],
      restrictedReasons,
      username: user.username,
      privileges: user.privileges,
      dependencyIds,
      titles,
      load: loadItem,
      remove: (live) => deleteLiveItem(portalUrl, token, env.webOrigin, live),
    })
    const response: Record<string, unknown> = {
      ok: result.ok,
      message: result.message,
      deleted_items: result.deleted.map((row) => ({ item_id: row.id, title: row.title, type: null })),
      skipped_items: result.skipped.map((row) => ({ item_id: row.id, title: row.title, type: null, reason: row.reason })),
      failed_items: result.failed.map((row) => ({ item_id: row.id, title: row.title, type: null, reason: row.reason })),
      blocking_items: result.blocking.map((row) => ({ item_id: row.id, title: row.title, type: null })),
    }
    if (canNotify) {
      try {
        response.notification_summary = notificationPreparationError
          ? {
              notifications: [{
                username: null,
                email: null,
                affected_items: [],
                status: 'failed',
                reason: notificationPreparationError,
              }],
            }
          : notificationContext
            ? await sendDeletionNotifications(
                notificationContext,
                result.deleted.map((row) => ({ id: row.id, title: row.title })),
                user.username,
              )
            : {
                notifications: [{
                  username: null,
                  email: null,
                  affected_items: [],
                  status: 'failed',
                  reason: 'Notification preparation did not return a result.',
                }],
              }
      } catch {
        response.notification_summary = {
          notifications: [{
            username: null,
            email: null,
            affected_items: [],
            status: 'failed',
            reason: 'Email notifications could not be completed.',
          }],
        }
      }
    }
    res.json(response)
  } catch (error) {
    if (error instanceof ExpiredTokenError) {
      deleteTokens.delete(tokenKey)
      res.json({ needs_password: true })
      return
    }
    res.status(502).json({ error: error instanceof Error ? error.message : 'ArcGIS deletion failed.' })
  }
}))

app.post('/api/content/edit', requireAuth, asyncRoute(async (req, res) => {
  const portalUrl = readPortalUrl(req.body?.portal_url)
  const password = typeof req.body?.password === 'string' ? req.body.password : undefined
  const action = req.body?.action
  const itemId = req.body?.item_id
  if (!portalUrl || (req.body?.password !== undefined && typeof req.body.password !== 'string')) {
    res.status(400).json({ error: 'A valid portal URL is required.' })
    return
  }
  if (action !== 'access' && action !== 'update') {
    res.status(400).json({ error: 'Unknown edit operation.' })
    return
  }
  if (typeof itemId !== 'string' || !/^[0-9a-f]{32}$/i.test(itemId)) {
    res.status(400).json({ error: 'A valid ArcGIS item ID is required.' })
    return
  }
  const changes = action === 'update' ? readEditChanges(req.body?.changes) : null
  if (action === 'update' && !changes) {
    res.status(400).json({ error: 'The item changes are invalid.' })
    return
  }

  const found = await pool.query<{ org_id: string; url: string; username: string | null }>(
    `select o.org_id::text, o.url, coalesce(
       (select signed_in_username from report_runs
        where org_id = o.org_id and status = 'succeeded'
        order by started_at desc limit 1),
       c.username
     ) as username
     from organizations o
     left join connections c on c.id = o.connection_id
     where o.url = $1`,
    [portalUrl],
  )
  const org = found.rows[0]
  if (!org || !org.username) {
    res.status(404).json({ error: 'The ArcGIS account for this portal is unavailable.' })
    return
  }
  const itemResult = await pool.query<{ title: string }>(
    `select title from items where org_id = $1 and item_id = $2`,
    [org.org_id, itemId],
  )
  if (!itemResult.rows[0]) {
    res.status(404).json({ error: 'Item not found in this inventory.' })
    return
  }

  const tokenKey = `${portalUrl.toLowerCase()}|${org.username.toLowerCase()}`
  try {
    let cached = deleteTokens.get(tokenKey)
    if (!cached || cached.expiresAt <= Date.now() + 30_000) {
      if (!password) {
        res.json({ needs_password: true })
        return
      }
      cached = await generatePortalToken(portalUrl, org.username, password)
    }
    const token = cached.token
    const user = await getPortalUser(portalUrl, token, env.webOrigin)
    deleteTokens.set(tokenKey, cached)
    const live = await getLiveItem(portalUrl, token, env.webOrigin, itemId)
    if (!live) {
      res.status(404).json({ error: 'The item is unavailable in ArcGIS Online.' })
      return
    }

    if (action === 'access') {
      res.json({ permissions: getItemEditPermissions(live, user), item: live })
      return
    }

    if (!changes) {
      res.status(400).json({ error: 'The item changes are invalid.' })
      return
    }
    const result = await updateLiveItem(portalUrl, token, env.webOrigin, live, user, changes)
    if (result.needs_password) deleteTokens.delete(tokenKey)
    res.json(result)
  } catch (error) {
    if (error instanceof ExpiredTokenError) {
      deleteTokens.delete(tokenKey)
      res.json({ needs_password: true })
      return
    }
    res.status(502).json({ error: error instanceof Error ? error.message : 'ArcGIS item update failed.' })
  }
}))

app.get('/api/connections', requireAuth, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `select id, name, kind, portal_url, username, status, created_at
     from connections
     order by created_at desc`,
  )
  res.json({ items: result.rows })
}))

app.post('/api/connections', requireAuth, asyncRoute(async (req, res) => {
  const portalUrl = readPortalUrl(req.body?.url)
  const usernames = readUsernames(req.body)
  if (!portalUrl) {
    res.status(400).json({ error: 'Enter a valid http or https URL.' })
    return
  }
  if (usernames.length === 0) {
    res.status(400).json({ error: 'Enter a username.' })
    return
  }

  const existing = await pool.query<{ name: string; kind: string }>(
    `select name, kind from connections where portal_url = $1 limit 1`,
    [portalUrl],
  )
  const portal = existing.rows[0]
  const name = portal?.name ?? new URL(portalUrl).hostname
  const kind = portal?.kind ?? 'portal'

  for (const username of usernames) {
    const duplicate = await pool.query(
      `select id from connections where portal_url = $1 and lower(username) = lower($2)`,
      [portalUrl, username],
    )
    if (duplicate.rows[0]) {
      res.status(409).json({ error: `${username} is already on this portal.` })
      return
    }
  }

  const created = []
  for (const [index, username] of usernames.entries()) {
    try {
      const result = await pool.query(
        `insert into connections (name, kind, portal_url, username, status)
         values ($1, $2, $3, $4, 'saved')
         returning id, name, kind, portal_url, username, status, created_at`,
        [name, kind, portalUrl, username],
      )
      created.push(result.rows[0])
    } catch (error) {
      if (isUniqueViolation(error)) {
        res.status(409).json({ error: `${username} is already on this portal.` })
        return
      }
      throw error
    }

    const action = portal || index > 0 ? 'added a user' : 'added a connection'
    await pool.query(
      `insert into activity_events (actor, action, target) values ($1, $2, $3)`,
      [req.auth?.username ?? 'operator', action, `${username} · ${portalUrl}`],
    )
  }

  if (created[0]) {
    await ensureOrganization(portalUrl, name, created[0].id)
  }

  res.status(201).json({ items: created })
}))

app.post('/api/connections/:id/connect', requireAuth, asyncRoute(async (req, res) => {
  const id = req.params.id
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    res.status(404).json({ error: 'Connection not found.' })
    return
  }
  const password = typeof req.body?.password === 'string' ? req.body.password : ''
  if (!password) {
    res.status(400).json({ error: 'Enter a password.' })
    return
  }

  const found = await pool.query<{ id: string; name: string; portal_url: string; username: string }>(
    `select id, name, portal_url, username from connections where id = $1`,
    [id],
  )
  const row = found.rows[0]
  if (!row) {
    res.status(404).json({ error: 'Connection not found.' })
    return
  }
  if (!row.username) {
    res.status(400).json({ error: 'This connection has no username.' })
    return
  }

  try {
    await generatePortalToken(row.portal_url, row.username, password)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not connect.'
    res.status(502).json({ error: message })
    return
  }

  await pool.query(`update connections set status = 'connected' where id = $1`, [row.id])
  await pool.query(
    `insert into activity_events (actor, action, target) values ($1, 'connected', $2)`,
    [req.auth?.username ?? 'operator', row.portal_url],
  )

  // Connecting only signs in. The organization is collected the first time, or when asked to refresh.
  const collected = await pool.query(
    `select 1 from report_runs r join organizations o on o.org_id = r.org_id
     where o.url = $1 and r.status = 'succeeded' limit 1`,
    [row.portal_url],
  )
  const refresh = req.body?.refresh === true || collected.rowCount === 0
  if (!refresh) {
    res.json({ status: 'connected', runId: null })
    return
  }

  let runId: string | null = null
  try {
    runId = await startCollection({
      connectionId: row.id,
      connectionName: row.name,
      portalUrl: row.portal_url,
      username: row.username,
      password,
      actor: req.auth?.username ?? 'operator',
    })
  } catch (error) {
    console.error('Could not start collection', error)
  }
  res.json({ status: 'connected', runId })
}))

app.get('/api/jobs', requireAuth, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `select id, name, status, created_at
     from migration_jobs
     order by created_at desc`,
  )
  res.json({ items: result.rows })
}))

app.get('/api/activity', requireAuth, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `select id, actor, action, target, occurred_at
     from activity_events
     order by occurred_at desc
     limit 200`,
  )
  res.json({ items: result.rows })
}))

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('Unhandled API request error', error)
  if (databaseStatus() !== 'ok') {
    res.status(503).json({ error: 'Database is still initializing.' })
    return
  }
  res.status(500).json({ error: 'The server could not complete the request.' })
})

app.listen(env.port, () => {
  console.log(`API listening on http://localhost:${env.port}`)
})

void prepareDatabase().then(recoverRuns).catch(console.error)
if (!env.authDisabled) {
  void prepareKeycloak()
}

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next)
  }
}

function readPortalUrl(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

// The runs to show events from: null for every run, undefined if the value is invalid.
function readRunIds(value: unknown): string[] | null | undefined {
  const text = readSingleQueryString(value)
  if (text === null) return undefined
  const ids = [...new Set(text.split(',').map((id) => id.trim().toLowerCase()).filter(Boolean))]
  if (!ids.length || ids.length > 200 ||
      ids.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))) {
    return undefined
  }
  return ids
}

function readSingleQueryString(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null
}

function readPositiveInteger(value: unknown, fallback: number, maximum: number): number | null {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed <= maximum ? parsed : null
}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

// Postgres reads a bare offset such as "+05:00" with the POSIX sign (five hours
// *behind* UTC), while Intl reads it as ahead, so the same value would mean two
// different days. Only named zones that both Postgres and Intl know are accepted.
let postgresTimezoneNames: Promise<Set<string>> | null = null

function loadPostgresTimezoneNames(): Promise<Set<string>> {
  postgresTimezoneNames ??= pool
    .query<{ name: string }>('select name from pg_timezone_names')
    .then((result) => new Set(result.rows.map((row) => row.name)))
    .catch((error: unknown) => {
      postgresTimezoneNames = null
      throw error
    })
  return postgresTimezoneNames
}

async function isValidTimezone(value: string): Promise<boolean> {
  if (value.length > 64 || !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(value)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date(0))
  } catch {
    return false
  }
  return (await loadPostgresTimezoneNames()).has(value)
}

// A failed run's recorded errors, made safe to show: a Python traceback is reduced
// to its exception line, file-system paths and tokens are removed, and each
// message is shortened. Repeated messages are shown once.
function readFailureReasons(value: unknown): { section: string; message: string }[] {
  if (!Array.isArray(value)) return []
  const reasons: { section: string; message: string }[] = []
  const seen = new Set<string>()
  for (const entry of value.slice(0, 20)) {
    const record = readRecord(entry)
    const message = sanitizeFailureMessage(record?.error)
    if (!message) continue
    const section = typeof record?.section === 'string' && /^[\w.:-]{1,100}$/.test(record.section)
      ? record.section
      : 'collection'
    const key = `${section}\u0000${message}`
    if (seen.has(key)) continue
    seen.add(key)
    reasons.push({ section, message })
  }
  return reasons
}

function sanitizeFailureMessage(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const lines = value.split(/\r\n|\r|\n/).map((line) => line.trim()).filter(Boolean)
    .filter((line) => !/^Traceback \(most recent call last\)/.test(line) && !/^File "/.test(line))
  const exception = lines.filter((line) => /^[A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt)\b/.test(line)).pop()
  const text = (exception ?? lines.join(' '))
    .replace(/(token|password|secret|key)=[^\s&'"]+/gi, '$1=[removed]')
    .replace(/\b[A-Za-z]:\\[^\s'"]*/g, '[path]')
    .replace(/(^|[\s'"(=])\/(?:[\w.-]+\/)+[\w.-]*/g, '$1[path]')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return null
  return text.length > 300 ? `${text.slice(0, 297)}...` : text
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function readInteger(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

function readBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return null
}

function readEditChanges(value: unknown): EditItemChanges | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !['metadata', 'access', 'owner'].includes(key))) return null
  if (!isRecord(value.metadata) ||
      Object.keys(value.metadata).some((key) => !['title', 'snippet', 'description', 'tags'].includes(key))) {
    return null
  }
  const metadata: EditItemChanges['metadata'] = {}
  for (const key of ['title', 'snippet', 'description'] as const) {
    const field = value.metadata[key]
    if (field !== undefined) {
      if (typeof field !== 'string') return null
      metadata[key] = field
    }
  }
  if (value.metadata.tags !== undefined) {
    if (!Array.isArray(value.metadata.tags) || value.metadata.tags.some((tag) => typeof tag !== 'string')) return null
    metadata.tags = value.metadata.tags
  }

  const changes: EditItemChanges = { metadata }
  if (value.access !== undefined) {
    if (value.access !== 'private' && value.access !== 'org' && value.access !== 'public') return null
    changes.access = value.access
  }
  if (value.owner !== undefined) {
    if (typeof value.owner !== 'string' || value.owner.length > 200) return null
    changes.owner = value.owner
  }
  return changes
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readUsername(value: unknown) {
  if (typeof value !== 'string') return null
  const username = value.trim()
  if (!username || username.length > 200) return null
  return username
}

function readUsernames(body: { username?: unknown; usernames?: unknown }) {
  const raw = Array.isArray(body?.usernames) ? body.usernames : [body?.username]
  const names: string[] = []
  for (const value of raw) {
    const username = readUsername(value)
    if (!username) continue
    if (names.some((name) => name.toLowerCase() === username.toLowerCase())) continue
    names.push(username)
  }
  return names
}

function isUniqueViolation(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505'
}

function tokenEndpoint(portalUrl: string) {
  const url = new URL(portalUrl)
  const path = url.pathname
    .replace(/\/+$/, '')
    .replace(/\/sharing\/rest\/generateToken$/i, '')
    .replace(/\/sharing\/rest$/i, '')
    .replace(/\/sharing$/i, '')
    .replace(/\/home$/i, '')
  url.pathname = `${path}/sharing/rest/generateToken`
  url.search = ''
  url.hash = ''
  return url.toString()
}

async function generatePortalToken(
  portalUrl: string,
  username: string,
  password: string,
): Promise<{ token: string; expiresAt: number }> {
  const body = new URLSearchParams({
    username,
    password,
    client: 'referer',
    referer: env.webOrigin,
    expiration: '60',
    f: 'json',
  })

  let response: globalThis.Response
  try {
    response = await fetch(tokenEndpoint(portalUrl), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(10000),
    })
  } catch {
    throw new Error('The portal did not respond.')
  }

  const json = (await response.json().catch(() => null)) as {
    token?: string
    expires?: number
    error?: { message?: string; details?: string[] }
  } | null
  const detail = json?.error?.details?.filter(Boolean).join(' ')
  if (!response.ok || !json?.token) {
    throw new Error(detail || json?.error?.message || 'Could not connect to this portal.')
  }
  return {
    token: json.token,
    expiresAt: typeof json.expires === 'number' ? json.expires : Date.now() + 60 * 60 * 1000,
  }
}

async function count(table: string) {
  const allowed = new Set([
    'users',
    'groups',
    'items',
    'connections',
    'migration_jobs',
  ])
  if (!allowed.has(table)) {
    throw new Error(`Unknown table ${table}`)
  }
  const result = await pool.query<{ count: number }>(`select count(*)::int as count from ${table}`)
  return result.rows[0]?.count ?? 0
}
