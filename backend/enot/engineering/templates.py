"""Equipment envelopes and owner-supplied profile fields for initial onboarding."""

BAMBU = "https://bambulab.com/en/a1-mini/tech-specs"
ELEGOO = "https://www.elegoo.com/products/saturn-4-ultra-12k-10inch-monochrome-lcd-resin-3d-printer"

TEMPLATES = {
    "bambu-a1-mini": {
        "technology": "fdm",
        "bed_mm": [180, 180, 180],
        "nozzle_mm": 0.4,
        "max_nozzle_c": 300,
        "max_bed_c": 80,
        "enclosure": False,
        "materials": ["PLA", "PETG", "TPU"],
        "source": BAMBU,
        "calibrated": False,
    },
    "elegoo-saturn-4-ultra-12k": {
        "technology": "sla",
        "bed_mm": [218.88, 122.88, 220],
        "min_layer_mm": 0.01,
        "max_layer_mm": 0.2,
        "materials": ["resin"],
        "source": ELEGOO,
        "calibrated": False,
    },
    "generic-fdm": {"technology": "fdm", "calibrated": False},
    "generic-sla": {"technology": "sla", "materials": ["resin"], "calibrated": False},
}
