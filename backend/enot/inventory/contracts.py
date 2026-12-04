from datetime import date
from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field, StringConstraints, model_validator

from enot.contracts import Amount, Input, Name, Revision

Balance = Annotated[Decimal, Field(ge=0, max_digits=12, decimal_places=3)]
Short = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Note = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
Category = Literal["spool", "resin_container"]


class Passport(Input):
    name: Name
    manufacturer: Short | None = None
    brand: Short | None = None
    material_type: Short | None = None
    color: Short | None = None
    hex_color: str | None = Field(default=None, pattern=r"^#[0-9A-Fa-f]{6}$")
    sku: Short | None = None
    lot: Short | None = None
    barcode: Short | None = Field(default=None, max_length=100)
    diameter_mm: Amount | None = Field(default=None, le=10)
    tare_g: Balance | None = None
    density_g_ml: Amount | None = Field(default=None, le=50)
    net_mass_g: Amount | None = None
    opened_on: date | None = None
    expires_on: date | None = None
    location: Short | None = None
    comments: str | None = Field(default=None, max_length=1000)
    data_source: str | None = Field(default=None, max_length=500)


class Line(Input):
    material_id: UUID
    category: Category
    passport: Passport
    initial: Amount
    current: Balance | None = None
    purchase_cents: int | None = Field(default=None, ge=0, le=10**11)
    count: int = Field(default=1, ge=1, le=200)

    @model_validator(mode="after")
    def check_balance(self):
        if self.current is not None and self.current > self.initial:
            raise ValueError("Current balance exceeds original quantity")
        return self


class Receipt(Input):
    source: Literal["purchase", "existing"] = "purchase"
    supplier_id: UUID | None = None
    purchased_on: date | None = None
    reference: Name | None = None
    lines: list[Line] = Field(min_length=1, max_length=200)

    @model_validator(mode="after")
    def check_size(self):
        if sum(line.count for line in self.lines) > 200:
            raise ValueError("Maximum 200 units per receipt")
        if self.source == "purchase" and any(
            line.current not in (None, line.initial) for line in self.lines
        ):
            raise ValueError("A purchase starts with the full initial quantity")
        return self


class Supplier(Input):
    name: Name
    contact: str | None = Field(default=None, max_length=250)
    notes: str | None = Field(default=None, max_length=1000)


class Template(Input):
    name: Name
    line: Line


class Adjustment(Revision):
    reason: Note
    balance: Balance | None = None
    gross_g: Balance | None = None

    @model_validator(mode="after")
    def check_observation(self):
        if (self.balance is None) == (self.gross_g is None):
            raise ValueError("Choose one observation")
        return self


class Assign(Revision):
    printer_id: UUID | None = None
    slot: Short | None = Field(default=None, max_length=40)

    @model_validator(mode="after")
    def check_slot(self):
        if (self.printer_id is None) != (self.slot is None):
            raise ValueError("Printer and slot must be specified together")
        return self


class Location(Revision):
    location: Short | None
    reason: Note


class Minimum(Input):
    minimum: Balance


class UsedUnit(Input):
    unit_id: UUID
    quantity: Amount


class PassportEdit(Revision):
    passport: Passport


class Photo(Revision):
    jpeg: str = Field(min_length=8, max_length=200000)
