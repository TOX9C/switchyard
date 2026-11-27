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

if [ ! -f "$DATA_DIR/switchyard.db" ] && [ -f "$DATA_DIR/direct.sqlite" ]; then
	OLD_KEY_FILE="$DATA_DIR/secret.key"
	if [ ! -f "$OLD_KEY_FILE" ]; then
		echo "[entrypoint] $DATA_DIR/direct.sqlite exists but $OLD_KEY_FILE is missing; cannot import" >&2
		exit 1
	fi
	OLD_SIZE=$(wc -c <"$OLD_KEY_FILE" | tr -d ' ')
	if [ "$OLD_SIZE" != "32" ]; then
		echo "[entrypoint] $OLD_KEY_FILE must be exactly 32 raw bytes (found $OLD_SIZE); cannot import" >&2
		exit 1
	fi
	OLD_SECRET_KEY="$(od -An -v -tx1 "$OLD_KEY_FILE" | tr -d ' \n')"
	export OLD_SECRET_KEY
	echo "[entrypoint] importing old Switchyard database $DATA_DIR/direct.sqlite"
	node /app/scripts/import-switchyard/main.ts --from "$DATA_DIR/direct.sqlite" --logs "$DATA_DIR/logs.sqlite" --to "$DATA_DIR"
fi

exec node /app/src/main.ts
