# Performance (2026-11-24, measured on the rehearsal container)

Host: the user's Mac running Docker Desktop. Load average during the measurements was 2.65–3.34, because production OmniRoute and other apps were running.

| Target | Limit | Measured | Runs and method | Result |
| --- | --- | --- | --- | --- |
| Image size | ≤ 300 MB | 264 MB on disk (OmniRoute: 2.42 GB) | `docker image ls` | pass |
| Idle RSS | ≤ 200 MiB | 43 MiB after traffic; 61 MiB after the usage benchmarks (OmniRoute: 682–686 MiB in the same samples) | `docker stats --no-stream` | pass |
| First-load JS+CSS | ≤ 300 KB decoded | 275.2 KB (83 KB gzip, Apple redesign) | `npm run build:ui` byte count | pass |
| Startup to first 200 | ≤ 3 s p50 | p50 277 ms (265–301) | 5 × `docker restart`, then poll `/api/overview` | pass |
| Proxy-added latency | ≤ 10 ms p50 | p50 4.12 ms (2.44–4.68) | 7 alternating runs inside the container: mock upstream direct vs through Direct, non-stream, 0 errors, 3 warm-ups | pass |
| Usage summary query | ≤ 100 ms p50 | p50 0.4–4.3 ms over 5 query shapes (max 9.9 ms) | 7 runs each after 1 warm-up, against 2,333 imported daily rows | pass |
| Idle dashboard polling | 0 periodic requests | 0 requests in 36 s idle | browser `performance` resource entries | pass |

Proxy-added latency measures Direct's own overhead: routing, key selection, translation, the log ring, and the usage write. Real provider latency dominates it. NVIDIA Kimi alone waits about 160 s before its first byte.
