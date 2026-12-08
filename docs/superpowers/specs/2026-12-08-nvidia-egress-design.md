# NVIDIA subscription egress

Switchyard runs a private mihomo child so NVIDIA NIM can use the operator's Clash subscription without the Clash Verge app. An external HTTP proxy would still depend on the host app; an embedded mihomo binary preserves subscription protocol support and node selection. Only NVIDIA is configurable here. Other providers stay direct.

Settings → Network accepts a write-only HTTPS subscription URL, include/exclude filters, and an NVIDIA routing toggle. The US-flag filter is the default; plain HTTP nodes are excluded. Settings show engine state, selected node, and probe latencies. The URL is sealed in SQLite and only its host is returned. The engine's generated config/cache are private. Subscription and node operators are trusted by the Switchyard operator; do not expose the single-operator dashboard outside its trusted network.

Configured NVIDIA requests fail closed when no nodes can be used. Changes apply without restarting Switchyard. Test on an isolated container; do not change production.
