"""Members, role and user-type names, and group members and shared items (from org_data.py)."""

import re
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

from agol import group_details as group_api
from agol.connect import log
from agol.search import by_created

MAX_USERS = 10_000_000
MEMBER_LIMIT_S = 15 * 60
GROUP_WORKERS = 8

# Roles every ArcGIS Online org has; roles.all() never returns the org_* ones.
BUILTIN_ROLES = {
    "org_admin": "Administrator",
    "org_publisher": "Publisher",
    "org_user": "User",
    "iAAAAAAAAAAAAAAA": "Viewer",
    "iBBBBBBBBBBBBBBB": "Data Editor",
}

# Esri's lineup since June 2024; official names need admin rights.
USER_TYPE_NAMES = {
    "viewerUT": "Viewer",
    "editorUT": "Contributor",
    "contributorUT": "Contributor",
    "fieldWorkerUT": "Mobile Worker",
    "mobileWorkerUT": "Mobile Worker",
    "creatorUT": "Creator",
    "GISProfessionalBasicUT": "GIS Professional Basic (legacy)",
    "GISProfessionalStdUT": "Professional",
    "GISProfessionalAdvUT": "Professional Plus",
    "storytellerUT": "Storyteller",
    "insightsAnalystUT": "Insights Analyst",
}

USER_FIELDS = ["username", "fullName", "userLicenseTypeId", "roleId", "created", "lastLogin", "disabled"]

USER_FIELDS_TO_COMPARE = [
    "email",
    "firstName",
    "lastName",
    "fullName",
    "userType",
    "userLicenseTypeId",
    "level",
    "disabled",
]


def get_user_value(user, field):
    if isinstance(user, dict):
        return user.get(field)
    return getattr(user, field, None)


def compare_user_properties(source_user, destination_user, fields=None):
    if fields is None:
        fields = USER_FIELDS_TO_COMPARE

    comparisons = {}
    differences = []
    for field in fields:
        source_value = get_user_value(source_user, field)
        destination_value = get_user_value(destination_user, field)
        matches = source_value == destination_value
        comparisons[field] = {
            "source": source_value,
            "destination": destination_value,
            "matches": matches,
        }
        if not matches:
            differences.append(field)

    return {
        "comparisons": comparisons,
        "differences": differences,
        "status": "MATCHED_WITH_DIFFERENCES" if differences else "MATCHED",
    }


def compare_users(source_users, destination_users, fields=None):
    source_users = list(source_users)
    destination_users = list(destination_users)
    if fields is None:
        fields = USER_FIELDS_TO_COMPARE

    destination_index = {}
    for user in destination_users:
        username = get_user_value(user, "username")
        if username:
            destination_index.setdefault(username, []).append(user)

    source_email_counts = {}
    for user in source_users:
        email = get_user_value(user, "email")
        if email:
            source_email_counts[email] = source_email_counts.get(email, 0) + 1

    results = []
    matched_destination_ids = set()
    source_email_set = set(source_email_counts)

    for source_user in source_users:
        source_username = get_user_value(source_user, "username")
        source_email = get_user_value(source_user, "email")
        result = {
            "source_username": source_username,
            "source_email": source_email,
            "expected_destination_username": source_email,
            "destination_username": None,
            "destination_user_id": None,
            "status": None,
            "comparisons": {},
            "differences": [],
        }

        if not source_email:
            result["status"] = "MISSING_EMAIL"
        elif source_email_counts[source_email] > 1:
            result["status"] = "DUPLICATE_SOURCE_EMAIL"
        else:
            matches = destination_index.get(source_email, [])
            if not matches:
                result["status"] = "NOT_FOUND"
            elif len(matches) > 1:
                result["status"] = "DUPLICATE_DESTINATION_USERNAME"
            else:
                destination_user = matches[0]
                destination_id = get_user_value(destination_user, "id")
                matched_destination_ids.add(
                    destination_id if destination_id else id(destination_user)
                )
                result["destination_username"] = get_user_value(
                    destination_user, "username"
                )
                result["destination_user_id"] = destination_id
                comparison = compare_user_properties(
                    source_user, destination_user, fields
                )
                result["comparisons"] = comparison["comparisons"]
                result["differences"] = comparison["differences"]
                result["status"] = comparison["status"]

        results.append(result)

    for destination_user in destination_users:
        destination_username = get_user_value(destination_user, "username")
        destination_id = get_user_value(destination_user, "id")
        destination_key = (
            destination_id if destination_id else id(destination_user)
        )
        if (
            destination_key not in matched_destination_ids
            and destination_username not in source_email_set
        ):
            results.append({
                "source_username": None,
                "source_email": None,
                "expected_destination_username": None,
                "destination_username": destination_username,
                "destination_user_id": destination_id,
                "status": "DESTINATION_ONLY",
                "comparisons": {},
                "differences": [],
            })

    status_counts = {}
    for result in results:
        status = result["status"]
        status_counts[status] = status_counts.get(status, 0) + 1

    summary = {
        "total_source_users": len(source_users),
        "total_destination_users": len(destination_users),
        "matched": status_counts.get("MATCHED", 0),
        "matched_with_differences": status_counts.get(
            "MATCHED_WITH_DIFFERENCES", 0
        ),
        "not_found": status_counts.get("NOT_FOUND", 0),
        "missing_email": status_counts.get("MISSING_EMAIL", 0),
        "duplicate_source_email": status_counts.get(
            "DUPLICATE_SOURCE_EMAIL", 0
        ),
        "duplicate_destination_username": status_counts.get(
            "DUPLICATE_DESTINATION_USERNAME", 0
        ),
        "destination_only": status_counts.get("DESTINATION_ONLY", 0),
    }
    return results, summary


# org_* roles and templates: "i" followed by the same capital letter 15 times.
def is_builtin_role(role_id):
    return role_id in BUILTIN_ROLES or re.fullmatch(r"i([A-Z])\1{14}", role_id or "") is not None


def role_names(gis, strict=False):
    names = dict(BUILTIN_ROLES)
    try:
        for role in gis.users.roles.all(max_roles=1000):
            names[role.role_id] = role.name
    except Exception as exc:
        if strict:
            raise RuntimeError(f"Could not retrieve organization roles: {exc}") from exc
        log(f"  organization roles unavailable: {str(exc)[:120]}")
    return names


def user_type_names(gis):
    names = dict(USER_TYPE_NAMES)
    try:
        for license_type in gis.users.license_types:
            if license_type.get("id") and license_type.get("name"):
                names[license_type["id"]] = license_type["name"]
    except Exception:
        pass
    return names


def is_admin(me):
    return "portal:admin:viewUsers" in (getattr(me, "privileges", None) or [])


# Every member from the org's member list (no 10,000 cap); fallback: search split by created date.
def members(gis):
    try:
        raw = member_pages(gis)
        method = "member list"
    except Exception as exc:
        log(f"  member list refused ({str(exc)[:120]}); searching by created date")
        org_id = gis.properties.id

        def fetch(cursor, end, size):
            response = gis.users.advanced_search(
                f"orgid:{org_id} AND created:[{cursor:019d} TO {end:019d}]",
                max_users=size,
                sort_field="created",
                sort_order="asc",
                as_dict=True,
            )
            return [dict(row, id=row.get("username")) for row in response["results"]]

        raw = by_created(fetch)
        method = f"search split by created date (member list refused: {str(exc)[:120]})"

    rows = {}
    for user in raw:
        if user.get("username"):
            rows[user["username"]] = {field: user.get(field) for field in USER_FIELDS}
    users = list(rows.values())
    return {
        "users": users,
        "method": method,
        "details_visible": any(user.get("lastLogin") is not None for user in users),
    }


# The org member list, 100 per page. arcgis's own loop can keep asking for the same
# page forever, so this one stops when a page is empty or does not move forward.
def member_pages(gis, exclude_system=False):
    users, start = [], 1
    seen = set()
    deadline = time.monotonic() + MEMBER_LIMIT_S
    while len(users) < MAX_USERS:
        if time.monotonic() > deadline:
            raise TimeoutError(f"Member list not finished after {MEMBER_LIMIT_S // 60} minutes ({len(users)} read).")
        page = gis._portal._org_users_page(start, 100, exclude_system=exclude_system)
        batch = page.get("users") or []
        before = len(users)
        for user in batch:
            username = user.get("username")
            if username and username in seen:
                continue
            if username:
                seen.add(username)
            users.append(user)
        if len(users) // 1000 != before // 1000:
            log(f"  members: {len(users)} of {page.get('total', '?')}")
        next_start = int(page.get("nextStart") or -1)
        if not batch:
            if next_start > 0:
                raise RuntimeError("Member-list pagination returned an empty page with more results.")
            break
        if next_start > 0 and next_start <= start:
            raise RuntimeError("Member-list pagination did not advance.")
        if next_start <= 0:
            break
        start = next_start
        if len(users) >= MAX_USERS:
            raise RuntimeError(f"Member list exceeded the configured limit of {MAX_USERS} users.")
    log(f"  members: {len(users)} read")
    return users


# Members (one role each: owner > admin > member) and shared items for every group.
# members / items keep the shape change tracking uses; member_rows / item_rows add
# the names, join dates, and item metadata the group page shows.
def group_details(gis, groups):
    def read(row):
        found = group_api.members(gis, row["id"])
        owner = (found["owner"] or {}).get("username")
        roles, member_rows = {}, {}
        for user in found["users"]:
            name = user.get("username")
            if not name:
                continue
            role = "owner" if name == owner else "admin" if user.get("memberType") == "admin" else "member"
            roles[name] = role
            member_rows[name] = {"full_name": user.get("fullName"), "role": role, "joined": user.get("joined")}
        if owner and owner not in roles:
            roles[owner] = "owner"
            member_rows[owner] = {"full_name": found["owner"].get("fullName"), "role": "owner", "joined": None}
        shared = group_api.items(gis, row["id"])
        return {"members": roles, "member_rows": member_rows, "items": list(shared), "item_rows": shared}

    details, failed = {}, []
    with ThreadPoolExecutor(max_workers=GROUP_WORKERS) as pool:
        futures = {pool.submit(read, row): row for row in groups}
        for done, future in enumerate(as_completed(futures), start=1):
            row = futures[future]
            try:
                details[row["id"]] = future.result()
                log(f"  group {done}/{len(futures)}: {row.get('title')} · "
                    f"{len(details[row['id']]['members'])} members, {len(details[row['id']]['items'])} items")
            except Exception as exc:
                failed.append({"group_id": row["id"], "title": row.get("title"), "error": str(exc)[:200]})
                log(f"  group {done}/{len(futures)}: {row.get('title')} failed: {str(exc)[:120]}")
    return {"groups": details, "failed": failed}
