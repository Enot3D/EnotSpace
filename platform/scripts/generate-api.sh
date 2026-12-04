#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
schema="$(mktemp)"
trap 'rm -f "$schema"' EXIT
(cd ../backend && uv run --locked python -c 'from enot.main import app; import json; print(json.dumps(app.openapi()))') > "$schema"
if [ "${1:-}" = --check ]; then
  generated="$(mktemp --suffix=.ts)"
  trap 'rm -f "$schema" "$generated"' EXIT
  node_modules/.bin/openapi-typescript "$schema" --default-non-nullable false -o "$generated"
  if ! cmp -s lib/schema.ts "$generated"; then
    printf '%s\n' 'ENOT-SCHEMA-DIFF-BEGIN'
    diff -u lib/schema.ts "$generated" | base64 -w 120
    printf '\n%s\n' 'ENOT-SCHEMA-DIFF-END'
    exit 1
  fi
else
  node_modules/.bin/openapi-typescript "$schema" --default-non-nullable false -o lib/schema.ts "$@"
fi
