"""Integration contract for TASK-005. Implementations run on a dedicated slicing worker."""

from dataclasses import dataclass
from decimal import Decimal
from typing import BinaryIO, Literal, Protocol
from uuid import UUID


@dataclass(frozen=True)
class SliceInput:
    studio_id: UUID
    asset_id: UUID
    format: Literal["stl", "obj", "3mf"]
    input_sha256: str
    technology: Literal["fdm", "sla"]
    printer_profile_version: str
    material_profile_version: str
    slicer_version: str


@dataclass(frozen=True)
class SliceResult:
    print_seconds: int
    material_quantity: Decimal
    material_unit: Literal["g", "ml"]
    warnings: tuple[str, ...]


class Slicer(Protocol):
    def estimate(self, specification: SliceInput, validated_original: BinaryIO) -> SliceResult:
        """Compute metrics from a ready asset in the same tenant and explicit profile versions."""
