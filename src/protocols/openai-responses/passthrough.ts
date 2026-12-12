// Ported from CLIProxyAPI internal/translator/openai/openai/responses @ 47f18e4
import type { Protocol, RawUsage, StreamEnd, StreamTranslator, Translator, TranslateContext } from "../types.ts";
import type { SseEvent } from "../sse.ts";
import { eventType, makeSse, parseJson, rec, requestEcho, responseBase, sseData, str, usageObject, type Rec } from "./util.ts";

const TERMINAL = new Set(["response.completed", "response.failed", "response.incomplete"]);

function responseUsage(body: Rec): unknown {
	return body.usage ?? rec(body.response).usage;
}

function passthroughStream(): StreamTranslator {
	let terminated = false;
	let usage: unknown;
	return {
		get complete() { return terminated; },
		push(event: SseEvent): SseEvent[] {
			if (terminated) return [];
			const data = sseData(event);
			const type = eventType(event, data);
			if (TERMINAL.has(type)) {
				terminated = true;
				usage = responseUsage(rec(data?.response)) || data?.usage;
			}
			return [event];
		},
		finish(): StreamEnd {
			const raw: RawUsage | null =
				usage === undefined ? null : { protocol: "openai-responses", usage };
			return { events: [], terminated, usage: raw };
		},
	};
}

export const responsesPassthrough: Translator = {
	from: "openai-responses",
	to: "openai-responses",
	request(body: unknown, ctx: TranslateContext): unknown {
		const out = rec(body);
		return { ...out, model: ctx.model, stream: ctx.stream };
	},
	response(body: unknown, _ctx: TranslateContext): { body: unknown; usage: RawUsage | null } {
		const response = rec(body);
		const usage = responseUsage(response);
		const raw: RawUsage | null =
			usage === undefined ? null : { protocol: "openai-responses" as Protocol, usage };
		return { body, usage: raw };
	},
	stream(_ctx: TranslateContext): StreamTranslator {
		return passthroughStream();
	},
};
