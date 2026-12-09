# HTTP stream lifecycle (audit point 7)

Inference SSE keeps its lazy HTTP commit, headers, event order and framing. A full Node writable buffer stops upstream reads until `drain`; keep-alive comments do not queue behind a full buffer. Close/error or 60 seconds without drain ends the downstream transport and cancels upstream work; it is not an upstream stall.

The first-byte budget still covers waiting for an executor response and the first parsed SSE event. Afterward, the existing `routing.streamIdleTimeoutMs` budget (default 10 minutes) covers gaps between non-empty inference body chunks, including successful non-stream JSON/media after headers. It is not an overall generation deadline. SSE upstream idle time does not run while downstream is backpressured. Non-2xx bodies keep their existing first-byte deadline and error/retry handling.

Provider adapters must pass cancellation through and not read ahead without bound. Providers that aggregate a vendor body inside their executor before returning a response still use the existing executor deadline for that phase.

The translator still decides whether a protocol response is terminal. A transport EOF or idle timeout is not itself a terminal protocol event; existing replay, continuation, synthesis, and classification rules are unchanged (audit #10). Native Codex WebSocket pinning and its bounded send policy are unchanged.

Log SSE keeps its current event grammar. Each subscriber buffers at most 256 KiB beyond Node's writable buffer and disconnects on overflow so the existing reconnect/refetch path can resync. App drain unsubscribes and closes all log feeds before waiting for HTTP shutdown. Audit #8 should retain that lifecycle when changing log event production; this work does not change recorder or UI semantics.
