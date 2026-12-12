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
		if [ -s "$DATA_DIR/switchyard.db" ]; then
			echo "[entrypoint] restore the matching switchyard-secret.key or set SWITCHYARD_SECRET_KEY for this database" >&2
			exit 1
		fi
		node --input-type=module - "$KEY_FILE" <<'NODE'
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const path = process.argv[2];
const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
writeFileSync(temp, `${randomBytes(32).toString('base64')}\n`, { flag: 'wx', mode: 0o600, flush: true });
try {
	try { linkSync(temp, path); }
	catch (error) { if (error.code !== 'EEXIST') throw error; }
} finally {
	unlinkSync(temp);
}
const dir = openSync(dirname(path), 'r');
try { fsyncSync(dir); } finally { closeSync(dir); }
NODE
		echo "[entrypoint] generated new secret key at $KEY_FILE"
	fi
	SWITCHYARD_SECRET_KEY="$(tr -d '\n' <"$KEY_FILE")"
	export SWITCHYARD_SECRET_KEY
fi

node /app/scripts/import-switchyard/main.ts --startup "$DATA_DIR"

exec node /app/src/main.ts
