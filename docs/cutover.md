# Cutover runbook: old Switchyard -> rebuilt Switchyard

**Done on 2026-11-28.** Kept as the record of how it was run and how to roll back.

The rebuilt app ships as `switchyard:prod` and replaces the old Switchyard
container. Both are named `switchyard` and both publish `127.0.0.1:20128`, so
the swap is a stop + rename + compose up. The old container is **renamed, never
removed**, and the old data files (`direct.sqlite`, `logs.sqlite`,
`secret.key`) are only ever read — the first start of the new container imports
them into `switchyard.db` automatically.

Run everything from the repo root.

## 0. Build the image

```bash
docker build -t switchyard:prod .
docker images switchyard:prod    # note the size for the report
```

## 1. Back up the production volume

Treat the full volume archive as a credential. Store it on encrypted storage
with restricted access and encrypt exported copies using a key held separately
from the archive. A current installation also needs the matching
`switchyard-secret.key` or externally supplied `SWITCHYARD_SECRET_KEY`.
Keep that key with the recovery plan. Test the restore on an isolated volume
before relying on it. Startup refuses to generate a replacement key for a
nonempty `switchyard.db` and stops if no stored account can be decrypted.

`switchyard-data` is mounted at `/data` and holds `direct.sqlite` (old main
db), `logs.sqlite` (old request logs, imported into `calls`/`call_attempts`
plus per-call artifacts) and `secret.key` (32 raw bytes, the old encryption
key).

```bash
umask 077
mkdir -p "$HOME/switchyard-backups"
BACKUP="$HOME/switchyard-backups/switchyard-data-$(date +%Y%m%d-%H%M%S).tar.gz"
docker run --rm -v switchyard-data:/data:ro -v "$HOME/switchyard-backups":/backup \
  alpine:3.20 tar -C /data -czf "/backup/$(basename "$BACKUP")" .
ls -lh "$BACKUP"
```

A live archive can capture SQLite files at different points in time.
For a consistent recovery copy, stop writers before taking the archive
and include the database, its WAL files, the artifacts and the matching key.

## 2. Seed the rehearsal volume

```bash
docker volume create switchyard-dev-data
docker run --rm -v switchyard-data:/src:ro -v switchyard-dev-data:/dst alpine:3.20 \
  sh -c 'cp -a /src/. /dst/ && chown -R 1000:1000 /dst'
docker run --rm -v switchyard-dev-data:/data alpine:3.20 ls -la /data
```

The `chown` matters: the container runs as uid 1000 (`node`) and must be able
to create `switchyard.db` and `switchyard-secret.key` in `/data`.

## 3. Rehearse on 127.0.0.1:20129

The old `switchyard-dev` container still owns port 20129. Park it first — this
is the only step that touches it, and it is fully reversible:

```bash
docker stop switchyard-dev
docker rename switchyard-dev switchyard-dev-old

docker compose -f deploy/compose.dev.yml build
docker compose -f deploy/compose.dev.yml up -d
docker logs -f switchyard-dev
```

Expected in the logs: `[entrypoint] generated new secret key`, then
`import-switchyard summary` with provider/account/usage counts, then the
server listening. SQLite commits the import-completion record with the imported
rows; restarts skip a completed import, even if the legacy key is gone.

### Checklist (all against http://127.0.0.1:20129)

- [ ] `curl -s http://127.0.0.1:20129/health` -> `{"ok":true}`
- [ ] `curl -s http://127.0.0.1:20129/v1/models` returns the model list
- [ ] `curl -s http://127.0.0.1:20129/` serves the dashboard HTML
- [ ] One real streamed request, e.g.
      `curl -N http://127.0.0.1:20129/v1/chat/completions -H 'content-type: application/json' -d '{"model":"nvidia/minimaxai/minimax-m3.1-flash","messages":[{"role":"user","content":"hi"}],"stream":true}'`
      returns SSE chunks and finishes.
- [ ] Usage totals on the new dashboard match the old dashboard on 20128
      (same imported history; new requests add a little on top).
- [ ] Accounts count matches the old dashboard (168 NVIDIA keys, 8 Antigravity
      accounts, amd, opencode-go, opencode-zen).
- [ ] `docker exec` is not needed; check file modes instead:
      `docker run --rm -v switchyard-dev-data:/data alpine:3.20 ls -l /data`
      shows `switchyard-secret.key` mode `600`.

When done rehearsing, stop it (keep the volume for now):

```bash
docker compose -f deploy/compose.dev.yml down
```

## 4. Swap production

Take a fresh backup first (step 1 commands), then:

```bash
docker stop switchyard
docker rename switchyard switchyard-old

docker compose -f deploy/compose.prod.yml up -d
docker logs -f switchyard
```

First start imports `direct.sqlite` into `switchyard.db` inside the existing
`switchyard-data` volume, generates `switchyard-secret.key`, and serves on
`127.0.0.1:20128`. Tailscale Serve needs no change — it still proxies to
`127.0.0.1:20128`.

Repeat the checklist from step 3 against `https://apollos.tailb76b8b.ts.net`
(or `http://127.0.0.1:20128`) and confirm the Tailscale hostname loads the
dashboard.

## Interrupted import or ambiguous destination

The importer creates `switchyard.db.import-pending` in the data directory
before opening a new target. Run only one instance against the volume during
cutover, and keep both keys and all legacy inputs in place. If the process stops
before SQLite commits, restart with the same volume and keys (or rerun the same
explicit import command). The marker records the input paths and whether the
legacy logs database was present. A retry refuses a different source or a
missing input that was required at the start.
If SQLite committed before the process stopped, startup clears the leftover
marker without replaying the import.
Do not start an older image against a pending target: it can mistake the
target file for a completed import.
Log artifact files are best-effort and outside the SQLite transaction; a retry
can replace artifacts written by the previous uncommitted attempt.

An unmarked `switchyard.db` with application rows is left alone. An unmarked
schema-only database alongside `direct.sqlite` could be an interrupted import
from an older image or an intentionally empty install. Startup stops rather
than guessing. It also stops if a pending target already contains application
rows without the completion record, or if its legacy DB is missing.

For an ambiguous target, stop writers and back up the entire volume, including
the keys, marker (if present), and any SQLite WAL/SHM sidecars. Inspect a copy
and check the deployment history before choosing which database is authoritative.
If the legacy data should be imported, rehearse into a separate, clean data
directory containing copies of the legacy files and validate the result before
any cutover. If the current target is authoritative, keep it and test running
without the legacy inputs on a copy. Do not create a pending marker by hand,
delete existing databases, or replay into an operating volume.

## 5. Rollback

The old container and its image (`switchyard:old-prod`) were deleted after the
2026-11-28 cutover. A rollback means rebuilding the old app from git history,
which is still on `main` before the rebuild and in the backup bundle at
`~/switchyard-backups/git-20261128-045824/all-refs.bundle`. The old data files
(`direct.sqlite`, `logs.sqlite`, `secret.key`) are still in `switchyard-data`,
because the import only reads them. A full copy of the volume from just before
the swap is at `~/switchyard-backups/switchyard-data-20261128-045718.tar.gz`.
