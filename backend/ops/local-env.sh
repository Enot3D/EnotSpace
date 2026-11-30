#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/.."
umask 077
set -C
{
    printf 'ENOT_DDL_DB_PASSWORD=%s\n' "$(openssl rand -hex 24)"
    printf 'ENOT_RUNTIME_DB_PASSWORD=%s\n' "$(openssl rand -hex 24)"
    printf 'ENOT_S3_PASSWORD=%s\n' "$(openssl rand -hex 24)"
    printf 'ENOT_FILE_LINK_SECRET=%s\n' "$(openssl rand -hex 32)"
} > .env
