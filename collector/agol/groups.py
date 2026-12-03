"""Organization groups."""

from agol.group_details import GROUP_FIELDS, pick, sharing_get
from agol.search import by_created, created_window

FIELDS = [
    "id",
    "title",
    "owner",
    "access",
    "isInvitationOnly",
    "isViewOnly",
    "protected",
    "autoJoin",
    "created",
    "modified",
    "tags",
]


def _group_query(org_id, start, end):
    return f"orgid:{org_id} AND created:[{start} TO {end}]"


# Every group, and how many are public, org, or private.
def all_groups(gis, window=None):
    records = _all(gis, window)
    access = {}
    for row in records:
        key = row.get("access")
        access[key] = access.get(key, 0) + 1
    return {"count": len(records), "by_access": access}


# Download every group, 1,000 at a time.
def _all(gis, window=None):
    org_id = gis.properties.id
    start, end = window if window is not None else created_window()

    # One page of groups, oldest first.
    def fetch(cursor, end, size):
        batch = gis.groups.search(
            query=_group_query(org_id, cursor, end),
            sort_field="created",
            sort_order="asc",
            max_groups=size,
        )
        rows = []
        for group in batch:
            raw = dict(group)
            row = {field: raw.get(field) for field in FIELDS}
            row["id"] = row["id"] or group.id
            row["created"] = group.created if row["created"] is None else row["created"]
            row["details"] = pick(raw, GROUP_FIELDS)
            rows.append(row)
        return rows

    return by_created(fetch, window=(start, end))


def group_total(gis, window=None):
    org_id = gis.properties.id
    start, end = window if window is not None else created_window()
    response = sharing_get(
        gis,
        "/community/groups",
        {
            "q": _group_query(org_id, start, end),
            "start": 1,
            "num": 1,
        },
    )
    total = response.get("total")
    if isinstance(total, bool) or not isinstance(total, int) or total < 0:
        raise ValueError("Group Search returned an invalid total.")
    return total
