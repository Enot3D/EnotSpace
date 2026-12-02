import hashlib
import json
import logging
import os
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from functools import partial
from pathlib import Path
from typing import Annotated
from uuid import UUID

import firebase_admin
import redis
import requests
import sqlalchemy as sa
from cachecontrol import CacheControl
from fastapi import Depends, Header, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from firebase_admin import auth, credentials
from google.auth.exceptions import GoogleAuthError, TransportError
from google.auth.transport.requests import Request as GoogleRequest
from google.oauth2.id_token import verify_firebase_token
from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

from . import schema as t

LOGGER = logging.getLogger(__name__)

FINANCE = {"owner", "admin"}
MANAGEMENT = FINANCE | {"manager"}
PRODUCTION = MANAGEMENT | {"operator"}
ALL_ROLES = PRODUCTION | {"customer"}
bearer = HTTPBearer(auto_error=False)


class Config(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="ENOT_", env_file=".env", extra="ignore")

    database_url: str = ""
    redis_url: str = "redis://127.0.0.1:6379/0"
    firebase_project_id: str = ""
    firebase_web_api_key: SecretStr = SecretStr("")
    origins: list[str] = []
    s3_endpoint: str | None = None
    s3_bucket: str = "enot-private"
    s3_region: str = "us-east-1"
    max_upload_bytes: int = Field(default=25 * 1024 * 1024, gt=0, le=50 * 1024 * 1024)
    file_link_secret: SecretStr = SecretStr("")
    allow_firebase_emulator: bool = False
    file_validator: Path = Path(__file__).with_name("validate_asset.py")

    def database(self):
        return sa.create_engine(
            self.database_url,
            pool_pre_ping=True,
            hide_parameters=True,
            connect_args={"options": "-c statement_timeout=12000 -c lock_timeout=4000"},
        )


def now():
    return datetime.now(UTC)


def fail(status, code):
    raise HTTPException(status, detail={"code": code})


def encode(value):
    return jsonable_encoder(value, custom_encoder={Decimal: str})


def fingerprint(value):
    payload = json.dumps(encode(value), sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(payload.encode()).hexdigest()


@dataclass(frozen=True)
class Identity:
    uid: str
    verified_email: bool = False
    anonymous: bool = False
    email: str | None = None


class FirebaseVerifier:
    def __init__(self, project_id):
        self.project_id = project_id
        self.app = None
        self.credential = None
        self.credential_status = None
        raw = os.getenv("ENOT_FIREBASE_SERVICE_ACCOUNT_JSON")
        if raw is not None:
            try:
                info = json.loads(raw.lstrip("\ufeff \t\r\n"))
                if isinstance(info, str):
                    info = json.loads(info)
                if not isinstance(info, dict):
                    raise TypeError("Expected service account JSON")
                self.credential = credentials.Certificate(info)
            except (ValueError, TypeError, KeyError, GoogleAuthError):
                self.credential_status = "invalid_credentials"
            else:
                self.credential_status = (
                    "configured" if self.credential.project_id == project_id else "project_mismatch"
                )

    def __call__(self, token):
        if not self.project_id or self.credential_status in {"invalid_credentials", "project_mismatch"}:
            fail(503, "auth_unavailable")
        if self.app is None:
            name = f"enot:{self.project_id}"
            try:
                self.app = firebase_admin.get_app(name)
            except ValueError:
                try:
                    self.app = firebase_admin.initialize_app(
                        credential=self.credential,
                        options={"projectId": self.project_id, "httpTimeout": 5},
                        name=name,
                    )
                except ValueError:
                    self.app = firebase_admin.get_app(name)
        try:
            claims = auth.verify_id_token(token, app=self.app, check_revoked=True)
        except (auth.InvalidIdTokenError, auth.UserDisabledError, auth.RevokedIdTokenError, ValueError):
            fail(401, "invalid_token")
        except (firebase_admin.exceptions.FirebaseError, GoogleAuthError) as error:
            LOGGER.warning("Firebase authentication service unavailable: %s", type(error).__name__)
            fail(503, "auth_unavailable")
        return Identity(
            claims["uid"],
            claims.get("email_verified") is True,
            claims.get("firebase", {}).get("sign_in_provider") == "anonymous",
            claims.get("email"),
        )


class FirebaseAccountLookupVerifier:
    """Verify signed Firebase tokens and look up only their own account."""

    LOOKUP_URL = "https://identitytoolkit.googleapis.com/v1/accounts:lookup"

    def __init__(self, project_id, api_key):
        self.project_id = project_id
        self.api_key = api_key
        self.request = partial(GoogleRequest(session=CacheControl(requests.Session())), timeout=5)

    def __call__(self, token):
        if not self.project_id:
            fail(503, "auth_unavailable")
        try:
            claims = verify_firebase_token(token, self.request, audience=self.project_id)
        except TransportError:
            fail(503, "auth_unavailable")
        except (GoogleAuthError, ValueError):
            fail(401, "invalid_token")
        auth_time = claims.get("auth_time")
        if type(auth_time) is not int or not 0 <= auth_time <= claims["iat"]:
            fail(401, "invalid_token")

        try:
            response = requests.post(
                self.LOOKUP_URL,
                params={"key": self.api_key},
                json={"idToken": token},
                timeout=5,
                allow_redirects=False,
            )
            result = response.json()
        except (requests.RequestException, ValueError):
            fail(503, "auth_unavailable")
        if response.status_code != 200:
            error = result.get("error", {}).get("message", "") if isinstance(result, dict) else ""
            if error in {"INVALID_ID_TOKEN", "TOKEN_EXPIRED", "USER_NOT_FOUND", "USER_DISABLED"}:
                fail(401, "invalid_token")
            fail(503, "auth_unavailable")

        try:
            (user,) = result["users"]
            # Firebase omits validSince until a revocation timestamp is set.
            valid_since = int(user.get("validSince", "0"))
        except (AttributeError, KeyError, TypeError, ValueError):
            fail(503, "auth_unavailable")
        if user.get("localId") != claims["sub"] or user.get("disabled") is True:
            fail(401, "invalid_token")
        if valid_since < 0:
            fail(503, "auth_unavailable")
        if auth_time < valid_since:
            fail(401, "invalid_token")
        return Identity(
            claims["sub"],
            claims.get("email_verified") is True and user.get("emailVerified") is True,
            claims.get("firebase", {}).get("sign_in_provider") == "anonymous",
            user.get("email"),
        )


class RateLimit:
    def __init__(self, url):
        self.client = redis.Redis.from_url(url, socket_timeout=2, socket_connect_timeout=2)

    def ready(self):
        try:
            self.client.ping()
        except redis.RedisError:
            fail(503, "rate_limit_unavailable")

    def __call__(self, scope, key, limit):
        bucket = int(now().timestamp()) // 60
        digest = fingerprint(key)
        redis_key = f"enot:v1:{scope}:{bucket}:{digest}"
        try:
            with self.client.pipeline() as pipe:
                count, _ = pipe.incr(redis_key).expire(redis_key, 120).execute()
        except redis.RedisError:
            fail(503, "rate_limit_unavailable")
        if count > limit:
            raise HTTPException(429, {"code": "rate_limited"}, headers={"Retry-After": "60"})


def peer(request: Request):
    # Trust proxy headers only via the ASGI server's configured trusted proxies.
    return request.client.host if request.client else "unknown"


def identity(
    request: Request, credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)]
):
    request.app.state.limit("auth_ip", peer(request), 600)
    if not credentials or not 1 <= len(credentials.credentials) <= 8192:
        fail(401, "token_required")
    user = request.app.state.verify(credentials.credentials)
    request.app.state.limit("actor", user.uid, 180)
    return user


Actor = Annotated[Identity, Depends(identity)]
Key = Annotated[
    str, Header(alias="Idempotency-Key", min_length=8, max_length=100, pattern=r"^[A-Za-z0-9_.:-]+$")
]


def set_tenant(conn, studio_id):
    conn.execute(sa.select(sa.func.set_config("enot.studio_id", str(studio_id), True)))


def lock_studio_key(conn, studio_id):
    conn.execute(
        sa.select(sa.func.pg_advisory_xact_lock(sa.func.hashtextextended(str(studio_id), 45802)))
    )


def check_db_role(conn):
    privileged = conn.scalar(
        sa.text("""
        SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user
    """)
    )
    protected = conn.scalar(
        sa.text("""
        SELECT count(*) FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid
        WHERE n.nspname = 'public' AND c.relname = ANY(:names)
          AND NOT pg_has_role(c.relowner, 'MEMBER') AND c.relrowsecurity AND c.relforcerowsecurity
    """),
        {"names": [table.name for table in t.TENANT_TABLES]},
    )
    if privileged is not False or protected != len(t.TENANT_TABLES):
        raise RuntimeError("Runtime database credentials must not own application tables or bypass RLS")


SEARCH_COLUMNS = {
    t.requests: ("id", "comment"),
    t.orders: ("id", "title"),
    t.clients: ("name", "contact"),
    t.catalog: ("name", "description"),
    t.printers: ("name", "technology"),
    t.materials: ("name", "unit"),
    t.members: ("uid", "role"),
    t.jobs: ("id", "order_id", "printer_id"),
    t.expenses: ("description", "kind", "order_id"),
}


class Scope:
    def __init__(self, conn, studio_id, uid="", role=""):
        self.conn, self.studio_id, self.uid, self.role = conn, studio_id, uid, role

    def filter(self, table):
        tenant = table.c.studio_id == self.studio_id
        if table is t.requests and self.role in PRODUCTION:
            return tenant & (table.c.status != "draft")
        if table is t.clients and self.role in PRODUCTION:
            related = sa.select(t.requests.c.id).where(
                t.requests.c.studio_id == self.studio_id,
                t.requests.c.client_id == t.clients.c.id,
            )
            drafts = sa.exists(related.where(t.requests.c.status == "draft"))
            submitted = sa.exists(related.where(t.requests.c.status != "draft"))
            return tenant & (~drafts | submitted)
        return tenant

    def rows(self, table, *filters):
        return sa.select(table).where(self.filter(table), *filters)

    def one(self, table, *filters):
        row = self.conn.execute(self.rows(table, *filters)).mappings().one_or_none()
        return dict(row) if row is not None else None

    def get(self, table, row_id, *filters):
        row = self.one(table, table.c.id == row_id, *filters)
        if row is None:
            fail(404, "resource_not_found")
        return row

    def select(self, query):
        return [dict(row) for row in self.conn.execute(query).mappings()]

    def list(self, table, *filters, limit=50, offset=0, q=""):
        term = q.strip()
        if term and table in SEARCH_COLUMNS:
            matches = [
                sa.cast(table.c[key], sa.String()).icontains(term, autoescape=True)
                for key in SEARCH_COLUMNS[table]
            ]
            if table is t.jobs:
                for related, foreign_key, field in (
                    (t.printers, table.c.printer_id, t.printers.c.name),
                    (t.orders, table.c.order_id, t.orders.c.title),
                ):
                    matches.append(
                        sa.exists(
                            sa.select(related.c.id).where(
                                related.c.id == foreign_key,
                                self.filter(related),
                                field.icontains(term, autoescape=True),
                            )
                        )
                    )
            filters = (*filters, sa.or_(*matches))
        return self.select(
            self.rows(table, *filters)
            .order_by(
                table.c.created_at.desc(),
                table.c.id.desc(),
            )
            .limit(limit)
            .offset(offset)
        )

    def add(self, table, **values):
        return dict(
            self.conn.execute(
                table.insert()
                .values(
                    studio_id=self.studio_id,
                    **values,
                )
                .returning(table)
            )
            .mappings()
            .one()
        )

    def change(self, table, row_id, **values):
        if "revision" in table.c:
            values["revision"] = table.c.revision + 1
        row = (
            self.conn.execute(
                table.update()
                .where(
                    self.filter(table),
                    table.c.id == row_id,
                )
                .values(**values)
                .returning(table)
            )
            .mappings()
            .one()
        )
        return dict(row)

    def event(self, action, resource_id, **detail):
        self.add(t.audit, actor=self.uid, action=action, resource_id=resource_id, detail=encode(detail))

    def notify(self, recipient, kind, resource_id):
        if recipient:
            self.add(t.notifications, recipient_uid=recipient, kind=kind, resource_id=resource_id)

    def command(self, key, operation, data, execute):
        digest = fingerprint([self.role, operation, data])
        previous = self.one(t.receipts, t.receipts.c.actor == self.uid, t.receipts.c.key == key)
        if previous:
            if previous["fingerprint"] != digest:
                fail(409, "idempotency_key_reused")
            return previous["response"]
        result = encode(execute())
        self.add(t.receipts, actor=self.uid, key=key, fingerprint=digest, response=result)
        return result


def require_revision(row, expected):
    if row["revision"] != expected:
        fail(409, "revision_conflict")


@contextmanager
def workspace(request, slug, user, roles, *, write=False, public_customer=False):
    with request.app.state.db.begin() as conn:
        query = sa.select(t.studios.c.id).where(t.studios.c.slug == slug)
        # Every mutation acquires this lock before checking membership or reading balances.
        studio_id = conn.scalar(query)
        if studio_id is None:
            fail(404, "studio_not_found")
        if write:
            lock_studio_key(conn, studio_id)
        set_tenant(conn, studio_id)
        scope = Scope(conn, studio_id, user.uid if user else "")
        if user:
            member = scope.one(t.members, t.members.c.uid == user.uid)
            if member:
                if not member["active"] or (user.anonymous and member["role"] != "customer"):
                    fail(403, "access_denied")
                scope.role = member["role"]
            elif public_customer and scope.one(t.settings, t.settings.c.public.is_(True)):
                scope.role = "customer"
            if scope.role not in roles:
                fail(404, "studio_not_found")
        elif not scope.one(t.settings, t.settings.c.public.is_(True)):
            fail(404, "studio_not_found")
        yield scope


def own_client(scope):
    return scope.one(t.clients, t.clients.c.uid == scope.uid)


def customer_resource(scope, table, resource_id):
    if scope.role != "customer":
        return scope.get(table, resource_id)
    client = own_client(scope)
    if client is None:
        fail(404, "resource_not_found")
    return scope.get(table, resource_id, table.c.client_id == client["id"])


def public_fields(row, fields):
    return {field: row[field] for field in fields.split()}


def update(scope, table, row_id: UUID, data):
    old = scope.get(table, row_id)
    require_revision(old, data.revision)
    result = scope.change(table, row_id, **data.model_dump(exclude={"revision"}, exclude_unset=True))
    scope.event(f"{table.name}.update", row_id, revision=result["revision"])
    return result
