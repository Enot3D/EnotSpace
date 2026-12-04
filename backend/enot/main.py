import asyncio
import logging
import os
from contextlib import asynccontextmanager

import sqlalchemy as sa
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from . import api, files
from .core import Config, FirebaseAccountLookupVerifier, FirebaseVerifier, RateLimit, check_db_role
from .engineering import api as engineering
from .inventory import api as inventory
from .production import api as production

LOGGER = logging.getLogger(__name__)


def create_app(config=None, *, db=None, verifier=None, limiter=None, storage=None):
    config = config or Config()

    @asynccontextmanager
    async def lifespan(app):
        if os.getenv("FIREBASE_AUTH_EMULATOR_HOST") and not config.allow_firebase_emulator:
            raise RuntimeError("Firebase Auth Emulator requires explicit local configuration")
        app.state.db = db if db is not None else config.database()
        if verifier is not None:
            app.state.verify = verifier
        elif api_key := config.firebase_web_api_key.get_secret_value():
            app.state.verify = FirebaseAccountLookupVerifier(config.firebase_project_id, api_key)
        else:
            app.state.verify = FirebaseVerifier(config.firebase_project_id)
        app.state.limit = limiter if limiter is not None else RateLimit(config.redis_url)
        app.state.storage = storage if storage is not None else files.ObjectStorage(config)
        app.state.upload_slots = asyncio.Semaphore(4)
        with app.state.db.connect() as conn:
            check_db_role(conn)
        try:
            yield
        finally:
            if db is None:
                app.state.db.dispose()

    app = FastAPI(
        title="ENOT Space 2.0 API",
        version="1.0.0",
        lifespan=lifespan,
        description="ENOT Order, Space and Cloud. Monetary amounts are expressed in kopecks (RUB).",
    )
    app.state.config = config
    app.include_router(api.public)
    app.include_router(api.cloud)
    app.include_router(api.space)
    app.include_router(files.router)
    app.include_router(engineering.space)
    app.include_router(engineering.public)
    app.include_router(production.router)
    app.include_router(inventory.router)

    @app.get("/healthz", include_in_schema=False)
    def health():
        return {"status": "ok"}

    @app.get("/readyz", include_in_schema=False)
    def readiness(request: Request):
        with request.app.state.db.connect() as conn:
            conn.execute(sa.text("SELECT version_num FROM alembic_version")).scalar_one()
        if isinstance(request.app.state.limit, RateLimit):
            request.app.state.limit.ready()
        result = {"status": "ready"}
        verifier = request.app.state.verify
        if isinstance(verifier, FirebaseVerifier) and verifier.credential_status is not None:
            result["firebase"] = verifier.credential_status
        return result

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request, error):
        return JSONResponse(
            {
                "detail": {
                    "code": "invalid_input",
                    "fields": [
                        {"location": list(entry["loc"]), "code": entry["type"]}
                        for entry in error.errors()
                    ],
                }
            },
            422,
        )

    @app.exception_handler(sa.exc.OperationalError)
    async def database_unavailable(_request, error):
        if getattr(error.orig, "sqlstate", None) in {"55P03", "40001", "40P01", "57014"}:
            return JSONResponse(
                {"detail": {"code": "retry_transaction"}}, 503, headers={"Retry-After": "1"}
            )
        LOGGER.warning("Database operation unavailable")
        return JSONResponse({"detail": {"code": "database_unavailable"}}, 503)

    @app.exception_handler(sa.exc.IntegrityError)
    async def database_conflict(_request, _error):
        return JSONResponse({"detail": {"code": "integrity_conflict"}}, 409)

    @app.middleware("http")
    async def response_policy(request, call_next):
        is_upload = request.method == "POST" and request.url.path.endswith("/files")
        if not is_upload and request.method in {"POST", "PUT", "PATCH"}:
            limit = (
                512
                if request.url.path.startswith("/v1/public/") and request.url.path.endswith("/requests")
                else 256
            ) * 1024
            declared = request.headers.get("content-length")
            if declared is not None and (
                not declared.isascii() or not declared.isdigit() or len(declared) > 12
            ):
                return JSONResponse({"detail": {"code": "invalid_content_length"}}, 400)
            if declared is not None and int(declared) > limit:
                return JSONResponse({"detail": {"code": "request_too_large"}}, 413)
            total = 0
            chunks = []
            try:
                async with asyncio.timeout(15):
                    async for chunk in request.stream():
                        total += len(chunk)
                        if total > limit:
                            return JSONResponse({"detail": {"code": "request_too_large"}}, 413)
                        chunks.append(chunk)
            except TimeoutError:
                return JSONResponse({"detail": {"code": "request_timeout"}}, 408)
            # Starlette's cached Request body is passed to the downstream application.
            request._body = b"".join(chunks)
        try:
            response = await call_next(request)
        except Exception as error:  # noqa: BLE001
            LOGGER.error("Unhandled API request failure: %s", type(error).__name__)
            response = JSONResponse({"detail": {"code": "internal_error"}}, 500)
        if request.url.path.startswith("/v1/") or request.headers.get("authorization"):
            response.headers.setdefault("Cache-Control", "private, no-store")
            response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    if config.origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=config.origins,
            allow_credentials=False,
            allow_methods=["GET", "POST", "PUT"],
            allow_headers=[
                "Authorization",
                "Content-Type",
                "Idempotency-Key",
            ],
            expose_headers=["Content-Disposition", "Retry-After"],
        )
    return app


app = create_app()
