from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field, model_validator

from enot import contracts as c
from enot.inventory.contracts import UsedUnit

from .scheduler import Strategy


class Interval(c.Input):
    start: c.AwareDatetime
    end: c.AwareDatetime

    @model_validator(mode="after")
    def ordered(self):
        if self.end <= self.start:
            raise ValueError("end must follow start")
        return self


class Shift(Interval):
    worker: UUID


class Maintenance(Interval):
    printer: UUID
    reason: c.Name


class Settings(c.Input):
    enabled: bool = True
    mode: Literal["manual", "assisted"] = "assisted"
    strategy: Strategy = "balanced"
    horizon_days: int = Field(default=14, ge=1, le=28)
    shifts: list[Shift] = Field(default_factory=list, max_length=400)
    maintenance: list[Maintenance] = Field(default_factory=list, max_length=200)
    priorities: dict[UUID, Literal[0, 1, 2, 3]] = Field(default_factory=dict, max_length=200)


class SettingsWrite(Settings, c.Revision):
    pass


class Proposal(c.Input):
    strategy: Strategy
    replace_queued: bool = False


class Move(c.Revision):
    start: c.AwareDatetime


class Running(c.Revision):
    pass


class Actual(c.Revision):
    outcome: Literal["done", "failed"]
    material: Annotated[Decimal, Field(ge=0, max_digits=12, decimal_places=3)]
    units: list[UsedUnit] | None = Field(default=None, max_length=100)
    print_seconds: int = Field(ge=0, le=7 * 86400)
    labor_minutes: int = Field(default=0, ge=0, le=10080)
    reason: str = Field(default="", max_length=500)

    @model_validator(mode="after")
    def explain(self):
        if self.outcome == "done" and (not self.material or not self.print_seconds):
            raise ValueError("confirmed material and machine time required")
        if self.outcome == "failed" and not self.reason.strip():
            raise ValueError("reason required for a failed plate")
        return self


class Cancel(c.Revision):
    reason: c.Name


class SlaPlate(c.Input):
    print_seconds: int = Field(gt=0, le=7 * 86400)
    resin_ml: c.Amount


class SlaVerification(c.Input):
    option: str = Field(min_length=3, max_length=64)
    reference: str = Field(min_length=5, max_length=500)
    plates: list[SlaPlate] = Field(min_length=1, max_length=100)


class ReplaceUnits(c.Revision):
    units: list[UsedUnit] = Field(min_length=1, max_length=100)
