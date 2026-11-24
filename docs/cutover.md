# Cutover runbook

**Requires explicit user approval. No task runs this automatically.**

Rollback keeps the old `omniroute` container and `omniroute-data` volume exactly as they are. Commands run from `/Users/apollo/Documents/omniroute-direct`. `$KEY` is a 0600 file holding `STORAGE_ENCRYPTION_KEY`, extracted the same way as in the rehearsal (from `omniroute-data/.env` through a read-only helper). Never print it.

## 1. Prepare (production still serving)

```bash
docker build -t omniroute-direct:prod .
docker volume create omniroute-direct-data
```

## 2. Stop the old writer and take the final copy

```bash
docker stop omniroute                      # stop only; never rm
docker run --rm -v omniroute-data:/src:ro -v omniroute-direct-data:/dst alpine:3.20 \
  sh -c 'mkdir -p /dst/source && cp -a /src/storage.sqlite /src/storage.sqlite-wal /src/storage.sqlite-shm /dst/source/ 2>/dev/null; apk add --no-cache sqlite >/dev/null && sqlite3 /dst/source/storage.sqlite ".backup /dst/source-backup.sqlite" && sqlite3 /dst/source-backup.sqlite "pragma quick_check;"'
```

Expect `ok`.

## 3. Fresh full import into a new file (no deltas)

```bash
docker run --rm --user root -v omniroute-direct-data:/data -v "$KEY":/run/source-key:ro omniroute-direct:prod \
  node scripts/import/omniroute.ts --source /data/source-backup.sqlite --target /data/direct-cutover.sqlite \
  --data-dir /data --source-secret-file /run/source-key --tz Asia/Baghdad
```

Expect exit 0, `imported == source` on every row, and the same mapping lines as the rehearsal.

## 4. Atomic rename and start

```bash
docker run --rm -v omniroute-direct-data:/data alpine:3.20 sh -c \
  'mv /data/direct-cutover.sqlite /data/direct.sqlite && chown -R 1000:1000 /data/direct.sqlite* /data/secret.key && rm -rf /data/source /data/source-backup.sqlite'
docker compose -f deploy/compose.prod.yml -p omniroute-direct up -d
```

Tailscale Serve keeps pointing at `127.0.0.1:20128`. Do not change it.

## 5. Verify

- `curl -s https://apollos.tailb76b8b.ts.net/api/overview` (through Tailscale) and `127.0.0.1:20128/v1/models`.
- In the UI: Providers → **Refresh models** for nvidia, amd, opencode-go, opencode-zen, and each Antigravity account.
- One NVIDIA request. Logs should show a key label and status 200.

## Rollback

```bash
docker compose -f deploy/compose.prod.yml -p omniroute-direct down   # keeps omniroute-direct-data
docker start omniroute
```

OmniRoute returns exactly as it was before cutover. Usage and changes made in Direct stay only in `omniroute-direct-data`.

## Afterwards

Delete the rehearsal volume `omniroute-direct-rehearsal` and the scratch key file. Both hold copies of encrypted credentials.
