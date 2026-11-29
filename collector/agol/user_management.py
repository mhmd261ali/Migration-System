"""ArcGIS organization user-management operations adapted from the notebooks."""

# Implements validated user administration against the ArcGIS API.

import inspect
import logging
import os
import re
from urllib.parse import urlsplit

from agol import user_inventory
from agol.user_inventory import _to_dict

logger = logging.getLogger(__name__)
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_EXPIRATIONS = ("1 Day", "3 Days", "1 Week", "2 Weeks")
_PROFILE_FIELDS = (
    "description",
    "tags",
    "categories",
    "access",
    "preferred_view",
    "thumbnail",
    "first_name",
    "last_name",
    "fullname",
    "email",
    "culture",
    "culture_format",
    "region",
)
_ORG_FIELDS = ("role", "user_type", "level")
_CREATE_ALLOWED = {
    "username",
    "password",
    "firstname",
    "lastname",
    "email",
    "role",
    "description",
    "provider",
    "idp_username",
    "thumbnail",
    "user_type",
    "credits",
    "groups",
    "email_text",
}
_CREATE_REQUIRED = ("username", "firstname", "lastname", "email")


class ArcGISPrivilegeError(PermissionError):
    """The connected ArcGIS account lacks a privilege required by the operation."""


NotAdminError = ArcGISPrivilegeError


class UserLookupError(RuntimeError):
    """A user lookup failed for a reason other than the user not existing."""


# Reads supported new-member defaults alongside snapshot role options.
def get_user_defaults(gis, roles):
    if not isinstance(roles, (list, tuple)):
        raise TypeError("Snapshot roles must be a list.")
    role_options = []
    for option in roles:
        if (
            not isinstance(option, dict)
            or not isinstance(option.get("id"), str)
            or not isinstance(option.get("name"), str)
        ):
            raise TypeError("Snapshot roles must contain string IDs and names.")
        role_options.append(option)

    try:
        settings = gis.users.user_settings
    except Exception as exc:
        raise RuntimeError(f"Could not retrieve organization new-member defaults: {exc}") from exc
    defaults_supported = settings is not None
    version = getattr(gis, "version", None)
    use_defaults_supported = (
        isinstance(version, (list, tuple))
        and tuple(version[:2]) >= (2025, 1)
        and getattr(gis, "_is_kubernetes", None) is False
    )
    if settings is not None and not isinstance(settings, dict):
        raise TypeError("The ArcGIS API returned organization defaults in an unsupported format.")

    raw_role = settings.get("role") if settings else None
    role_id = getattr(raw_role, "role_id", None)
    if not isinstance(role_id, str) and isinstance(raw_role, str):
        role_id = next(
            (
                option["id"]
                for option in role_options
                if option["id"].casefold() == raw_role.casefold()
                or option["name"].casefold() == raw_role.casefold()
            ),
            None,
        )
    if not isinstance(role_id, str) and isinstance(raw_role, str):
        builtin_aliases = {
            "administrator": "org_admin",
            "publisher": "org_publisher",
            "user": "org_user",
            "editor": "iBBBBBBBBBBBBBBB",
            "viewer": "iAAAAAAAAAAAAAAA",
        }
        role_id = builtin_aliases.get(raw_role.casefold(), raw_role)
    raw_groups = settings.get("groups", []) if settings else []
    if not isinstance(raw_groups, (list, tuple)):
        raise TypeError("Organization default groups must be a list.")
    default_groups = [
        group if isinstance(group, str) else getattr(group, "id", None)
        for group in raw_groups
    ]

    return {
        "defaults_supported": defaults_supported,
        "use_defaults_supported": use_defaults_supported,
        "defaults": {
            "role": role_id,
            "user_type": settings.get("userLicenseType") if settings else None,
            "groups": [group for group in default_groups if isinstance(group, str) and group],
        },
    }


# Determines whether the connected GIS is ArcGIS Online.
def _is_agol(gis):
    props = getattr(gis, "properties", None)
    if isinstance(props, dict):
        is_portal = props.get("isPortal")
    else:
        is_portal = getattr(props, "isPortal", None) if props is not None else None
    return not is_portal if isinstance(is_portal, bool) else None


# Retrieves the authenticated ArcGIS account.
def _authenticated_user(gis):
    if gis is None:
        raise ValueError("A connected GIS object is required.")
    try:
        me = gis.users.me
    except Exception as exc:
        raise RuntimeError(f"Could not retrieve the logged-in user: {exc}") from exc
    if me is None:
        raise ArcGISPrivilegeError("The GIS connection is not authenticated.")
    return me


# Checks whether an account has every requested privilege.
def _has_privileges(me, required):
    if me.get("role") == "org_admin":
        return True
    available = me.get("privileges", [])
    if not isinstance(available, (list, tuple, set)):
        return False
    return all(privilege in available for privilege in required)


# Requires the connected account to have specific ArcGIS privileges.
def _require_privileges(gis, *required):
    me = _authenticated_user(gis)
    if not _has_privileges(me, required):
        available = me.get("privileges", [])
        if not isinstance(available, (list, tuple, set)):
            available = []
        missing = [privilege for privilege in required if privilege not in available]
        raise ArcGISPrivilegeError(
            f"ArcGIS account '{me.get('username')}' lacks required privilege(s): "
            f"{', '.join(missing)}."
        )
    return me


# Normalizes and deduplicates one or more names.
def _normalize_names(values, what="username"):
    if isinstance(values, str):
        items, single = [values], True
    elif isinstance(values, (list, tuple)):
        if not values:
            raise ValueError(f"At least one {what} must be provided.")
        items, single = list(values), False
    else:
        raise TypeError(f"{what}s must be a string or a list of strings.")

    cleaned = []
    seen = set()
    for value in items:
        if not isinstance(value, str):
            raise TypeError(f"Every {what} must be a string, got {type(value).__name__}.")
        value = value.strip()
        if not value:
            raise ValueError(f"A {what} cannot be empty.")
        if value not in seen:
            seen.add(value)
            cleaned.append(value)
    return cleaned, single


# Determines whether an ArcGIS response confirms success.
def _ok(response):
    if response is True:
        return True
    if isinstance(response, dict):
        return response.get("success") is True or response.get("status") == "success"
    return False


# Extracts a readable failure reason from an ArcGIS response.
def _reason(response):
    if isinstance(response, dict):
        error = response.get("error")
        if isinstance(error, dict):
            return error.get("message") or str(error)
        return response.get("message") or error or str(response)
    return f"Unexpected response: {response!r}"


# Returns the user's disabled state when it is known.
def _is_disabled(user):
    value = user.get("disabled")
    return value if isinstance(value, bool) else None


# Looks up one user and rejects results with a different username.
def _lookup_user(gis, username, outside_org=False):
    name = username.strip()
    try:
        user = gis.users.get(name, outside_org=outside_org)
    except Exception as exc:
        raise UserLookupError(f"Could not look up '{name}': {exc}") from exc
    if user is None:
        return None
    found = user.get("username", "")
    return user if found.casefold() == name.casefold() else None


# Searches organization users for an exact username match.
def _search_user(gis, username):
    name = username.strip()
    safe_name = name.replace('"', "")
    users = gis.users.search(query=f'username:"{safe_name}"', max_users=25)
    return next(
        (user for user in users if user.get("username", "").casefold() == name.casefold()),
        None,
    )


# Resolves a user directly, then optionally falls back to exact search.
def _find_user(gis, username, use_search_fallback=True):
    if not isinstance(username, str) or not username.strip():
        raise ValueError("A valid username must be provided.")
    user = _lookup_user(gis, username)
    if user is None and use_search_fallback:
        user = _search_user(gis, username)
    return user


# Checks whether a requested username is the authenticated account.
def _is_self(me, username):
    return me is not None and me.get("username", "").casefold() == username.casefold()


# Formats one user enable-or-disable result.
def _status_row(username, success, status, message):
    return {"username": username, "success": success, "status": status, "message": message}


# Enables or disables users after checking privileges and current status.
def _set_user_status(gis, users, enabled):
    if not isinstance(enabled, bool):
        raise TypeError("enabled must be a Boolean.")
    me = _require_privileges(gis, "portal:admin:disableUsers")
    names, _ = _normalize_names(users)
    action = "enable" if enabled else "disable"
    done = "enabled" if enabled else "disabled"
    desired_disabled = not enabled
    results = []

    for name in names:
        if not enabled and _is_self(me, name):
            results.append(_status_row(name, False, "blocked_self", "You cannot disable your own account."))
            continue
        try:
            user = _find_user(gis, name)
            if user is None:
                results.append(_status_row(name, False, "user_not_found", "No user with this exact username."))
                continue
            current_disabled = _is_disabled(user)
            if current_disabled is None:
                results.append(_status_row(name, False, "status_unknown", "Could not determine the user's current status."))
                continue
            if current_disabled == desired_disabled:
                results.append(_status_row(name, True, f"already_{done}", f"User is already {done}."))
                continue
            response = user.enable() if enabled else user.disable()
            if _ok(response):
                results.append(_status_row(name, True, done, f"User {done} successfully."))
            else:
                results.append(_status_row(name, False, f"{action}_failed", _reason(response)))
        except Exception as exc:
            results.append(_status_row(name, False, f"{action}_failed", str(exc)))

    failed = sum(not row["success"] for row in results)
    logger.info("%s_user: %d requested, %d failed.", action, len(results), failed)
    return {
        "success": failed == 0,
        "action": action,
        "total": len(results),
        "failed": failed,
        "results": results,
    }


# Enables one or more organization users.
def enable_user(gis, users):
    return _set_user_status(gis, users, enabled=True)


# Disables one or more organization users.
def disable_user(gis, users):
    return _set_user_status(gis, users, enabled=False)


# Selects safe summary fields from a newly created user.
def _user_summary(user):
    keys = ("username", "email", "fullName", "role", "userLicenseTypeId", "disabled")
    return {key: user.get(key) for key in keys if key in user}


# Validates and creates one ArcGIS organization user.
def _create_one(gis, data, use_defaults, agol):
    notes = []
    username = data.get("username") if isinstance(data.get("username"), str) else "unknown"

    # Builds a consistent failed-create response.
    def fail(status, message):
        return {
            "success": False,
            "username": username,
            "status": status,
            "message": message,
            "notes": notes,
            "user": None,
        }

    missing = [
        field for field in _CREATE_REQUIRED
        if not isinstance(data.get(field), str) or not data[field].strip()
    ]
    if missing:
        return fail("validation_error", f"Missing or empty required fields: {sorted(missing)}")
    unknown = set(data) - _CREATE_ALLOWED
    if unknown:
        return fail("validation_error", f"Unsupported user parameters: {sorted(unknown)}")

    params = dict(data)
    for field in _CREATE_REQUIRED:
        params[field] = params[field].strip()
    username = params["username"]
    if not 6 <= len(username) <= 24:
        return fail("validation_error", "Username must be between 6 and 24 characters.")
    if not _EMAIL_RE.fullmatch(params["email"]):
        return fail("validation_error", f"'{params['email']}' is not a valid e-mail address.")

    provider = params.get("provider", "arcgis")
    if not isinstance(provider, str) or provider.strip().lower() not in ("arcgis", "enterprise"):
        return fail("validation_error", "Provider must be 'arcgis' or 'enterprise'.")
    provider = params["provider"] = provider.strip().lower()

    role = params.get("role")
    if isinstance(role, str) and role.strip().lower() == "org_admin":
        return fail("validation_error", "Create the user with another role, then assign org_admin using update_user().")

    if provider == "enterprise":
        idp = params.get("idp_username")
        if not isinstance(idp, str) or not idp.strip():
            return fail("validation_error", "idp_username is required for Enterprise provider accounts.")
        params["idp_username"] = idp.strip()
        if params.get("password") is not None:
            return fail("validation_error", "Enterprise accounts must not specify a password.")
        params["password"] = None
    else:
        password = params.get("password")
        if password is None:
            return fail("validation_error", "A password is required for built-in ArcGIS accounts.")
        elif not isinstance(password, str) or len(password) < 8:
            return fail("validation_error", "Password must be a string of at least 8 characters.")
        params.pop("idp_username", None)

    if not use_defaults and not params.get("user_type"):
        return fail("validation_error", "user_type is required when use_defaults=False.")
    if "user_type" in params:
        if not isinstance(params["user_type"], str) or not params["user_type"].strip():
            return fail("validation_error", "user_type must be a non-empty string.")
        params["user_type"] = params["user_type"].strip()

    if params.get("groups") is not None:
        groups = params["groups"]
        if not isinstance(groups, (list, tuple)):
            return fail("validation_error", "groups must be a list or tuple of Group objects or group IDs.")
        resolved = []
        for group in groups:
            if isinstance(group, str) and group.strip():
                found = gis.groups.get(group.strip())
                if found is None:
                    return fail("validation_error", f"Group '{group.strip()}' was not found.")
                resolved.append(found)
            elif isinstance(getattr(group, "id", None), str) and group.id.strip():
                resolved.append(group)
            else:
                return fail("validation_error", "Every group must be a valid Group object or non-empty group ID.")
        params["groups"] = resolved

    if params.get("email_text") is not None:
        if agol is not True:
            return fail("validation_error", "email_text can only be used when connected to ArcGIS Online.")
        if provider == "arcgis":
            return fail(
                "validation_error",
                "ArcGIS Online email_text requires password=None; use the invitation operation when a password is required.",
            )

    try:
        existing = _lookup_user(gis, username, outside_org=True)
    except UserLookupError as exc:
        return fail("lookup_error", f"Could not check username availability: {exc}")
    if existing is not None:
        return fail("username_taken", f"Username '{username}' already exists.")

    params.setdefault("password", None)
    params["use_defaults"] = use_defaults
    try:
        created = gis.users.create(**params)
    except Exception as exc:
        logger.warning("create_user('%s') failed: %s", username, exc)
        return fail("api_error", str(exc))
    if created is None:
        return fail("api_returned_none", "The ArcGIS API returned None; the user was not confirmed as created.")

    logger.info("Created user '%s'.", username)
    return {
        "success": True,
        "username": username,
        "status": "created",
        "message": "User created successfully.",
        "notes": notes,
        "user": _user_summary(created),
    }


# Creates one or more users and reports each result.
def create_user(gis, users, use_defaults=True):
    if not isinstance(use_defaults, bool):
        raise TypeError("use_defaults must be a Boolean.")
    if isinstance(users, dict):
        records = [users]
    elif isinstance(users, (list, tuple)) and users and all(isinstance(user, dict) for user in users):
        records = list(users)
    else:
        raise TypeError("users must be a dictionary or a non-empty list of dictionaries.")

    _require_privileges(gis, "portal:admin:inviteUsers")
    agol = _is_agol(gis)
    results = []
    seen = set()
    for data in records:
        name = data.get("username")
        key = name.strip().casefold() if isinstance(name, str) else None
        if key and key in seen:
            results.append({
                "success": False,
                "username": name,
                "status": "duplicate_in_batch",
                "message": "This username appears more than once in the request.",
                "notes": [],
                "user": None,
            })
            continue
        if key:
            seen.add(key)
        results.append(_create_one(gis, data, use_defaults, agol))

    successful = sum(result["success"] for result in results)
    return {"total": len(results), "successful": successful, "failed": len(results) - successful, "results": results}


# Sends organization invitations to one or more email addresses.
def invite_user(
    gis,
    users,
    role="org_user",
    level=2,
    provider="arcgis",
    must_approve=False,
    expiration="1 Day",
    validate_email=True,
    message_text=None,
):
    emails, _ = _normalize_names(users, what="e-mail")
    unique_emails = []
    seen = set()
    for email in emails:
        key = email.casefold()
        if key not in seen:
            seen.add(key)
            unique_emails.append(email)

    if provider not in ("arcgis", "enterprise"):
        raise ValueError("provider must be 'arcgis' or 'enterprise'.")
    for name, value in (("must_approve", must_approve), ("validate_email", validate_email)):
        if not isinstance(value, bool):
            raise TypeError(f"{name} must be a Boolean.")
    if isinstance(level, bool) or not isinstance(level, int):
        raise TypeError("level must be an integer.")
    if not isinstance(role, str) or not role.strip():
        raise ValueError("role must be a non-empty string (for example 'org_user' or a role ID).")
    if message_text is not None and not isinstance(message_text, str):
        raise TypeError("message_text must be a string or None.")
    if expiration not in _EXPIRATIONS:
        raise ValueError(f"expiration must be one of {list(_EXPIRATIONS)}.")

    _require_privileges(gis, "portal:admin:inviteUsers")
    results = []
    for email in unique_emails:
        if not _EMAIL_RE.fullmatch(email):
            results.append({"success": False, "email": email, "status": "invalid_email", "message": "Not a valid e-mail address."})
            continue
        try:
            response = gis.users.invite(
                email=email,
                role=role.strip(),
                level=level,
                provider=provider,
                must_approve=must_approve,
                expiration=expiration,
                validate_email=validate_email,
                message_text=message_text,
            )
        except Exception as exc:
            logger.warning("invite_user('%s') failed: %s", email, exc)
            results.append({"success": False, "email": email, "status": "api_error", "message": str(exc)})
            continue
        if _ok(response):
            results.append({"success": True, "email": email, "status": "invited", "message": "Invitation sent."})
        else:
            results.append({
                "success": False,
                "email": email,
                "status": "invite_failed",
                "message": f"The API did not confirm the invitation ({_reason(response)}).",
            })

    successful = sum(row["success"] for row in results)
    return {"total": len(results), "successful": successful, "failed": len(results) - successful, "results": results}


# Retrieves the organization invitation manager when available.
def _org_invitation_manager(gis):
    try:
        manager = gis.users.invitations
        if manager is None:
            return None, "The organization invitation manager is unavailable."
        return manager, None
    except Exception as exc:
        return None, str(exc)


# Lists invitations or retrieves one invitation by ID.
def get_user_invitations(gis, invitation_id=None):
    if invitation_id is not None:
        if not isinstance(invitation_id, str) or not invitation_id.strip():
            raise ValueError("invitation_id must be a non-empty string.")
        invitation_id = invitation_id.strip()
    _require_privileges(gis, "portal:admin:inviteUsers")

    manager, problem = _org_invitation_manager(gis)
    if manager is None:
        if _is_agol(gis) is False:
            return {
                "success": False,
                "status": "unsupported",
                "message": "Organization invitations are not supported on ArcGIS Enterprise.",
                "total": 0,
                "invitations": [],
            }
        return {"success": False, "status": "api_error", "message": problem, "total": 0, "invitations": []}

    try:
        if invitation_id is not None:
            try:
                found = manager.get(invitation_id)
                if isinstance(found, dict) and found and "error" not in found:
                    return {"success": True, "status": "ok", "total": 1, "invitations": [found]}
            except Exception:
                logger.debug("Invitation lookup by ID failed; trying the full list.", exc_info=True)
            for invitation in manager.list():
                data = _to_dict(invitation)
                if data.get("id") == invitation_id:
                    return {"success": True, "status": "ok", "total": 1, "invitations": [data]}
            return {
                "success": False,
                "status": "invitation_not_found",
                "message": f"No invitation with ID '{invitation_id}'.",
                "total": 0,
                "invitations": [],
            }
        invitations = [_to_dict(invitation) for invitation in manager.list()]
        return {"success": True, "status": "ok", "total": len(invitations), "invitations": invitations}
    except Exception as exc:
        logger.warning("get_user_invitations failed: %s", exc)
        return {"success": False, "status": "api_error", "message": str(exc), "total": 0, "invitations": []}


# Validates and trims a required non-empty text value.
def _validate_text(value, field):
    if not isinstance(value, str):
        raise TypeError(f"'{field}' must be a string.")
    value = value.strip()
    if not value:
        raise ValueError(f"'{field}' cannot be empty.")
    return value


# Validates a thumbnail URL or supported local image file.
def _validate_thumbnail(value):
    value = _validate_text(value, "thumbnail")
    parsed = urlsplit(value)
    if parsed.scheme.lower() in ("http", "https"):
        if not parsed.netloc:
            raise ValueError("thumbnail must be a valid HTTP or HTTPS URL.")
        return value
    if parsed.scheme and len(parsed.scheme) > 1:
        raise ValueError("thumbnail must be a valid HTTP or HTTPS URL.")
    if not os.path.isfile(value):
        raise ValueError(f"thumbnail file not found: {value}")
    if not value.lower().endswith((".png", ".gif", ".jpg", ".jpeg")):
        raise ValueError("thumbnail must be a PNG, GIF or JPEG file.")
    if os.path.getsize(value) > 1024 * 1024:
        raise ValueError("thumbnail must be 1 MB or smaller.")
    return value


# Validates profile and organization changes before an update.
def _validate_user_changes(changes):
    if not isinstance(changes, dict):
        raise TypeError("changes must be a dictionary.")
    if not changes:
        raise ValueError("At least one property must be provided.")
    unknown = set(changes) - set(_PROFILE_FIELDS) - set(_ORG_FIELDS)
    if unknown:
        raise ValueError(f"Unsupported update properties: {sorted(unknown)}")
    out = dict(changes)

    text_fields = (
        "access", "first_name", "last_name", "fullname", "email", "culture",
        "culture_format", "region", "user_type", "description",
    )
    for field in text_fields:
        if field in out:
            if not isinstance(out[field], str):
                raise TypeError(f"'{field}' must be a string.")
            out[field] = out[field].strip()
            if field != "description" and not out[field]:
                raise ValueError(f"'{field}' cannot be empty.")

    if "access" in out:
        out["access"] = out["access"].lower()
        if out["access"] not in ("private", "org", "public"):
            raise ValueError("'access' must be 'private', 'org' or 'public'.")
    if "preferred_view" in out:
        value = out["preferred_view"]
        if value is not None:
            value = _validate_text(value, "preferred_view")
            if value.lower() not in ("web", "gis"):
                raise ValueError("'preferred_view' must be 'Web', 'GIS' or None.")
            out["preferred_view"] = "Web" if value.lower() == "web" else "GIS"
    if "email" in out and not _EMAIL_RE.fullmatch(out["email"]):
        raise ValueError(f"'{out['email']}' is not a valid e-mail address.")
    if "tags" in out:
        tags = out["tags"]
        if isinstance(tags, str):
            tags = [tag.strip() for tag in tags.split(",") if tag.strip()]
        if not isinstance(tags, (list, tuple)):
            raise TypeError("'tags' must be a list, tuple or comma-separated string.")
        if not all(isinstance(tag, str) and tag.strip() for tag in tags):
            raise ValueError("Every tag must be a non-empty string.")
        out["tags"] = [tag.strip() for tag in tags]
    if "categories" in out:
        categories = out["categories"]
        if not isinstance(categories, (list, tuple)):
            raise TypeError("'categories' must be a list or tuple.")
        if not all(isinstance(category, str) and category.strip() for category in categories):
            raise ValueError("Every category must be a non-empty string.")
        out["categories"] = [category.strip() for category in categories]
    if "culture" in out:
        if not re.fullmatch(r"[A-Za-z]{2}(?:-[A-Za-z]{2})?", out["culture"]):
            raise ValueError("'culture' must be a two-letter language code or a language-region code.")
        parts = out["culture"].split("-")
        out["culture"] = f"{parts[0].lower()}-{parts[1].upper()}" if len(parts) == 2 else parts[0].lower()
    if "region" in out:
        if not re.fullmatch(r"[A-Za-z]{2}", out["region"]):
            raise ValueError("'region' must be a two-letter country code.")
        out["region"] = out["region"].upper()
    if "thumbnail" in out:
        out["thumbnail"] = _validate_thumbnail(out["thumbnail"])
    if "role" in out:
        role = out["role"]
        if isinstance(role, str):
            out["role"] = _validate_text(role, "role")
        elif not isinstance(getattr(role, "role_id", None), str):
            raise TypeError("'role' must be a role name/ID or an ArcGIS Role object.")
    if "user_type" in out:
        out["user_type"] = _validate_text(out["user_type"], "user_type")
    if "level" in out:
        level = out["level"]
        if isinstance(level, bool) or not isinstance(level, int):
            raise TypeError("'level' must be an integer.")
        if level not in (1, 2):
            raise ValueError("'level' must be 1 or 2.")
    if "user_type" in out and "level" in out:
        raise ValueError("Provide either 'user_type' or 'level', not both.")
    return out


# Applies validated profile, role, user-type, and level changes.
def _apply_user_changes(user, changes, me):
    if user is None:
        raise ValueError("A valid User object must be provided.")
    results = []

    # Runs one ArcGIS update only when its privilege is present.
    def run(operation, privilege, call):
        if not _has_privileges(me, (privilege,)):
            results.append({
                "operation": operation,
                "success": False,
                "message": f"Missing required ArcGIS privilege '{privilege}'.",
            })
            return False
        try:
            response = call()
        except Exception as exc:
            results.append({"operation": operation, "success": False, "message": str(exc)})
            return False
        success = _ok(response)
        results.append({
            "operation": operation,
            "success": success,
            "message": "Updated." if success else _reason(response),
        })
        return success

    profile = {field: changes[field] for field in _PROFILE_FIELDS if field in changes}
    if profile:
        run("profile", "portal:admin:updateUsers", lambda: user.update(**profile))

    has_type = "user_type" in changes
    has_role = "role" in changes

    # Updates the user's license type.
    def update_type(operation):
        return run(
            operation,
            "portal:admin:manageLicenses",
            lambda: user.update_license_type(changes["user_type"]),
        )

    # Updates the user's organization role.
    def update_role():
        return run("role", "portal:admin:changeUserRoles", lambda: user.update_role(changes["role"]))

    if has_type and has_role:
        if (
            _has_privileges(me, ("portal:admin:manageLicenses",))
            and _has_privileges(me, ("portal:admin:changeUserRoles",))
        ):
            if update_type("user_type"):
                update_role()
            else:
                if update_role():
                    update_type("user_type_retry")
        else:
            update_type("user_type")
            update_role()
    elif has_type:
        update_type("user_type")
    elif has_role:
        update_role()
    if "level" in changes:
        run("level", "portal:admin:updateUsers", lambda: user.update_level(changes["level"]))

    successful = sum(row["success"] for row in results)
    failed = len(results) - successful
    return {
        "username": user.get("username"),
        "total_operations": len(results),
        "successful": successful,
        "failed": failed,
        "success": failed == 0,
        "results": results,
    }


# Resolves a user and applies validated changes.
def update_user(gis, username, changes):
    username = _validate_text(username, "username")
    validated = _validate_user_changes(changes)
    me = _authenticated_user(gis)

    if _is_self(me, username) and "role" in validated:
        role = validated["role"]
        if not (isinstance(role, str) and role.casefold() == "org_admin"):
            return {
                "success": False,
                "status": "blocked_self",
                "username": username,
                "message": "You cannot change your own role away from the built-in organization administrator role.",
                "total_operations": 0,
                "successful": 0,
                "failed": 0,
                "results": [],
            }

    try:
        user = _find_user(gis, username)
    except UserLookupError as exc:
        return {
            "success": False,
            "status": "lookup_error",
            "username": username,
            "message": str(exc),
            "total_operations": 0,
            "successful": 0,
            "failed": 0,
            "results": [],
        }
    if user is None:
        return {
            "success": False,
            "status": "user_not_found",
            "username": username,
            "message": "No user with this exact username.",
            "total_operations": 0,
            "successful": 0,
            "failed": 0,
            "results": [],
        }

    result = _apply_user_changes(user, validated, me)
    if result["success"]:
        result["status"] = "updated"
    elif result["successful"] > 0:
        result["status"] = "partially_updated"
    else:
        result["status"] = "update_failed"
    return result


# Validates a folder name before using the ArcGIS content manager.
def _validate_folder_name(folder_name):
    return _validate_text(folder_name, "folder name")


# Retrieves one folder owned by a user.
def get_user_folder(gis, user, folder_name):
    if gis is None:
        raise ValueError("A connected GIS object is required.")
    if user is None or not getattr(user, "username", None):
        raise ValueError("A valid User object must be provided.")
    name = _validate_folder_name(folder_name)
    return gis.content.folders.get(folder=name, owner=user)


# Retrieves or creates a folder owned by a user.
def create_user_folder(gis, user, folder_name):
    if gis is None:
        raise ValueError("A connected GIS object is required.")
    if user is None or not getattr(user, "username", None):
        raise ValueError("A valid User object must be provided.")
    name = _validate_folder_name(folder_name)
    manager = gis.content.folders
    existing = manager.get(folder=name, owner=user)
    if existing is not None:
        return existing
    try:
        supports_exist_ok = "exist_ok" in inspect.signature(manager.create).parameters
    except (TypeError, ValueError):
        supports_exist_ok = False
    try:
        if supports_exist_ok:
            return manager.create(folder=name, owner=user, exist_ok=True)
        return manager.create(folder=name, owner=user)
    except Exception:
        existing = manager.get(folder=name, owner=user)
        if existing is not None:
            return existing
        raise


# Finds or creates the matching folder for a reassignment.
def get_reassigned_folder(gis, target_user, source_folder_name):
    return create_user_folder(gis, target_user, source_folder_name)


# Validates and returns distinct source and target usernames.
def _check_pair(source_user, target_user):
    if source_user is None or target_user is None:
        raise ValueError("Valid source and target User objects must be provided.")
    src = getattr(source_user, "username", None)
    dst = getattr(target_user, "username", None)
    if not isinstance(src, str) or not src.strip():
        raise ValueError("The source user must have a valid username.")
    if not isinstance(dst, str) or not dst.strip():
        raise ValueError("The target user must have a valid username.")
    src, dst = src.strip(), dst.strip()
    if src.casefold() == dst.casefold():
        raise ValueError("Source and target users must be different.")
    return src, dst


# Extracts a readable reassignment failure message.
def _reassignment_message(details):
    if isinstance(details, dict):
        for key in ("message", "reason", "error"):
            value = details.get(key)
            if isinstance(value, str) and value.strip():
                return value
            if isinstance(value, dict):
                return _reassignment_message(value)
        return str(details)
    return str(details)


# Checks permissions and reassigns one item to another user.
def reassign_user_item(item, source_user, target_user, target_folder=None):
    if item is None:
        raise ValueError("A valid Item object must be provided.")
    src, dst = _check_pair(source_user, target_user)
    if target_folder is not None:
        target_folder = _validate_folder_name(target_folder)
    item_id = getattr(item, "id", None)
    base = {
        "item_id": item_id,
        "item_title": getattr(item, "title", None),
        "source_user": src,
        "target_user": dst,
        "target_folder": target_folder,
    }

    # Formats a reassignment result with item and user details.
    def out(success, status, message, **extra):
        return {"success": success, "status": status, "message": message, **base, **extra}

    owner = getattr(item, "owner", None)
    if not isinstance(owner, str) or not owner.strip():
        return out(False, "api_error", "Could not determine the item's current owner.")
    if owner.casefold() == dst.casefold():
        return out(True, "already_reassigned", "Item already belongs to the target user.")
    if owner.casefold() != src.casefold():
        return out(False, "owner_mismatch", f"Item is owned by '{owner}', not '{src}'.")
    try:
        check = item.can_reassign(target_user)
        if not isinstance(check, tuple) or len(check) != 2:
            return out(False, "api_error", f"can_reassign returned an unexpected value: {check!r}")
        allowed, details = check
        if not isinstance(allowed, bool) or not isinstance(details, dict):
            return out(False, "api_error", f"can_reassign returned an unexpected response: {check!r}")
        if not allowed:
            return out(False, "not_reassignable", _reassignment_message(details), details=details)
        response = item.reassign_to(target_owner=target_user, target_folder=target_folder)
    except Exception as exc:
        logger.exception("Reassigning item '%s' failed.", item_id)
        return out(False, "api_error", str(exc))
    if _ok(response):
        logger.info("Item '%s' reassigned from %s to %s.", item_id, src, dst)
        return out(True, "reassigned", "Item reassigned successfully.")
    return out(False, "reassignment_failed", f"reassign_to did not confirm success: {_reason(response)}")


# Checks permissions and reassigns one group to another user.
def reassign_user_group(group, source_user, target_user, gis=None):
    if group is None:
        raise ValueError("A valid Group object must be provided.")
    src, dst = _check_pair(source_user, target_user)
    group_id = getattr(group, "id", None)
    base = {
        "group_id": group_id,
        "group_title": getattr(group, "title", None),
        "source_user": src,
        "target_user": dst,
    }

    # Formats a group reassignment result.
    def out(success, status, message):
        return {"success": success, "status": status, "message": message, **base}

    owner = getattr(group, "owner", None)
    if not isinstance(owner, str) or not owner.strip():
        return out(False, "api_error", "Could not determine the group's current owner.")
    if owner.casefold() == dst.casefold():
        return out(True, "already_reassigned", "Group already belongs to the target user.")
    if owner.casefold() != src.casefold():
        return out(False, "owner_mismatch", f"Group is owned by '{owner}', not '{src}'.")
    if gis is not None:
        try:
            me = _authenticated_user(gis)
            if owner.casefold() != str(me.get("username", "")).casefold():
                _require_privileges(gis, "portal:admin:reassignGroups")
        except ArcGISPrivilegeError as exc:
            return out(False, "permission_denied", str(exc))
    try:
        response = group.reassign_to(target_owner=target_user)
    except Exception as exc:
        logger.exception("Reassigning group '%s' failed.", group_id)
        return out(False, "api_error", str(exc))
    if _ok(response):
        logger.info("Group '%s' reassigned from %s to %s.", group_id, src, dst)
        return out(True, "reassigned", "Group reassigned successfully.")
    return out(False, "reassignment_failed", f"reassign_to did not confirm success: {_reason(response)}")


# Collects distinct root-folder and named-folder items.
def _collect_user_items(user):
    found = {}
    for item in user.items(folder=None, max_items=-1):
        found[item.id] = (item, None)
    for folder in user.folders:
        data = _to_dict(folder)
        name = data.get("title") or data.get("name")
        if not isinstance(name, str) or not name.strip():
            continue
        name = name.strip()
        for item in user.items(folder=folder, max_items=-1):
            found.setdefault(item.id, (item, name))
    return list(found.values())


# Validates item or group reassignment actions.
def _validate_actions(actions, label, source_name):
    if not isinstance(actions, dict):
        raise TypeError(f"{label} must be a dictionary.")
    for resource_id, details in actions.items():
        if not isinstance(resource_id, str) or not resource_id.strip():
            raise ValueError(f"{label}: IDs must be non-empty strings.")
        if not isinstance(details, dict):
            raise TypeError(f"{label}['{resource_id}'] must be a dictionary.")
        action = details.get("action")
        if action not in ("reassign", "delete"):
            raise ValueError(f"{label}['{resource_id}']: 'action' must be 'reassign' or 'delete'.")
        if action == "reassign":
            target = details.get("target_user")
            if not isinstance(target, str) or not target.strip():
                raise ValueError(f"{label}['{resource_id}']: a valid target_user is required.")
            if target.strip().casefold() == source_name.casefold():
                raise ValueError(f"{label}['{resource_id}']: source and target users must be different.")


# Builds a consistent result when content reassignment cannot start.
def _content_reassignment_result(source_name, status, message=None):
    return {
        "success": False,
        "status": status,
        "message": message,
        "source_user": source_name,
        "items": [],
        "groups": [],
        "unmatched": [],
        "summary": {"total": 0, "successful": 0, "failed": 0, "pending_deletion": 0},
    }


# Reassigns selected items and groups and summarizes operation results.
def reassign_user_content(gis, source_user, item_actions, group_actions):
    if isinstance(source_user, str):
        source_name = source_user.strip()
        if not source_name:
            raise ValueError("A valid source username must be provided.")
    else:
        source_name = getattr(source_user, "username", None)
        if not isinstance(source_name, str) or not source_name.strip():
            raise ValueError("A valid source User object must be provided.")
        source_name = source_name.strip()

    _validate_actions(item_actions, "item_actions", source_name)
    _validate_actions(group_actions, "group_actions", source_name)
    if isinstance(source_user, str):
        try:
            source_user = _find_user(gis, source_name)
        except Exception as exc:
            logger.exception("Source user lookup failed: %s", source_name)
            return _content_reassignment_result(source_name, "api_error", f"Could not look up the source user: {exc}")
        if source_user is None:
            return _content_reassignment_result(source_name, "source_user_not_found", f"Source user '{source_name}' was not found.")

    targets = {}
    missing = []
    for detail in list(item_actions.values()) + list(group_actions.values()):
        if detail["action"] != "reassign":
            continue
        name = detail["target_user"].strip()
        key = name.casefold()
        if key in targets:
            continue
        try:
            target = _find_user(gis, name)
        except Exception as exc:
            logger.exception("Target user lookup failed: %s", name)
            return _content_reassignment_result(source_name, "api_error", f"Could not look up target user '{name}': {exc}. Nothing was changed.")
        if target is None:
            missing.append(name)
        else:
            targets[key] = target
    if missing:
        return _content_reassignment_result(
            source_name,
            "target_user_not_found",
            f"Target user(s) not found: {sorted(set(missing))}. Nothing was changed.",
        )

    try:
        item_inventory = {item.id: (item, folder) for item, folder in _collect_user_items(source_user)}
        group_inventory = {
            group.id: group
            for group in source_user.groups
            if (group.owner or "").casefold() == source_name.casefold()
        }
    except Exception as exc:
        logger.exception("Could not retrieve source user inventory: %s", source_name)
        return _content_reassignment_result(
            source_name,
            "inventory_error",
            f"Could not retrieve the source user's complete inventory: {exc}. Nothing was changed.",
        )

    result = {
        "success": True,
        "status": "completed",
        "message": None,
        "source_user": source_name,
        "items": [],
        "groups": [],
        "unmatched": [],
        "summary": {},
    }
    folder_cache = {}

    for raw_id, detail in item_actions.items():
        item_id = raw_id.strip()
        if detail["action"] == "delete":
            result["items"].append({
                "item_id": item_id,
                "status": "pending_deletion",
                "message": "Use the console's existing item deletion flow to delete this item.",
            })
            continue
        target = targets[detail["target_user"].strip().casefold()]
        entry = item_inventory.get(item_id)
        if entry is None:
            try:
                fresh = gis.content.get(item_id)
            except Exception as exc:
                result["items"].append({"success": False, "status": "api_error", "item_id": item_id, "message": str(exc)})
                continue
            if fresh is not None and (fresh.owner or "").casefold() == target.username.casefold():
                result["items"].append({"success": True, "status": "already_reassigned", "item_id": item_id, "message": "Item already belongs to the target user."})
            else:
                result["items"].append({
                    "success": False,
                    "status": "item_not_found",
                    "item_id": item_id,
                    "message": f"No item with this ID was found in the inventory of '{source_name}'.",
                })
                result["unmatched"].append(item_id)
            continue

        _, source_folder = entry
        try:
            fresh = gis.content.get(item_id)
            if fresh is None:
                row = {"success": False, "status": "item_not_found", "item_id": item_id, "message": "The item could not be retrieved."}
                result["unmatched"].append(item_id)
            elif (fresh.owner or "").casefold() == target.username.casefold():
                row = {"success": True, "status": "already_reassigned", "item_id": item_id, "message": "Item already belongs to the target user."}
            else:
                target_folder = None
                if source_folder:
                    key = (target.username.casefold(), source_folder)
                    if key not in folder_cache:
                        folder_cache[key] = get_reassigned_folder(gis, target, source_folder)
                    target_folder = folder_cache[key].name
                row = reassign_user_item(fresh, source_user, target, target_folder=target_folder)
        except Exception as exc:
            logger.exception("Item '%s' reassignment failed.", item_id)
            row = {"success": False, "status": "api_error", "item_id": item_id, "message": str(exc)}
        row["source_folder"] = source_folder
        result["items"].append(row)

    for raw_id, detail in group_actions.items():
        group_id = raw_id.strip()
        if detail["action"] == "delete":
            result["groups"].append({
                "group_id": group_id,
                "status": "pending_deletion",
                "message": "Group deletion is not implemented in the supplied notebook functions.",
            })
            continue
        target = targets[detail["target_user"].strip().casefold()]
        group = group_inventory.get(group_id)
        if group is None:
            try:
                fresh_group = gis.groups.get(group_id)
            except Exception as exc:
                result["groups"].append({"success": False, "status": "api_error", "group_id": group_id, "message": str(exc)})
                continue
            if fresh_group is not None and (fresh_group.owner or "").casefold() == target.username.casefold():
                result["groups"].append({"success": True, "status": "already_reassigned", "group_id": group_id, "message": "Group already belongs to the target user."})
            else:
                result["groups"].append({
                    "success": False,
                    "status": "group_not_found",
                    "group_id": group_id,
                    "message": f"No group with this ID was found in the owned groups of '{source_name}'.",
                })
                result["unmatched"].append(group_id)
            continue
        try:
            row = reassign_user_group(group, source_user, target, gis=gis)
        except Exception as exc:
            logger.exception("Group '%s' reassignment failed.", group_id)
            row = {"success": False, "status": "api_error", "group_id": group_id, "message": str(exc)}
        result["groups"].append(row)

    rows = result["items"] + result["groups"]
    result["summary"] = {
        "total": len(rows),
        "successful": sum(row.get("success") is True for row in rows),
        "failed": sum(row.get("success") is False for row in rows),
        "pending_deletion": sum(row.get("status") == "pending_deletion" for row in rows),
    }
    failed = result["summary"]["failed"]
    pending = result["summary"]["pending_deletion"]
    result["success"] = failed == 0 and pending == 0
    if failed:
        result["status"] = "completed_with_errors"
    elif pending:
        result["status"] = "completed_with_pending_deletion"
    logger.info("Content reassignment for '%s': %s", source_name, result["summary"])
    return result


# Converts an application bundle into validated metadata.
def _bundle_info(bundle):
    properties = getattr(bundle, "properties", None)
    if properties is None:
        raise RuntimeError("Could not read bundle properties.")
    try:
        properties = dict(properties)
    except Exception as exc:
        raise RuntimeError(f"Could not convert bundle properties: {exc}") from exc
    bundle_id = properties.get("id")
    bundle_name = properties.get("name") or bundle_id
    if not isinstance(bundle_id, str) or not bundle_id.strip():
        raise RuntimeError("A bundle has no valid ID.")
    return {"id": bundle_id.strip(), "name": bundle_name, "properties": properties}


# Retrieves the target user's inventory and assigned bundles.
def get_user_deletion_inventory(gis, username):
    _authenticated_user(gis)
    if not isinstance(username, str) or not username.strip():
        raise ValueError("A valid username must be provided.")
    source_user = _find_user(gis, username.strip())
    if source_user is None:
        raise ValueError(f"No organization user named '{username.strip()}' was found.")
    inventory = user_inventory.get_user_inventory_for_user(source_user)
    try:
        bundles = [_bundle_info(bundle) for bundle in source_user.bundles]
    except Exception as exc:
        raise RuntimeError(f"Could not inspect application bundles: {exc}") from exc
    inventory["bundles"] = [
        {"bundle_id": bundle["id"], "bundle_name": bundle["name"]}
        for bundle in bundles
    ]
    return inventory


# Returns normalized usernames assigned to an application bundle.
def _bundle_assigned_usernames(bundle):
    try:
        assigned_users = bundle.users
    except Exception as exc:
        raise RuntimeError(f"Could not retrieve users assigned to bundle: {exc}") from exc
    usernames = set()
    for assigned_user in assigned_users:
        if isinstance(assigned_user, str):
            username = assigned_user
        elif isinstance(assigned_user, dict):
            username = assigned_user.get("username")
        else:
            username = getattr(assigned_user, "username", None)
        if not isinstance(username, str) or not username.strip():
            raise RuntimeError("The bundle's assigned-user list contains an unrecognized user entry.")
        usernames.add(username.strip().casefold())
    return usernames


# Validates the requested transfer or revocation for every bundle.
def _validate_bundle_actions(bundle_infos, bundle_actions, target_username):
    if bundle_actions is None:
        bundle_actions = {}
    if not isinstance(bundle_actions, dict):
        raise TypeError("bundle_actions must be a dictionary.")
    known_ids = {info["id"] for info in bundle_infos}
    supplied_ids = set(bundle_actions)
    unknown_ids = supplied_ids - known_ids
    missing_ids = known_ids - supplied_ids
    if unknown_ids:
        raise ValueError(f"Unknown bundle ID(s): {sorted(unknown_ids)}")
    if missing_ids:
        raise ValueError(
            "An action is required for every assigned bundle. "
            f"Missing bundle ID(s): {sorted(missing_ids)}"
        )
    validated = {}
    for bundle_id, details in bundle_actions.items():
        if not isinstance(details, dict):
            raise TypeError(f"Action for bundle '{bundle_id}' must be a dictionary.")
        action = details.get("action")
        if action not in ("transfer", "revoke"):
            raise ValueError(f"Bundle '{bundle_id}' action must be 'transfer' or 'revoke'.")
        if action == "transfer" and target_username is None:
            raise ValueError(f"Bundle '{bundle_id}' cannot be transferred because no receiving user was provided.")
        validated[bundle_id] = action
    return validated


# Applies and verifies each requested application-bundle action.
def _process_user_bundles(bundle_infos, bundle_actions, source_user, target_user):
    source_username = source_user.username
    target_username = target_user.username if target_user is not None else None
    results = []
    for info in bundle_infos:
        bundle = info["object"]
        bundle_id = info["id"]
        action = bundle_actions[bundle_id]
        result = {
            "bundle_id": bundle_id,
            "bundle_name": info["name"],
            "action": action,
            "success": False,
            "status": None,
            "message": None,
        }
        try:
            assigned = _bundle_assigned_usernames(bundle)
            source_key = source_username.casefold()
            if source_key not in assigned:
                result.update({"status": "source_not_assigned", "message": "The source user is not currently assigned this bundle."})
                results.append(result)
                continue
            if action == "transfer":
                target_key = target_username.casefold()
                if target_key not in assigned:
                    response = bundle.assign([target_user])
                    if not _ok(response):
                        result.update({
                            "status": "assignment_failed",
                            "message": f"The bundle assignment to the receiving user was not confirmed ({_reason(response)}).",
                        })
                        results.append(result)
                        continue
                assigned = _bundle_assigned_usernames(bundle)
                if target_key not in assigned:
                    result.update({
                        "status": "assignment_verification_failed",
                        "message": "The receiving user's bundle assignment could not be verified. The source assignment was not revoked.",
                    })
                    results.append(result)
                    continue
            response = bundle.revoke([source_user])
            if not _ok(response):
                result.update({
                    "status": "revocation_failed",
                    "message": f"The source user's bundle revocation was not confirmed ({_reason(response)}).",
                })
                results.append(result)
                continue
            assigned = _bundle_assigned_usernames(bundle)
            if source_key in assigned:
                result.update({"status": "revocation_verification_failed", "message": "The source user is still assigned this bundle."})
                results.append(result)
                continue
            if action == "transfer" and target_key not in assigned:
                result.update({
                    "status": "target_assignment_lost",
                    "message": "The source assignment was revoked, but the receiving user's assignment could not be verified.",
                })
                results.append(result)
                continue
            result.update({
                "success": True,
                "status": "transferred" if action == "transfer" else "revoked",
                "message": "Bundle action completed and verified.",
            })
        except Exception as exc:
            result.update({"status": "api_error", "message": str(exc)})
        results.append(result)
    return results


# Deletes owned groups and verifies their removal.
def _delete_owned_groups(gis, source_user):
    source_name = source_user.username
    try:
        groups = [
            group for group in source_user.groups
            if (getattr(group, "owner", None) or "").casefold() == source_name.casefold()
        ]
    except Exception as exc:
        return [{
            "success": False,
            "status": "inventory_error",
            "message": f"Could not inspect owned groups: {exc}",
        }]

    results = []
    try:
        me = _authenticated_user(gis)
    except Exception as exc:
        return [{
            "success": False,
            "status": "permission_denied",
            "message": str(exc),
        }]
    if groups and not _has_privileges(me, ("portal:admin:deleteGroups",)):
        return [
            {
                "group_id": getattr(group, "id", None),
                "group_title": getattr(group, "title", None),
                "success": False,
                "status": "permission_denied",
                "message": "Missing required ArcGIS privilege 'portal:admin:deleteGroups'.",
            }
            for group in groups
        ]
    for group in groups:
        group_id = getattr(group, "id", None)
        row = {
            "group_id": group_id,
            "group_title": getattr(group, "title", None) or group_id,
            "success": False,
        }
        if not isinstance(group_id, str) or not group_id:
            row.update({"status": "invalid_group", "message": "The owned group has no valid ID."})
            results.append(row)
            continue
        try:
            response = group.delete()
            if not _ok(response):
                row.update({"status": "delete_failed", "message": _reason(response)})
                results.append(row)
                continue
            if gis.groups.get(group_id) is not None:
                row.update({
                    "status": "verification_failed",
                    "message": "The ArcGIS API reported success, but the group is still present.",
                })
                results.append(row)
                continue
            row.update({"success": True, "status": "deleted", "message": "Group deletion verified."})
        except Exception as exc:
            logger.exception("Deleting owned group '%s' failed.", group_id)
            row.update({"status": "delete_failed", "message": str(exc)})
        results.append(row)
    return results


# Safely deletes a user after resolving owned content and bundles.
def delete_user(gis, username, reassign_to=None, bundle_actions=None):
    if not isinstance(username, str) or not username.strip():
        raise ValueError("A valid username must be provided.")
    username = username.strip()
    me = _require_privileges(gis, "portal:admin:deleteUsers")

    # Builds a consistent user-deletion result.
    def out(success, status, message, **extra):
        payload = {
            "success": success,
            "username": username,
            "status": status,
            "message": message,
            "reassign_to": None,
            "bundles": [],
            "groups": [],
            "summary": None,
        }
        payload.update(extra)
        return payload

    if _is_self(me, username):
        return out(False, "blocked_self", "You cannot delete your own account.")
    try:
        source_user = _find_user(gis, username)
    except Exception as exc:
        return out(False, "user_lookup_error", f"Could not look up the source user: {exc}")
    if source_user is None:
        return out(False, "user_not_found", "No user with this exact username.")
    username = source_user.username

    target_user = None
    if reassign_to is not None:
        if not isinstance(reassign_to, str) or not reassign_to.strip():
            raise ValueError("reassign_to must be a valid username or None.")
        target_username = reassign_to.strip()
        if target_username.casefold() == username.casefold():
            raise ValueError("The source and receiving users must be different.")
        try:
            target_user = _find_user(gis, target_username)
        except Exception as exc:
            return out(False, "target_lookup_error", f"Could not look up the receiving user: {exc}")
        if target_user is None:
            return out(False, "target_user_not_found", "The receiving user does not exist.")

    if target_user is None:
        try:
            remaining_items = [item for item, _ in _collect_user_items(source_user)]
            remaining_groups = [
                group for group in source_user.groups
                if (group.owner or "").casefold() == username.casefold()
            ]
        except Exception as exc:
            return out(False, "inventory_error", f"Could not inspect the user's items and groups: {exc}")
        if remaining_items:
            return out(
                False,
                "deletion_blocked",
                "The user still owns items. Delete them through the dependency-aware item deletion flow or reassign them before deleting this account.",
                remaining_items=[{"item_id": item.id, "item_title": item.title} for item in remaining_items],
                remaining_groups=[{"group_id": group.id, "group_title": group.title} for group in remaining_groups],
                summary={"remaining_items": len(remaining_items), "remaining_groups": len(remaining_groups)},
            )

    try:
        bundles = list(source_user.bundles)
        bundle_infos = []
        for bundle in bundles:
            info = _bundle_info(bundle)
            info["object"] = bundle
            bundle_infos.append(info)
    except Exception as exc:
        return out(False, "bundle_inventory_error", f"Could not inspect application bundles. Deletion was not attempted: {exc}")
    if bundle_infos:
        try:
            _require_privileges(gis, "portal:admin:manageLicenses")
        except ArcGISPrivilegeError as exc:
            return out(
                False,
                "permission_denied",
                f"Application-bundle changes require an additional ArcGIS privilege. {exc}",
            )
    try:
        validated_actions = _validate_bundle_actions(
            bundle_infos,
            bundle_actions,
            target_user.username if target_user is not None else None,
        )
    except (TypeError, ValueError) as exc:
        return out(
            False,
            "invalid_bundle_actions",
            str(exc),
            assigned_bundles=[{"bundle_id": info["id"], "bundle_name": info["name"]} for info in bundle_infos],
        )

    bundle_results = _process_user_bundles(bundle_infos, validated_actions, source_user, target_user)
    failed_bundles = [result for result in bundle_results if not result["success"]]
    if failed_bundles:
        return out(
            False,
            "bundle_processing_failed",
            "One or more bundle actions failed. User deletion was stopped; review the bundle results.",
            reassign_to=target_user.username if target_user is not None else None,
            bundles=bundle_results,
            summary={"total_bundles": len(bundle_results), "successful": len(bundle_results) - len(failed_bundles), "failed": len(failed_bundles)},
        )
    try:
        remaining_bundles = list(source_user.bundles)
        if remaining_bundles:
            return out(
                False,
                "bundles_remaining",
                "The source user still has application bundles assigned. Deletion was stopped.",
                bundles=bundle_results,
                remaining_bundles=[_bundle_info(bundle) for bundle in remaining_bundles],
            )
    except Exception as exc:
        return out(
            False,
            "bundle_verification_error",
            f"Could not verify that all bundles were removed. Deletion was stopped: {exc}",
            bundles=bundle_results,
        )

    group_results = []
    if target_user is None:
        group_results = _delete_owned_groups(gis, source_user)
        failed_groups = [row for row in group_results if not row.get("success")]
        if failed_groups:
            return out(
                False,
                "group_deletion_failed",
                "Some owned groups could not be deleted or verified. The user account was not deleted; review the group results.",
                bundles=bundle_results,
                groups=group_results,
                summary={
                    "total_groups": len(group_results),
                    "successful_groups": len(group_results) - len(failed_groups),
                    "failed_groups": len(failed_groups),
                },
            )
        try:
            source_user = _find_user(gis, username)
            if source_user is None:
                return out(
                    False,
                    "user_lookup_error",
                    "The account disappeared while deleting its groups. Verify the portal before retrying.",
                    bundles=bundle_results,
                    groups=group_results,
                )
            remaining_groups = [
                group for group in source_user.groups
                if (getattr(group, "owner", None) or "").casefold() == username.casefold()
            ]
        except Exception as exc:
            return out(
                False,
                "group_verification_error",
                f"Could not verify owned-group removal. The user account was not deleted: {exc}",
                bundles=bundle_results,
                groups=group_results,
            )
        if remaining_groups:
            return out(
                False,
                "groups_remaining",
                "Owned groups remain after deletion attempts. The user account was not deleted.",
                bundles=bundle_results,
                groups=group_results,
                remaining_groups=[
                    {"group_id": group.id, "group_title": group.title}
                    for group in remaining_groups
                ],
            )

    try:
        response = source_user.delete(reassign_to=target_user.username) if target_user is not None else source_user.delete()
    except Exception as exc:
        logger.warning("delete_user('%s') failed: %s", username, exc)
        return out(
            False,
            "deletion_failed",
            f"The portal refused to delete the user: {exc}",
            reassign_to=target_user.username if target_user is not None else None,
            bundles=bundle_results,
            groups=group_results,
        )
    if not _ok(response):
        return out(
            False,
            "deletion_failed",
            f"The portal did not confirm successful deletion ({_reason(response)}).",
            reassign_to=target_user.username if target_user is not None else None,
            bundles=bundle_results,
            groups=group_results,
        )
    try:
        remaining_user = _lookup_user(gis, username, outside_org=False)
    except Exception as exc:
        return out(
            False,
            "verification_error",
            f"The portal reported deletion, but the account could not be independently verified: {exc}",
            bundles=bundle_results,
            groups=group_results,
        )
    if remaining_user is not None:
        return out(
            False,
            "verification_failed",
            "The delete operation reported success, but the user can still be retrieved. Check the portal.",
            bundles=bundle_results,
            groups=group_results,
        )

    logger.info("Deleted user '%s'.", username)
    return out(
        True,
        "deleted",
        "User deleted successfully.",
        reassign_to=target_user.username if target_user is not None else None,
        bundles=bundle_results,
        groups=group_results,
        summary={
            "items_and_groups": "transferred" if target_user is not None else "none_remaining",
            "total_bundles": len(bundle_results),
            "successful_bundles": len(bundle_results),
            "deleted_groups": sum(row.get("success") is True for row in group_results),
        },
    )


# Deletes an organization invitation and verifies the API response.
def delete_user_invitation(gis, invitation_id):
    if not isinstance(invitation_id, str) or not invitation_id.strip():
        raise ValueError("A valid invitation ID must be provided.")
    invitation_id = invitation_id.strip()
    _require_privileges(gis, "portal:admin:inviteUsers")

    # Formats an invitation-deletion result.
    def out(success, status, message):
        return {"success": success, "invitation_id": invitation_id, "status": status, "message": message}

    try:
        lookup = get_user_invitations(gis, invitation_id)
        if lookup["status"] == "unsupported":
            return out(False, "unsupported", lookup["message"])
        if lookup["status"] == "invitation_not_found":
            return out(False, "invitation_not_found", lookup["message"])
        if not lookup["success"]:
            return out(False, "api_error", lookup.get("message", "Invitation lookup failed."))
        response = gis.users.invitations.delete(invitation_id)
        if not _ok(response):
            return out(False, "deletion_failed", f"The API did not confirm deletion ({_reason(response)}).")
        logger.info("Deleted organization invitation '%s'.", invitation_id)
        return out(True, "deleted", "Organization invitation deleted successfully.")
    except Exception as exc:
        logger.warning("delete_user_invitation('%s') failed: %s", invitation_id, exc)
        return out(False, "api_error", str(exc))
