from datetime import timedelta
import hashlib
import secrets

from app.crud import agent_settings, delegations, identity
from app.utils.clock import now


class SettingsConflict(ValueError):
    pass


def check_version(current, expected):
    if current != expected:
        raise SettingsConflict("配置已经变化，请刷新查看后再保存。")





class AgentSettings:
    def __init__(self, sessions, qq_app_id):
        self.sessions = sessions
        self.qq_app_id = qq_app_id

    def state(self):
        with self.sessions() as db:
            return agent_settings.state(db)

    def versions(self, role_id, number=None):
        with self.sessions() as db:
            return agent_settings.versions(db, role_id, number)

    def update_role(self, role_id, update):
        with self.sessions.begin() as db:
            identity.agent(db, edit=True)
            role = agent_settings.role_for_edit(db, role_id)
            check_version(role.revision, update.revision)
            version = agent_settings.save_version(db, role, update.content.model_dump(), "editor")
            return {"revision": version.revision}

    def update(self, section, update):
        with self.sessions.begin() as db:
            agent = identity.agent(db, edit=True)
            check_version(agent.revision, update.revision)
            if section == "agent":
                agent_settings.role_for_edit(db, update.role_id)
                agent.name, agent.role_id, agent.enabled = update.name, update.role_id, update.enabled
            elif section == "home":
                agent_settings.configure_home(db, agent, update.name, update.enabled)
            elif section == "unbind":
                delegations.revoke_owner_grants(db)
                agent.owner_id = None
                agent.owner_generation += 1
                agent_settings.clear_pairing(db, agent.id)
            agent.revision += 1
            return {"revision": agent.revision}

    def pairing(self, update):
        if not self.qq_app_id:
            raise SettingsConflict("QQ 官方机器人尚未配置。")
        with self.sessions.begin() as db:
            agent = identity.agent(db, edit=True)
            check_version(agent.revision, update.revision)
            if agent.owner_id:
                raise SettingsConflict("请先解除当前主人绑定。")
            code = secrets.token_urlsafe(18)
            expires = now() + timedelta(minutes=10)
            agent_settings.issue_pairing(db, agent.id, self.qq_app_id, hashlib.sha256(code.encode()).hexdigest(), expires)
            agent.revision += 1
            return {"command": "绑定小鱼 " + code, "expires_at": expires, "revision": agent.revision}


def finish_pairing(db, agent, audit, app_id, code):
    pending = agent_settings.pairing(db, agent.id)
    if not (audit.official_direct and pending and pending.app_id == app_id and pending.expires_at > now()
            and agent.owner_id is None and secrets.compare_digest(pending.digest, hashlib.sha256(code.encode()).hexdigest())):
        return
    delegations.revoke_owner_grants(db)
    agent.owner_id = audit.principal_id
    agent.owner_generation += 1
    agent.revision += 1
    agent_settings.clear_pairing(db, agent.id)
