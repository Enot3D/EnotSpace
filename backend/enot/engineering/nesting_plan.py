"""Compare mixed platforms against the same parts sliced separately."""

import time
from collections import Counter, defaultdict
from dataclasses import asdict
from datetime import datetime, timedelta
from decimal import ROUND_CEILING, Decimal
from functools import partial

from shapely.geometry import mapping

from enot.core import fingerprint, now

from .contracts import MaterialProfile, PrinterProfile, Tariff
from .nesting import (
    Copy,
    Model,
    NestingBudgetExceeded,
    NestingError,
    Toolpaths,
    bed_outline,
    manual_layout,
    pack,
    platform_archive,
    working_area,
)
from .nesting_accounting import allocate
from .pricing import EstimateError, Usage, price
from .prusa import Cancelled, SliceError

D = Decimal
METHOD = "enot-smart-nesting-2"
HEURISTICS = {
    "bottom_left": partial(pack, algorithm="bottom_left"),
    "outline": partial(pack, algorithm="outline"),
}
DIRECT = {"model_preparation_labor", "postprocess_labor", "packaging", "other_order"}
ZERO = Usage(0, 0, D(0), D(0), D(0))
ASSET_TRIANGLES = 600_000


def build_copies(rows, load):
    copies, model_cache = [], {}
    triangles = 0
    for row in rows:
        key = (row["asset_sha256"], row["format"], row["unit"], tuple(row["axes"]))
        report, mesh = load(row)
        if not mesh or report["issues"]:
            raise NestingError(report["issues"][0] if report["issues"] else "model_geometry_unavailable")
        if key not in model_cache:
            triangles += report["triangles"]
            if triangles > ASSET_TRIANGLES:
                raise NestingBudgetExceeded("nesting_geometry_budget")
            model_cache[key] = Model(mesh, row["axes"])
        for number in range(1, row["quantity"] + 1):
            copy_id = f"{row['item_id']}:{number}"
            copies.append(Copy(copy_id, model_cache[key], row["order_id"], row["due_at"] or "~"))
    return copies


def part_amount(usage):
    return usage.model + usage.support + usage.other


def shared_cost(usage, printer, tariff, unit_cost):
    computed = price(usage, 1, printer, tariff, unit_cost)
    lines = {key: value for key, value in computed["cost_lines_cents"].items() if key not in DIRECT}
    return sum(lines.values()), computed["material_required_expected"]


def direct_costs(copies, printer, tariff):
    results = {
        order_id: price(ZERO, quantity, printer, tariff, 0)
        for order_id, quantity in Counter(copy.order_id for copy in copies).items()
    }
    return {
        order_id: sum(result["cost_lines_cents"][key] for key in DIRECT)
        for order_id, result in results.items()
    }


def equipment_process(profile, process):
    return process | {"bed_outline_mm": list(bed_outline(profile).exterior.coords)[:-1]}


def describe_plate(index, plate, usable_area):
    return {
        "index": index,
        "placements": [p.geometry | {"item_id": p.copy.id.rsplit(":", 1)[0]} for p in plate],
        "used_percent": round(100 * sum(p.footprint.body.area for p in plate) / usable_area, 3),
    }


def geometry_plan(plates, printer, process):
    usable_area = working_area(printer).area
    z = process["platform_lift_mm"] + process["base_height_mm"]
    described = []
    for index, plate in enumerate(plates):
        data = describe_plate(index, plate, usable_area)
        for output, placement in zip(data["placements"], plate, strict=True):
            output.update({"z_mm": z, "total_height_mm": round(z + placement.footprint.height, 6)})
        described.append(data)
    return {"plates": described, "feasible": None, "verified": False, "verification": "geometry_only"}


def score_plan(
    copies, plates, profile, printer, tariff, material, unit_cost, process, slice_plate, check, start
):
    usage_cache = {}
    direct = direct_costs(copies, printer, tariff)
    shared_by_order = Counter()
    reference_by_order = Counter()
    expected = D(0)
    total_grams = D(0)
    total_seconds, reference_seconds, reference_grams = 0, 0, D(0)
    plate_results = []
    completions = {}
    due_by_order = {copy.order_id: copy.due for copy in copies}
    elapsed = tariff.lead_hours * 3600 + len(direct) * tariff.model_preparation_minutes * 60
    usable = working_area(printer)
    fail_fraction = 1 - tariff.defective_percent / 100
    for plate_number, plate in enumerate(plates):
        check()
        usage = slice_plate(profile, printer, material, process, plate)
        shared, required = shared_cost(usage, printer, tariff, unit_cost)
        total_seconds += usage.print_seconds
        total_grams += part_amount(usage)
        expected += required
        weights = defaultdict(Decimal)

        for placement in plate:
            # Slice every distinct single-copy geometry/rotation under the same profile.
            # Identical copies reuse the measurement. Combined time always comes from the merged CLI run.
            key = (placement.copy.model, placement.angle)
            if key not in usage_cache:
                stats = slice_plate(profile, printer, material, process, [placement])
                one_cost, _ = shared_cost(stats, printer, tariff, unit_cost)
                usage_cache[key] = stats, one_cost
            stats, one_cost = usage_cache[key]
            weights[placement.copy.order_id] += part_amount(stats)
            reference_by_order[placement.copy.order_id] += one_cost
            reference_seconds += stats.print_seconds
            reference_grams += part_amount(stats)

        allocation = allocate(shared, weights)
        shared_by_order.update(allocation)
        elapsed += int(
            (
                D(usage.print_seconds + tariff.setup_minutes_per_plate * 60) / fail_fraction
            ).to_integral_value(rounding=ROUND_CEILING)
        )
        plate_quantities = Counter(p.copy.order_id for p in plate)
        for order_id in sorted(weights, key=lambda key: (due_by_order[key], key)):
            elapsed += tariff.postprocess_minutes_per_piece * plate_quantities[order_id] * 60
            completions[order_id] = start + timedelta(seconds=elapsed)
        plate_results.append(
            describe_plate(plate_number, plate, usable.area)
            | {
                "print_seconds": usage.print_seconds,
                "usage": asdict(usage),
                "shared_cost_cents": shared,
                "allocation_weights_g": dict(weights),
                "shared_cost_by_order_cents": allocation,
            }
        )
    deadlines = {copy.order_id: copy.due for copy in copies if copy.due != "~"}
    late = sorted(
        key for key, due in deadlines.items() if completions[key] > datetime.fromisoformat(due)
    )
    orders = [
        {
            "order_id": key,
            "direct_cost_cents": direct[key],
            "shared_cost_cents": shared_by_order[key],
            "nested_cost_cents": direct[key] + shared_by_order[key],
            "separate_cost_cents": direct[key] + reference_by_order[key],
            "savings_cents": reference_by_order[key] - shared_by_order[key],
            "estimated_finish_at": completions[key],
        }
        for key in sorted(direct)
    ]
    nest_cost = sum(direct.values()) + sum(shared_by_order.values())
    separate_cost = sum(direct.values()) + sum(reference_by_order.values())
    return {
        "plates": plate_results,
        "order_allocations": orders,
        "print_seconds": total_seconds,
        "material_g": total_grams,
        "required_with_waste_g": expected,
        "cost_cents": nest_cost,
        "separate": {
            "plates": len(copies),
            "print_seconds": reference_seconds,
            "material_g": reference_grams,
            "cost_cents": separate_cost,
        },
        "saving_cents": separate_cost - nest_cost,
        "saved_print_seconds": reference_seconds - total_seconds,
        "late_order_ids": late,
    }


def compare(payload, load, slice_plate, check, *, heuristics=None):
    heuristics = HEURISTICS if heuristics is None else heuristics
    technology = payload["process"].get("technology", "fdm")
    sla = technology == "sla"
    material = MaterialProfile.model_validate(payload["material"]["data"])
    stock = payload["inventory"]
    tariff = None if sla else Tariff.model_validate(payload["tariff"]["data"])
    available = None if sla else D(stock["on_hand"]) - D(stock["reserved"])
    request_start = payload["request"].get("start_after")
    start = max(now(), datetime.fromisoformat(request_start)) if request_start else now()
    manual = payload.get("manual")
    checks, options = [], []
    budget_reason = None

    def score(plates, profile, printer, process):
        if sla:
            return geometry_plan(plates, printer, process)
        result = score_plan(
            copies,
            plates,
            profile,
            printer,
            tariff,
            material,
            stock["unit_cost_cents"],
            process,
            slice_plate,
            check,
            start,
        )
        enough_stock = result["required_with_waste_g"] <= available
        return result | {
            "feasible": enough_stock and not result["late_order_ids"],
            "stock_sufficient": enough_stock,
            "verified": True,
            "verification": "fdm_slicer",
        }

    try:
        copies = build_copies(payload["items"], load)
        for profile in payload["printers"]:
            check()
            printer = PrinterProfile.model_validate(profile["data"])
            process = equipment_process(printer, payload["process"])
            saved_layouts = {}
            for algorithm in ("manual",) if manual else heuristics:
                check()
                option_id = f"{profile['code']}.{algorithm}"
                began = time.perf_counter()
                attempt = {"id": option_id, "printer": profile["code"], "algorithm": algorithm}
                checks.append(attempt)
                try:
                    if manual:
                        plates = manual_layout(copies, printer, process, manual["placements"], check)
                        missing = []
                    else:
                        plates, missing = heuristics[algorithm](copies, printer, process, check=check)
                    attempt.update(
                        {
                            "packing_ms": round((time.perf_counter() - began) * 1000, 2),
                            "unplaced": missing,
                            "placed_count": len(copies) - len(missing),
                            "plate_count": len(plates),
                        }
                    )
                    if missing:
                        attempt["reason"] = "nesting_no_valid_placement"
                        continue
                    layout_key = fingerprint(
                        [[(p.copy.id, p.x, p.y, p.angle) for p in plate] for plate in plates]
                    )
                    if layout_key not in saved_layouts:
                        saved_layouts[layout_key] = score(plates, profile, printer, process)
                    result = saved_layouts[layout_key]
                    attempt.update(
                        {
                            "geometry_verified": True,
                            "verified": result["verified"],
                            "used_percent": [plate["used_percent"] for plate in result["plates"]],
                        }
                    )
                    options.append(
                        result
                        | attempt
                        | {
                            "printer_profile": profile,
                            "bed": mapping(bed_outline(printer)),
                            "working_area": mapping(working_area(printer)),
                            "process": process,
                        }
                    )
                except NestingBudgetExceeded:
                    attempt["reason"] = "nesting_budget_exhausted"
                    raise
                except Cancelled:
                    raise
                except (NestingError, SliceError, EstimateError) as error:
                    attempt["reason"] = str(error)
        check()
    except NestingBudgetExceeded as error:
        budget_reason = str(error) or "nesting_time_limit"

    if sla:
        options.sort(
            key=lambda option: (
                len(option["plates"]),
                -sum(plate["used_percent"] for plate in option["plates"]),
                option["id"],
            )
        )
    else:
        options.sort(
            key=lambda option: (
                not option["feasible"],
                option["cost_cents"],
                len(option["plates"]),
                option["print_seconds"],
                option["id"],
            )
        )
    best = next((option["id"] for option in options if sla or option["feasible"]), None)
    return {
        "method": METHOD,
        "technology": technology,
        "options": options,
        "comparisons": checks,
        "budget_exhausted": budget_reason is not None,
        "budget_reason": budget_reason,
        "comparison_complete": budget_reason is None,
        "best_option_id": best,
        "start_assumed_at": None if sla else start,
        "incompatible_printers": payload["incompatible_printers"],
        "material_profile": payload["material"],
        "tariff": payload["tariff"],
    }


def physically_slice(plate, printer, material, process, engine, check):
    return engine.estimate_platform(
        platform_archive(plate),
        printer,
        material,
        process,
        toolpaths=Toolpaths(plate, printer),
        check=check,
    )
