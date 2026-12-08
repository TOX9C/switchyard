import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { Pipeline, PipelineInput } from "../pipeline/pipeline.ts";
import { isRecord, parseModelName } from "../pipeline/prepare.ts";
import { mediaCapabilities, type MediaCapability } from "../providers/media.ts";

type JsonRecord = Record<string, unknown>;
type ToolResult = { content: JsonRecord[]; isError?: boolean };

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MODELS = {
	generate_image: "nvidia/black-forest-labs/flux.3-image-klein",
	speech_to_text: "nvidia/nvidia/parakeet-ctc-0.6b-asr",
	text_to_speech: "nvidia/nvidia/magpie-tts-multilingual",
	image_to_text: "nvidia/google/gemma-3-12b-it",
} as const;
type ToolName = keyof typeof DEFAULT_MODELS;

const MODEL_PROPERTY = { type: "string", description: "Optional provider/model override with this capability" };
const TOOLS: JsonRecord[] = [
	{
		name: "generate_image",
		description: "Generate one image with NVIDIA NIM.",
		inputSchema: {
			type: "object", additionalProperties: false,
			properties: {
				model: MODEL_PROPERTY,
				prompt: { type: "string" },
				width: { type: "integer", minimum: 64, maximum: 2048 },
				height: { type: "integer", minimum: 64, maximum: 2048 },
				steps: { type: "integer", minimum: 1, maximum: 50 },
				cfg_scale: { type: "number", minimum: 0, maximum: 30 },
				seed: { type: "integer", minimum: 0 },
			},
			required: ["prompt"],
		},
	},
	{
		name: "speech_to_text",
		description: "Transcribe base64 audio with NVIDIA Riva ASR.",
		inputSchema: {
			type: "object", additionalProperties: false,
			properties: {
				model: MODEL_PROPERTY,
				audio: { type: "string", contentEncoding: "base64" },
				format: { type: "string", enum: ["wav", "pcm", "flac", "ogg", "mulaw", "alaw"] },
				sample_rate: { type: "integer", minimum: 8000, maximum: 48000 },
				language: { type: "string" },
			},
			required: ["audio"],
		},
	},
	{
		name: "text_to_speech",
		description: "Synthesize LINEAR_PCM audio with NVIDIA Magpie TTS.",
		inputSchema: {
			type: "object", additionalProperties: false,
			properties: {
				model: MODEL_PROPERTY,
				text: { type: "string" },
				voice: { type: "string" },
				language: { type: "string" },
				sample_rate: { type: "integer", minimum: 8000, maximum: 48000 },
			},
			required: ["text"],
		},
	},
	{
		name: "image_to_text",
		description: "Describe one base64 image with an NVIDIA vision model.",
		inputSchema: {
			type: "object", additionalProperties: false,
			properties: {
				model: MODEL_PROPERTY,
				image: { type: "string", contentEncoding: "base64" },
				mime_type: { type: "string", pattern: "^image/" },
				prompt: { type: "string" },
			},
			required: ["image", "mime_type", "prompt"],
		},
	},
];

function requiredText(args: JsonRecord, key: string): string {
	const value = args[key];
	if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} must be a non-empty string`);
	return value;
}

function base64Text(value: unknown, key: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`${key} must be non-empty canonical base64`);
	const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
	if (value.length * 3 / 4 - padding > MAX_INPUT_BYTES) throw new Error(`${key} exceeds the 16 MiB input limit`);
	if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
		throw new Error(`${key} must be non-empty canonical base64`);
	}
	return value;
}

function modelFor(db: DatabaseSync, name: ToolName, args: JsonRecord, capability: MediaCapability): string {
	const value = args.model ?? DEFAULT_MODELS[name];
	if (typeof value !== "string") throw new Error("model must be a string");
	const parsed = parseModelName(value, db);
	if (parsed === null || !mediaCapabilities(parsed.provider, parsed.model).includes(capability)) {
		throw new Error(`${name} does not support model ${value}`);
	}
	return value;
}

function copyNumbers(args: JsonRecord, body: JsonRecord, limits: Readonly<Record<string, readonly [number, number, boolean]>>): void {
	for (const [key, [min, max, integer]] of Object.entries(limits)) {
		const value = args[key];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
			throw new Error(`${key} must be ${integer ? "an integer" : "a number"} between ${min} and ${max}`);
		}
		body[key] = value;
	}
}

function pipelineInput(model: string, operation: MediaCapability, body: JsonRecord, signal: AbortSignal): PipelineInput {
	return {
		protocol: "openai-chat",
		body: { ...body, model },
		operation,
		headers: {},
		signal,
	};
}

function toolError(error: unknown): ToolResult {
	return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
}

function errorMessage(body: unknown): string {
	if (isRecord(body) && isRecord(body.error) && typeof body.error.message === "string") return body.error.message;
	return typeof body === "string" ? body : JSON.stringify(body);
}

function parseJson(bytes: Uint8Array): unknown {
	return JSON.parse(new TextDecoder().decode(bytes));
}

const AUDIO_FORMATS: Readonly<Record<string, true>> = { wav: true, pcm: true, flac: true, ogg: true, mulaw: true, alaw: true };

async function runTool(
	pipeline: Pipeline,
	db: DatabaseSync,
	name: ToolName,
	args: JsonRecord,
	signal: AbortSignal,
): Promise<ToolResult> {
	const definition = TOOLS.find((tool) => tool.name === name);
	if (definition === undefined || !isRecord(definition.inputSchema) || !isRecord(definition.inputSchema.properties)) {
		throw new Error(`unknown tool ${name}`);
	}
	for (const key of Object.keys(args)) {
		if (!Object.hasOwn(definition.inputSchema.properties, key)) throw new Error(`unknown argument "${key}" for ${name}`);
	}
	if (name === "generate_image") {
		const body: JsonRecord = { prompt: requiredText(args, "prompt") };
		copyNumbers(args, body, {
			width: [64, 2048, true], height: [64, 2048, true], steps: [1, 50, true],
			cfg_scale: [0, 30, false], seed: [0, Number.MAX_SAFE_INTEGER, true],
		});
		const result = await pipeline.handleMedia(pipelineInput(modelFor(db, name, args, "image-generation"), "image-generation", body, signal));
		if (result.kind === "cancelled") throw new Error("request cancelled");
		if (result.kind === "json") throw new Error(errorMessage(result.body));
		const parsed = parseJson(result.body);
		if (!isRecord(parsed) || !Array.isArray(parsed.artifacts)) throw new Error("image upstream returned no artifacts");
		const artifact: unknown = parsed.artifacts[0];
		if (!isRecord(artifact) || typeof artifact.base64 !== "string" || artifact.base64 === "") {
			throw new Error("image upstream returned no image data");
		}
		return { content: [{
			type: "image",
			data: artifact.base64,
			mimeType: typeof artifact.mimeType === "string" ? artifact.mimeType : "image/png",
		}] };
	}

	if (name === "text_to_speech") {
		const body: JsonRecord = {
			text: requiredText(args, "text"),
			voice: args.voice === undefined ? "Magpie-Multilingual.EN-US.Aria" : requiredText(args, "voice"),
			language: args.language === undefined ? "en-US" : requiredText(args, "language"),
			sample_rate: 44100,
		};
		copyNumbers(args, body, { sample_rate: [8000, 48000, true] });
		const result = await pipeline.handleMedia(pipelineInput(modelFor(db, name, args, "text-to-speech"), "text-to-speech", body, signal));
		if (result.kind === "cancelled") throw new Error("request cancelled");
		if (result.kind === "json") throw new Error(errorMessage(result.body));
		return { content: [{ type: "audio", data: Buffer.from(result.body).toString("base64"), mimeType: result.contentType }] };
	}

	if (name === "speech_to_text") {
		const format = args.format ?? "wav";
		if (typeof format !== "string" || AUDIO_FORMATS[format] !== true) throw new Error("unsupported audio format");
		const body: JsonRecord = {
			audio: base64Text(args.audio, "audio"),
			format,
			language: args.language === undefined ? "en-US" : requiredText(args, "language"),
		};
		copyNumbers(args, body, { sample_rate: [8000, 48000, true] });
		const result = await pipeline.handleMedia(pipelineInput(modelFor(db, name, args, "speech-to-text"), "speech-to-text", body, signal));
		if (result.kind === "cancelled") throw new Error("request cancelled");
		if (result.kind === "json") throw new Error(errorMessage(result.body));
		const parsed = parseJson(result.body);
		if (!isRecord(parsed) || typeof parsed.text !== "string") throw new Error("ASR upstream returned no transcript");
		return { content: [{ type: "text", text: parsed.text }] };
	}

	const mimeType = requiredText(args, "mime_type");
	if (!/^image\/[a-z0-9.+-]+$/i.test(mimeType)) throw new Error("mime_type must be an image MIME type");
	const body: JsonRecord = {
		messages: [{
			role: "user",
			content: [
				{ type: "text", text: requiredText(args, "prompt") },
				{ type: "image_url", image_url: { url: `data:${mimeType};base64,${base64Text(args.image, "image")}` } },
			],
		}],
	};
	const result = await pipeline.handleJson(pipelineInput(modelFor(db, name, args, "image-to-text"), "image-to-text", body, signal));
	if (result.kind === "cancelled") throw new Error("request cancelled");
	if (result.status < 200 || result.status >= 300) throw new Error(errorMessage(result.body));
	if (!isRecord(result.body) || !Array.isArray(result.body.choices)) throw new Error("vision upstream returned no choices");
	const choice: unknown = result.body.choices[0];
	if (!isRecord(choice) || !isRecord(choice.message) || typeof choice.message.content !== "string") {
		throw new Error("vision upstream returned no text");
	}
	return { content: [{ type: "text", text: choice.message.content }] };
}

export function mcpRoutes(pipeline: Pipeline, db: DatabaseSync): FastifyPluginAsync {
	return async function plugin(app: FastifyInstance): Promise<void> {
		app.post("/mcp", async (request: FastifyRequest, reply: FastifyReply) => {
			const body: unknown = request.body;
			if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
				return reply.send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid JSON-RPC request" } });
			}
			if (body.id === undefined) return reply.code(202).send();
			const id = body.id as string | number | null;
			if (body.method === "initialize") {
				return reply.send({ jsonrpc: "2.0", id, result: {
					protocolVersion: "2025-03-26",
					capabilities: { tools: {} },
					serverInfo: { name: "switchyard", version: "0.1.0" },
				} });
			}
			if (body.method === "ping") return reply.send({ jsonrpc: "2.0", id, result: {} });
			if (body.method === "tools/list") return reply.send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
			if (body.method !== "tools/call") {
				return reply.send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
			}
			if (!isRecord(body.params) || typeof body.params.name !== "string" || !Object.hasOwn(DEFAULT_MODELS, body.params.name)) {
				return reply.send({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool" } });
			}
			const rawArgs: unknown = body.params.arguments ?? {};
			if (!isRecord(rawArgs)) {
				return reply.send({ jsonrpc: "2.0", id, error: { code: -32602, message: "arguments must be an object" } });
			}
			const controller = new AbortController();
			let finished = false;
			reply.raw.on("close", () => {
				if (!finished) controller.abort();
			});
			let result: ToolResult;
			try {
				result = await runTool(pipeline, db, body.params.name as ToolName, rawArgs, controller.signal);
			} catch (error) {
				result = toolError(error);
			} finally {
				finished = true;
			}
			return reply.send({ jsonrpc: "2.0", id, result });
		});
	};
}
