from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints

Slug = Annotated[
    str, StringConstraints(min_length=3, max_length=64, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
]
LogoURL = Annotated[str, StringConstraints(max_length=500, pattern=r"^https://[^\s/?#]+/[^\s]*$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
UID = Annotated[str, StringConstraints(min_length=1, max_length=128)]
Cents = Annotated[int, Field(ge=0, le=10**12, strict=True)]
PositiveCents = Annotated[int, Field(gt=0, le=10**12, strict=True)]
Quantity = Annotated[int, Field(ge=1, le=100000, strict=True)]
Amount = Annotated[Decimal, Field(gt=0, max_digits=12, decimal_places=3)]
Role = Literal["owner", "admin", "manager", "operator", "customer"]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Page(Input):
    # FastAPI passes other parameters declared on the same route to this query model.
    model_config = ConfigDict(extra="ignore")

    limit: int = Field(default=50, ge=1, le=100)
    offset: int = Field(default=0, ge=0, le=100000)

    q: str = Field("", max_length=160)


class Revision(Input):
    revision: int = Field(ge=0)


class StudioCreate(Input):
    slug: Slug
    name: Annotated[Name, Field(max_length=100)]


class StorefrontEdit(Revision):
    name: Annotated[Name, Field(max_length=100)]
    description: str = Field(max_length=2000)
    contact: str | None = Field(default=None, max_length=254)
    accent: str | None = Field(default=None, pattern=r"^#[0-9A-Fa-f]{6}$")
    public: bool
    logo_url: LogoURL | None = None


class MemberCreate(Input):
    uid: UID
    role: Literal["admin", "manager", "operator", "customer"]


class MemberEdit(Revision):
    role: Literal["admin", "manager", "operator", "customer"]
    active: bool


class StaffInviteInput(Input):
    role: Literal["admin", "manager", "operator"]
    email: str | None = Field(default=None, max_length=254, pattern=r"^[^\s@]+@[^\s@]+\.[^\s@]+$")


class StaffInviteAccept(Input):
    id: UUID
    proof: str = Field(pattern=r"^[a-f0-9]{64}$")


class ClientInput(Input):
    name: Name
    contact: str | None = Field(default=None, max_length=254)


class ClientEdit(ClientInput, Revision):
    pass


class CatalogInput(Input):
    name: Name
    description: str = Field(default="", max_length=2000)
    price_cents: Cents | None = None
    published: bool = False


class CatalogEdit(CatalogInput, Revision):
    pass


ModelUnit = Literal["auto", "micron", "millimeter", "centimeter", "inch", "foot", "meter"]


class RequestPosition(Input):
    unit: ModelUnit = "auto"
    kind: Literal["model", "reference", "catalog", "brief"]
    priority: Literal["strength", "appearance"]
    load: int | None = Field(default=None, ge=0, le=5, strict=True)
    detail: int | None = Field(default=None, ge=0, le=5, strict=True)
    color: str | None = Field(default=None, max_length=48)
    quantity: Quantity
    comment: str = Field(default="", max_length=4000)
    responsible_part: bool = False
    catalog_id: UUID | None = None
    asset_ids: list[UUID] = Field(default_factory=list, max_length=10)


class RequestInput(RequestPosition):
    customer: ClientInput | None = None
    client_id: UUID | None = None
    positions: list[RequestPosition] = Field(default_factory=list, max_length=30)


class RequestPositionView(RequestPosition):
    name: Name
    estimate_cents: int | None = None


class DraftSubmit(Revision):
    defer_estimate: bool = False


class RequestEdit(Revision):
    status: Literal["review", "rejected"]
    manual_review: bool = True
    estimate_cents: Cents | None = None
    due_at: AwareDatetime | None = None


class NestingProcess(Input):
    nozzle_mm: float = Field(default=0.4, ge=0.15, le=1.2)
    walls: int = Field(ge=1, le=20)
    supports: bool
    brim_mm: float = Field(default=0, ge=0, le=20)
    raft_layers: int = Field(default=0, ge=0, le=8)
    raft_expansion_mm: float = Field(default=3, ge=0, le=20)


class SlaNestingProcess(Input):
    platform_lift_mm: float = Field(default=5, ge=0, le=40)
    base_height_mm: float = Field(default=2, ge=0, le=20)
    base_margin_mm: float = Field(default=3, ge=0, le=30)


class Technical(Input):
    model_asset_id: UUID | None = None
    technology: Literal["fdm", "sla", "other"]
    material_id: UUID | None = None
    layer_height_mm: Decimal | None = Field(default=None, gt=0, le=10, decimal_places=3)
    infill_percent: int | None = Field(default=None, ge=0, le=100)
    notes: str = Field(default="", max_length=2000)
    nesting: NestingProcess | None = None
    sla_nesting: SlaNestingProcess | None = None


class QuoteLine(Input):
    name: Name
    quantity: Quantity
    unit_price_cents: Cents
    technical: Technical | None = None


class QuoteInput(Revision):
    lines: list[QuoteLine] = Field(min_length=1, max_length=30)
    planned_cost_cents: Cents
    expires_at: AwareDatetime
    due_at: AwareDatetime
    inspected: bool = False


class StaffOrderInput(Input):
    client_id: UUID | None = None
    title: Name
    quantity: Quantity
    unit_price_cents: Cents
    planned_cost_cents: Cents = 0
    due_at: AwareDatetime | None = None
    notes: str = Field(default="", max_length=4000)


class OrderEdit(Revision):
    title: Name
    notes: str = Field(max_length=4000)
    due_at: AwareDatetime | None = None


class OrderTransition(Revision):
    status: Literal["planned", "production", "quality", "ready", "completed", "cancelled"]
    reason: str = Field(default="", max_length=250)


class PrinterInput(Input):
    name: Name
    technology: Literal["fdm", "sla", "other"]
    state: Literal["available", "maintenance", "retired"] = "available"
    profile: dict[str, str] = Field(default_factory=dict, max_length=20)


class PrinterEdit(PrinterInput, Revision):
    pass


class JobCreate(Input):
    order_id: UUID
    printer_id: UUID
    scheduled_at: AwareDatetime | None = None


class JobConsumption(Input):
    material_id: UUID
    quantity: Amount


class JobTransition(Revision):
    status: Literal["running", "quality", "done", "failed", "cancelled"]
    reason: str = Field(default="", max_length=250)
    actual_seconds: int | None = Field(default=None, ge=0, le=31_536_000)
    actual_labor_minutes: int | None = Field(default=None, ge=0, le=525_600)
    consumption: list[JobConsumption] = Field(default_factory=list, max_length=20)


class MaterialInput(Input):
    name: Name
    unit: Literal["g", "ml", "pcs"]
    unit_cost_cents: Cents = 0


class MaterialWithStock(MaterialInput):
    initial_stock: Amount | None = None


class MaterialEdit(Revision):
    name: Name
    unit_cost_cents: Cents


class StockMovement(Input):
    quantity: Amount
    kind: Literal["receipt", "correction"]
    direction: Literal["increase", "decrease"] = "increase"
    reason: str = Field(min_length=1, max_length=250)
    unit_cost_cents: Cents | None = None


class MaterialUsage(Input):
    material_id: UUID
    quantity: Amount
    kind: Literal["reserve", "consume", "release"]


class PaymentInput(Input):
    amount_cents: PositiveCents
    kind: Literal["payment", "refund"]
    reference: str = Field(min_length=1, max_length=120)


class ExpenseInput(Input):
    order_id: UUID | None = None
    amount_cents: PositiveCents
    kind: Literal["labor", "machine", "overhead", "other"]
    description: str = Field(min_length=1, max_length=250)


class AcceptedQuote(Input):
    request_revision: int = Field(ge=0)


class FileInfo(BaseModel):
    id: UUID
    request_id: UUID | None
    filename: str
    format: str
    size_bytes: int
    state: str
    created_at: datetime


class DownloadLink(BaseModel):
    url: str
    expires_in: int


class Row(BaseModel):
    id: UUID
    created_at: datetime


class StudioView(BaseModel):
    id: UUID
    slug: Slug
    name: str
    role: Role


class StorefrontPublic(BaseModel):
    name: str
    description: str
    contact: str | None
    accent: str | None
    currency: str
    logo_url: str | None = None


class StorefrontListing(BaseModel):
    slug: Slug
    name: str
    description: str


class StorefrontView(StorefrontPublic, Row):
    public: bool
    revision: int


class MemberView(Row):
    uid: UID
    role: Role
    active: bool
    revision: int


class StaffInviteView(Row):
    role: str
    email: str | None
    expires_at: datetime
    used_at: datetime | None
    revoked_at: datetime | None


class StaffInviteCreated(StaffInviteView):
    proof: str


class ClientView(Row):
    name: str
    contact: str | None
    revision: int


class CatalogView(Row):
    name: str
    description: str
    price_cents: int | None
    published: bool
    revision: int


class RequestView(Row):
    preview: FileInfo | None = None
    name: str | None = None
    positions: list[RequestPositionView] = Field(default_factory=list)
    client_id: UUID
    catalog_id: UUID | None
    kind: str
    status: str
    priority: str
    load: int | None
    detail: int | None
    color: str | None
    quantity: int
    comment: str
    manual_review: bool
    auto_slicing_allowed: bool = False
    estimate_cents: int | None = None
    confirmed_cents: int | None = None
    due_at: datetime | None
    revision: int


class QuoteLineView(BaseModel):
    name: str
    quantity: int
    unit_price_cents: int


class QuoteView(Row):
    request_id: UUID
    version: int
    status: str
    total_cents: int
    expires_at: datetime
    due_at: datetime
    lines: list[QuoteLineView]
    planned_cost_cents: int | None = None
    technical: dict | None = None
    author_uid: str | None = None
    request_revision: int | None = None


class OrderItemView(BaseModel):
    id: UUID
    name: str
    quantity: int
    unit_price_cents: int | None = None
    technical: dict | None = None


class OrderView(Row):
    preview: FileInfo | None = None
    request_id: UUID | None
    title: str
    status: str
    due_at: datetime | None
    revision: int
    archived: bool
    total_cents: int | None = None
    client_id: UUID | None = None
    quote_id: UUID | None = None
    planned_cost_cents: int | None = None
    notes: str | None = None
    paid_cents: int | None = None
    actual_cost_cents: int | None = None
    planned_profit_cents: int | None = None
    actual_profit_cents: int | None = None
    items: list[OrderItemView] | None = None


class PrinterView(Row):
    name: str
    technology: str
    state: str
    profile: dict
    revision: int


class JobView(Row):
    retry_of: UUID | None = None
    retried: bool = False
    actual_seconds: int | None = None
    actual_labor_minutes: int | None = None
    order_id: UUID
    printer_id: UUID
    status: str
    scheduled_at: datetime | None
    started_at: datetime | None
    finished_at: datetime | None
    profile: dict
    revision: int


class MaterialView(Row):
    name: str
    unit: str
    on_hand: Decimal
    reserved: Decimal
    unit_cost_cents: int | None = None
    revision: int


class MovementView(Row):
    direction: str | None
    material_id: UUID
    job_id: UUID | None
    quantity: Decimal
    kind: str
    actor: str


class PaymentView(Row):
    order_id: UUID
    amount_cents: int
    kind: str
    reference: str


class ExpenseView(Row):
    order_id: UUID | None
    amount_cents: int
    kind: str
    description: str


class DashboardDeadline(BaseModel):
    id: UUID
    title: str
    status: str
    due_at: datetime


class DashboardStock(BaseModel):
    id: UUID
    name: str
    unit: str
    available: Decimal


class DashboardView(BaseModel):
    requests: dict[str, int]
    orders: dict[str, int]
    jobs: dict[str, int]
    equipment: dict[str, int]
    deadlines: list[DashboardDeadline]
    stock: list[DashboardStock]
    busy_printers: int
    payments_net_cents: int | None = None
    order_costs_cents: int | None = None
    studio_expenses_cents: int | None = None
    actual_order_profit_cents: int | None = None


class NotificationView(Row):
    kind: str
    resource_id: UUID
    read_at: datetime | None


class AuditView(Row):
    actor: str
    action: str
    resource_id: UUID
    detail: dict


class PlanView(BaseModel):
    code: str
    name: str
    monthly_cents: int | None
    storage_bytes: int


class SubscriptionView(Row):
    plan_code: str
    status: str
    ends_at: datetime | None
    revision: int
    storage_bytes: int
    used_bytes: int


class AttachFiles(Revision):
    replace_id: UUID | None = None
    asset_ids: list[UUID] = Field(min_length=1, max_length=10)


class DailyFinance(BaseModel):
    day: date
    payments_net_cents: int
    order_costs_cents: int
    studio_expenses_cents: int
    actual_order_profit_cents: int


class ReservationView(Row):
    job_id: UUID
    material_id: UUID
    remaining: Decimal
    consumed: Decimal
