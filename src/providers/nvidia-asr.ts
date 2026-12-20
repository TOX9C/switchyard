import { fileURLToPath } from "node:url";
import {
	credentials,
	loadPackageDefinition,
	Metadata,
	type ChannelCredentials,
} from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import type { UpstreamResponse } from "./types.ts";
import type { ExecuteContext, UpstreamCall } from "./types.ts";
import { credentialKey } from "./apiKey.ts";

const RIVA_TARGET = "grpc.nvcf.nvidia.com:443";
const PARAKEET_FUNCTION_ID = "d8dd4e9b-fbf5-4fb0-9dba-8cf436c8d965";
const MEDIA_BODY_LIMIT = 64 * 1024 * 1024;

export type RivaRequest = {
	config: {
		encoding: number;
		sampleRateHertz: number;
		languageCode: string;
		maxAlternatives: number;
	};
	audio: Buffer;
};

export type RivaResponse = {
	results: Array<{ alternatives: Array<{ transcript: string }> }>;
};

type RivaError = Error & { code?: number };

export type RivaClient = {
	recognize(
		request: RivaRequest,
		metadata: Metadata,
		callback: (error: RivaError | null, response: RivaResponse) => void,
	): { cancel(): void };
};

type RivaConstructor = new (
	target: string,
	channelCredentials: ChannelCredentials,
	options?: Record<string, unknown>,
) => RivaClient;

let clients: Map<string | null, RivaClient> | undefined;
let Riva: RivaConstructor | undefined;

function clientConstructor(): RivaConstructor {
	if (Riva !== undefined) return Riva;
	const definition = loadSync(fileURLToPath(new URL("./riva_asr.proto", import.meta.url)), {
		defaults: true,
		oneofs: true,
	});
	const root = loadPackageDefinition(definition) as unknown as {
		nvidia: { riva: { asr: { RivaSpeechRecognition: RivaConstructor } } };
	};
	Riva = root.nvidia.riva.asr.RivaSpeechRecognition;
	return Riva;
}

function rivaClient(proxyUrl: string | null): RivaClient {
	clients ??= new Map();
	let client = clients.get(proxyUrl);
	if (client !== undefined) return client;
	const Client = clientConstructor();
	const parsedProxy = proxyUrl === null ? null : new URL(proxyUrl);
	const proxyCreds = parsedProxy !== null && (parsedProxy.username !== "" || parsedProxy.password !== "")
		? `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`
		: null;
	client = new Client(parsedProxy === null ? RIVA_TARGET : parsedProxy.host, credentials.createSsl(), {
		"grpc.max_send_message_length": MEDIA_BODY_LIMIT,
		"grpc.max_receive_message_length": MEDIA_BODY_LIMIT,
		"grpc.enable_http_proxy": 0,
		// grpc-js uses the channel target as the proxy address, but verifies TLS against the CONNECT target.
		...(parsedProxy === null ? {} : {
			"grpc.http_connect_target": `dns:${RIVA_TARGET}`,
			"grpc.default_authority": RIVA_TARGET,
			...(proxyCreds === null ? {} : { "grpc.http_connect_creds": proxyCreds }),
		}),
	});
	clients.set(proxyUrl, client);
	return client;
}

function jsonResponse(status: number, value: unknown): UpstreamResponse {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	return {
		status,
		headers: new Headers({ "content-type": "application/json" }),
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		}),
	};
}

function grpcStatus(error: RivaError): number {
	switch (error.code) {
		case 3: return 400;
		case 4: return 504;
		case 7: return 403;
		case 8: return 429;
		case 14: return 503;
		case 16: return 401;
		default: return 500;
	}
}

function audioEncoding(format: unknown): number {
	switch (format) {
		case "flac": return 2;
		case "mulaw": return 3;
		case "ogg": return 4;
		case "alaw": return 20;
		default: return 1;
	}
}

function sampleRate(body: Record<string, unknown>, audio: Buffer): number {
	if (typeof body.sample_rate === "number") return body.sample_rate;
	if (audio.length >= 12 && audio.toString("ascii", 0, 4) === "RIFF" && audio.toString("ascii", 8, 12) === "WAVE") {
		let offset = 12;
		while (offset + 8 <= audio.length) {
			const size = audio.readUInt32LE(offset + 4);
			const dataStart = offset + 8;
			if (size > audio.length - dataStart) break;
			if (audio.toString("ascii", offset, offset + 4) === "fmt " && size >= 16) {
				return audio.readUInt32LE(dataStart + 4);
			}
			offset = dataStart + size + (size % 2);
		}
	}
	return 16000;
}

function abortReason(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

export async function recognizeSpeech(
	call: UpstreamCall,
	ctx: ExecuteContext,
	client?: RivaClient,
	proxyUrl: string | null = null,
): Promise<UpstreamResponse> {
	if (typeof call.body !== "object" || call.body === null) return jsonResponse(400, { error: { message: "ASR body must be an object" } });
	const body = call.body as Record<string, unknown>;
	if (typeof body.audio !== "string") return jsonResponse(400, { error: { message: "audio is required" } });
	client ??= rivaClient(proxyUrl);
	const audio = Buffer.from(body.audio, "base64");
	const request: RivaRequest = {
		config: {
			encoding: audioEncoding(body.format),
			sampleRateHertz: sampleRate(body, audio),
			languageCode: typeof body.language === "string" ? body.language : "en-US",
			maxAlternatives: 1,
		},
		audio,
	};
	const metadata = new Metadata();
	metadata.set("authorization", `Bearer ${await credentialKey(ctx)}`);
	metadata.set("function-id", PARAKEET_FUNCTION_ID);
	if (ctx.signal.aborted) throw abortReason(ctx.signal);

	const { promise, resolve, reject } = Promise.withResolvers<UpstreamResponse>();
	let settled = false;
	let unary: { cancel(): void } | null = null;
	const cleanup = () => ctx.signal.removeEventListener("abort", onAbort);
	const onAbort = () => {
		if (settled) return;
		settled = true;
		unary?.cancel();
		cleanup();
		reject(abortReason(ctx.signal));
	};
	ctx.signal.addEventListener("abort", onAbort, { once: true });
	unary = client.recognize(request, metadata, (error, response) => {
		if (settled) return;
		settled = true;
		cleanup();
		if (ctx.signal.aborted) {
			reject(abortReason(ctx.signal));
			return;
		}
		if (error !== null) {
			resolve(jsonResponse(grpcStatus(error), { error: { message: error.message } }));
			return;
		}
		const text = response.results[0]?.alternatives[0]?.transcript ?? "";
		resolve(jsonResponse(200, { text }));
	});
	if (ctx.signal.aborted) onAbort();
	return promise;
}
