"""Walk a search past the 10,000-result cap, by creation time."""

from datetime import datetime, timedelta, timezone


# Upper end of the representable ArcGIS epoch-millisecond date range (year 9999).
MAX_CREATED_MILLISECONDS = 253402300799999


def created_window():
    return 0, MAX_CREATED_MILLISECONDS


# ArcGIS Search reports at most this many results as a query's total.
SEARCH_TOTAL_CAP = 10_000


class PartitionError(RuntimeError):
    pass


def _valid_count(value):
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise PartitionError(f"Search returned an invalid total: {value!r}.")
    return value


# Split a creation-time window into disjoint, inclusive millisecond ranges whose
# Search totals are each below the cap, so every total is exact. count(start, end)
# must use the same query as the listing. Returns [(start, end, total)] in order.
# Raises PartitionError when the request or partition budget runs out.
def plan_partitions(count, window, cap=SEARCH_TOTAL_CAP, max_partitions=64, max_requests=64, split_at=None):
    start, end = window
    requests = 0

    def measure(low, high):
        nonlocal requests
        requests += 1
        if requests > max_requests:
            raise PartitionError(f"More than {max_requests} count requests were needed.")
        return _valid_count(count(low, high))

    total = measure(start, end)
    if total < cap:
        return [(start, end, total)]

    if end <= start:
        raise PartitionError(f"One creation millisecond holds {total} or more records.")
    middle = split_at if split_at is not None and start <= split_at < end else start + (end - start) // 2
    pending = [(start, middle), (middle + 1, end)]

    done = []
    while pending:
        low, high = pending.pop(0)
        total = measure(low, high)
        if total < cap:
            done.append((low, high, total))
        elif high <= low:
            raise PartitionError(f"One creation millisecond holds {total} or more records.")
        else:
            middle = low + (high - low) // 2
            pending[0:0] = [(low, middle), (middle + 1, high)]
        if len(done) + len(pending) > max_partitions:
            raise PartitionError(f"More than {max_partitions} partitions were needed.")
    return done


# Recount the planned partitions after the listing.
def recount_partitions(count, partitions):
    return [(start, end, _valid_count(count(start, end))) for start, end, _ in partitions]


# Page a search by creation time so the 10,000 limit does not cut it off. Each
# page starts at the last creation time seen, so results repeat at the edges;
# they are kept once, by id. stats["duplicates"] counts the repeats dropped.
def by_created(fetch, batch_size=1000, stats=None, window=None):
    found = {}
    duplicates = 0
    if window is None:
        cursor = 0
        end = int((datetime.now(timezone.utc) + timedelta(days=3650)).timestamp() * 1000)
    else:
        cursor, end = window

    while True:
        batch = fetch(cursor, end, batch_size)
        if not batch:
            break

        before = len(found)
        for record in batch:
            if record["id"] in found:
                duplicates += 1
            found[record["id"]] = record

        if len(batch) < batch_size:
            break
        if len(found) == before:
            raise RuntimeError("Pagination stopped on one creation timestamp.")
        cursor = max(record["created"] for record in batch)

    if stats is not None:
        stats["duplicates"] = duplicates
    return list(found.values())
