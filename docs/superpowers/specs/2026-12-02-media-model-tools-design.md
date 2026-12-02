# Media model tools

## Intent

Let coding agents discover and call NVIDIA NIM models for image generation, speech-to-text, text-to-speech, and image-to-text through Switchyard. Today Switchyard lists only IDs returned by NVIDIA's chat endpoint and exposes no agent tools or media execution path.

## Goals

- Expose a stateless MCP `POST /mcp` endpoint with `generate_image`, `speech_to_text`, `text_to_speech`, and `image_to_text` tools.
- Return MCP image/audio content for generated media and text content for transcription/vision.
- Route media calls through the existing provider/account selection, retry, cooldown, concurrency, and call logging path.
- Add the supported hosted NVIDIA media models to model sync and `/v1/models`, with explicit capabilities.
- Keep image-to-text on the existing OpenAI chat translator and support NVIDIA's hosted gRPC ASR, NVCF multipart TTS, and hosted `/genai` image APIs.
- Document the MCP URL and supported default models.

## Non-goals

- No general-purpose MCP SDK, resources, prompts, subscriptions, or SSE transport.
- No OpenAI-compatible media REST endpoints or multipart HTTP input; MCP accepts base64 audio/image data.
- No universal modality inference or fallback to another provider/model.
- No UI redesign; existing provider model rows remain the control surface.
- No media bytes in call artifacts or usage logs.

## Constraints

- NVIDIA's hosted ASR is gRPC-only, hosted TTS uses a per-model NVCF multipart endpoint, and hosted image generation uses `ai.api.nvidia.com/v1/genai/<model>`.
- MCP tools validate model names, prompts, base64 input, and media sizes at the trust boundary.
- Existing model enable/disable switches apply to tools as well as chat.
- Add `@grpc/grpc-js` and `@grpc/proto-loader` for NVIDIA's published protobuf contract; implement the small MCP JSON-RPC surface directly.
- Preserve raw upstream error handling and account retries. Return tool failures as MCP `isError` results.

## Approaches

1. **MCP tools over the existing attempt loop (selected).** Add a media operation to prepared/upstream calls and a binary-capable pipeline outcome. NVIDIA adapts the three non-chat wire protocols behind its executor; vision uses the existing JSON path. This gives agents real tools without duplicating account routing.
2. **OpenAI-style REST routes only.** `/images/generations`, `/audio/speech`, and `/audio/transcriptions` would help HTTP clients but would not register agent tools, and would add multipart and binary HTTP handling unnecessary for the requested MCP callers.
3. **Separate media proxy/service.** This would isolate media code but duplicate credentials, selection, retries, logging, and deployment configuration.

The user delegated implementation choices and requested autonomous delivery.

## Implementation left to the builder

- Add a shared media capability catalog and merge supported NVIDIA media IDs into model discovery. Include capabilities in provider and `/v1/models` responses.
- Extend `PipelineInput`, `Prepared`, and `UpstreamCall` with an optional media operation. Add `Pipeline.handleMedia` for bounded binary/JSON upstream bodies; keep existing chat behavior unchanged.
- Extend the API-key executor with optional per-operation routes/body encoding. NVIDIA supplies image and TTS adapters plus a gRPC ASR adapter.
- Register `/mcp` beside `/v1`. Implement initialize, initialized notification, ping, tools/list, and tools/call. Tool defaults:
  - `generate_image`: `nvidia/black-forest-labs/flux-3-image-klein`
  - `speech_to_text`: `nvidia/nvidia/parakeet-ctc-0.6b-asr`
  - `text_to_speech`: `nvidia/nvidia/magpie-tts-multilingual`
  - `image_to_text`: `nvidia/google/gemma-3-12b-it` (must be enabled in Providers)
- Test discovery, each wire adapter, bounded media handling, MCP discovery/calls/errors, and unchanged chat behavior. Run focused tests, the full project tests, and typecheck after the final edit; review and open a PR with verification evidence.

## Builder calls after design review

- This change supports exactly the four named default models. Additional model IDs require explicit capability and wire-adapter entries later; no name-based inference.
- `generate_image` accepts `prompt`, optional `model`, `width`, `height`, `steps`, `cfg_scale`, and `seed`; generation count is fixed at one.
- `speech_to_text` accepts base64 `audio`, optional `model`, `format` (`wav`, `pcm`, `flac`, `ogg`, `mulaw`, `alaw`), `sample_rate`, and `language`; WAV sample rate is inferred when omitted.
- `text_to_speech` accepts `text`, optional `model`, `voice`, `language`, and `sample_rate`; output encoding is fixed to `LINEAR_PCM`.
- `image_to_text` accepts one base64 `image`, `mime_type`, `prompt`, and optional `model`. Multiple images and upstream-specific generation options are out of scope.
- An optional `model` override must name a cataloged model with that tool's capability; unsupported combinations fail before any upstream call.
