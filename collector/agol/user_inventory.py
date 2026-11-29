"""Live ArcGIS user and inventory retrieval operations."""

# Retrieves organization users and their live ArcGIS inventory.

import logging
from datetime import datetime, timedelta, timezone

from agol.people import member_pages

logger = logging.getLogger(__name__)


# Converts an ArcGIS object into a JSON-friendly dictionary.
def _to_dict(obj):
    """Convert an ArcGIS object into a JSON-friendly property dictionary."""
    if isinstance(obj, dict):
        return dict(obj)

    properties = getattr(obj, "properties", None)
    if properties is not None:
        try:
            return dict(properties)
        except (TypeError, ValueError):
            pass

    if hasattr(obj, "__dict__"):
        return {key: value for key, value in vars(obj).items() if not key.startswith("_")}
    return {}


# Retrieves organization members through guarded member pagination.
def get_all_users(gis, exclude_system_users=True):
    """Return all organization members without relying on UserManager.all()."""
    if gis is None:
        raise ValueError("A connected GIS object is required.")
    if not isinstance(exclude_system_users, bool):
        raise TypeError("exclude_system_users must be a Boolean.")

    try:
        users = member_pages(gis, exclude_system=exclude_system_users)
    except Exception:
        logger.exception("Failed to retrieve organization users.")
        raise

    return {
        "total": len(users),
        "users": (dict(user) for user in users),
    }


# Retrieves one organization user by username.
def get_user(gis, username):
    """Retrieve one organization user as a dictionary."""
    if not isinstance(username, str) or not username.strip():
        raise ValueError("A valid username or user ID must be provided.")

    name = username.strip()
    try:
        user = gis.users.get(name, outside_org=False)
        return dict(user) if user is not None else None
    except Exception:
        logger.exception("Failed to retrieve user '%s'.", name)
        raise


# Returns the user's folders in a count-and-records response.
def get_user_folders(user):
    """Return all folders owned by a user, including the root folder."""
    if user is None:
        raise ValueError("A valid User object must be provided.")

    try:
        folders = [_to_dict(folder) for folder in user.folders]
        return {"username": user.username, "total": len(folders), "folders": folders}
    except Exception:
        logger.exception("Failed to retrieve folders for user '%s'.", getattr(user, "username", "unknown"))
        raise


# Retrieves root and folder items owned by a user.
def get_user_items(user):
    """Return the user's root and folder items."""
    if user is None:
        raise ValueError("A valid User object must be provided.")

    username = user.username
    try:
        folder_objects = list(user.folders)
        folders = [_to_dict(folder) for folder in folder_objects]
        root_folder = next(
            (
                folder for folder, data in zip(folder_objects, folders)
                if data.get("id") == "Root Folder"
            ),
            None,
        )
        if root_folder is None:
            raise RuntimeError(f"ArcGIS did not return the root folder for user '{username}'.")
        root_items = _list_folder_items(user, root_folder)

        folders_items = []
        total = len(root_items)
        for folder, folder_data in zip(folder_objects, folders):
            if folder_data.get("id") == "Root Folder":
                continue
            items = _list_folder_items(user, folder)
            folders_items.append({"folder": folder_data, "items": items})
            total += len(items)

        return {
            "username": username,
            "total": total,
            "root_items": root_items,
            "folders": folders,
            "folders_items": folders_items,
        }
    except Exception:
        logger.exception("Failed to retrieve items for user '%s'.", username)
        raise


# Lists items in one folder and explains missing ArcGIS item data.
def _list_folder_items(user, folder):
    try:
        items = list(user.items(folder=folder, max_items=-1))
    except KeyError as exc:
        if exc.args == ("items",):
            folder_data = _to_dict(folder)
            folder_name = (
                folder_data.get("title")
                or folder_data.get("name")
                or folder_data.get("id")
                or "unknown folder"
            )
            raise RuntimeError(
                f"ArcGIS returned no item list for user '{user.username}' in "
                f"'{folder_name}'. The account may not have privileges to view "
                "this user's content, or the portal returned an API error."
            ) from exc
        raise
    return [dict(item) for item in items]


# Retrieves the groups associated with a user.
def get_user_groups(user):
    """Return all groups a user belongs to."""
    if user is None:
        raise ValueError("A valid User object must be provided.")

    try:
        groups = [
            dict(group)
            for group in (dict(user).get("groups") or [])
            if isinstance(group, dict) and group.get("id")
        ]
        if not groups:
            groups = [_to_dict(group) for group in user.groups]
        return {"username": user.username, "total": len(groups), "groups": groups}
    except Exception:
        logger.exception("Failed to retrieve groups for user '%s'.", getattr(user, "username", "unknown"))
        raise


# Retrieves folder metadata without loading items or groups.
def get_user_folders(user):
    """Return a user's folder metadata without fetching items or group memberships."""
    if user is None:
        raise ValueError("A valid User object must be provided.")

    try:
        return [_to_dict(folder) for folder in user.folders]
    except Exception:
        logger.exception("Failed to retrieve folders for user '%s'.", getattr(user, "username", "unknown"))
        raise


# Builds inventory from an already-resolved ArcGIS user.
def get_user_inventory_for_user(user, folders_only=False):
    """Build a user's inventory from an already-resolved User object."""
    if user is None:
        raise ValueError("A valid User object must be provided.")
    if not isinstance(folders_only, bool):
        raise TypeError("folders_only must be a Boolean.")

    name = user.username
    try:
        if folders_only:
            return {"username": name, "folders": get_user_folders(user)}
        items = get_user_items(user)
        groups = get_user_groups(user)
        return {
            "user": dict(user),
            "folders": items["folders"],
            "items": {
                "total": items["total"],
                "root_items": items["root_items"],
                "folders_items": items["folders_items"],
            },
            "groups": groups["groups"],
        }
    except Exception:
        logger.exception("Failed to retrieve inventory for user '%s'.", name)
        raise


# Resolves a username and returns that user's live inventory.
def get_user_inventory(gis, username, folders_only=False):
    """Return a user's profile, folders, items, and group memberships."""
    if not isinstance(username, str) or not username.strip():
        raise ValueError("A valid username or user ID must be provided.")
    if not isinstance(folders_only, bool):
        raise TypeError("folders_only must be a Boolean.")

    name = username.strip()
    try:
        from agol.user_management import _find_user

        user = _find_user(gis, name)
        if user is None:
            raise ValueError(
                f"No organization user named '{name}' was found or is visible to this account."
            )
        return get_user_inventory_for_user(user, folders_only=folders_only)
    except Exception:
        logger.exception("Failed to retrieve inventory for user '%s'.", name)
        raise


# Returns organization users explicitly marked as disabled.
def get_disabled_users(gis, exclude_system_users=True):
    users = get_all_users(gis, exclude_system_users=exclude_system_users)
    found = [user for user in users["users"] if user.get("disabled") is True]
    return {"total": len(found), "users": found}


# Returns organization users explicitly marked as enabled.
def get_enabled_users(gis, exclude_system_users=True):
    users = get_all_users(gis, exclude_system_users=exclude_system_users)
    found = [user for user in users["users"] if user.get("disabled") is False]
    return {"total": len(found), "users": found}


# Checks whether ArcGIS can retrieve a user by username.
def check_user_exists(gis, username):
    if not isinstance(username, str) or not username.strip():
        raise ValueError("A valid username or user ID must be provided.")
    return gis.users.get(username.strip(), outside_org=False) is not None


# Filters organization users by their last-login activity.
def _filter_users_by_activity(gis, days, active, exclude_system_users=True):
    if isinstance(days, bool) or not isinstance(days, int) or days <= 0:
        raise ValueError("Days must be a positive integer.")
    if not isinstance(active, bool):
        raise TypeError("active must be a Boolean.")
    if not isinstance(exclude_system_users, bool):
        raise TypeError("exclude_system_users must be a Boolean.")

    users_data = get_all_users(gis, exclude_system_users=exclude_system_users)
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    filtered = []
    skipped = 0

    for user in users_data["users"]:
        last_login = user.get("lastLogin")
        if last_login == -1:
            is_active = False
        elif isinstance(last_login, bool) or not isinstance(last_login, (int, float)) or last_login < 0:
            skipped += 1
            continue
        else:
            try:
                login_at = datetime.fromtimestamp(last_login / 1000, tz=timezone.utc)
            except (ValueError, OverflowError, OSError):
                skipped += 1
                continue
            is_active = login_at >= cutoff

        if is_active == active:
            filtered.append(user)

    if skipped:
        logger.warning("Skipped %d users with missing or invalid last-login data.", skipped)
    return {"total": len(filtered), "users": filtered}


# Returns users who logged in within the requested period.
def get_active_users(gis, days=90, exclude_system_users=True):
    return _filter_users_by_activity(gis, days, True, exclude_system_users)


# Returns users who did not log in within the requested period.
def get_inactive_users(gis, days=90, exclude_system_users=True):
    return _filter_users_by_activity(gis, days, False, exclude_system_users)
