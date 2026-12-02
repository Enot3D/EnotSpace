import hmac
from datetime import timedelta
from time import perf_counter
from typing import Annotated
from uuid import UUID

import sqlalchemy as sa
from fastapi import APIRouter, Query, Request, Response
from sqlalchemy.dialects.postgresql import insert

from . import contracts as c
from . import schema as t
from . import workflow as flow
from .core import (
    ALL_ROLES,
    FINANCE,
    MANAGEMENT,
    PRODUCTION,
    Actor,
    Key,
    Scope,
    customer_resource,
    fail,
    lock_studio_key,
    now,
    own_client,
    peer,
    set_tenant,
    update,
    workspace,
)

public = APIRouter(prefix="/v1/public", tags=["Order"])
cloud = APIRouter(prefix="/v1", tags=["Cloud"])
space = APIRouter(prefix="/v1/studios/{slug}", tags=["Space"])
Page = Annotated[c.Page, Query()]
PUBLIC_CUSTOMER = {"customer"}


def command(request, slug, actor, roles, key, name, data, execute, *, public_customer=False):
    with workspace(request, slug, actor, roles, write=True, public_customer=public_customer) as scope:
        return scope.command(key, name, data, lambda: execute(scope))


def create_record(scope, table, data):
    row = scope.add(table, **data.model_dump())
    scope.event(f"{table.name}.create", row["id"])
    return row


def one_settings(scope):
    return scope.one(t.settings)


def member_permissions(scope, role):
    if role == "owner" or (role == "admin" and scope.role != "owner"):
        fail(403, "role_assignment_forbidden")


@cloud.get("/plans", response_model=list[c.PlanView])
def get_plans(request: Request):
    request.app.state.limit("public_ip", peer(request), 120)
    with request.app.state.db.connect() as conn:
        return [
            dict(row) for row in conn.execute(sa.select(t.plans).order_by(t.plans.c.code)).mappings()
        ]


@cloud.post("/studios", response_model=c.StudioView, status_code=201)
def register_studio(request: Request, actor: Actor, body: c.StudioCreate, key: Key):
    if not actor.verified_email or actor.anonymous:
        fail(403, "verified_account_required")
    request.app.state.limit("studio_registration", actor.uid, 10)
    with request.app.state.db.begin() as conn:
        conn.execute(
            sa.select(sa.func.pg_advisory_xact_lock(sa.func.hashtextextended(actor.uid, 45801)))
        )
        existing = (
            conn.execute(
                sa.select(t.studios.c.id, t.studios.c.created_by).where(
                    t.studios.c.slug == body.slug,
                )
            )
            .mappings()
            .one_or_none()
        )
        if existing:
            if existing["created_by"] != actor.uid:
                fail(409, "slug_taken")
            lock_studio_key(conn, existing["id"])
            set_tenant(conn, existing["id"])
            scope = Scope(conn, existing["id"], actor.uid, "owner")
            receipt = scope.one(t.receipts, t.receipts.c.actor == actor.uid, t.receipts.c.key == key)
            if not receipt:
                fail(409, "slug_taken")
            return scope.command(key, "studio.create", body, lambda: None)
        count = conn.scalar(
            sa.select(sa.func.count())
            .select_from(t.studios)
            .where(
                t.studios.c.created_by == actor.uid,
            )
        )
        if count >= 5:
            fail(409, "studio_registration_limit")
        studio_id = conn.scalar(
            insert(t.studios)
            .values(
                slug=body.slug,
                created_by=actor.uid,
            )
            .on_conflict_do_nothing(index_elements=[t.studios.c.slug])
            .returning(t.studios.c.id)
        )
        if studio_id is None:
            fail(409, "slug_taken")
        set_tenant(conn, studio_id)
        scope = Scope(conn, studio_id, actor.uid, "owner")

        def bootstrap():
            scope.add(t.members, uid=actor.uid, role="owner")
            scope.add(t.settings, name=body.name)
            scope.add(t.subscriptions, plan_code="pilot", status="trial")
            scope.event("studio.create", studio_id)
            return {"id": studio_id, "slug": body.slug, "name": body.name, "role": "owner"}

        return scope.command(key, "studio.create", body, bootstrap)


@cloud.get("/studios", response_model=list[c.StudioView])
def list_member_studios(request: Request, actor: Actor):
    if actor.anonymous:
        return []
    with request.app.state.db.begin() as conn:
        conn.execute(sa.select(sa.func.set_config("enot.discovery_uid", actor.uid, True)))
        query = (
            sa.select(t.studios.c.id, t.studios.c.slug, t.settings.c.name, t.members.c.role)
            .join(t.members, t.members.c.studio_id == t.studios.c.id)
            .join(t.settings, t.settings.c.studio_id == t.studios.c.id)
            .where(
                t.members.c.uid == actor.uid,
                t.members.c.active.is_(True),
                t.members.c.role != "customer",
            )
            .order_by(t.studios.c.created_at, t.studios.c.slug)
        )
        return conn.execute(query).mappings().all()


@public.get("/storefronts", response_model=list[c.StorefrontListing])
def list_public_storefronts(request: Request, page: Page, response: Response):
    response.headers["Cache-Control"] = "public, max-age=15, s-maxage=30"
    request.app.state.limit("public_ip", peer(request), 120)
    started = perf_counter()
    with request.app.state.db.begin() as conn:
        conn.execute(sa.select(sa.func.set_config("enot.discover_storefronts", "on", True)))
        query = (
            sa.select(t.studios.c.slug, t.settings.c.name, t.settings.c.description)
            .join(t.settings, t.settings.c.studio_id == t.studios.c.id)
            .where(t.settings.c.public.is_(True))
            .order_by(t.settings.c.name, t.studios.c.slug)
            .offset(page.offset)
            .limit(page.limit)
        )
        rows = conn.execute(query).mappings().all()
    response.headers["Server-Timing"] = f"db;dur={(perf_counter() - started) * 1000:.2f}"
    return rows


@space.get("/me", response_model=c.StudioView)
def get_membership(request: Request, slug: c.Slug, actor: Actor):
    with workspace(request, slug, actor, ALL_ROLES) as scope:
        return {
            "id": scope.studio_id,
            "slug": slug,
            "name": one_settings(scope)["name"],
            "role": scope.role,
        }


@public.get("/{slug}/storefront", response_model=c.StorefrontPublic)
def public_storefront(request: Request, slug: c.Slug):
    request.app.state.limit("public_ip", peer(request), 120)
    with workspace(request, slug, None, ()) as scope:
        return one_settings(scope)


@public.get("/{slug}/catalog", response_model=list[c.CatalogView])
def public_catalog(request: Request, slug: c.Slug, page: Page):
    request.app.state.limit("public_ip", peer(request), 120)
    with workspace(request, slug, None, ()) as scope:
        return scope.list(t.catalog, t.catalog.c.published.is_(True), **page.model_dump())


@public.get("/{slug}/catalog/{product_id}", response_model=c.CatalogView)
def public_product(request: Request, slug: c.Slug, product_id: UUID):
    request.app.state.limit("public_ip", peer(request), 120)
    with workspace(request, slug, None, ()) as scope:
        return scope.get(t.catalog, product_id, t.catalog.c.published.is_(True))


@space.get("/storefront", response_model=c.StorefrontView)
def get_storefront(request: Request, slug: c.Slug, actor: Actor):
    with workspace(request, slug, actor, MANAGEMENT) as scope:
        return one_settings(scope)


@space.put("/storefront", response_model=c.StorefrontView)
def edit_storefront(request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.StorefrontEdit):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "storefront.update",
        body,
        lambda scope: update(scope, t.settings, one_settings(scope)["id"], body),
    )


@space.get("/subscription", response_model=c.SubscriptionView)
def get_subscription(request: Request, slug: c.Slug, actor: Actor):
    from .files import storage_info

    with workspace(request, slug, actor, FINANCE) as scope:
        subscription, quota, used = storage_info(scope)
        return subscription | {"storage_bytes": quota, "used_bytes": used}


@space.get("/members", response_model=list[c.MemberView])
def list_members(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, FINANCE) as scope:
        return scope.list(t.members, **page.model_dump())


@space.post("/members", response_model=c.MemberView, status_code=201)
def invite_member(request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.MemberCreate):
    def apply(scope):
        member_permissions(scope, body.role)
        existing = scope.one(t.members, t.members.c.uid == body.uid)
        if existing:
            fail(409, "membership_exists")
        return create_record(scope, t.members, body)

    return command(request, slug, actor, FINANCE, key, "member.create", body, apply)


@space.put("/members/{member_id}", response_model=c.MemberView)
def edit_member(
    request: Request, slug: c.Slug, member_id: UUID, actor: Actor, key: Key, body: c.MemberEdit
):
    def apply(scope):
        row = scope.get(t.members, member_id)
        member_permissions(scope, row["role"])
        member_permissions(scope, body.role)
        result = update(scope, t.members, member_id, body)
        scope.event("member.access", member_id, role=body.role, active=body.active)
        return result

    return command(request, slug, actor, FINANCE, key, f"member.update:{member_id}", body, apply)


def invitation_proof(request, row):
    secret = request.app.state.config.file_link_secret.get_secret_value().encode()
    if len(secret) < 32:
        fail(503, "invitation_unavailable")
    message = f"enot:invite:v1:{row['studio_id']}:{row['id']}".encode()
    return hmac.digest(secret, message, "sha256").hex()


@space.post("/invitations", response_model=c.StaffInviteCreated, status_code=201)
def create_staff_invite(
    request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.StaffInviteInput
):
    def apply(scope):
        member_permissions(scope, body.role)
        row = scope.add(
            t.staff_invites,
            email=body.email.casefold() if body.email else None,
            role=body.role,
            created_by=actor.uid,
            expires_at=now() + timedelta(days=7),
        )
        scope.event("member.invitation", row["id"], role=row["role"])
        return row

    row = command(request, slug, actor, FINANCE, key, "member.invitation", body, apply)
    return row | {"proof": invitation_proof(request, row)}


@space.get("/invitations", response_model=list[c.StaffInviteView])
def list_staff_invites(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, FINANCE) as scope:
        filters = [t.staff_invites.c.role != "admin"] if scope.role != "owner" else []
        return scope.list(t.staff_invites, *filters, limit=page.limit, offset=page.offset)


@space.post("/invitations/{invite_id}/revoke", response_model=c.StaffInviteView)
def revoke_staff_invite(request: Request, slug: c.Slug, actor: Actor, key: Key, invite_id: UUID):
    def apply(scope):
        row = scope.get(t.staff_invites, invite_id)
        member_permissions(scope, row["role"])
        if row["used_at"]:
            fail(409, "invitation_used")
        scope.event("member.invitation_revoked", invite_id)
        return scope.change(t.staff_invites, invite_id, revoked_at=row["revoked_at"] or now())

    return command(
        request, slug, actor, FINANCE, key, f"member.invitation_revoke:{invite_id}", {}, apply
    )


@cloud.post("/staff-invites/{slug}/accept", response_model=c.StudioView)
def accept_staff_invite(
    request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.StaffInviteAccept
):
    if not actor.verified_email or actor.anonymous:
        fail(403, "verified_account_required")
    request.app.state.limit("invitation_accept", actor.uid, 15)
    with request.app.state.db.begin() as conn:
        studio_id = conn.scalar(sa.select(t.studios.c.id).where(t.studios.c.slug == slug))
        if not studio_id:
            fail(404, "invitation_unavailable")
        lock_studio_key(conn, studio_id)
        set_tenant(conn, studio_id)
        scope = Scope(conn, studio_id, actor.uid)

        def apply():
            invite = scope.one(t.staff_invites, t.staff_invites.c.id == body.id)
            if not invite or not hmac.compare_digest(invitation_proof(request, invite), body.proof):
                fail(404, "invitation_unavailable")
            if invite["used_at"] or invite["revoked_at"] or invite["expires_at"] <= now():
                fail(409, "invitation_unavailable")
            if invite["email"] and invite["email"] != (actor.email or "").casefold():
                fail(403, "invitation_email_mismatch")
            creator = scope.one(
                t.members, t.members.c.uid == invite["created_by"], t.members.c.active.is_(True)
            )
            if (
                not creator
                or creator["role"] not in FINANCE
                or (invite["role"] == "admin" and creator["role"] != "owner")
            ):
                fail(409, "invitation_unavailable")
            member = scope.one(t.members, t.members.c.uid == actor.uid)
            if member and (
                member["role"] in MANAGEMENT or member["active"] and member["role"] == "operator"
            ):
                fail(409, "membership_exists")
            if member:
                scope.change(t.members, member["id"], role=invite["role"], active=True)
            else:
                scope.add(t.members, uid=actor.uid, role=invite["role"])
            scope.change(t.staff_invites, invite["id"], used_at=now())
            scope.event("member.invitation_accepted", invite["id"], role=invite["role"])
            return {
                "id": studio_id,
                "slug": slug,
                "name": one_settings(scope)["name"],
                "role": invite["role"],
            }

        return scope.command(key, f"member.invitation_accept:{body.id}", body, apply)


@space.get("/clients", response_model=list[c.ClientView], response_model_exclude_unset=True)
def list_clients(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, MANAGEMENT) as scope:
        return scope.list(t.clients, **page.model_dump())


@space.get("/clients/{client_id}", response_model=c.ClientView)
def get_client(request: Request, slug: c.Slug, actor: Actor, client_id: UUID):
    with workspace(request, slug, actor, MANAGEMENT) as scope:
        return scope.get(t.clients, client_id)


@space.post("/clients", response_model=c.ClientView, status_code=201)
def add_client(request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.ClientInput):
    return command(
        request,
        slug,
        actor,
        MANAGEMENT,
        key,
        "client.create",
        body,
        lambda scope: create_record(scope, t.clients, body),
    )


@space.put("/clients/{client_id}", response_model=c.ClientView)
def edit_client(
    request: Request, slug: c.Slug, client_id: UUID, actor: Actor, key: Key, body: c.ClientEdit
):
    return command(
        request,
        slug,
        actor,
        MANAGEMENT,
        key,
        f"client.update:{client_id}",
        body,
        lambda scope: update(scope, t.clients, client_id, body),
    )


@space.get("/catalog", response_model=list[c.CatalogView])
def list_catalog(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, MANAGEMENT) as scope:
        return scope.list(t.catalog, **page.model_dump())


@space.post("/catalog", response_model=c.CatalogView, status_code=201)
def add_product(request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.CatalogInput):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "catalog.create",
        body,
        lambda scope: create_record(scope, t.catalog, body),
    )


@space.put("/catalog/{product_id}", response_model=c.CatalogView)
def edit_product(
    request: Request, slug: c.Slug, product_id: UUID, actor: Actor, key: Key, body: c.CatalogEdit
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"catalog.update:{product_id}",
        body,
        lambda scope: update(scope, t.catalog, product_id, body),
    )


@public.post(
    "/{slug}/requests", response_model=c.RequestView, response_model_exclude_unset=True, status_code=201
)
def submit_request(
    request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.RequestInput, draft: bool = False
):
    request.app.state.limit("customer_submission", actor.uid, 12)

    def apply(scope):
        if not one_settings(scope)["public"]:
            fail(404, "storefront_closed")
        if not scope.one(t.members, t.members.c.uid == actor.uid):
            scope.add(t.members, uid=actor.uid, role="customer")
        return flow.create_request(scope, body, draft=draft)

    return command(
        request,
        slug,
        actor,
        PUBLIC_CUSTOMER,
        key,
        "request.draft" if draft else "request.create",
        body,
        apply,
        public_customer=True,
    )


@public.post("/{slug}/requests/{request_id}/submit", response_model=c.RequestView)
def confirm_draft(
    request: Request, slug: c.Slug, request_id: UUID, actor: Actor, key: Key, body: c.DraftSubmit
):
    def apply(scope):
        if not one_settings(scope)["public"]:
            fail(404, "storefront_closed")
        return flow.submit_draft(scope, request_id, body)

    return command(
        request,
        slug,
        actor,
        PUBLIC_CUSTOMER,
        key,
        f"request.submit:{request_id}",
        body,
        apply,
        public_customer=True,
    )


@space.post(
    "/requests", response_model=c.RequestView, response_model_exclude_unset=True, status_code=201
)
def add_request(request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.RequestInput):
    return command(
        request,
        slug,
        actor,
        MANAGEMENT,
        key,
        "request.create",
        body,
        lambda scope: flow.request_view(scope, flow.create_request(scope, body)),
    )


@space.get("/requests", response_model=list[c.RequestView], response_model_exclude_unset=True)
def list_requests(request: Request, slug: c.Slug, actor: Actor, page: Page, status: str | None = None):
    with workspace(request, slug, actor, MANAGEMENT) as scope:
        filters = [t.requests.c.status == status] if status else []
        return [
            flow.request_view(scope, row)
            for row in scope.list(t.requests, *filters, **page.model_dump())
        ]


@public.get("/{slug}/requests", response_model=list[c.RequestView], response_model_exclude_unset=True)
def list_customer_requests(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, PUBLIC_CUSTOMER, public_customer=True) as scope:
        client = own_client(scope)
        if not client:
            return []
        rows = scope.list(t.requests, t.requests.c.client_id == client["id"], **page.model_dump())
        previews = flow.request_previews(scope, [row["id"] for row in rows])
        return [flow.request_view(scope, row) | {"preview": previews.get(row["id"])} for row in rows]


@space.get("/requests/{request_id}", response_model=c.RequestView, response_model_exclude_unset=True)
@public.get(
    "/{slug}/requests/{request_id}", response_model=c.RequestView, response_model_exclude_unset=True
)
def get_request(request: Request, slug: c.Slug, request_id: UUID, actor: Actor):
    with workspace(request, slug, actor, MANAGEMENT | PUBLIC_CUSTOMER, public_customer=True) as scope:
        return flow.request_view(scope, customer_resource(scope, t.requests, request_id))


@space.put("/requests/{request_id}/review", response_model=c.RequestView)
def review_request(
    request: Request, slug: c.Slug, request_id: UUID, actor: Actor, key: Key, body: c.RequestEdit
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"request.review:{request_id}",
        body,
        lambda scope: flow.review_request(scope, request_id, body),
    )


@space.get(
    "/requests/{request_id}/quotes", response_model=list[c.QuoteView], response_model_exclude_unset=True
)
@public.get(
    "/{slug}/requests/{request_id}/quotes",
    response_model=list[c.QuoteView],
    response_model_exclude_unset=True,
)
def list_quotes(request: Request, slug: c.Slug, request_id: UUID, actor: Actor, page: Page):
    with workspace(request, slug, actor, FINANCE | PUBLIC_CUSTOMER, public_customer=True) as scope:
        customer_resource(scope, t.requests, request_id)
        return [
            flow.quote_view(q, scope.role in FINANCE)
            for q in scope.list(t.quotes, t.quotes.c.request_id == request_id, **page.model_dump())
        ]


@space.post(
    "/requests/{request_id}/quotes",
    response_model=c.QuoteView,
    response_model_exclude_unset=True,
    status_code=201,
)
def add_quote(
    request: Request, slug: c.Slug, request_id: UUID, actor: Actor, key: Key, body: c.QuoteInput
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"quote.create:{request_id}",
        body,
        lambda scope: flow.create_quote(scope, request_id, body),
    )


@space.post("/quotes/{quote_id}/accept", response_model=c.OrderView, response_model_exclude_unset=True)
@public.post(
    "/{slug}/quotes/{quote_id}/accept", response_model=c.OrderView, response_model_exclude_unset=True
)
def approve_quote(
    request: Request, slug: c.Slug, quote_id: UUID, actor: Actor, key: Key, body: c.AcceptedQuote
):
    roles = PUBLIC_CUSTOMER if request.scope["route"].path.startswith("/v1/public/") else FINANCE
    return command(
        request,
        slug,
        actor,
        roles,
        key,
        f"quote.accept:{quote_id}",
        body,
        lambda scope: flow.accept_quote(scope, quote_id, body),
        public_customer=True,
    )


@space.get("/orders", response_model=list[c.OrderView], response_model_exclude_unset=True)
def list_orders(
    request: Request,
    slug: c.Slug,
    actor: Actor,
    page: Page,
    status: str | None = None,
    nesting: bool = False,
):
    with workspace(request, slug, actor, PRODUCTION) as scope:
        filters = [t.orders.c.archived.is_(False)]
        if nesting:
            filters.extend(
                (
                    t.orders.c.request_id.is_not(None),
                    t.orders.c.status.in_(("confirmed", "planned", "production", "quality")),
                )
            )
        if status:
            filters.append(t.orders.c.status == status)
        return [
            flow.order_view(scope, row) for row in scope.list(t.orders, *filters, **page.model_dump())
        ]


@space.post("/orders", response_model=c.OrderView, response_model_exclude_unset=True, status_code=201)
def create_staff_order(request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.StaffOrderInput):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "order.create",
        body,
        lambda scope: flow.create_staff_order(scope, body),
    )


@public.get("/{slug}/orders", response_model=list[c.OrderView], response_model_exclude_unset=True)
def list_own_orders(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, PUBLIC_CUSTOMER, public_customer=True) as scope:
        client = own_client(scope)
        if not client:
            return []
        rows = scope.list(t.orders, t.orders.c.client_id == client["id"], **page.model_dump())
        previews = flow.request_previews(scope, [row["request_id"] for row in rows if row["request_id"]])
        return [
            flow.order_view(scope, row) | {"preview": previews.get(row["request_id"])} for row in rows
        ]


@space.get("/orders/{order_id}", response_model=c.OrderView, response_model_exclude_unset=True)
def get_order(request: Request, slug: c.Slug, order_id: UUID, actor: Actor):
    with workspace(request, slug, actor, PRODUCTION) as scope:
        return flow.order_view(scope, scope.get(t.orders, order_id), detailed=True)


@public.get("/{slug}/orders/{order_id}", response_model=c.OrderView, response_model_exclude_unset=True)
def get_customer_order(request: Request, slug: c.Slug, order_id: UUID, actor: Actor):
    with workspace(request, slug, actor, ALL_ROLES, public_customer=True) as scope:
        order = customer_resource(scope, t.orders, order_id)
        preview = flow.request_previews(scope, [order["request_id"]]).get(order["request_id"])
        return flow.order_view(scope, order, detailed=True) | {"preview": preview}


@space.put("/orders/{order_id}", response_model=c.OrderView, response_model_exclude_unset=True)
def edit_order(
    request: Request, slug: c.Slug, order_id: UUID, actor: Actor, key: Key, body: c.OrderEdit
):
    def apply(scope):
        old = scope.get(t.orders, order_id)
        if old["status"] in {"completed", "cancelled"}:
            fail(409, "order_closed")
        return flow.order_view(scope, update(scope, t.orders, order_id, body))

    return command(request, slug, actor, MANAGEMENT, key, f"order.update:{order_id}", body, apply)


@space.post(
    "/orders/{order_id}/transitions", response_model=c.OrderView, response_model_exclude_unset=True
)
def change_order_status(
    request: Request, slug: c.Slug, order_id: UUID, actor: Actor, key: Key, body: c.OrderTransition
):
    roles = (
        FINANCE
        if body.status == "cancelled"
        else (PRODUCTION if body.status in {"quality", "ready", "completed"} else MANAGEMENT)
    )
    return command(
        request,
        slug,
        actor,
        roles,
        key,
        f"order.transition:{order_id}",
        body,
        lambda scope: flow.transition_order(scope, order_id, body),
    )


@space.get("/printers", response_model=list[c.PrinterView])
def list_printers(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, PRODUCTION) as scope:
        return scope.list(t.printers, **page.model_dump())


@space.post("/printers", response_model=c.PrinterView, status_code=201)
def add_printer(request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.PrinterInput):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "printer.create",
        body,
        lambda scope: create_record(scope, t.printers, body),
    )


@space.put("/printers/{printer_id}", response_model=c.PrinterView)
def edit_printer(
    request: Request, slug: c.Slug, printer_id: UUID, actor: Actor, key: Key, body: c.PrinterEdit
):
    def apply(scope):
        if body.state != "available" and scope.one(
            t.jobs, t.jobs.c.printer_id == printer_id, t.jobs.c.status == "running"
        ):
            fail(409, "printer_busy")
        return update(scope, t.printers, printer_id, body)

    return command(request, slug, actor, FINANCE, key, f"printer.update:{printer_id}", body, apply)


@space.get("/jobs", response_model=list[c.JobView])
def list_jobs(
    request: Request,
    slug: c.Slug,
    actor: Actor,
    page: Page,
    order_id: UUID | None = None,
    start: c.AwareDatetime | None = None,
    end: c.AwareDatetime | None = None,
    status: str | None = None,
):
    if start and end and start >= end:
        fail(422, "invalid_calendar_range")
    filters = [t.jobs.c.status == status] if status else []
    if order_id:
        filters.append(t.jobs.c.order_id == order_id)
    if start:
        filters.append(t.jobs.c.scheduled_at >= start)
    if end:
        filters.append(t.jobs.c.scheduled_at < end)
    with workspace(request, slug, actor, PRODUCTION) as scope:
        rows = scope.list(t.jobs, *filters, **page.model_dump())
        failed = [row["id"] for row in rows if row["status"] == "failed"]
        retried = (
            set(
                scope.conn.scalars(
                    sa.select(t.jobs.c.retry_of).where(
                        scope.filter(t.jobs),
                        t.jobs.c.retry_of.in_(failed),
                    )
                )
            )
            if failed
            else set()
        )
        return [row | {"retried": row["id"] in retried} for row in rows]


@space.post("/jobs", response_model=c.JobView, status_code=201)
def add_job(request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.JobCreate):
    return command(
        request,
        slug,
        actor,
        MANAGEMENT,
        key,
        "job.create",
        body,
        lambda scope: flow.create_job(scope, body),
    )


@space.post("/jobs/{job_id}/transitions", response_model=c.JobView)
def change_job_status(
    request: Request, slug: c.Slug, job_id: UUID, actor: Actor, key: Key, body: c.JobTransition
):
    return command(
        request,
        slug,
        actor,
        PRODUCTION,
        key,
        f"job.transition:{job_id}",
        body,
        lambda scope: flow.transition_job(scope, job_id, body),
    )


@space.post("/jobs/{job_id}/retry", response_model=c.JobView, status_code=201)
def retry_job(request: Request, slug: c.Slug, job_id: UUID, actor: Actor, key: Key, body: c.Revision):
    return command(
        request,
        slug,
        actor,
        PRODUCTION,
        key,
        f"job.retry:{job_id}",
        body,
        lambda scope: flow.retry_job(scope, job_id, body.revision),
    )


@space.get("/materials", response_model=list[c.MaterialView], response_model_exclude_unset=True)
def list_materials(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, PRODUCTION) as scope:
        rows = scope.list(t.materials, **page.model_dump())
        if scope.role not in FINANCE:
            for row in rows:
                row.pop("unit_cost_cents")
        return rows


@space.post("/materials", response_model=c.MaterialView, status_code=201)
def add_material(request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.MaterialInput):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "material.create",
        body,
        lambda scope: create_record(scope, t.materials, body),
    )


@space.put("/materials/{material_id}", response_model=c.MaterialView)
def edit_material(
    request: Request, slug: c.Slug, material_id: UUID, actor: Actor, key: Key, body: c.MaterialEdit
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"material.update:{material_id}",
        body,
        lambda scope: update(scope, t.materials, material_id, body),
    )


@space.get("/materials/{material_id}/movements", response_model=list[c.MovementView])
def list_movements(request: Request, slug: c.Slug, material_id: UUID, actor: Actor, page: Page):
    with workspace(request, slug, actor, MANAGEMENT) as scope:
        scope.get(t.materials, material_id)
        return scope.list(t.movements, t.movements.c.material_id == material_id, **page.model_dump())


@space.post("/materials/with-stock", response_model=c.MaterialView, status_code=201)
def add_material_with_stock(
    request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.MaterialWithStock
):
    def apply(scope):
        row = create_record(
            scope, t.materials, c.MaterialInput(**body.model_dump(exclude={"initial_stock"}))
        )
        if body.initial_stock:
            flow.receive_stock(
                scope,
                row["id"],
                c.StockMovement(
                    quantity=body.initial_stock,
                    kind="receipt",
                    reason="Начальный остаток",
                ),
            )
            row = scope.get(t.materials, row["id"])
        return row

    return command(request, slug, actor, FINANCE, key, "material.create_with_stock", body, apply)


@space.post("/materials/{material_id}/movements", response_model=c.MovementView, status_code=201)
def add_movement(
    request: Request, slug: c.Slug, material_id: UUID, actor: Actor, key: Key, body: c.StockMovement
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"stock.correct:{material_id}",
        body,
        lambda scope: flow.receive_stock(scope, material_id, body),
    )


@space.post("/jobs/{job_id}/materials", response_model=c.MovementView, status_code=201)
def use_material(
    request: Request, slug: c.Slug, job_id: UUID, actor: Actor, key: Key, body: c.MaterialUsage
):
    return command(
        request,
        slug,
        actor,
        PRODUCTION,
        key,
        f"stock.use:{job_id}",
        body,
        lambda scope: flow.stock_usage(
            scope, scope.get(t.jobs, job_id), body.material_id, body.quantity, body.kind
        ),
    )


@space.get("/orders/{order_id}/payments", response_model=list[c.PaymentView])
def list_payments(request: Request, slug: c.Slug, order_id: UUID, actor: Actor, page: Page):
    with workspace(request, slug, actor, FINANCE) as scope:
        scope.get(t.orders, order_id)
        return scope.list(t.payments, t.payments.c.order_id == order_id, **page.model_dump())


@space.post("/orders/{order_id}/payments", response_model=c.PaymentView, status_code=201)
def add_payment(
    request: Request, slug: c.Slug, order_id: UUID, actor: Actor, key: Key, body: c.PaymentInput
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"finance.payment:{order_id}",
        body,
        lambda scope: flow.record_payment(scope, order_id, body),
    )


@space.get("/expenses", response_model=list[c.ExpenseView])
def list_expenses(
    request: Request, slug: c.Slug, actor: Actor, page: Page, order_id: UUID | None = None
):
    with workspace(request, slug, actor, FINANCE) as scope:
        filters = [t.expenses.c.order_id == order_id] if order_id else []
        return scope.list(t.expenses, *filters, **page.model_dump())


@space.post("/expenses", response_model=c.ExpenseView, status_code=201)
def add_expense(request: Request, slug: c.Slug, actor: Actor, key: Key, body: c.ExpenseInput):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "finance.expense",
        body,
        lambda scope: flow.record_expense(scope, body),
    )


@space.get("/dashboard", response_model=c.DashboardView, response_model_exclude_unset=True)
def dashboard(
    request: Request,
    slug: c.Slug,
    actor: Actor,
    start: c.AwareDatetime | None = None,
    end: c.AwareDatetime | None = None,
):
    if start and end and start >= end:
        fail(422, "invalid_period")
    with workspace(request, slug, actor, PRODUCTION) as scope:

        def criteria(table):
            bounds = []
            if start:
                bounds.append(table.c.created_at >= start)
            if end:
                bounds.append(table.c.created_at < end)
            return [scope.filter(table), *bounds]

        def states(table, field, *filters):
            rows = scope.conn.execute(
                sa.select(field, sa.func.count()).where(scope.filter(table), *filters).group_by(field),
            )
            return dict(rows.all())

        result = {
            "requests": states(t.requests, t.requests.c.status, *criteria(t.requests)[1:])
            if scope.role in MANAGEMENT
            else {},
            "orders": states(
                t.orders, t.orders.c.status, t.orders.c.archived.is_(False), *criteria(t.orders)[1:]
            ),
            "jobs": states(t.jobs, t.jobs.c.status, *criteria(t.jobs)[1:]),
            "equipment": states(t.printers, t.printers.c.state),
        }
        active_orders = (
            scope.filter(t.orders),
            t.orders.c.archived.is_(False),
            t.orders.c.status.in_(("confirmed", "planned", "production", "quality", "ready")),
        )
        result["deadlines"] = (
            scope.conn.execute(
                sa.select(t.orders.c.id, t.orders.c.title, t.orders.c.status, t.orders.c.due_at)
                .where(*active_orders, t.orders.c.due_at.is_not(None))
                .order_by(t.orders.c.due_at, t.orders.c.id)
                .limit(5)
            )
            .mappings()
            .all()
        )
        result["busy_printers"] = scope.conn.scalar(
            sa.select(sa.func.count(sa.distinct(t.jobs.c.printer_id)))
            .select_from(t.jobs.join(t.printers, t.jobs.c.printer_id == t.printers.c.id))
            .where(scope.filter(t.jobs), t.jobs.c.status == "running", t.printers.c.state == "available")
        )
        result["stock"] = (
            scope.conn.execute(
                sa.select(
                    t.materials.c.id,
                    t.materials.c.name,
                    t.materials.c.unit,
                    (t.materials.c.on_hand - t.materials.c.reserved).label("available"),
                )
                .where(scope.filter(t.materials))
                .order_by(
                    (t.materials.c.on_hand > t.materials.c.reserved),
                    t.materials.c.name,
                    t.materials.c.id,
                )
                .limit(5)
            )
            .mappings()
            .all()
        )
        if scope.role in FINANCE:
            net = sa.case(
                (t.payments.c.kind == "payment", t.payments.c.amount_cents),
                else_=-t.payments.c.amount_cents,
            )
            payments = int(
                scope.conn.scalar(
                    sa.select(sa.func.coalesce(sa.func.sum(net), 0)).where(
                        *criteria(t.payments),
                    )
                )
            )
            costs = {}
            for name, order_link in [
                ("order_costs_cents", t.expenses.c.order_id.is_not(None)),
                ("studio_expenses_cents", t.expenses.c.order_id.is_(None)),
            ]:
                costs[name] = int(
                    scope.conn.scalar(
                        sa.select(
                            sa.func.coalesce(sa.func.sum(t.expenses.c.amount_cents), 0),
                        ).where(*criteria(t.expenses), order_link)
                    )
                )
            result.update(
                costs,
                payments_net_cents=payments,
                actual_order_profit_cents=payments - costs["order_costs_cents"],
            )
        return result


@space.get("/notifications", response_model=list[c.NotificationView])
@public.get("/{slug}/notifications", response_model=list[c.NotificationView])
def list_notifications(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, ALL_ROLES, public_customer=True) as scope:
        return scope.list(
            t.notifications, t.notifications.c.recipient_uid == scope.uid, **page.model_dump()
        )


@space.put("/notifications/{notification_id}/read", response_model=c.NotificationView)
@public.put("/{slug}/notifications/{notification_id}/read", response_model=c.NotificationView)
def mark_notification_read(
    request: Request, slug: c.Slug, notification_id: UUID, actor: Actor, key: Key
):
    def apply(scope):
        row = scope.get(t.notifications, notification_id, t.notifications.c.recipient_uid == scope.uid)
        if row["read_at"]:
            return row
        return scope.change(t.notifications, notification_id, read_at=now())

    return command(
        request,
        slug,
        actor,
        ALL_ROLES,
        key,
        f"notification.read:{notification_id}",
        None,
        apply,
        public_customer=True,
    )


@space.get("/audit", response_model=list[c.AuditView])
def audit_log(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, FINANCE) as scope:
        return scope.list(t.audit, **page.model_dump())


@space.get("/jobs/{job_id}/materials", response_model=list[c.ReservationView])
def list_reservations(request: Request, slug: c.Slug, job_id: UUID, actor: Actor, page: Page):
    with workspace(request, slug, actor, PRODUCTION) as scope:
        scope.get(t.jobs, job_id)
        return scope.list(t.reservations, t.reservations.c.job_id == job_id, **page.model_dump())


@space.get("/finance/timeline", response_model=list[c.DailyFinance])
def finance_timeline(
    request: Request, slug: c.Slug, actor: Actor, start: c.AwareDatetime, end: c.AwareDatetime
):
    if start >= end or end - start > timedelta(days=366):
        fail(422, "invalid_period")
    with workspace(request, slug, actor, FINANCE) as scope:

        def day(column):
            return sa.cast(sa.func.timezone(sa.literal_column("'UTC'"), column), sa.Date)

        def period(table):
            return (scope.filter(table), table.c.created_at >= start, table.c.created_at < end)

        net = sa.case(
            (t.payments.c.kind == "payment", t.payments.c.amount_cents), else_=-t.payments.c.amount_cents
        )
        incoming = dict(
            scope.conn.execute(
                sa.select(day(t.payments.c.created_at), sa.func.sum(net))
                .where(*period(t.payments))
                .group_by(day(t.payments.c.created_at))
            )
            .tuples()
            .all()
        )
        by_cost = {}
        for label, clause in (
            ("order_costs_cents", t.expenses.c.order_id.is_not(None)),
            ("studio_expenses_cents", t.expenses.c.order_id.is_(None)),
        ):
            by_cost[label] = dict(
                scope.conn.execute(
                    sa.select(day(t.expenses.c.created_at), sa.func.sum(t.expenses.c.amount_cents))
                    .where(*period(t.expenses), clause)
                    .group_by(day(t.expenses.c.created_at))
                )
                .tuples()
                .all()
            )
        days = sorted(set(incoming).union(*by_cost.values()))
        result = []
        for current in days:
            received = int(incoming.get(current, 0))
            costs = {key: int(values.get(current, 0)) for key, values in by_cost.items()}
            result.append(
                {
                    "day": current,
                    "payments_net_cents": received,
                    **costs,
                    "actual_order_profit_cents": received - costs["order_costs_cents"],
                }
            )
        return result
