from fastapi import APIRouter, Depends, HTTPException
from app.api.routes import bearer
from app.schemas.delegation import GrantEdit


def delegation_routes(service, token):
    router = APIRouter(prefix="/v1/settings/dsh", dependencies=[Depends(bearer(token))])

    @router.get("")
    def state(probe: bool = False):
        return service.settings(probe=probe)

    @router.put("")
    def configure(edit: GrantEdit):
        try:
            return service.configure(edit)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @router.post("/tasks/{key}/{operation}")
    def inspect(key: str, operation: str):
        if operation not in {"refresh", "cancel"}:
            raise HTTPException(404, "unknown_operation")
        try:
            return service.inspect(key, cancel=operation == "cancel")
        except KeyError:
            raise HTTPException(404, "task_not_found") from None
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    return router
