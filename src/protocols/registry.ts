// Ported from cliproxy/internal/translator registry behavior @ 47f18e4
// (one translator module per (from, to) pair; a missing pair is an error,
// never a silent fallback).
import { chatTranslators } from "./openai-chat/index.ts";
import { anthropicTranslators } from "./anthropic/index.ts";
import { responsesTranslators } from "./openai-responses/index.ts";
import type { ClientProtocol, Protocol, Translator } from "./types.ts";

export class NoTranslatorError extends Error {
	readonly from: ClientProtocol;
	readonly to: Protocol;

	constructor(from: ClientProtocol, to: Protocol) {
		super(`no translator from ${from} to ${to}`);
		this.name = "NoTranslatorError";
		this.from = from;
		this.to = to;
	}
}

const translators: readonly Translator[] = [
	...chatTranslators,
	...anthropicTranslators,
	...responsesTranslators,
];

const byPair = new Map<string, Translator>();
for (const translator of translators) {
	byPair.set(`${translator.from} ${translator.to}`, translator);
}

export function translatorFor(from: ClientProtocol, to: Protocol): Translator {
	const translator = byPair.get(`${from} ${to}`);
	if (translator === undefined) throw new NoTranslatorError(from, to);
	return translator;
}
