#!/bin/sh
# Container entrypoint: bootstrap the secret key, run the one-time import
# from the old Switchyard database when present, then exec the server.
# Never modifies direct.sqlite, logs.sqlite or secret.key — they are only read.
set -eu

DATA_DIR="${SWITCHYARD_DATA_DIR:-/data}"
export SWITCHYARD_DATA_DIR="$DATA_DIR"
mkdir -p "$DATA_DIR"

KEY_FILE="$DATA_DIR/switchyard-secret.key"

if [ -z "${SWITCHYARD_SECRET_KEY:-}" ]; then
	if [ ! -f "$KEY_FILE" ]; then
		umask 077
		head -c 32 /dev/urandom | base64 >"$KEY_FILE"
		echo "[entrypoint] generated new secret key at $KEY_FILE"
	fi
	SWITCHYARD_SECRET_KEY="$(tr -d '\n' <"$KEY_FILE")"
	export SWITCHYARD_SECRET_KEY
fi

node /app/scripts/import-switchyard/main.ts --startup "$DATA_DIR"

exec node /app/src/main.ts
