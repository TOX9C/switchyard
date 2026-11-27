# Cutover runbook: old Switchyard -> rebuilt Switchyard

**Requires explicit user approval. No task runs this automatically.**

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

`switchyard-data` is mounted at `/data` and holds `direct.sqlite` (old main
db), `logs.sqlite` (old request logs, imported into `calls`/`call_attempts`
plus per-call artifacts) and `secret.key` (32 raw bytes, the old encryption
key).

```bash
mkdir -p "$HOME/switchyard-backups"
BACKUP="$HOME/switchyard-backups/switchyard-data-$(date +%Y%m%d-%H%M%S).tar.gz"
docker run --rm -v switchyard-data:/data:ro -v "$HOME/switchyard-backups":/backup \
  alpine:3.20 tar -C /data -czf "/backup/$(basename "$BACKUP")" .
ls -lh "$BACKUP"
```

This is a live copy of a SQLite database plus its `-wal`/`-shm` files; it is
consistent enough for a rehearsal. For the pre-cutover backup, prefer taking it
right before step 4 or repeating it there.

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
server listening. The import runs once; `switchyard.db` now exists so restarts
skip it.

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

## 5. Rollback

```bash
docker compose -f deploy/compose.prod.yml down   # removes only the new container
docker rename switchyard-old switchyard
docker start switchyard
```

The old container comes back exactly as it was: `direct.sqlite`, `logs.sqlite`
and `secret.key` were never modified (the importer opens the old database
read-only), and `switchyard.db`, `switchyard-secret.key`, `switchyard.db-wal`
and `switchyard.db-shm` are simply ignored by the old app. Usage and settings
changes made while the new app ran stay only in `switchyard.db`.

If you roll back and later want to cut over again, delete the new-app files so
the entrypoint re-imports from `direct.sqlite` (which kept receiving writes
meanwhile):

```bash
docker run --rm -v switchyard-data:/data alpine:3.20 \
  rm -f /data/switchyard.db /data/switchyard.db-wal /data/switchyard.db-shm
```

## Afterwards

- Keep `switchyard-old` stopped for a few days, then `docker rm switchyard-old`
  and `docker rename switchyard-dev-old switchyard-dev && docker start
  switchyard-dev` if you want the old rehearsal back.
- Delete the rehearsal volume and scratch data when confident:
  `docker volume rm switchyard-dev-data` — it holds a copy of encrypted
  credentials.
- Keep the backup tarball until the new deployment has been stable.
