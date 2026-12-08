from app.crud import runtime


class RuntimeTasks:
    def __init__(self, sessions, registry, gateway, delegations=None):
        self.sessions, self.registry, self.gateway = sessions, registry, gateway
        self.delegations = delegations

    def tools(self):
        with self.sessions() as db:
            enabled = self.delegations and self.delegations.grant(db).enabled
        return [tool for tool in self.registry.describe() if tool["idempotency"]!="lookup_only" or enabled]

    def task(self, run_id):
        with self.sessions() as db:
            return runtime.view(db, run_id)

    def cancel(self, run_id):
        with self.sessions.begin() as db:
            return runtime.cancel(db, run_id)

    def events(self, after, run_id, limit):
        with self.sessions() as db:
            return runtime.events(db, after, run_id, limit)

    def capabilities(self):
        with self.sessions() as db:
            profile = runtime.profile(db, getattr(self.gateway, "profile_key", None))
            return {
                "model": getattr(self.gateway, "model", None),
                "features": profile.features if profile else {},
                "evidence": profile.evidence if profile else {},
            }
