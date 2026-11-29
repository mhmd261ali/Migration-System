"""JSON-in/JSON-out entry point for on-demand user operations."""

# Dispatches authenticated requests to the ArcGIS user-management modules.

import json
import logging
import sys
from collections.abc import Iterator, Mapping
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from agol.connect import ArcGISAuthenticationError, connect_with
from agol.report import _plain
from agol import user_inventory, user_management

logger = logging.getLogger(__name__)


# Reuses the shared exact-match user resolver.
def _find_user(gis, username):
    return user_management._find_user(gis, username)


# Validates that operation arguments are supplied as an object.
def _args(value):
    if not isinstance(value, dict):
        raise TypeError("Operation arguments must be an object.")
    return value


# Routes an operation name to the corresponding ArcGIS function.
def _operation(gis, name, args):
    args = _args(args)
    username = args.get("username")

    if name == "get_user_defaults":
        return user_management.get_user_defaults(gis, args.get("roles", []))
    if name == "get_user_deletion_inventory":
        return user_management.get_user_deletion_inventory(gis, username)
    if name == "get_all_users":
        return user_inventory.get_all_users(gis, args.get("exclude_system_users", True))
    if name == "get_user_inventory":
        return user_inventory.get_user_inventory(gis, username, args.get("folders_only", False))
    if name == "get_disabled_users":
        return user_inventory.get_disabled_users(gis, args.get("exclude_system_users", True))
    if name == "get_enabled_users":
        return user_inventory.get_enabled_users(gis, args.get("exclude_system_users", True))
    if name == "check_user_exists":
        return {"exists": user_inventory.check_user_exists(gis, username)}
    if name == "get_active_users":
        return user_inventory.get_active_users(
            gis,
            args.get("days", 90),
            args.get("exclude_system_users", True),
        )
    if name == "get_inactive_users":
        return user_inventory.get_inactive_users(
            gis,
            args.get("days", 90),
            args.get("exclude_system_users", True),
        )
    if name == "enable_user":
        return user_management.enable_user(gis, args.get("users", username))
    if name == "disable_user":
        return user_management.disable_user(gis, args.get("users", username))
    if name == "create_user":
        return user_management.create_user(gis, args.get("users"), args.get("use_defaults", True))
    if name == "invite_user":
        return user_management.invite_user(
            gis,
            args.get("users"),
            role=args.get("role", "org_user"),
            level=args.get("level", 2),
            provider=args.get("provider", "arcgis"),
            must_approve=args.get("must_approve", False),
            expiration=args.get("expiration", "1 Day"),
            validate_email=args.get("validate_email", True),
            message_text=args.get("message_text"),
        )
    if name == "get_user_invitations":
        return user_management.get_user_invitations(gis, args.get("invitation_id"))
    if name == "update_user":
        return user_management.update_user(gis, username, args.get("changes"))
    if name == "get_user_folder":
        user = _find_user(gis, username)
        folder = user_management.get_user_folder(gis, user, args.get("folder_name"))
        return {"folder": user_inventory._to_dict(folder) if folder is not None else None}
    if name == "create_user_folder":
        user = _find_user(gis, username)
        folder = user_management.create_user_folder(gis, user, args.get("folder_name"))
        return {"folder": user_inventory._to_dict(folder)}
    if name == "reassign_user_item":
        source = _find_user(gis, username)
        target = _find_user(gis, args.get("target_user"))
        item_id = args.get("item_id")
        if not isinstance(item_id, str) or not item_id.strip():
            raise ValueError("A valid item ID is required.")
        item = gis.content.get(item_id.strip())
        if item is None:
            return {"success": False, "status": "item_not_found", "item_id": item_id}
        return user_management.reassign_user_item(
            item,
            source,
            target,
            target_folder=args.get("target_folder"),
        )
    if name == "reassign_user_content":
        return user_management.reassign_user_content(
            gis,
            username,
            args.get("item_actions"),
            args.get("group_actions"),
        )
    if name == "delete_user":
        return user_management.delete_user(
            gis,
            username,
            reassign_to=args.get("reassign_to"),
            bundle_actions=args.get("bundle_actions"),
        )
    if name == "delete_user_invitation":
        return user_management.delete_user_invitation(gis, args.get("invitation_id"))
    raise ValueError(f"Unsupported user operation: {name}")


# Converts operation results into JSON-compatible values.
def _jsonable(value):
    if isinstance(value, Mapping):
        return {str(key): _jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    if isinstance(value, Iterator):
        return [_jsonable(item) for item in value]
    return _plain(value)


# Converts an exception into a structured error response.
def _error_payload(exc):
    if isinstance(exc, user_management.ArcGISPrivilegeError):
        error_type = "ArcGISPrivilegeError"
    elif isinstance(exc, ArcGISAuthenticationError):
        error_type = "ArcGISAuthenticationError"
    else:
        error_type = type(exc).__name__
    return {"error": str(exc), "error_type": error_type}


# Reads a job from standard input and writes its JSON result.
def main():
    try:
        job = json.loads(sys.stdin.read())
        if not isinstance(job, dict):
            raise ValueError("The operation request must be a JSON object.")
        portal_url = job.get("portal_url")
        username = job.get("username")
        password = job.get("password")
        operation = job.get("operation")
        if not all(isinstance(value, str) and value for value in (portal_url, username, password, operation)):
            raise ValueError("The portal URL, ArcGIS username, password, and operation are required.")

        gis = connect_with(portal_url, username, password)
        result = _operation(gis, operation, job.get("args", {}))
        print(json.dumps(_jsonable(result), ensure_ascii=True, separators=(",", ":")))
    except Exception as exc:
        logger.error("User operation failed (%s).", type(exc).__name__)
        print(json.dumps(_error_payload(exc), ensure_ascii=True, separators=(",", ":")))
        sys.exit(1)


if __name__ == "__main__":
    main()
