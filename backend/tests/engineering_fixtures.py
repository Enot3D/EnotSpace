"""Reproducible, original surrogate parts in binary/ASCII STL, OBJ and 3MF."""

import io
import zipfile

from enot.engineering.geometry import CORE, encode_stl

BOX_FACES = (
    (0, 2, 1),
    (0, 3, 2),
    (4, 5, 6),
    (4, 6, 7),
    (0, 1, 5),
    (0, 5, 4),
    (1, 2, 6),
    (1, 6, 5),
    (2, 3, 7),
    (2, 7, 6),
    (3, 0, 4),
    (3, 4, 7),
)


def box(x, y, z, offset=(0, 0, 0)):
    points = [(0, 0, 0), (x, 0, 0), (x, y, 0), (0, y, 0), (0, 0, z), (x, 0, z), (x, y, z), (0, y, z)]
    values = [tuple(a + b for a, b in zip(p, offset, strict=True)) for p in points]
    return [tuple(values[i] for i in face) for face in BOX_FACES]


def voxels(cells, step=4):
    triangles = []
    neighbors = [(0, 0, -1), (0, 0, 1), (0, -1, 0), (1, 0, 0), (0, 1, 0), (-1, 0, 0)]
    for cell in sorted(cells):
        all_faces = box(step, step, step, tuple(c * step for c in cell))
        for index, direction in enumerate(neighbors):
            neighbor = tuple(a + b for a, b in zip(cell, direction, strict=True))
            if neighbor not in cells:
                triangles.extend(all_faces[2 * index : 2 * index + 2])
    return triangles


BRACKET = voxels({(x, y, z) for x in range(5) for y in range(3) for z in range(5) if x == 0 or z == 0})
FIGURINE = voxels(
    {(x, y, 0) for x in range(3) for y in range(3)}
    | {(1, 1, z) for z in range(1, 5)}
    | {(x, 1, 4) for x in range(3)}
    | {(x, y, z) for x in range(3) for y in (0, 1, 2) for z in (5, 6)}
    | {(x, 1, 7) for x in (0, 2)}
)


def obj_file(faces):
    points = list(dict.fromkeys(point for face in faces for point in face))
    indexes = {value: index for index, value in enumerate(points, 1)}
    return (
        "".join("v {} {} {}\n".format(*p) for p in points)
        + "".join("f {} {} {}\n".format(*(indexes[i] for i in face)) for face in faces)
    ).encode()


def ascii_file(faces):
    body = []
    for face in faces:
        body += ["facet normal 0 0 1", "outer loop"]
        body += ["vertex {} {} {}".format(*point) for point in face]
        body += ["endloop", "endfacet"]
    return ("solid fixture\n" + "\n".join(body) + "\nendsolid fixture\n").encode()


def mf_file(
    faces,
    *,
    unit="millimeter",
    transform="1 0 0 0 1 0 0 0 1 0 0 0",
    components=False,
    invalid_index=False,
    extension=False,
):
    points = list(dict.fromkeys(point for face in faces for point in face))
    indexes = {value: index for index, value in enumerate(points)}
    vertices = "".join('<vertex x="{}" y="{}" z="{}"/>'.format(*p) for p in points)
    triangles = "".join(
        '<triangle v1="{}" v2="{}" v3="{}"/>'.format(
            *(-1 if invalid_index and i == face[0] else indexes[i] for i in face)
        )
        for face in faces
    )
    namespace = CORE[1:-1]
    required = ' xmlns:p="urn:test" requiredextensions="p"' if extension else ""
    content = (
        '<object id="2" type="model"><components><component objectid="1"/></components></object>'
        if components
        else ""
    )
    model = (
        f'<model xmlns="{namespace}" unit="{unit}"{required}><resources><object id="1" type="model">'
        f"<mesh><vertices>{vertices}</vertices><triangles>{triangles}</triangles></mesh></object>"
        f'{content}</resources><build><item objectid="{2 if components else 1}" transform="{transform}"/>'
        "</build></model>"
    )
    payload = io.BytesIO()
    with zipfile.ZipFile(payload, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", "<Types/>")
        archive.writestr(
            "_rels/.rels",
            """<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
            <Relationship Target="/3D/part.model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Id="r1"/>
        </Relationships>""",
        )
        archive.writestr("3D/part.model", model)
    return payload.getvalue()


def fixture(name, faces, size, kind="stl", unit="millimeter", issue=None):
    payload = bytes(encode_stl(faces)) if kind == "stl" else obj_file(faces)
    return name, payload, kind, unit, size, issue


CUBE = box(10, 10, 10)
MODELS = [
    fixture("cube", CUBE, (10, 10, 10)),
    fixture("functional-bracket", BRACKET, (20, 12, 20)),
    fixture("decorative-robot", FIGURINE, (12, 12, 32)),
    fixture("batch-cap", box(35, 41, 8), (35, 41, 8)),
    fixture("wafer", box(25, 30, 0.5), (25, 30, 0.5)),
    fixture("rail", box(155, 5, 5), (155, 5, 5)),
    fixture("tall-post", box(8, 8, 150), (8, 8, 150)),
    fixture("offset-cube", box(10, 10, 10, (-500, 1000, 22)), (10, 10, 10)),
    fixture("diagonal-only", box(96, 180, 16), (96, 180, 16)),
    fixture("oversize", box(250, 250, 250), (250, 250, 250)),
    fixture("thin-axis", box(10, 10, 0.1), (10, 10, 0.1), issue="verify_model_scale_or_thin_axis"),
    fixture("tiny", box(0.3, 0.3, 0.3), (0.3, 0.3, 0.3)),
    fixture("non-manifold", CUBE + CUBE[:1], (10, 10, 10), issue="mesh_not_a_closed_solid"),
    fixture("hole", CUBE[:-1], (10, 10, 10), issue="mesh_not_a_closed_solid"),
    fixture(
        "flipped-one-face", [CUBE[0][::-1], *CUBE[1:]], (10, 10, 10), issue="mesh_not_a_closed_solid"
    ),
    fixture("reversed-winding", [face[::-1] for face in CUBE], (10, 10, 10)),
    fixture(
        "two-islands", CUBE + box(5, 5, 5, (20, 0, 0)), (25, 10, 10), issue="multiple_mesh_components"
    ),
    fixture("obj-triangles", box(2, 4, 1), (20, 40, 10), "obj", "centimeter"),
    fixture("unknown-obj-units", CUBE, None, "obj", "auto", "confirm_model_units"),
    ("ascii-stl", ascii_file(CUBE), "stl", "millimeter", (10, 10, 10), None),
    ("3mf-inch", mf_file(box(1, 2, 0.5), unit="inch"), "3mf", "auto", (25.4, 50.8, 12.7), None),
    (
        "3mf-components",
        mf_file(CUBE, components=True, transform="2 0 0 0 1 0 0 0 1 7 0 0"),
        "3mf",
        "auto",
        (20, 10, 10),
        None,
    ),
    (
        "3mf-bad-index",
        mf_file(CUBE, invalid_index=True),
        "3mf",
        "auto",
        None,
        "invalid_3mf_vertex_index",
    ),
    (
        "3mf-required-extension",
        mf_file(CUBE, extension=True),
        "3mf",
        "auto",
        None,
        "unsupported_3mf_extension",
    ),
]
