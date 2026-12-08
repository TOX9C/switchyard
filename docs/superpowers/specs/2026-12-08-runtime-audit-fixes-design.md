# Runtime audit fixes

1. Discovery checks explicit model switches on every response, including cache hits. Uncataloged models retain existing behavior. Requests for disabled models, including aliased requests and MCP calls, fail permanently with 404, no upstream attempts, and a recorded model rejection. Enabled models with no accounts retain 503. No changes to deployed switches.
2. The existing ten-minute retry budget bounds waits for slots and delays and prevents starting another attempt once elapsed. An already-running attempt retains its existing timeout. NVIDIA queue backoff, no-bench behavior, and client cancellation remain intact.
3. The 24h Usage chart and totals count the same exact rolling interval. Report failures attributable to an account and, separately, routing rejections with no account. Cancellations do not count. Do not rewrite historical aggregate tables.
4. Background quota sampling reports safe structured diagnostics, no vendor bodies or secrets. Missing and stale samples are presented as unavailable/stale, not current exhausted quota. Manual and scheduled sampling share the production sampler.
5. Codex import accepts current nested and prior flat auth JSON; use explicit expiry or a usable access-token exp claim without using the last-refresh timestamp as expiry. Do not log credentials.
6. Missing dashboard assets return 404 while existing assets and dashboard navigation continue to load.

Delivery: three independently reviewable PRs; catalog first, then retry/usage/quotas, then import/static. Prefer existing branch and deployment conventions; verify each with focused regression tests. Verify loopback and Tailscale after deployment without changing model switches.
