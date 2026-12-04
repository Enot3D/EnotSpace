from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, Field, StringConstraints, model_validator

from enot import contracts as c
from enot.inventory.contracts import UsedUnit

Technology = Literal["fdm", "sla"]
Family = Literal["PLA", "PETG", "ABS", "ASA", "TPU", "resin"]
ModelUnit = c.ModelUnit
Mode = Literal["cost", "time", "quality", "balanced"]
Condition = Literal["outdoors", "heat", "impact", "flexible", "chemical", "food_contact"]
Code = Annotated[str, StringConstraints(pattern=r"^[a-z0-9][a-z0-9_-]{0,47}$")]
Dimension = Annotated[float, Field(gt=0, le=2000)]
Rate = Annotated[Decimal, Field(ge=0, le=10**8, decimal_places=4)]
Percent = Annotated[Decimal, Field(ge=0, lt=100, decimal_places=2)]
Grams = Annotated[Decimal, Field(ge=0, le=10**7, decimal_places=6)]
BedPoint = tuple[Annotated[float, Field(ge=0, le=2000)], Annotated[float, Field(ge=0, le=2000)]]
BedContour = Annotated[list[BedPoint], Field(min_length=3, max_length=96)]


class PrinterProfile(c.Input):
    printer_id: UUID
    technology: Technology
    bed_mm: tuple[Dimension, Dimension, Dimension]
    bed_shape: Literal["rectangle", "ellipse", "polygon"] = "rectangle"
    bed_outline_mm: BedContour | None = None
    excluded_zones_mm: list[BedContour] = Field(default_factory=list, max_length=16)
    support_clearance_mm: float = Field(default=8, ge=1, le=30)
    edge_mm: float = Field(default=5, ge=1, le=50)
    spacing_mm: float = Field(default=8, ge=4, le=100)
    nozzle_mm: float = Field(default=0.4, ge=0.15, le=1.2)
    min_layer_mm: float = Field(default=0.12, ge=0.01, le=1)
    max_layer_mm: float = Field(default=0.28, ge=0.01, le=1)
    enclosure: bool = False
    materials: list[Family] = Field(min_length=1, max_length=6)
    max_nozzle_c: int = Field(default=250, ge=0, le=350)
    max_bed_c: int = Field(default=80, ge=0, le=140)
    print_speed_mm_s: int = Field(default=45, ge=5, le=300)
    travel_speed_mm_s: int = Field(default=120, ge=20, le=600)
    acceleration_mm_s2: int = Field(default=1000, ge=100, le=20000)
    max_copies_per_plate: int = Field(default=24, ge=1, le=100)
    average_power_kw: Annotated[Decimal, Field(ge=0, le=10, decimal_places=4)]
    depreciation_hour_cents: Rate
    maintenance_hour_cents: Rate
    source: str = Field(min_length=8, max_length=500)
    calibrated: bool = False

    @model_validator(mode="after")
    def limits(self):
        if self.min_layer_mm > self.max_layer_mm or min(self.bed_mm[:2]) <= 2 * self.edge_mm:
            raise ValueError("invalid printer limits")
        if self.technology == "fdm":
            if "resin" in self.materials or self.max_layer_mm > 0.8 * self.nozzle_mm + 1e-8:
                raise ValueError("layer height or materials incompatible with FDM profile")
        elif set(self.materials) != {"resin"}:
            raise ValueError("SLA profiles require resin")
        if (self.bed_shape == "polygon") != (self.bed_outline_mm is not None):
            raise ValueError("a custom outline is required for a polygon platform")
        if self.bed_shape != "rectangle" or self.excluded_zones_mm:
            from .nesting import bed_outline, polygon, working_area

            x, y = self.bed_mm[:2]
            bed = bed_outline(self)
            if bed.bounds[2] > x or bed.bounds[3] > y:
                raise ValueError("platform contour exceeds machine dimensions")
            if any(not bed.covers(polygon(zone)) for zone in self.excluded_zones_mm):
                raise ValueError("excluded zone outside the platform")
            working_area(self)
        return self


class MaterialProfile(c.Input):
    material_id: UUID
    family: Family
    color: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=48)]
    density_g_cm3: float = Field(gt=0, le=10)
    diameter_mm: float = Field(default=1.75, gt=0, le=3.2)
    nozzle_c: int = Field(default=210, ge=0, le=350)
    bed_c: int = Field(default=60, ge=0, le=140)
    max_flow_mm3_s: float = Field(default=8, ge=1, le=60)
    fan_percent: int = Field(default=100, ge=0, le=100)
    rated_service_c: int | None = Field(default=None, ge=0, le=250)
    verified_conditions: list[Condition] = Field(default_factory=list, max_length=6)
    source: str = Field(min_length=8, max_length=500)

    @model_validator(mode="after")
    def explicit_filament_settings(self):
        fields = {"diameter_mm", "nozzle_c", "bed_c", "max_flow_mm3_s", "fan_percent"}
        if self.family != "resin" and not fields <= self.model_fields_set:
            raise ValueError("enter the filament dimensions and settings from its technical profile")
        return self


class Discount(c.Input):
    from_quantity: Annotated[int, Field(ge=2, le=100000)]
    percent: Percent


class Service(c.Input):
    name: c.Name
    cost_cents: c.Cents
    sale_cents: c.Cents
    per_piece: bool = False
    labor_minutes: int = Field(default=0, ge=0, le=10000)

    @model_validator(mode="after")
    def expense_or_labor(self):
        if self.cost_cents and self.labor_minutes:
            raise ValueError("enter either an all-inclusive cost or additional labor minutes")
        return self


class Tariff(c.Input):
    electricity_kwh_cents: Rate
    labor_hour_cents: Rate
    model_preparation_minutes: int = Field(default=0, ge=0, le=10000)
    setup_minutes_per_plate: int = Field(default=0, ge=0, le=600)
    postprocess_minutes_per_piece: int = Field(default=0, ge=0, le=600)
    packaging_cents: c.Cents = 0
    packaging_piece_cents: c.Cents = 0
    other_order_cents: c.Cents = 0
    fdm_waste_g_per_plate: Grams = Decimal(0)
    sla_resin_loss_ml_per_plate: Grams = Decimal(0)
    sla_wash_cents_per_plate: c.Cents = 0
    sla_cure_cents_per_plate: c.Cents = 0
    sla_film_cents_per_plate: c.Cents = 0
    sla_postprocess_minutes_per_plate: int = Field(default=0, ge=0, le=600)
    defective_percent: Annotated[Decimal, Field(ge=0, le=80, decimal_places=2)] = Decimal(0)
    price_policy: Literal["markup", "margin"]
    price_percent: Annotated[Decimal, Field(ge=0, le=500, decimal_places=2)]
    minimum_cents: c.Cents = 0
    rounding_cents: c.PositiveCents = 1
    discount_tiers: list[Discount] = Field(default_factory=list, max_length=20)
    rush_percent: Annotated[Decimal, Field(ge=0, le=500, decimal_places=2)] = Decimal(0)
    lead_hours: int = Field(default=24, ge=0, le=8760)
    rush_lead_hours: int | None = Field(default=None, ge=0, le=8760)
    services: dict[Code, Service] = Field(default_factory=dict, max_length=20)

    @model_validator(mode="after")
    def check_price(self):
        if self.price_policy == "margin" and self.price_percent >= 100:
            raise ValueError("margin must be below 100 percent")
        if len({tier.from_quantity for tier in self.discount_tiers}) != len(self.discount_tiers):
            raise ValueError("duplicate discount threshold")
        if self.rush_lead_hours is not None and self.rush_lead_hours > self.lead_hours:
            raise ValueError("rush lead time cannot exceed standard lead time")
        return self


class ProfileWrite(c.Input):
    expected_version: int = Field(ge=0)
    active: bool = True


class PrinterWrite(ProfileWrite):
    profile: PrinterProfile


class MaterialWrite(ProfileWrite):
    profile: MaterialProfile


class TariffWrite(ProfileWrite):
    profile: Tariff


class Calculation(c.Input):
    asset_id: UUID
    unit: ModelUnit = "auto"
    mode: Mode = "balanced"
    conditions: list[Condition] = Field(default_factory=list, max_length=6)
    service_temperature_c: int | None = Field(default=None, ge=-80, le=250)
    rush: bool = False
    services: list[Code] = Field(default_factory=list, max_length=10)

    @model_validator(mode="after")
    def unique_services(self):
        if len(set(self.services)) != len(self.services):
            raise ValueError("duplicate service")
        return self


class Manual(c.Input):
    printer: Code
    material: Code
    reason: str = Field(min_length=5, max_length=1000)
    print_seconds: int = Field(gt=0, le=31536000)
    plates: int = Field(ge=1, le=100000)
    model_material: Grams
    support_material: Grams
    other_material: Grams
    source: Literal["operator_estimate", "external_slicer", "measured"]
    rush: bool = False
    services: list[Code] = Field(default_factory=list, max_length=10)

    @model_validator(mode="after")
    def meaningful(self):
        if not self.model_material or len(set(self.services)) != len(self.services):
            raise ValueError("model material must be positive and services unique")
        return self


class SaveQuote(c.Revision):
    option: int = Field(default=0, ge=0, le=50)
    name: c.Name
    expires_at: AwareDatetime
    due_at: AwareDatetime
    inspected: bool = False
    override_total_cents: c.Cents | None = None
    override_reason: str | None = Field(default=None, min_length=5, max_length=1000)

    @model_validator(mode="after")
    def explain_override(self):
        if (self.override_total_cents is None) != (self.override_reason is None):
            raise ValueError("a price override requires a reason")
        return self


class NestingLine(c.Input):
    order_id: UUID
    item_id: UUID
    asset_id: UUID
    quantity: Annotated[int, Field(ge=1, le=100, strict=True)]
    unit: ModelUnit = "auto"


class NestingRequest(c.Input):
    items: list[NestingLine] = Field(min_length=1, max_length=100)
    material_profile: Code | None = None
    start_after: AwareDatetime | None = None

    @model_validator(mode="after")
    def bounded_items(self):
        if sum(line.quantity for line in self.items) > 100:
            raise ValueError("a nesting job supports up to 100 copies")
        if len({line.item_id for line in self.items}) != len(self.items):
            raise ValueError("combine quantities of repeated order items in the request")
        return self


class NestingPlacement(c.Input):
    copy_id: str = Field(pattern=r"^[0-9a-f-]{36}:[1-9][0-9]{0,2}$")
    plate: int = Field(ge=0, lt=100)
    x_mm: float = Field(ge=0, le=2000)
    y_mm: float = Field(ge=0, le=2000)
    rotation_deg: float = Field(ge=0, lt=360)


class NestingLayout(c.Input):
    printer: Code
    placements: list[NestingPlacement] = Field(min_length=1, max_length=100)


class NestingActual(c.Input):
    option: str = Field(min_length=3, max_length=64)
    plate: int = Field(ge=0, lt=100)
    units: list[UsedUnit] | None = Field(default=None, max_length=100)
    material_g: c.Amount
    print_seconds: Annotated[int, Field(gt=0, le=7 * 86400, strict=True)]
    shared_cost_cents: c.Cents = 0
