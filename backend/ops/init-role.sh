#!/usr/bin/env sh
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    --set runtime_password="$ENOT_RUNTIME_DB_PASSWORD" <<'SQL'
CREATE ROLE enot_runtime NOLOGIN NOBYPASSRLS;
CREATE ROLE enot_api LOGIN NOBYPASSRLS IN ROLE enot_runtime PASSWORD :'runtime_password';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
