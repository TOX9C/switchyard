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

`docker compose up` removes the renamed `switchyard-old` container, because it
carries the same compose project and service labels. Tag the old image before
the swap (`docker tag switchyard:prod switchyard:old-prod`) so rollback can
recreate it. The old data files are only read by the import, so they are
still intact:

```bash
docker compose -f deploy/compose.prod.yml down
docker run -d --name switchyard --restart unless-stopped \
  -p 127.0.0.1:20128:20128 -v switchyard-data:/data \
  -e TZ=Asia/Baghdad -e DIRECT_ALLOWED_HOSTS=apollos.tailb76b8b.ts.net \
  switchyard:old-prod
```

The 2026-11-28 cutover took a volume backup at
`~/switchyard-backups/switchyard-data-20261128-045718.tar.gz` and a bundle of
every git ref plus uncommitted worktree diffs at
`~/switchyard-backups/git-20261128-045824/`.
