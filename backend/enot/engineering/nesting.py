"""Geometry and interchangeable Bottom-Left heuristics for print platform layouts."""

import io
import itertools
import math
import zipfile
from dataclasses import dataclass
from functools import cached_property

import numpy as np
import shapely
from shapely import LineString, Point, Polygon, STRtree, box
from shapely.affinity import translate

from .prusa import SliceError

EPSILON = 0.00005
PLATE_TRIANGLES = 200_000
STL_FACE = np.dtype([("normal", "<f4", 3), ("vertices", "<f4", (3, 3)), ("attr", "<u2")])
SEARCH_LIMIT = 700
ROTATIONS = (0, 90, 180, 270)


class NestingError(ValueError):
    pass


class NestingBudgetExceeded(Exception):
    pass


def polygon(points):
    contour = Polygon(points)
    if contour.is_empty or not contour.is_valid or contour.area <= EPSILON:
        raise NestingError("invalid_platform_polygon")
    return contour


def bed_outline(profile):
    x, y = profile.bed_mm[:2]
    if profile.bed_outline_mm:
        return polygon(profile.bed_outline_mm)
    if profile.bed_shape == "ellipse":
        return Polygon(
            [
                (x * (1 + math.cos(a)) / 2, y * (1 + math.sin(a)) / 2)
                for a in np.linspace(0, 2 * math.pi, 96, endpoint=False)
            ]
        )
    return box(0, 0, x, y)


def forbidden_area(profile):
    return shapely.union_all([polygon(points) for points in profile.excluded_zones_mm]).buffer(
        profile.edge_mm
    )


def working_area(profile):
    outer = bed_outline(profile).buffer(-profile.edge_mm, join_style="mitre")
    if profile.excluded_zones_mm:
        outer = outer.difference(forbidden_area(profile))
    if outer.is_empty or outer.area <= EPSILON:
        raise NestingError("no_printable_area")
    return outer


@dataclass(frozen=True)
class Footprint:
    body: object
    vertices: np.ndarray
    height: float

    @cached_property
    def outline(self):
        preview = self.body.simplify(0.05, preserve_topology=True)
        return preview if shapely.get_num_coordinates(preview) <= 128 else None


class Model:
    def __init__(self, mesh, axes):
        self.vertices = np.frombuffer(mesh, dtype=STL_FACE, offset=84)["vertices"][
            :, :, [abs(axis) - 1 for axis in axes]
        ].astype(float) * np.sign(axes)
        self._rotations = {}

    def footprint(self, angle):
        if angle not in self._rotations:
            theta = math.radians(angle)
            c, s = round(math.cos(theta), 14), round(math.sin(theta), 14)
            points = self.vertices @ np.array([[c, s, 0], [-s, c, 0], [0, 0, 1]])
            minimum = points.min(axis=(0, 1))
            points -= minimum
            triangles = shapely.polygons(points[:, :, :2])
            body = shapely.union_all(triangles[shapely.area(triangles) > 0])
            if body.is_empty or not body.is_valid or body.area <= EPSILON:
                raise NestingError("model_projection_failed")
            body = body.simplify(0)
            self._rotations[angle] = Footprint(body, points, float(points[:, :, 2].max()))
        return self._rotations[angle]


@dataclass(frozen=True)
class Copy:
    id: str
    model: Model
    order_id: str
    due: str


@dataclass(frozen=True)
class Placement:
    copy: Copy
    x: float
    y: float
    angle: float
    footprint: Footprint
    clearance: object
    projection: object
    envelope: object

    @property
    def geometry(self):
        return {
            "copy_id": self.copy.id,
            "order_id": self.copy.order_id,
            "x_mm": self.x,
            "y_mm": self.y,
            "rotation_deg": self.angle,
            "projected_area_mm2": round(self.footprint.body.area, 5),
            "outline": (
                shapely.geometry.mapping(translate(self.footprint.outline, self.x, self.y))
                if self.footprint.outline is not None
                else None
            ),
        }


def spaces(footprint, profile, process):
    if profile.technology == "sla":
        margin = max(process["base_margin_mm"], profile.support_clearance_mm)
    else:
        margin = (
            max(
                process["brim_mm"],
                process["raft_expansion_mm"] if process["raft_layers"] else 0,
                profile.support_clearance_mm if process["supports"] else 0,
            )
            + profile.nozzle_mm
        )
    envelope = footprint.body.buffer(margin, join_style="mitre", mitre_limit=2)
    clearance = envelope.buffer(profile.spacing_mm / 2, join_style="mitre", mitre_limit=2)
    return envelope, clearance


def overlap(candidate, tree):
    if tree is None:
        return False
    return any(candidate.relate_pattern(tree.geometries[i], "T********") for i in tree.query(candidate))


def options(model, profile, process, angles):
    for angle in angles:
        footprint = model.footprint(angle)
        if profile.technology == "sla":
            z_extra = process["platform_lift_mm"] + process["base_height_mm"]
        else:
            layers = process["raft_layers"] + int(process["raft_layers"] > 0)
            z_extra = layers * process["layer_height_mm"]
        if footprint.height + z_extra <= profile.bed_mm[2] + EPSILON:
            yield angle, footprint, *spaces(footprint, profile, process)


def vertices(shape, limit):
    coords = shapely.get_coordinates(shape)
    step = max(1, math.ceil(len(coords) / limit))
    return coords[::step][:limit]


def candidate_origins(area, placed, clearance, outline):
    left, bottom, right, top = area.bounds
    sx, sy, ex, ey = clearance.bounds
    width, height = ex - sx, ey - sy
    if width > right - left + EPSILON or height > top - bottom + EPSILON:
        return []

    # Contact events on the bed and on already positioned parts. Fractional bed anchors let
    # the same search work on curved beds and in disconnected regions around forbidden zones.
    x_values = {left, right - width, (left + right - width) / 2}
    y_values = {bottom, top - height, (bottom + top - height) / 2}
    for entry in placed:
        x1, y1, x2, y2 = entry.clearance.bounds
        x_values.update((x2 + EPSILON, x1 - width - EPSILON))
        y_values.update((y2 + EPSILON, y1 - height - EPSILON))
    if outline:
        for x, y in vertices(area.boundary, 32):
            x_values.update((x + EPSILON, x - width - EPSILON))
            y_values.update((y + EPSILON, y - height - EPSILON))

    def events(values, lower, upper, shift):
        distinct = {}
        for value in sorted(values):
            if lower - EPSILON <= value <= upper + EPSILON:
                origin = round(float(value - shift), 6)
                distinct[round(origin, 3)] = origin
        return sorted(distinct.values())

    xs = events(x_values, left, right - width, sx)
    ys = events(y_values, bottom, top - height, sy)
    contacts = set(itertools.islice(itertools.product(ys, xs), SEARCH_LIMIT))
    if outline:
        local = vertices(clearance.boundary, 14)
        for entry in placed[-14:]:
            for px, py in vertices(entry.clearance.boundary, 14):
                for vx, vy in local:
                    x, y = px - vx, py - vy
                    if left <= x + sx <= right - width and bottom <= y + sy <= top - height:
                        contacts.add((round(float(y), 6), round(float(x), 6)))
    # Reserve checks for higher rows and curved boundaries even when lower rows exhaust the search budget.
    edges = {(y, x) for y in ys for x in xs[:: max(1, len(xs) // 3)][:4]}
    return sorted(set(sorted(contacts)[:SEARCH_LIMIT]) | edges)


def place_copy(copy, variants, area, plate, outline, check):
    tree = STRtree([p.clearance for p in plate]) if plate else None
    best = None
    for angle, footprint, envelope, clearance in variants:
        min_x, min_y = clearance.bounds[:2]
        for index, (y, x) in enumerate(candidate_origins(area, plate, clearance, outline)):
            if index % 64 == 0:
                check()
            score = (round(y + min_y, 6), round(x + min_x, 6), angle)
            if best is not None and score >= best[0]:
                break
            shape = translate(clearance, x, y)
            if area.covers(shape) and not overlap(shape, tree):
                best = (
                    score,
                    Placement(
                        copy,
                        x,
                        y,
                        angle,
                        footprint,
                        shape,
                        translate(footprint.body, x, y),
                        translate(envelope, x, y),
                    ),
                )
                break
    return None if best is None else best[1]


def unique_variants(model, profile, process):
    known = set()
    for angle, footprint, envelope, clearance in options(model, profile, process, ROTATIONS):
        key = shapely.normalize(footprint.body).wkb
        if key not in known:
            yield angle, footprint, envelope, clearance
            known.add(key)


def pack(copies, profile, process, algorithm, check=lambda: None):
    """Bottom-Left first-fit with either bounding-edge events or extra polygon contacts."""
    area = working_area(profile)
    shapely.prepare(area)
    outline = algorithm == "outline"
    variants = {}
    for model in dict.fromkeys(copy.model for copy in copies):
        check()
        variants[model] = tuple(unique_variants(model, profile, process))

    def weight(copy):
        return copy.model.footprint(0).body.area

    order = sorted(
        copies,
        key=(lambda c: (-weight(c), c.due, c.id)) if outline else (lambda c: (c.due, -weight(c), c.id)),
    )
    plates, face_counts, unplaced = [], [], []
    for copy in order:
        check()
        face_count = len(copy.model.vertices)
        for i, plate in enumerate(plates):
            if (
                len(plate) >= profile.max_copies_per_plate
                or face_counts[i] + face_count > PLATE_TRIANGLES
            ):
                continue
            placement = place_copy(copy, variants[copy.model], area, plate, outline, check)
            if placement:
                plate.append(placement)
                face_counts[i] += face_count
                break
        else:
            placement = place_copy(copy, variants[copy.model], area, [], outline, check)
            if placement:
                plates.append([placement])
                face_counts.append(face_count)
            else:
                unplaced.append(copy.id)
    plates.sort(key=lambda plate: min(p.copy.due for p in plate))
    return plates, sorted(unplaced)


def manual_layout(copies, profile, process, placements, check=lambda: None):
    area = working_area(profile)
    plates = [[] for _ in range(len({p["plate"] for p in placements}))]
    by_id = {c.id: c for c in copies}
    if len(placements) != len(copies) or {p["copy_id"] for p in placements} != by_id.keys():
        raise NestingError("layout_copy_set_mismatch")
    for record in placements:
        check()
        plate_index = record["plate"]
        if plate_index >= len(plates):
            raise NestingError("layout_plate_indices_not_contiguous")
        copy = by_id[record["copy_id"]]
        x, y, angle = record["x_mm"], record["y_mm"], record["rotation_deg"]
        variant = next(options(copy.model, profile, process, (angle,)), None)
        if variant is None:
            raise NestingError("layout_z_limit")
        _, footprint, envelope, clearance = variant
        shape = translate(clearance, x, y)
        plate = plates[plate_index]
        if len(plate) >= profile.max_copies_per_plate:
            raise NestingError("layout_copy_limit")
        if sum(len(p.footprint.vertices) for p in plate) + len(footprint.vertices) > PLATE_TRIANGLES:
            raise NestingError("layout_complexity_limit")
        if not area.covers(shape):
            raise NestingError("layout_outside_printable_area")
        if overlap(shape, STRtree([p.clearance for p in plate]) if plate else None):
            raise NestingError("layout_collision")
        plate.append(
            Placement(
                copy,
                x,
                y,
                angle,
                footprint,
                shape,
                translate(footprint.body, x, y),
                translate(envelope, x, y),
            )
        )
    return plates


def platform_archive(plate):
    """Build a clean 3MF with independent objects and explicit build transforms."""
    resources = {}
    instances = []
    for placement in plate:
        footprint = placement.footprint
        object_id = resources.get(id(footprint))
        if object_id is None:
            object_id = len(resources) + 1
            resources[id(footprint)] = object_id
        instances.append(
            f'<item objectid="{object_id}" transform="1 0 0 0 1 0 0 0 1 {placement.x:.6f} {placement.y:.6f} 0"/>'
        )
    root = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "[Content_Types].xml",
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
            "</Types>",
        )
        archive.writestr(
            "_rels/.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Target="/3D/3dmodel.model" Id="rel0" '
            'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>',
        )
        with archive.open("3D/3dmodel.model", "w") as out:

            def write(text):
                out.write(text.encode("ascii"))

            write(
                f'<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="{root}"><resources>'
            )
            seen = set()
            for placement in plate:
                footprint = placement.footprint
                object_id = resources[id(footprint)]
                if object_id in seen:
                    continue
                seen.add(object_id)
                points, indexes = np.unique(
                    footprint.vertices.reshape(-1, 3), axis=0, return_inverse=True
                )
                write(f'<object id="{object_id}" type="model"><mesh><vertices>')
                for x, y, z in points:
                    write(f'<vertex x="{x:.7f}" y="{y:.7f}" z="{z:.7f}"/>')
                write("</vertices><triangles>")
                for a, b, c in indexes.reshape(-1, 3):
                    write(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>')
                write("</triangles></mesh></object>")
            write("</resources><build>" + "".join(instances) + "</build></model>")
    return data.getvalue()


class Toolpaths:
    """Match actual deposited segments to an individual platform copy and its clearance."""

    def __init__(self, plate, profile):
        self.tree = STRtree([p.envelope for p in plate])
        self.bodies = [p.projection.buffer(profile.nozzle_mm) for p in plate]
        self.area = working_area(profile).buffer(-profile.nozzle_mm / 2)
        self.forbidden = forbidden_area(profile) if profile.excluded_zones_mm else None
        shapely.prepare(self.area)
        if self.forbidden is not None:
            shapely.prepare(self.forbidden)
        self.covered = set()
        self.pending = []

    def add(self, model, start, stop):
        # None denotes a travel move. Hardware keep-outs apply to travel as well as extrusion.
        if model is None and self.forbidden is None:
            return
        self.pending.append((model, start, stop))
        if len(self.pending) >= 2048:
            self.flush()

    def flush(self):
        if not self.pending:
            return
        if self.forbidden is not None:
            movements = [LineString([start, stop]) for _, start, stop in self.pending]
            if shapely.intersects(self.forbidden, movements).any():
                raise SliceError("nested_toolpath_crosses_forbidden_zone")
        deposition = [move for move in self.pending if move[0] is not None]
        if not deposition:
            self.pending.clear()
            return
        segments = [LineString([start, stop]) for _, start, stop in deposition]
        if not bool(shapely.covers(self.area, segments).all()):
            raise SliceError("nested_toolpath_outside_printable_area")
        hit, owners = self.tree.query(segments, predicate="covered_by")
        if len(hit) != len(segments) or len(set(hit)) != len(segments):
            raise SliceError("nested_toolpath_crosses_clearance")
        for i, owner in zip(hit, owners, strict=True):
            if (
                owner not in self.covered
                and deposition[i][0]
                and self.bodies[owner].covers(Point(deposition[i][2]))
            ):
                self.covered.add(owner)
        self.pending.clear()

    def finish(self):
        self.flush()
        if len(self.covered) != len(self.bodies):
            raise SliceError("missing_toolpath_for_planned_copy")
