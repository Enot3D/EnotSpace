#!/bin/sh
set -eu
if [ "${ENOT_ALLOW_FIREBASE_EMULATOR:-false}" != false ] || [ -n "${FIREBASE_AUTH_EMULATOR_HOST:-}" ]; then
  echo "Firebase emulator is disabled on staging" >&2
  exit 1
fi
exec uvicorn enot.main:app --host 0.0.0.0 --port "${PORT:-8000}" --no-access-log
