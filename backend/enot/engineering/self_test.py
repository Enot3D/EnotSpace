"""Run the actual worker sandbox and verify that one small plate produces metrics."""

from types import SimpleNamespace

from .geometry import encode_stl
from .prusa import SliceError


def check_engine(engine):
    points = [
        (5, 5, 0),
        (15, 5, 0),
        (15, 15, 0),
        (5, 15, 0),
        (5, 5, 5),
        (15, 5, 5),
        (15, 15, 5),
        (5, 15, 5),
    ]
    faces = [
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
    ]
    mesh = encode_stl(tuple(points[i] for i in face) for face in faces)
    printer = SimpleNamespace(
        bed_mm=(180, 180, 180),
        nozzle_mm=0.4,
        print_speed_mm_s=45,
        travel_speed_mm_s=120,
        acceleration_mm_s2=1000,
    )
    material = SimpleNamespace(
        diameter_mm=1.75, density_g_cm3=1.24, max_flow_mm3_s=8, nozzle_c=210, bed_c=60, fan_percent=100
    )
    process = {
        "layer_height_mm": 0.20,
        "infill_percent": 15,
        "walls": 2,
        "supports": False,
        "orientation": {"size_mm": [10, 10, 5]},
    }
    result = engine.estimate(mesh, printer, material, process, offsets=[(5, 5)], diagnostics=True)
    if result.print_seconds <= 0 or result.model <= 0:
        raise SliceError("engineering_self_test_failed")
    return result
