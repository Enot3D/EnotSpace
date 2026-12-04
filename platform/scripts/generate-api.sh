#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
schema="$(mktemp)"
trap 'rm -f "$schema"' EXIT
(cd ../backend && uv run --locked python -c 'from enot.main import app; import json; print(json.dumps(app.openapi()))') > "$schema"
node_modules/.bin/openapi-typescript "$schema" --default-non-nullable false -o lib/schema.ts "$@"
