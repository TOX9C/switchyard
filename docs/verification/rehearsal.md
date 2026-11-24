# Rehearsal on a copied volume (2026-11-24)

Production (`omniroute`, `127.0.0.1:20128`, volume `omniroute-data`) was never stopped, restarted, exec'd into, or written. Its `StartedAt` stayed `2026-11-22T20:26:12Z` throughout.

## Source copy

- `storage.sqlite` plus its `-wal` and `-shm` files were copied from `omniroute-data` mounted `:ro` into volume `omniroute-direct-rehearsal`. A SQLite `.backup` of the copy produced `source-backup.sqlite`. `pragma quick_check` returned `ok`. Usage rows: 397,427.
- `STORAGE_ENCRYPTION_KEY` came from `omniroute-data/.env`. It was read through a read-only throwaway container into a 0600 scratch file. Only its length (64) was ever displayed.

## Import (exit 0, 8.8 s)

```
metric              source        imported        routable          legacy
requests            397427          397427          373602           23825
input          18443582976     18443582976     17777247253       666335723
output           114806486       114806486       110399404         4407082
cached         15012590649     15012590649     14445462316       567128333
reasoning         45190402        45190402        43521269         1669133
  agy -> antigravity (8 connections, 3242 requests)
  nvidia -> nvidia (168 source connections merged into nvidia/main, 168 keys, 362067 requests)
  openai-compatible-chat-amd -> amd (1 source connection merged into amd/main, 1 key, 24 requests)
  opencode-go -> opencode-go (1 source connection merged into opencode-go/main, 1 key, 178 requests)
  opencode-zen -> opencode-zen (1 source connection merged into opencode-zen/main, 1 key, 8483 requests)
```

- The target `direct.sqlite` is 704 KB. The source is 938 MB.
- 179 credentials are stored. A raw scan shows 0 plaintext `nvapi-` and 0 `ya29.` matches.
- NVIDIA key policy imported as least-used, with cooldown 120 s.

## Real-data bugs found and fixed during the rehearsal

| Finding | Fix |
| --- | --- |
| OmniRoute stores each NVIDIA key as its own connection row (168). Importing rows as separate connections would have removed key rotation. | API-key rows merge into one `main` connection with ordered credentials (`35e1afb`). |
| Antigravity rows use provider id `agy`. | `agy` → `antigravity` alias (`35e1afb`). |
| A custom node `zro` was folded into `amd` and could set amd's base URL. | Only the node named `amd` maps to `amd` (`c35194a`). |
| `/v1/models` listed no NVIDIA or OpenCode models. | NVIDIA and OpenCode adapters list `/models` (`490cf9c`). |
| Two 403s for one OpenCode Zen model (a region limit) marked the only Zen key invalid, and the error hid the reason. | 403 rotates without invalidating, and ALL_KEYS_FAILED carries the last upstream reason (`0715daa`). |

## Live checks (dev container on 127.0.0.1:20129)

| Check | Result |
| --- | --- |
| Model refresh | nvidia 32, amd 10, antigravity 22 (one account), opencode-go 37 (66 listed with seeded overrides), opencode-zen 108 (110 listed) |
| NVIDIA rotation, 6 streams `minimaxai/minimax-m3.1-flash` | 6× 200, keys main-115…main-120 (least-used), TPS 27–95 |
| NVIDIA model not enabled for the account (`google/gemma-3-4b-it`) | explicit 404 naming the route, no retry |
| Unknown model | explicit 404 naming the route |
| `antigravity/...` without `@connection` (8 accounts) | Superseded: accounts now pool with 5-minute conversation affinity (see below) |
| `antigravity@<account>/gemini-2.5-flash` stream | 200, 1.9 s. Correction: the access token was still valid; OAuth refresh did not work until the client-secret fix below. |
| amd `DeepSeek-V4-Flash` | 200 |
| OpenCode Go | 403 "An active OpenCode Go subscription is required" (account state). The key stays active. |
| OpenCode Zen | 402 "Insufficient balance… Top up" (account state). The key is invalidated, and **Reset key** is needed after topping up. |
| Per-connection HTTP proxy (amd through a local CONNECT proxy) | 200, proxy tunnel count 0→1, `/api/proxy/test` ok, reverted to inherit |

## Not verified live

- Claude Code: no source connection exists, so its sign-in waits for the user. Unit tests cover OAuth and request headers. Whether Anthropic accepts the request without `metadata.user_id` is still open.
- A real 429 cooldown (covered by mock tests).
- Cross-device Tailscale access. The production Serve rule is untouched until cutover.

## Account pool follow-up (2026-11-25)

- Antigravity cache is per account and lasts about 5 minutes (source usage history: 98% cache hits on the same account within 5 minutes, 38% after switching, at most 8% after 5 minutes). NVIDIA cache does not depend on the key (93% hits while nearly every request switched key).
- `antigravity/<model>` and `agy/<model>` now pick an account: a conversation (session header, `prompt_cache_key`, or a fingerprint of the system prompt plus first user message) stays on one account for 5 minutes; new conversations go to the least recently used account; a failing account hands over before the first byte.
- The Antigravity public client secret had a one-character typo, so every OAuth refresh returned 401 `invalid_client`. Fixed; refresh now succeeds for all 8 accounts.
- Live, after the fix: two turns of one conversation were served by the same account; a new conversation went to a different account.
