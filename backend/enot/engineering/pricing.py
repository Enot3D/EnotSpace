"""Versioned estimates in integer kopecks and decimal g/ml quantities."""

from dataclasses import asdict, dataclass
from decimal import ROUND_CEILING, ROUND_HALF_UP, Decimal

FORMULA_VERSION = "enot-cost-1"
D = Decimal


class EstimateError(ValueError):
    pass


@dataclass(frozen=True)
class Usage:
    print_seconds: int
    plates: int
    model: Decimal
    support: Decimal
    other: Decimal


def cents(amount):
    return int(amount.quantize(D(1), rounding=ROUND_HALF_UP))


def price(usage, quantity, printer, tariff, material_unit_cost, *, rush=False, services=()):
    if any(code not in tariff.services for code in services):
        raise EstimateError("unknown_extra_service")
    if rush and tariff.rush_lead_hours is None:
        raise EstimateError("rush_requires_review")

    hours = D(usage.print_seconds) / 3600
    plates = usage.plates
    sla = printer.technology == "sla"
    external_waste = tariff.sla_resin_loss_ml_per_plate if sla else tariff.fdm_waste_g_per_plate
    setup = tariff.setup_minutes_per_plate * plates
    repeatable = {
        "model_material": usage.model * material_unit_cost,
        "support_material": usage.support * material_unit_cost,
        "slicer_process_material": usage.other * material_unit_cost,
        "off_slicer_material_losses": external_waste * plates * material_unit_cost,
        "electricity": hours * printer.average_power_kw * tariff.electricity_kwh_cents,
        "equipment_depreciation": hours * printer.depreciation_hour_cents,
        "equipment_maintenance": hours * printer.maintenance_hour_cents,
        "plate_setup_labor": D(setup) * tariff.labor_hour_cents / 60,
    }
    sla_minutes = 0
    if sla:
        sla_minutes = tariff.sla_postprocess_minutes_per_plate * plates
        repeatable.update(
            {
                "sla_solvent_consumables": D(plates * tariff.sla_wash_cents_per_plate),
                "sla_cure_energy_and_equipment": D(plates * tariff.sla_cure_cents_per_plate),
                "sla_release_film": D(plates * tariff.sla_film_cents_per_plate),
                "sla_wash_and_cure_labor": D(sla_minutes) * tariff.labor_hour_cents / 60,
            }
        )
    repeat_total = sum(repeatable.values())
    reject_fraction = tariff.defective_percent / 100
    postprocess = tariff.postprocess_minutes_per_piece * quantity
    costs = repeatable | {
        "expected_reprints": repeat_total * reject_fraction / (1 - reject_fraction),
        "model_preparation_labor": D(tariff.model_preparation_minutes) * tariff.labor_hour_cents / 60,
        "postprocess_labor": D(postprocess) * tariff.labor_hour_cents / 60,
        "packaging": D(tariff.packaging_cents + tariff.packaging_piece_cents * quantity),
        "other_order": D(tariff.other_order_cents),
    }
    service_price = 0
    service_minutes = 0
    for code in services:
        service = tariff.services[code]
        count = quantity if service.per_piece else 1
        minutes = service.labor_minutes * count
        service_minutes += minutes
        costs[f"service:{code}"] = service.cost_cents * D(count) + minutes * tariff.labor_hour_cents / 60
        service_price += service.sale_cents * count

    breakdown = {name: cents(value) for name, value in costs.items()}
    planned_cost = sum(breakdown.values())
    service_cost = sum(value for key, value in breakdown.items() if key.startswith("service:"))
    rate = tariff.price_percent / 100
    base_cost = D(planned_cost - service_cost)
    base_price = base_cost / (1 - rate) if tariff.price_policy == "margin" else base_cost * (1 + rate)
    tiers = [tier for tier in tariff.discount_tiers if quantity >= tier.from_quantity]
    discount = max(tiers, key=lambda tier: tier.from_quantity).percent if tiers else D(0)
    after_discount = base_price * (1 - discount / 100)
    rush_fee = after_discount * tariff.rush_percent / 100 if rush else D(0)
    before_rounding = max(D(tariff.minimum_cents), after_discount + rush_fee + service_price)
    rounding = tariff.rounding_cents
    total = int((before_rounding / rounding).to_integral_value(rounding=ROUND_CEILING)) * rounding
    if max(total, planned_cost) > 10**12:
        raise EstimateError("quote_limit_exceeded")
    lead = tariff.rush_lead_hours if rush else tariff.lead_hours
    work_minutes = setup + sla_minutes + postprocess + tariff.model_preparation_minutes + service_minutes
    lead_seconds = (
        int(
            (
                D(usage.print_seconds + (setup + sla_minutes) * 60) / (1 - reject_fraction)
            ).to_integral_value(rounding=ROUND_CEILING)
        )
        + (work_minutes - setup - sla_minutes) * 60
        + lead * 3600
    )
    return {
        "formula_version": FORMULA_VERSION,
        "quantity": quantity,
        "usage": asdict(usage),
        "material_unit": "ml" if sla else "g",
        "material_per_unit_cents": material_unit_cost,
        "off_slicer_material": external_waste * plates,
        "material_required_expected": (
            usage.model + usage.support + usage.other + external_waste * plates
        )
        / (1 - reject_fraction),
        "cost_lines_cents": breakdown,
        "planned_cost_cents": planned_cost,
        "expected_profit_cents": total - planned_cost,
        "price_steps": {
            "policy": tariff.price_policy,
            "percent": tariff.price_percent,
            "base_cents": cents(base_price),
            "discount_percent": discount,
            "discount_cents": cents(base_price - after_discount),
            "rush_cents": cents(rush_fee),
            "services_cents": service_price,
            "minimum_cents": tariff.minimum_cents,
            "rounding_cents": rounding,
        },
        "total_cents": total,
        "lead_seconds": lead_seconds,
    }
