"""Explainable eligibility, conservative bed layout and quote alternatives."""

import math
from decimal import Decimal

from .contracts import MaterialProfile, PrinterProfile, Tariff
from .geometry import platform_mesh
from .pricing import EstimateError, Usage, price
from .prusa import Cancelled, SliceError, profile_ini

MAX_AUTO_QUANTITY = 500
MAX_PLANS = 4
MIN_CONTACT_RATIO = 0.02
D = Decimal


def eligible(request, calculation, printer, material):
    if material.family not in printer.materials:
        return False
    if request["color"] and request["color"].strip().casefold() != material.color.casefold():
        return False
    if not set(calculation.conditions) <= set(material.verified_conditions):
        return False
    temperature = calculation.service_temperature_c
    if temperature is not None and (
        temperature < 0 or material.rated_service_c is None or temperature > material.rated_service_c
    ):
        return False
    if printer.technology == "sla":
        return True
    if (
        material.nozzle_c <= 0
        or material.nozzle_c > printer.max_nozzle_c
        or material.bed_c > printer.max_bed_c
    ):
        return False
    return printer.enclosure or material.family not in {"ABS", "ASA"}


def grid(orientation, printer, quantity, face_count):
    # The legacy single-model calculation assumes a rectangular unobstructed bed.
    if printer.bed_shape != "rectangle" or printer.excluded_zones_mm:
        return []
    dimensions = orientation["size_mm"]
    if dimensions[2] > printer.bed_mm[2] + 1e-6:
        return []
    supports = orientation["supports_likely"]
    edge = max(printer.edge_mm, 12) if supports else printer.edge_mm
    spacing = max(printer.spacing_mm, 12) if supports else printer.spacing_mm
    span = [value - 2 * edge for value in printer.bed_mm[:2]]
    if any(size > available + 1e-6 for size, available in zip(dimensions[:2], span, strict=True)):
        return []
    step_x, step_y = [length + spacing for length in dimensions[:2]]
    cols, rows = [
        math.floor((value + spacing + 1e-6) / step)
        for value, step in zip(span, (step_x, step_y), strict=True)
    ]
    count = min(quantity, cols * rows, printer.max_copies_per_plate, max(1, 200_000 // face_count))
    return center([(i % cols * step_x, i // cols * step_y) for i in range(count)], dimensions, printer)


def center(offsets, size, printer):
    if not offsets:
        return []
    shift = [
        (
            printer.bed_mm[axis]
            - size[axis]
            - min(p[axis] for p in offsets)
            - max(p[axis] for p in offsets)
        )
        / 2
        for axis in range(2)
    ]
    return [(round(x + shift[0], 6), round(y + shift[1], 6)) for x, y in offsets]


def oriented_options(report, printer, quantity):
    for candidate in report["orientations"]:
        for spin in (False, True):
            orientation = candidate
            if spin:
                x, y, z = candidate["axes"]
                width, depth, height = candidate["size_mm"]
                orientation = candidate | {"axes": [-y, x, z], "size_mm": [depth, width, height]}
            offsets = grid(orientation, printer, quantity, report["triangles"])
            if offsets:
                yield orientation, offsets


def process_for(request, printer, orientation, mode):
    strength = request["priority"] == "strength"
    level = (request["load"] if strength else request["detail"]) or 0
    height = (
        0.12 if (not strength and level >= 3) or mode == "quality" else (0.26 if mode == "time" else 0.2)
    )
    return {
        "layer_height_mm": round(min(printer.max_layer_mm, max(printer.min_layer_mm, height)), 3),
        "infill_percent": (25 if level >= 2 else 18) if strength else 12,
        "walls": (4 if level >= 2 else 3) if strength else 2,
        "supports": orientation["supports_likely"],
        "orientation": orientation,
    }


def line_snapshot(spec, price_snapshot, process, placement, method, **extra):
    return {
        "method": method,
        "printer": spec["printer"],
        "material": spec["material"],
        "tariff": spec["tariff"],
        "stock": spec["stock"],
        "price": price_snapshot,
        "process": process,
        "placement": placement,
        **extra,
    }


def stock_sufficient(snapshot, required):
    return D(str(snapshot["on_hand"])) - D(str(snapshot["reserved"])) >= required


def manual_option(spec, body, quantity):
    usage = Usage(
        body.print_seconds, body.plates, body.model_material, body.support_material, body.other_material
    )
    p = PrinterProfile.model_validate(spec["printer"]["data"])
    computation = price(
        usage,
        quantity,
        p,
        Tariff.model_validate(spec["tariff"]["data"]),
        spec["stock"]["unit_cost_cents"],
        rush=body.rush,
        services=body.services,
    )
    return line_snapshot(
        spec,
        computation,
        None,
        {"plates": body.plates, "verified": False},
        body.source,
        reason=body.reason,
        stock_sufficient=stock_sufficient(spec["stock"], computation["material_required_expected"]),
    )


def compare(report, mesh, request, calculation, specs, slice_plate):
    reasons = list(report["issues"])
    if request["auto_slicing_allowed"] is not True or (
        request["priority"] == "strength" and (request["load"] or 0) >= 4
    ):
        reasons.append("specialist_review_required")
    if any(word in calculation.conditions for word in ("chemical", "food_contact")):
        reasons.append("specialist_review_required")
    if request["quantity"] > MAX_AUTO_QUANTITY:
        reasons.append("quantity_above_automatic_limit")
    if reasons:
        return [], [], sorted(set(reasons))

    candidates, recommendations = [], []
    quantity = request["quantity"]
    for spec in specs:
        printer = PrinterProfile.model_validate(spec["printer"]["data"])
        material = MaterialProfile.model_validate(spec["material"]["data"])
        if not eligible(request, calculation, printer, material):
            continue
        layouts = list(oriented_options(report, printer, quantity))
        if not layouts:
            continue
        # For functional parts retain the source Z unless a specialist confirms a different load orientation.
        strength = request["priority"] == "strength"
        if strength:
            layouts = [layout for layout in layouts if layout[0]["axes"][2] == 3]
        if not layouts:
            continue
        best = sorted(
            layouts,
            key=lambda layout: (
                layout[0]["overhang_mm2"],
                -len(layout[1]),
                -layout[0]["contact_mm2"],
            ),
        )
        orientation, offsets = best[0]
        process = process_for(request, printer, orientation, calculation.mode)
        quality = (process["layer_height_mm"], orientation["overhang_mm2"], -orientation["contact_mm2"])
        manual = printer.technology != "fdm" or not printer.calibrated
        recommendations.append(
            {
                "printer": spec["printer"]["code"],
                "material": spec["material"]["code"],
                "technology": printer.technology,
                "material_family": material.family,
                "size_mm": orientation["size_mm"],
                "process": process
                if printer.technology == "fdm"
                else {
                    "orientation": orientation,
                    "supports": "operator_review",
                    "layer_height_mm": min(printer.max_layer_mm, max(printer.min_layer_mm, 0.05)),
                },
                "copies_per_plate_preflight": len(offsets),
                "manual": manual,
                "reasons": [
                    "material_color_and_conditions_match",
                    "model_fits_profile_volume",
                    *([] if printer.calibrated else ["profile_calibration_required"]),
                    *(
                        ["sla_requires_operator_support_and_slicing"]
                        if printer.technology == "sla"
                        else []
                    ),
                    *(
                        ["source_vertical_axis_preserved"]
                        if strength
                        else ["orientation_reduces_overhang"]
                    ),
                ],
            }
        )
        if manual or orientation["contact_mm2"] < MIN_CONTACT_RATIO * math.prod(
            orientation["size_mm"][:2]
        ):
            continue
        for size in sorted({1, len(offsets)}, reverse=True):
            candidates.append((size != len(offsets), quality, spec, process, offsets[:size]))

    if not recommendations:
        reasons.append("no_compatible_printer_material_and_stock")
    if not candidates:
        return [], recommendations, reasons + ["automatic_slicing_unavailable_for_model"]

    options = []

    def initial_score(candidate):
        separate, quality, spec, process, positions = candidate
        printer = spec["printer"]["data"]
        material = spec["material"]["data"]
        speed = min(
            printer["print_speed_mm_s"],
            material["max_flow_mm3_s"] / (printer["nozzle_mm"] * process["layer_height_mm"]),
        )
        machine_cost = D(printer["depreciation_hour_cents"]) + D(printer["maintenance_hour_cents"])
        material_cost = spec["stock"]["unit_cost_cents"]
        return separate, {
            "cost": (material_cost, machine_cost, -len(positions), quality),
            "time": (-speed, -len(positions), quality),
            "quality": quality,
            "balanced": (-len(positions), quality, material_cost, machine_cost),
        }[calculation.mode]

    candidates.sort(key=initial_score)
    # Keep both packing strategies for the first viable profile when bounding the search.
    first_spec = candidates[0][2]
    primary = [row for row in candidates if row[2] is first_spec]
    remainder = [row for row in candidates if row[2] is not first_spec]
    selected = (primary + remainder)[:MAX_PLANS]
    for _, quality, spec, process, offsets in selected:
        p = PrinterProfile.model_validate(spec["printer"]["data"])
        m = MaterialProfile.model_validate(spec["material"]["data"])
        tariff = Tariff.model_validate(spec["tariff"]["data"])
        full, partial = divmod(quantity, len(offsets))
        plate_runs = [(full, offsets)] + ([(1, offsets[:partial])] if partial else [])
        trays = []
        try:
            for repetitions, positions in plate_runs:
                positions = center(positions, process["orientation"]["size_mm"], p)
                stats = slice_plate(p, m, process, positions, spec, mesh)
                trays.append((repetitions, positions, stats))
            usage = Usage(
                sum(n * s.print_seconds for n, _, s in trays),
                sum(n for n, _, _ in trays),
                sum(n * s.model for n, _, s in trays),
                sum(n * s.support for n, _, s in trays),
                sum(n * s.other for n, _, s in trays),
            )
            computation = price(
                usage,
                quantity,
                p,
                tariff,
                spec["stock"]["unit_cost_cents"],
                rush=calculation.rush,
                services=calculation.services,
            )
        except Cancelled:
            raise
        except (SliceError, EstimateError) as error:
            reasons.append(str(error))
            continue
        if not stock_sufficient(spec["stock"], computation["material_required_expected"]):
            reasons.append("insufficient_stock_for_batch")
            continue
        options.append(
            line_snapshot(
                spec,
                computation,
                process,
                {
                    "verified": True,
                    "plates": usage.plates,
                    "plate_runs": [
                        {
                            "repetitions": n,
                            "offsets_mm": positions,
                            "copies": len(positions),
                            "print_seconds": stats.print_seconds,
                            "model_g": stats.model,
                            "support_g": stats.support,
                            "other_g": stats.other,
                        }
                        for n, positions, stats in trays
                    ],
                },
                "fdm_slicer",
                quality=quality,
                profile_ini=profile_ini(p, m, process),
            )
        )

    if not options:
        return [], recommendations, sorted(set(reasons + ["requires_manual_quote"]))

    def metrics(option):
        result = option["price"]
        return result["planned_cost_cents"], result["lead_seconds"], option["quality"]

    lower_cost = min(metrics(option)[0] for option in options) or 1
    lower_time = min(metrics(option)[1] for option in options) or 1

    def score(option):
        cost, duration, quality = metrics(option)
        return {
            "cost": (cost, duration, quality),
            "time": (duration, cost, quality),
            "quality": (quality, cost, duration),
            "balanced": ((cost / lower_cost + duration / lower_time) / 2, quality, cost),
        }[calculation.mode]

    return sorted(options, key=score), recommendations, sorted(set(reasons))


def arrange(mesh, process, offsets):
    return platform_mesh(mesh, process["orientation"]["axes"], offsets)
