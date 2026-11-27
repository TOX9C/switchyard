// Ported from cliproxy/internal/translator/gemini/claude/gemini_claude_response.go @ 47f18e4
// Gemini generateContent non-streaming response -> Anthropic Messages response.
// ToolNameMap/SanitizedNameMap need the original request body, which the shared
// Translator contract does not pass to response(); names pass through unchanged.
// CleanClaudeToolArgumentsWithTranslated is a compact-JSON passthrough.

import type { RawUsage } from "../../types.ts";
import { getPath, isRecord, parseBody, stringifyGo } from "../shared/json.ts";
import { sanitizeClaudeToolID } from "../shared/claude.ts";
import { encodeGeminiClaudeCarrierSignature, hasUnsupportedPartPayload, isGeminiNonEmptyFunctionCall } from "./helpers.ts";
import { cleanClaudeToolArguments } from "./stream.ts";

const g = getPath;
const geminiClaudeUnsupportedSignatureTarget = "unsupported";
const geminiMalformedFunctionCallErrorPayload = `{"type":"error","error":{"type":"api_error","message":"Gemini response finished with MALFORMED_FUNCTION_CALL"}}`;

let toolUseIDCounter = 0;
function nextToolUseID(name: string): string {
	toolUseIDCounter += 1;
	return sanitizeClaudeToolID(`${name}-${toolUseIDCounter}`);
}

function asStr(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function isGeminiMalformedFunctionCall(finishReason: string, hasVisibleOutput: boolean): boolean {
	return finishReason.trim().toLowerCase() === "malformed_function_call" && !hasVisibleOutput;
}

function resolveGeminiClaudeStopReason(finishReason: string, sawToolCall: boolean): string {
	if (sawToolCall) return "tool_use";
	switch (finishReason) {
		case "MAX_TOKENS":
			return "max_tokens";
		case "SAFETY":
		case "RECITATION":
		case "PROHIBITED_CONTENT":
		case "SPII":
		case "BLOCKLIST":
		case "IMAGE_SAFETY":
		case "MALFORMED_RESPONSE":
			return "refusal";
		default:
			return "end_turn";
	}
}

export function convertGeminiResponseToClaudeNonStream(body: unknown): unknown {
	const root = parseBody(body);
	const outDoc: Record<string, unknown> = {
		id: "",
		type: "message",
		role: "assistant",
		model: "",
		content: [],
		stop_reason: null,
		stop_sequence: null,
		usage: { input_tokens: 0, output_tokens: 0 },
	};
	outDoc.id = asStr(g(root, "responseId"));
	outDoc.model = asStr(g(root, "modelVersion"));

	const cachedTokens = typeof g(root, "usageMetadata.cachedContentTokenCount") === "number" ? (g(root, "usageMetadata.cachedContentTokenCount") as number) : 0;
	const promptRaw = typeof g(root, "usageMetadata.promptTokenCount") === "number" ? (g(root, "usageMetadata.promptTokenCount") as number) : 0;
	const candidatesRaw = typeof g(root, "usageMetadata.candidatesTokenCount") === "number" ? (g(root, "usageMetadata.candidatesTokenCount") as number) : 0;
	const thoughtsRaw = typeof g(root, "usageMetadata.thoughtsTokenCount") === "number" ? (g(root, "usageMetadata.thoughtsTokenCount") as number) : 0;
	let inputTokens = promptRaw - cachedTokens;
	if (inputTokens < 0) inputTokens = 0;
	const outputTokens = candidatesRaw + thoughtsRaw;
	(outDoc.usage as Record<string, unknown>).input_tokens = inputTokens;
	(outDoc.usage as Record<string, unknown>).output_tokens = outputTokens;
	if (cachedTokens > 0) (outDoc.usage as Record<string, unknown>).cache_read_input_tokens = cachedTokens;

	const parts = g(root, "candidates.0.content.parts");
	let textBuilder = "";
	let thinkingBuilder = "";
	let thinkingSignature = "";
	let hasToolCall = false;
	let hasVisibleOutput = false;
	let lastSignatureTarget = "";
	let lastBlockSignedThinking = false;
	const blocks: unknown[] = [];

	const flushText = (): void => {
		if (textBuilder === "") return;
		blocks.push({ type: "text", text: textBuilder });
		textBuilder = "";
	};
	const flushThinking = (): void => {
		if (thinkingBuilder === "" && thinkingSignature === "") return;
		const wasSigned = thinkingSignature !== "";
		const block: Record<string, unknown> = { type: "thinking", thinking: thinkingBuilder };
		if (thinkingSignature !== "") block.signature = thinkingSignature;
		blocks.push(block);
		thinkingBuilder = "";
		thinkingSignature = "";
		lastBlockSignedThinking = wasSigned;
	};
	const appendCarrierThinkingBlock = (signature: string): void => {
		if (signature === "") return;
		blocks.push({ type: "thinking", thinking: "", signature });
	};

	if (Array.isArray(parts)) {
		for (const part of parts) {
			if (hasUnsupportedPartPayload(part, ["text", "functionCall"])) {
				flushThinking();
				flushText();
				lastSignatureTarget = geminiClaudeUnsupportedSignatureTarget;
				lastBlockSignedThinking = false;
				continue;
			}
			if (!isRecord(part)) continue;
			let thoughtSignature = part.thoughtSignature ?? part.thought_signature;
			let partSig = "";
			if (thoughtSignature !== undefined && typeof thoughtSignature === "string" && thoughtSignature !== "") {
				partSig = thoughtSignature;
			}
			const text = part.text;
			const functionCall = part.functionCall;
			const isThought = part.thought === true;
			const textStr = typeof text === "string" ? text : "";
			const textExists = text !== undefined && text !== null;

			if (isThought && (textStr !== "" || partSig === "")) {
				flushText();
				if (thinkingSignature !== "" && (textStr !== "" || partSig !== "")) flushThinking();
				if (partSig !== "") thinkingSignature = partSig;
				if (textExists && textStr !== "") {
					thinkingBuilder += textStr;
					lastSignatureTarget = "text";
					lastBlockSignedThinking = false;
				}
				continue;
			}

			if ((!textExists || textStr === "") && (functionCall === undefined || functionCall === null)) {
				if (thinkingBuilder !== "" && thinkingSignature === "" && partSig !== "") {
					thinkingSignature = partSig;
					continue;
				}
				if (partSig !== "") {
					if (lastSignatureTarget === geminiClaudeUnsupportedSignatureTarget) continue;
					flushThinking();
					flushText();
					if (lastBlockSignedThinking) {
						partSig = encodeGeminiClaudeCarrierSignature(partSig, "standalone", "any");
					} else if (lastSignatureTarget !== "") {
						partSig = encodeGeminiClaudeCarrierSignature(partSig, "previous", lastSignatureTarget);
					}
					appendCarrierThinkingBlock(partSig);
					continue;
				}
				continue;
			}

			// visible text or functionCall
			flushThinking();

			if (functionCall !== undefined && functionCall !== null) {
				if (!isGeminiNonEmptyFunctionCall(functionCall)) {
					if (partSig !== "") {
						flushText();
						appendCarrierThinkingBlock(partSig);
					}
					continue;
				}
				flushText();
				if (partSig !== "") appendCarrierThinkingBlock(partSig);
				hasToolCall = true;
				hasVisibleOutput = true;
				lastSignatureTarget = "function";
				lastBlockSignedThinking = false;

				if (isRecord(functionCall)) {
					const upstreamToolName = typeof functionCall.name === "string" ? functionCall.name.trim() : "";
					const clientToolName = upstreamToolName;
					const toolBlock: Record<string, unknown> = {
						type: "tool_use",
						id: nextToolUseID(upstreamToolName),
						name: clientToolName,
						input: {},
					};
					const fcArgs = functionCall.args;
					let inputRaw = "{}";
					if (fcArgs !== undefined && fcArgs !== null) {
						const argsStr = stringifyGo(fcArgs);
						try {
							if (isRecord(JSON.parse(argsStr))) {
								inputRaw = cleanClaudeToolArguments(argsStr);
							}
						} catch {
							// keep {}
						}
					}
					try {
						toolBlock.input = JSON.parse(inputRaw);
					} catch {
						toolBlock.input = {};
					}
					blocks.push(toolBlock);
				}
				continue;
			}

			if (textExists && textStr !== "") {
				if (partSig !== "") {
					flushText();
					appendCarrierThinkingBlock(partSig);
				}
				textBuilder += textStr;
				if (textStr.trim() !== "") hasVisibleOutput = true;
				lastSignatureTarget = "text";
				lastBlockSignedThinking = false;
				if (partSig !== "") flushText();
				continue;
			}

			if (partSig !== "") {
				flushText();
				appendCarrierThinkingBlock(partSig);
				continue;
			}
		}
	}

	flushThinking();
	flushText();

	if (blocks.length > 0) outDoc.content = blocks;

	let finishReason = "";
	const finish = g(root, "candidates.0.finishReason");
	if (typeof finish === "string") finishReason = finish;
	if (isGeminiMalformedFunctionCall(finishReason, hasVisibleOutput)) {
		return geminiMalformedFunctionCallErrorPayload;
	}
	outDoc.stop_reason = resolveGeminiClaudeStopReason(finishReason, hasToolCall);

	const usageMeta = g(root, "usageMetadata");
	if (usageMeta === undefined || usageMeta === null) {
		delete outDoc.usage;
	} else if (inputTokens === 0 && outputTokens === 0) {
		delete outDoc.usage;
	}

	return outDoc;
}

export function geminiUsage(body: unknown): RawUsage | null {
	const root = parseBody(body);
	const usage = g(root, "usageMetadata");
	if (usage === undefined || usage === null) return null;
	return { protocol: "gemini", usage };
}
