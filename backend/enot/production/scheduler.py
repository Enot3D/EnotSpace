"""Bounded scheduling on measured alternatives, with printer and operator calendars."""

from collections import Counter, defaultdict
from dataclasses import dataclass
from time import perf_counter
from typing import Literal

Strategy = Literal["time", "cost", "utilization", "due", "balanced"]
STRATEGIES = ("time", "cost", "utilization", "due", "balanced")


@dataclass(frozen=True)
class Plate:
    print_seconds: int
    setup_seconds: int
    post_seconds: int
    material_milli: int
    cost_cents: int


@dataclass(frozen=True)
class Option:
    key: str
    items: frozenset[str]
    printer: str
    material: str
    plates: tuple[Plate, ...]


@dataclass(frozen=True)
class Demand:
    order: str
    due: int | None
    priority: int
    created: int = 0


@dataclass(frozen=True)
class Slot:
    option: str
    plate: int
    printer: str
    start: int
    print_start: int
    print_end: int
    post_start: int
    end: int
    setup_by: str | None
    post_by: str | None


def free_at(intervals, start, duration):
    for left, right in sorted(intervals):
        if start + duration <= left:
            break
        start = max(start, right)
    return start


def labor_slot(calendars, busy, start, duration, stop):
    if not duration:
        return (start, None)
    candidates = []
    for worker, shifts in calendars.items():
        for left, right in shifts:
            if right <= start or left >= stop:
                continue
            at = free_at(busy[worker], max(start, left), duration)
            if at + duration <= min(right, stop):
                candidates.append((at, worker))
                break
    return min(candidates, default=None)


def place(option, anchor, stop, unavailable, shifts, staff_busy, *, exact=False):
    printer_busy = sorted(unavailable[option.printer])
    assigned = []
    cursor = anchor
    for index, plate in enumerate(option.plates):
        segments = [(left, right) for left, right in printer_busy if right > cursor]
        for left, right in [*segments, (stop, stop)]:
            if cursor >= stop:
                return None
            setup = labor_slot(shifts, staff_busy, cursor, plate.setup_seconds, left)
            if setup:
                start, setup_by = setup
                if exact and start != anchor:
                    return None
                print_start = start + plate.setup_seconds
                print_end = print_start + plate.print_seconds
                if print_end <= left:
                    post = labor_slot(shifts, staff_busy, print_end, plate.post_seconds, left)
                    if post:
                        post_start, post_by = post
                        end = post_start + plate.post_seconds
                        assigned.append(
                            Slot(
                                option.key,
                                index,
                                option.printer,
                                start,
                                print_start,
                                print_end,
                                post_start,
                                end,
                                setup_by,
                                post_by,
                            )
                        )
                        cursor = end
                        break
            if exact:
                return None
            cursor = max(cursor, right)
        else:
            return None
    return assigned


def evaluate(slots, chosen, demand, anchor, printer_count):
    finishes = defaultdict(list)
    covered = set()
    for option, group in chosen:
        covered.update(option.items)
        for item in option.items:
            finishes[demand[item].order].append(group[-1].end)
    all_items = defaultdict(set)
    for item, task in demand.items():
        all_items[task.order].add(item)
    late, delayed, weighted_delay = [], 0, 0
    complete = {}
    for order, items in all_items.items():
        task = demand[min(items)]
        if items <= covered:
            complete[order] = max(finishes[order])
            delay = max(0, complete[order] - task.due) if task.due is not None else 0
            if delay:
                late.append(order)
                delayed += delay
                weighted_delay += delay * (1 + task.priority)
    makespan = max((slot.end - anchor for slot in slots), default=0)
    printing = sum(slot.print_end - slot.print_start for slot in slots)
    occupied = sum(slot.end - slot.start for slot in slots)
    capacity = makespan * max(1, printer_count)
    return {
        "covered_items": len(covered),
        "completed_orders": len(complete),
        "incomplete_orders": sorted(all_items.keys() - complete.keys()),
        "late_order_ids": sorted(late),
        "late_orders": len(late),
        "delay_seconds": delayed,
        "weighted_delay_seconds": weighted_delay,
        "finish_by_order": complete,
        "makespan_seconds": makespan,
        "print_seconds": printing,
        "plate_count": len(slots),
        "utilization_percent": round(printing * 100 / capacity, 2) if capacity else 0,
        "occupied_seconds": occupied,
        "cost_cents": sum(plate.cost_cents for option, _ in chosen for plate in option.plates),
    }


def objective(metrics, strategy):
    cost, duration = metrics["cost_cents"], metrics["makespan_seconds"]
    delay, late = metrics["weighted_delay_seconds"], metrics["late_orders"]
    utilization = metrics["utilization_percent"]
    return (
        -metrics["covered_items"],
        -metrics["completed_orders"],
        *{
            "time": (duration, late, cost, -utilization),
            "cost": (cost, late, duration, -utilization),
            "utilization": (-utilization, duration, cost, late),
            "due": (late, delay, duration, cost),
            "balanced": (late, duration / 3600 + cost / 10000 + delay / 3600, -utilization),
        }[strategy],
    )


def solve(
    demand, options, stock, anchor, stop, unavailable, shifts, staff_busy, strategy, *, budget=0.4
):
    started = perf_counter()
    keys = sorted(demand, key=lambda key: (demand[key].created, key))
    due = lambda key: (
        demand[key].due if demand[key].due is not None else stop + 1,
        -demand[key].priority,
        key,
    )
    by_item = defaultdict(list)
    for option in sorted(options, key=lambda value: value.key):
        for item in option.items:
            by_item[item].append(option)

    def trial(sequence, mode, mixed, deadline):
        occupied = defaultdict(list, {key: intervals.copy() for key, intervals in unavailable.items()})
        staff = defaultdict(list, {key: intervals.copy() for key, intervals in staff_busy.items()})
        goods = dict(stock)
        covered, chosen, slots = set(), [], []
        interrupted = False
        for item in sequence:
            if perf_counter() >= deadline:
                interrupted = True
                break
            if item in covered:
                continue
            candidates = []
            for option in by_item[item]:
                if perf_counter() >= deadline:
                    interrupted = True
                    break
                if option.items & covered or (not mixed and len(option.items) != 1):
                    continue
                need = sum(plate.material_milli for plate in option.plates)
                short = need - goods.get(option.material, 0)
                if short > 0:
                    continue
                group = place(option, anchor, stop, occupied, shifts, staff)
                if not group:
                    continue
                duration = group[-1].end - anchor
                cost = sum(plate.cost_cents for plate in option.plates)
                late = sum(
                    demand[key].due is not None and group[-1].end > demand[key].due
                    for key in option.items
                )
                loading = sum(slot.print_end - slot.print_start for slot in group) / max(1, duration)
                score = {
                    "first": (option.printer, duration),
                    "time": (duration, cost),
                    "cost": (cost / len(option.items), duration),
                    "utilization": (-loading, duration),
                    "due": (late, duration),
                    "balanced": (late, (duration / 3600 + cost / 10000) / len(option.items)),
                }[mode]
                candidates.append((score, option.key, option, group, need))
            if candidates:
                _, _, option, group, need = min(candidates)
                goods[option.material] -= need
                covered.update(option.items)
                chosen.append((option, group))
                for slot in group:
                    occupied[slot.printer].append((slot.start, slot.end))
                    if slot.setup_by:
                        staff[slot.setup_by].append((slot.start, slot.print_start))
                    if slot.post_by:
                        staff[slot.post_by].append((slot.post_start, slot.end))
                slots.extend(group)
        metrics = evaluate(slots, chosen, demand, anchor, len(unavailable))
        # Read each unscheduled item's measured single variant once. Project material
        # on the remaining balance so that two orders cannot use the same free grams.
        shortage = Counter()
        for item in sequence:
            if item in covered:
                continue
            requirements = [
                (sum(plate.material_milli for plate in option.plates), option.material)
                for option in by_item[item]
                if len(option.items) == 1
            ]
            if requirements:
                required, material = min(
                    requirements, key=lambda row: (max(0, row[0] - goods.get(row[1], 0)), row)
                )
                available = goods.get(material, 0)
                if required > available:
                    shortage[material] += required - available
                goods[material] = max(0, available - required)
        metrics["shortage_milli"] = dict(shortage)
        return slots, metrics, interrupted

    deadline = started + budget
    baseline, baseline_metrics, baseline_interrupted = trial(keys, "first", False, started + budget / 2)
    best = (baseline, baseline_metrics)
    ordered = sorted(keys, key=due)
    trials = [(ordered, strategy, True), (ordered, strategy, False)]
    trials.extend(
        (sequence, mode, True)
        for mode in STRATEGIES
        for sequence in (
            ordered,
            sorted(keys, key=lambda key: (-demand[key].priority, due(key))),
            keys,
            ordered[::-1],
        )
    )
    checks = 0
    interrupted = baseline_interrupted
    for sequence, mode, mixed in trials:
        if perf_counter() - started >= budget:
            break
        slots, metrics, partial = trial(sequence, mode, mixed, deadline)
        checks += 1
        interrupted |= partial
        if objective(metrics, strategy) < objective(best[1], strategy):
            best = slots, metrics
    return (
        best[0],
        best[1],
        baseline_metrics,
        {
            "evaluated": checks + 1,
            "budget_exhausted": interrupted or checks < len(trials),
            "runtime_ms": round((perf_counter() - started) * 1000, 2),
        },
    )
