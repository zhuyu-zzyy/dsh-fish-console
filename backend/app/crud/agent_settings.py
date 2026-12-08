from sqlalchemy import select

from app.models.identity import LegacyImport, Pairing, Role, RoleVersion, Workspace
from app.utils.clock import now
from . import identity


def revision_view(version):
    return {"revision": version.revision, "origin": version.origin, "created_at": version.created_at,
            "content": version.document}


def save_version(db, role, document, origin):
    role.revision += 1
    version = RoleVersion(role_id=role.id, revision=role.revision, document=document, origin=origin, created_at=now())
    db.add(version)
    return version


def state(db):
    agent = identity.agent(db)
    home = db.get_one(Workspace, agent.home_workspace_id)
    roles = []
    source = db.get(LegacyImport, "console-v7-desktop")
    for role in db.scalars(select(Role).order_by(Role.id)):
        item = revision_view(db.get_one(RoleVersion, (role.id, role.revision)))
        original = source.scope["roles"].get(role.id) if source else None
        origin = {k: original[k] for k in ("revision", "legacy_role_revision", "legacy_private_revision")} if original else None
        roles.append({"id": role.id, "source_versions": origin, **item})
    pairing = db.get(Pairing, agent.id)
    return {"agent": {"id": agent.id, "name": agent.name, "enabled": agent.enabled, "revision": agent.revision,
                      "role_id": agent.role_id},
            "home": {"id": home.id, "name": home.name, "session_id": home.home_room_id, "enabled": home.enabled},
            "roles": roles, "owner_bound": agent.owner_id is not None,
            "pairing_until": pairing.expires_at if pairing and pairing.expires_at > now() else None}


def versions(db, role_id, number=None):
    if not db.get(Role, role_id):
        raise KeyError(role_id)
    if number is not None:
        row = db.get(RoleVersion, (role_id, number))
        if not row:
            raise KeyError(role_id)
        return revision_view(row)
    return [{"revision": r, "origin": o, "created_at": t} for r, o, t in db.execute(
        select(RoleVersion.revision, RoleVersion.origin, RoleVersion.created_at)
        .where(RoleVersion.role_id == role_id).order_by(RoleVersion.revision.desc()))]


def role_for_edit(db, role_id):
    role = db.get(Role, role_id)
    if not role:
        raise KeyError(role_id)
    return role


def configure_home(db, agent, name, enabled):
    home = db.get_one(Workspace, agent.home_workspace_id)
    home.name, home.enabled = name, enabled


def issue_pairing(db, agent_id, app_id, digest, expires_at):
    db.merge(Pairing(agent_id=agent_id, app_id=app_id, digest=digest, expires_at=expires_at))


def pairing(db, agent_id):
    return db.get(Pairing, agent_id)


def clear_pairing(db, agent_id):
    if pending := pairing(db, agent_id):
        db.delete(pending)
