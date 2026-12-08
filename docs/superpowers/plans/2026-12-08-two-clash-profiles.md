# Two Clash Profiles Implementation Plan

Spec: `docs/superpowers/specs/2026-12-08-two-clash-profiles-design.md`

- Keep `subscriptionUrl` and add `secondarySubscriptionUrl` to PATCH `/api/egress`; verify independent persistence, redaction and removal.
- Generate separate provider entries and caches, and aggregate both in the existing url-test group and status API. Exercise both feeds with the real mihomo integration test.
- Add a second write-only input in Settings → Network. Start an isolated image with persistent private storage, import both Clash Verge profiles, then probe and send NVIDIA requests through a node from each. Leave production running as-is.