#!/bin/sh
set -eu
if [ "${ENOT_ALLOW_FIREBASE_EMULATOR:-false}" != false ] || [ -n "${FIREBASE_AUTH_EMULATOR_HOST:-}" ]; then
  echo "Firebase emulator is disabled on staging" >&2
  exit 1
fi
if [ -n "${ENOT_FIREBASE_SERVICE_ACCOUNT_JSON:-}" ]; then
  umask 077
  GOOGLE_APPLICATION_CREDENTIALS="$(mktemp /tmp/enot-firebase.XXXXXXXX)"
  printf '%s' "$ENOT_FIREBASE_SERVICE_ACCOUNT_JSON" > "$GOOGLE_APPLICATION_CREDENTIALS"
  export GOOGLE_APPLICATION_CREDENTIALS
  unset ENOT_FIREBASE_SERVICE_ACCOUNT_JSON
fi
exec uvicorn enot.main:app --host 0.0.0.0 --port "${PORT:-8000}" --no-access-log
