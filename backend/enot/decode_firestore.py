"""Convert an offline Firestore REST Document export into the legacy import envelope."""

import argparse
import json
from pathlib import Path


def value(raw):
    if not isinstance(raw, dict) or len(raw) != 1:
        raise ValueError("invalid Firestore Value")
    kind, item = next(iter(raw.items()))
    if kind == "mapValue":
        return {key: value(field) for key, field in item.get("fields", {}).items()}
    if kind == "arrayValue":
        return [value(field) for field in item.get("values", [])]
    if kind == "integerValue":
        return int(item)
    if kind == "nullValue":
        return None
    if kind in {"booleanValue", "stringValue", "timestampValue", "doubleValue"}:
        return item
    return {"__firestore_type__": kind, "value": item}


def document(raw):
    return {key: value(field) for key, field in raw.get("fields", {}).items()}


def convert(raw, source):
    organization = document(raw["organization"])
    for collection in ("users", "roles", "accessAudit", "operations"):
        if collection in raw:
            organization[collection] = [
                document(row) | {"id": row["name"].rsplit("/", 1)[-1]} for row in raw[collection]
            ]
    return {
        "schema_version": 1,
        "source": source,
        "organization": organization,
        "memberships": raw.get("memberships", []),
        "original_firestore_export": raw,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--source", required=True)
    options = parser.parse_args()
    converted = convert(json.loads(options.input.read_text()), options.source)
    with options.output.open("x", encoding="utf-8") as output:
        json.dump(converted, output, ensure_ascii=False, indent=2, allow_nan=False)


if __name__ == "__main__":
    main()
