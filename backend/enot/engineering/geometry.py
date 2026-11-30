"""Conservative mesh inspection. The CLI runs in the existing file-validator sandbox."""

import io
import itertools
import json
import math
import posixpath
import struct
import sys
import zipfile
from collections import Counter
from xml.etree import ElementTree

from enot.validate_asset import sandbox

MAX_FACES = 100_000
INTERSECTION_COMPARISONS = 120_000
UNITS = {"micron": 0.001, "millimeter": 1, "centimeter": 10, "inch": 25.4, "foot": 304.8, "meter": 1000}
CORE = "{http://schemas.microsoft.com/3dmanufacturing/core/2015/02}"
IDENTITY = (1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0)
# Each rotation is right-handed, with the untransformed model first.
ROTATIONS = ((1, 2, 3), (1, -2, -3), (1, -3, 2), (1, 3, -2), (-3, 2, 1), (3, 2, -1))
RECORD = struct.Struct("<12fH")


class Review(ValueError):
    pass


def stl(data):
    count = struct.unpack_from("<I", data, 80)[0] if len(data) >= 84 else 0
    if count and 84 + count * RECORD.size == len(data):
        if count > MAX_FACES:
            raise Review("mesh_complexity_limit")
        for record in RECORD.iter_unpack(memoryview(data)[84:]):
            yield record[3:6], record[6:9], record[9:12]
        return
    vertices = []
    for line in io.BytesIO(data):
        fields = line.split()
        if fields and fields[0] == b"vertex":
            vertices.append(tuple(map(float, fields[1:])))
            if len(vertices) == 3:
                yield tuple(vertices)
                vertices.clear()


def obj(data):
    vertices, faces = [], []
    for line in io.BytesIO(data):
        fields = line.partition(b"#")[0].split()
        if not fields:
            continue
        tag, *values = fields
        if tag == b"v":
            if len(values) == 4 and float(values[3]) != 1:
                raise Review("unsupported_obj_vertex_weight")
            vertices.append(tuple(map(float, values[:3])))
        elif tag == b"f":
            # Fan triangulation of arbitrary concave polygons could change the solid.
            if len(values) != 3:
                raise Review("obj_requires_triangulation")
            indexes = [int(value.partition(b"/")[0]) for value in values]
            faces.append(tuple(len(vertices) + i if i < 0 else i - 1 for i in indexes))
        if len(vertices) > MAX_FACES * 3 or len(faces) > MAX_FACES:
            raise Review("mesh_complexity_limit")
    for face in faces:
        yield tuple(vertices[index] for index in face)


def model_root(data):
    # The upload validator already checked ZIP paths, sizes, entities and external relationships.
    relationship_type = "/3dmodel"
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        rels = ElementTree.fromstring(archive.read("_rels/.rels"))
        targets = [
            item.attrib["Target"] for item in rels if item.get("Type", "").endswith(relationship_type)
        ]
        if len(targets) != 1 or targets[0].startswith("//"):
            raise Review("invalid_3mf_relationship")
        path = posixpath.normpath(targets[0].lstrip("/"))
        if not path.lower().startswith("3d/") or not path.lower().endswith(".model"):
            raise Review("invalid_3mf_relationship")
        return ElementTree.fromstring(archive.read(path))


def transform(point, matrix):
    return tuple(
        sum(point[axis] * matrix[axis * 3 + output] for axis in range(3)) + matrix[9 + output]
        for output in range(3)
    )


def matrix_of(node):
    if any(key.endswith("}path") for key in node.attrib):
        raise Review("unsupported_3mf_external_mesh")
    matrix = tuple(map(float, node.get("transform", "").split())) or IDENTITY
    if len(matrix) != 12 or not all(math.isfinite(x) for x in matrix):
        raise Review("invalid_3mf_transform")
    return matrix


def three_mf(root):
    if root.tag != CORE + "model" or root.get("requiredextensions", "").strip():
        raise Review("unsupported_3mf_extension")
    resources = root.findall(f"{CORE}resources/{CORE}object")
    objects = {node.attrib["id"]: node for node in resources}
    if len(objects) != len(resources):
        raise Review("duplicate_3mf_object_id")

    def triangles(object_id, transforms, visited):
        if object_id in visited or len(visited) >= 16:
            raise Review("invalid_3mf_component_tree")
        node = objects[object_id]
        mesh, components = node.find(CORE + "mesh"), node.find(CORE + "components")
        if (mesh is None) == (components is None):
            raise Review("unsupported_3mf_object")
        if components is not None:
            for component in components.findall(CORE + "component"):
                yield from triangles(
                    component.attrib["objectid"],
                    (matrix_of(component), *transforms),
                    (*visited, object_id),
                )
            return
        vertices = []
        for vertex in mesh.findall(f"{CORE}vertices/{CORE}vertex"):
            point = tuple(float(vertex.attrib[axis]) for axis in "xyz")
            for matrix in transforms:
                point = transform(point, matrix)
            vertices.append(point)
        for face in mesh.findall(f"{CORE}triangles/{CORE}triangle"):
            indexes = tuple(int(face.attrib[key]) for key in ("v1", "v2", "v3"))
            if min(indexes) < 0:
                raise Review("invalid_3mf_vertex_index")
            yield tuple(vertices[index] for index in indexes)

    build = root.findall(f"{CORE}build/{CORE}item")
    if not build:
        raise Review("empty_3mf_build")
    for item in build:
        yield from triangles(item.attrib["objectid"], (matrix_of(item),), ())


def rotate(point, axes):
    return tuple(point[abs(axis) - 1] * (1 if axis > 0 else -1) for axis in axes)


def sub(left, right):
    return tuple(a - b for a, b in zip(left, right, strict=True))


def cross(a, b):
    return a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]


def bounds(points):
    ranges = [[point[axis] for point in points] for axis in range(3)]
    return tuple(map(min, ranges)), tuple(map(max, ranges))


def dot(a, b):
    return sum(x * y for x, y in zip(a, b, strict=True))


def triangles_overlap(first, second):
    # Separating axes for two triangles, including in-plane axes for coplanar faces.
    edge_a = [sub(first[i], first[i - 1]) for i in range(3)]
    edge_b = [sub(second[i], second[i - 1]) for i in range(3)]
    normal_a, normal_b = cross(*edge_a[:2]), cross(*edge_b[:2])
    axes = [normal_a, normal_b]
    axes.extend(cross(a, b) for a in edge_a for b in edge_b)
    axes.extend(cross(normal_a, edge) for edge in edge_a)
    axes.extend(cross(normal_b, edge) for edge in edge_b)
    for axis in axes:
        length = math.hypot(*axis)
        if length < 1e-18:
            continue
        a = [dot(axis, point) for point in first]
        b = [dot(axis, point) for point in second]
        if max(a) < min(b) - length * 1e-7 or max(b) < min(a) - length * 1e-7:
            return False
    return True


def intersections(points, faces, dimensions):
    axis = max(range(3), key=dimensions.__getitem__)
    boxes = []
    for face in faces:
        triangle = tuple(points[i] for i in face)
        low, high = bounds(triangle)
        boxes.append((low[axis], high[axis], low, high, frozenset(face), triangle))
    boxes.sort(key=lambda entry: entry[0])
    count = 0
    for i, (_, upper, low, high, indexes, triangle) in enumerate(boxes):
        for j in range(i + 1, len(boxes)):
            lower, _, start, end, other, other_triangle = boxes[j]
            if lower > upper:
                break
            count += 1
            if count > INTERSECTION_COMPARISONS:
                return "self_intersection_check_budget"
            if indexes & other or any(
                a > d or c > b for a, b, c, d in zip(low, high, start, end, strict=True)
            ):
                continue
            if triangles_overlap(triangle, other_triangle):
                return "mesh_self_intersection"
    return None


def encode_stl(triangles):
    result = bytearray(b"ENOT normalized mesh".ljust(80, b"\0") + b"\0" * 4)
    count = 0
    for a, b, c in triangles:
        result.extend(RECORD.pack(0, 0, 0, *a, *b, *c, 0))
        count += 1
    struct.pack_into("<I", result, 80, count)
    return result


def analyze(data, kind, requested_unit):
    if kind == "3mf":
        root = model_root(data)
        unit = root.get("unit", "millimeter")
        raw = three_mf(root)
        if requested_unit not in ("auto", unit):
            raise Review("unit_conflicts_with_3mf")
    else:
        unit = requested_unit
        raw = {"stl": stl, "obj": obj}[kind](data)
    scale = UNITS.get(unit, 1)
    if unit not in UNITS and (kind == "3mf" or unit != "auto"):
        raise Review("unsupported_unit")

    points, vertices, faces = [], {}, []
    for triangle in raw:
        if len(faces) >= MAX_FACES:
            raise Review("mesh_complexity_limit")
        indexes = []
        for point in triangle:
            scaled = tuple(round(coordinate * scale, 6) for coordinate in point)
            if len(scaled) != 3 or not all(math.isfinite(x) and abs(x) <= 1e7 for x in scaled):
                raise Review("invalid_mesh_coordinates")
            if scaled not in vertices:
                vertices[scaled] = len(points)
                points.append(scaled)
            indexes.append(vertices[scaled])
        faces.append(tuple(indexes))
    if not faces:
        raise Review("empty_mesh")

    lo, hi = bounds(points)
    dimensions = sub(hi, lo)
    points = [sub(point, lo) for point in points]
    parents = list(range(len(points)))
    edges = Counter()
    directions = Counter()
    surface, signed_volume, degenerate = 0.0, 0.0, 0
    normals = []
    counts = Counter()

    def find(i):
        while parents[i] != i:
            parents[i] = parents[parents[i]]
            i = parents[i]
        return i

    for i, j, k in faces:
        counts[tuple(sorted((i, j, k)))] += 1
        a, b, c = points[i], points[j], points[k]
        normal = cross(sub(b, a), sub(c, a))
        area = math.hypot(*normal) / 2
        if area < 1e-10:
            degenerate += 1
        surface += area
        signed_volume += sum(x * y for x, y in zip(a, cross(b, c), strict=True)) / 6
        normals.append((normal, area))
        for x, y in ((i, j), (j, k), (k, i)):
            edge = min(x, y), max(x, y)
            edges[edge] += 1
            directions[edge] += 1 if x < y else -1
            parents[find(y)] = find(x)

    components = len({find(i) for i in range(len(points))})
    open_edges = sum(count == 1 for count in edges.values())
    nonmanifold = sum(count > 2 for count in edges.values())
    winding = sum(edges[edge] == 2 and delta != 0 for edge, delta in directions.items())
    duplicates = sum(count - 1 for count in counts.values())
    closed = not (open_edges or nonmanifold or winding or degenerate or duplicates)
    issues = []
    if not closed or abs(signed_volume) < 1e-9:
        issues.append("mesh_not_a_closed_solid")
    if components > 1:
        issues.append("multiple_mesh_components")
    elif closed and (intersection := intersections(points, faces, dimensions)):
        issues.append(intersection)
    if unit == "auto":
        issues.append("confirm_model_units")
    if min(dimensions) < 0.2 or max(dimensions) > 2000:
        issues.append("verify_model_scale_or_thin_axis")

    if signed_volume < 0:
        faces = [(i, k, j) for i, j, k in faces]
        normals = [(tuple(-x for x in normal), area) for normal, area in normals]

    orientations = []
    for axes in ROTATIONS:
        z = [point[abs(axes[2]) - 1] * (1 if axes[2] > 0 else -1) for point in points]
        floor = min(z)
        unsupported = sum(
            area
            for (i, j, k), (normal, area) in zip(faces, normals, strict=True)
            if rotate(normal, axes)[2] < -math.sqrt(2) * area and max(z[i], z[j], z[k]) > floor + 0.05
        )
        contact = sum(
            area
            for (i, j, k), (_, area) in zip(faces, normals, strict=True)
            if max(z[i], z[j], z[k]) <= floor + 0.05
        )
        orientations.append(
            {
                "axes": axes,
                "size_mm": [dimensions[abs(axis) - 1] for axis in axes],
                "overhang_mm2": round(unsupported, 5),
                "contact_mm2": round(contact, 5),
                "supports_likely": unsupported > 0.001,
            }
        )
    result = {
        "unit": None if unit == "auto" else unit,
        "unit_source": "3mf" if kind == "3mf" else ("unconfirmed" if unit == "auto" else "confirmed"),
        "size_mm": None if unit == "auto" else dimensions,
        "unconfirmed_size": dimensions if unit == "auto" else None,
        "volume_mm3": abs(signed_volume) if closed and components == 1 and unit != "auto" else None,
        "surface_mm2": surface if unit != "auto" else None,
        "components": components,
        "triangles": len(faces),
        "topology": {
            "closed_and_consistent": closed,
            "open_edges": open_edges,
            "nonmanifold_edges": nonmanifold,
            "inconsistent_edges": winding,
            "degenerate_faces": degenerate,
            "duplicate_faces": duplicates,
        },
        "issues": issues,
        "risks": ["slender_geometry"] if max(dimensions) > 15 * min(dimensions) else [],
        "orientations": [] if unit == "auto" else orientations,
    }
    mesh = b"" if issues else encode_stl(tuple(points[i] for i in face) for face in faces)
    return result, mesh


def platform_mesh(mesh, axes, offsets):
    """Apply an exact right-angle rotation and place each instance on the first layer."""
    triangles = [
        tuple(rotate(record[index : index + 3], axes) for index in (3, 6, 9))
        for record in RECORD.iter_unpack(memoryview(mesh)[84:])
    ]
    lo, _ = bounds(list(itertools.chain.from_iterable(triangles)))

    def translate(offset, point):
        return tuple(
            value - origin + shift for value, origin, shift in zip(point, lo, offset, strict=True)
        )

    return encode_stl(
        tuple(translate((*offset, 0), point) for point in triangle)
        for offset in offsets
        for triangle in triangles
    )


def main():
    kind, unit = sys.argv[1:]
    sandbox(cpu_seconds=14, memory_mib=768)
    data = sys.stdin.buffer.read(50 * 1024**2 + 1)
    try:
        if len(data) > 50 * 1024**2:
            raise Review("mesh_size_limit")
        result, mesh = analyze(data, kind, unit)
    except Review as error:
        result, mesh = {"issues": [str(error)], "orientations": []}, b""
    except (
        ValueError,
        KeyError,
        IndexError,
        OverflowError,
        ElementTree.ParseError,
        zipfile.BadZipFile,
        struct.error,
    ):
        result, mesh = {"issues": ["invalid_mesh"], "orientations": []}, b""
    sys.stdout.buffer.write(json.dumps(result, allow_nan=False).encode() + b"\n")
    sys.stdout.buffer.write(mesh)


if __name__ == "__main__":
    main()
