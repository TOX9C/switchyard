// Ported from cliproxy/internal/translator/gemini/claude/gemini_claude_response.go @ 47f18e4
// Gemini generateContent stream -> Anthropic Messages SSE events.
// Simplifications vs upstream (contract has no request body in ctx):
//  - ToolNameMap/SanitizedNameMap are empty; tool names pass through.
//  - CleanClaudeToolArgumentsWithTranslated is a compact-JSON passthrough
//    (upstream strips injected placeholder fields via schema analysis).
//  - ClaudeToolIsParameterless uses a simplified schema check.
//  - VertexPartialArgsAssembler emits the complete args JSON in one delta at
//    completion instead of incremental fragments (clients concatenate
//    partial_json, so the wire result is identical).

import type { StreamEnd, StreamTranslator, TranslateContext } from "../../types.ts";
import type { SseEvent } from "../../sse.ts";
import { getPath, isRecord, stringifyGo } from "../shared/json.ts";
import { sanitizeClaudeToolID } from "../shared/claude.ts";
import { isJSONObjectText } from "../shared/jsonfix.ts";
import {
	encodeGeminiClaudeCarrierSignature,
	hasUnsupportedPartPayload,
	isGeminiNonEmptyFunctionCall,
	isVertexStreamingFunctionCall,
	VertexPartialArgsAssembler,
} from "./helpers.ts";

const g = getPath;
const geminiClaudeUnsupportedSignatureTarget = "unsupported";
const geminiMalformedFunctionCallErrorPayload = `{"type":"error","error":{"type":"api_error","message":"Gemini response finished with MALFORMED_FUNCTION_CALL"}}`;

let toolUseIDCounter = 0;

function nextToolUseID(name: string): string {
	toolUseIDCounter += 1;
	return sanitizeClaudeToolID(`${name}-${toolUseIDCounter}`);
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

// ---------- simplified tool-argument cleaning ----------

// Upstream CleanClaudeToolArgumentsWithTranslated strips placeholder fields via
// full schema analysis; here we normalize to compact JSON for valid objects.
export function cleanClaudeToolArguments(rawArgs: string): string {
	const trimmed = rawArgs.trim();
	if (trimmed === "" || trimmed === "{}") return "{}";
	if (!isJSONObjectText(trimmed)) return rawArgs;
	try {
		return JSON.stringify(JSON.parse(trimmed));
	} catch {
		return rawArgs;
	}
}

// Simplified ClaudeToolIsParameterless: true when the tool's input_schema is
// absent, or declares an object with no properties/required and
// additionalProperties === false.
export function claudeToolIsParameterless(toolName: string, requestBody: unknown): boolean {
	if (!isRecord(requestBody)) return false;
	const tools = requestBody.tools;
	if (!Array.isArray(tools)) return false;
	for (const tool of tools) {
		if (!isRecord(tool) || tool.name !== toolName) continue;
		const schema = tool.input_schema;
		if (schema === undefined) return true;
		if (!isRecord(schema)) return false;
		const props = schema.properties;
		const required = schema.required;
		const hasProps = isRecord(props) && Object.keys(props).length > 0;
		const hasRequired = Array.isArray(required) && required.length > 0;
		return !hasProps && !hasRequired && schema.additionalProperties === false;
	}
	return false;
}

interface VertexToolCall {
	rawName: string;
	name: string;
	upstreamID: string;
	id: string;
	index: number;
	assembler: VertexPartialArgsAssembler;
	canContinueWith(fc: unknown): boolean;
}

function makeVertexToolCall(rawName: string, name: string, upstreamID: string, id: string, index: number): VertexToolCall {
	const assembler = new VertexPartialArgsAssembler();
	return {
		rawName,
		name,
		upstreamID,
		id,
		index,
		assembler,
		canContinueWith(fc: unknown): boolean {
			if (!isRecord(fc)) return false;
			if (fc.args !== undefined && !isVertexStreamingFunctionCall(fc)) return false;
			const fcID = typeof fc.id === "string" ? fc.id.trim() : "";
			if (fcID !== "" && this.upstreamID !== "" && fcID !== this.upstreamID) return false;
			const raw = typeof fc.name === "string" ? fc.name.trim() : "";
			if (raw === "") return true;
			if (raw !== this.rawName) return false;
			return true;
		},
	};
}

// ---------- stream state machine ----------

const RESPONSE_TYPE_NONE = 0;
const RESPONSE_TYPE_TEXT = 1;
const RESPONSE_TYPE_THINKING = 2;
const RESPONSE_TYPE_TOOL = 3;

export class GeminiClaudeStream implements StreamTranslator {
	private hasFirstResponse = false;
	private responseType = RESPONSE_TYPE_NONE;
	private responseIndex = 0;
	private hasContent = false;
	private sawToolCall = false;
	private hasVisibleOutput = false;
	private hasFinalEvents = false;
	private hasMalformedError = false;
	private finishReason = "";
	private inputTokens = 0;
	private outputTokens = 0;
	private cachedTokens = 0;
	private currentToolName = "";
	private currentToolIsParameterless = false;
	private currentToolInputEmitted = false;
	private currentToolPendingEmpty = false;
	private currentToolInputOpen = false;
	private activeToolCall: VertexToolCall | null = null;
	private pendingToolThoughtSignatures: string[] = [];
	private hasIncompleteToolCall = false;
	private lastSignatureTarget = "";
	private currentThinkingHasText = false;
	private sawFinishReason = false;
	private lastUsage: unknown = null;

	private ctx: TranslateContext;

	constructor(ctx: TranslateContext) {
		this.ctx = ctx;
	}

	private emitPartialJson(index: number, partialJSON: string): SseEvent[] {
		if (partialJSON === "") return [];
		return [
			{
				event: "content_block_delta",
				data: stringifyGo({
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: partialJSON },
				}),
			},
		];
	}

	private appendToolInputObject(partialJSON: string, results: SseEvent[]): void {
		const trimmed = partialJSON.trim();
		if (trimmed === "") return;
		if (isJSONObjectText(trimmed)) {
			const inner = trimmed.slice(1, -1).trim();
			if (inner === "") {
				if (!this.currentToolInputEmitted && !this.currentToolInputOpen) {
					this.currentToolPendingEmpty = true;
				}
				return;
			}
			if (this.currentToolInputOpen) {
				results.push(...this.emitPartialJson(this.responseIndex, "," + inner));
			} else {
				results.push(...this.emitPartialJson(this.responseIndex, "{" + inner));
				this.currentToolInputOpen = true;
			}
			this.currentToolInputEmitted = true;
			this.currentToolPendingEmpty = false;
			return;
		}
		results.push(...this.emitPartialJson(this.responseIndex, partialJSON));
		this.currentToolInputEmitted = true;
		this.currentToolPendingEmpty = false;
	}

	private emitToolInput(partialJSON: string, results: SseEvent[]): void {
		if (partialJSON === "") return;
		results.push(...this.emitPartialJson(this.responseIndex, partialJSON));
	}

	private flushPendingToolInput(results: SseEvent[]): void {
		if (this.responseType !== RESPONSE_TYPE_TOOL) return;
		if (this.currentToolInputOpen) {
			this.emitToolInput("}", results);
			this.currentToolInputOpen = false;
		} else if (this.currentToolPendingEmpty && !this.currentToolInputEmitted) {
			this.emitToolInput("{}", results);
			this.currentToolInputEmitted = true;
		}
		this.currentToolPendingEmpty = false;
	}

	private emitCarrierThinkingBlock(signature: string, results: SseEvent[]): void {
		if (signature === "") return;
		results.push(
			{ event: "content_block_start", data: stringifyGo({ type: "content_block_start", index: this.responseIndex, content_block: { type: "thinking", thinking: "" } }) },
			{
				event: "content_block_delta",
				data: stringifyGo({
					type: "content_block_delta",
					index: this.responseIndex,
					delta: { type: "signature_delta", signature },
				}),
			},
			{ event: "content_block_stop", data: stringifyGo({ type: "content_block_stop", index: this.responseIndex }) },
		);
		this.responseIndex++;
		this.responseType = RESPONSE_TYPE_NONE;
		this.hasContent = true;
	}

	private flushPendingToolThoughtSignatures(results: SseEvent[]): void {
		if (this.pendingToolThoughtSignatures.length === 0) return;
		const sigs = this.pendingToolThoughtSignatures;
		this.pendingToolThoughtSignatures = [];
		for (const sig of sigs) {
			this.emitCarrierThinkingBlock(
				encodeGeminiClaudeCarrierSignature(sig, "previous", "function"),
				results,
			);
		}
	}

	private closeCurrentBlock(results: SseEvent[]): void {
		if (this.responseType === RESPONSE_TYPE_NONE) return;
		const wasToolUse = this.responseType === RESPONSE_TYPE_TOOL;
		this.flushPendingToolInput(results);
		results.push({ event: "content_block_stop", data: stringifyGo({ type: "content_block_stop", index: this.responseIndex }) });
		this.responseIndex++;
		this.responseType = RESPONSE_TYPE_NONE;
		if (wasToolUse) this.flushPendingToolThoughtSignatures(results);
	}

	private abortActiveToolCall(): void {
		this.hasIncompleteToolCall = true;
		this.lastSignatureTarget = "";
		if (this.activeToolCall !== null) {
			this.activeToolCall = null;
			this.pendingToolThoughtSignatures = [];
			this.currentToolPendingEmpty = false;
			this.currentToolInputOpen = false;
			if (this.responseType === RESPONSE_TYPE_TOOL) {
				this.responseIndex++;
				this.responseType = RESPONSE_TYPE_NONE;
			}
		}
	}

	private appendSignatureDelta(signature: string, results: SseEvent[]): void {
		if (signature === "" || this.responseType !== RESPONSE_TYPE_THINKING) return;
		results.push({
			event: "content_block_delta",
			data: stringifyGo({
				type: "content_block_delta",
				index: this.responseIndex,
				delta: { type: "signature_delta", signature },
			}),
		});
		this.hasContent = true;
	}

	private appendCarrierThinkingBlock(signature: string, results: SseEvent[]): void {
		if (signature === "") return;
		this.closeCurrentBlock(results);
		this.emitCarrierThinkingBlock(signature, results);
	}

	private appendTrailingCarrierThinkingBlock(signature: string, results: SseEvent[]): void {
		const target = this.lastSignatureTarget;
		if (target === geminiClaudeUnsupportedSignatureTarget) return;
		if (target !== "") {
			signature = encodeGeminiClaudeCarrierSignature(signature, "previous", target);
		}
		this.appendCarrierThinkingBlock(signature, results);
	}

	private emitMessageDelta(results: SseEvent[]): void {
		if (this.hasFinalEvents) return;
		const stopReason = resolveGeminiClaudeStopReason(this.finishReason, this.sawToolCall);
		const usage: Record<string, unknown> = { input_tokens: this.inputTokens, output_tokens: this.outputTokens };
		if (this.cachedTokens > 0) usage.cache_read_input_tokens = this.cachedTokens;
		results.push({
			event: "message_delta",
			data: stringifyGo({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage }),
		});
		this.hasFinalEvents = true;
	}

	private emitFinalEvents(results: SseEvent[]): void {
		// [DONE] / finishReason terminal path.
		if (this.activeToolCall !== null || this.hasIncompleteToolCall) return;
		if (this.hasMalformedError && this.hasFinalEvents) return;
		if (isGeminiMalformedFunctionCall(this.finishReason, this.hasVisibleOutput)) {
			this.closeCurrentBlock(results);
			if (!this.hasFinalEvents) {
				results.push({ event: "error", data: geminiMalformedFunctionCallErrorPayload });
				this.hasFinalEvents = true;
				this.hasMalformedError = true;
			}
			return;
		}
		if (this.hasFirstResponse && !this.hasContent) {
			results.push({
				event: "content_block_start",
				data: stringifyGo({
					type: "content_block_start",
					index: this.responseIndex,
					content_block: { type: "text", text: "" },
				}),
			});
			this.responseType = RESPONSE_TYPE_TEXT;
			this.hasContent = true;
		}
		if (this.hasContent) {
			this.closeCurrentBlock(results);
			this.emitMessageDelta(results);
			results.push({ event: "message_stop", data: `{"type":"message_stop"}` });
		}
	}

	push(event: SseEvent): SseEvent[] {
		const results: SseEvent[] = [];
		const data = event.data.startsWith("data:") ? event.data.slice(5).trim() : event.data.trim();
		if (data === "[DONE]") {
			this.emitFinalEvents(results);
			return results;
		}
		let root: unknown;
		try {
			root = JSON.parse(data);
		} catch {
			return results;
		}

		if (this.hasMalformedError && this.hasFinalEvents) return results;

		if (!this.hasFirstResponse) {
			const message: Record<string, unknown> = {
				type: "message_start",
				message: {
					id: "msg_1nZdL29xx5MUA1yADyHTEsnR8uuvGzszyY",
					type: "message",
					role: "assistant",
					content: [],
					model: "claude-3-5-sonnet-20241022",
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 0, output_tokens: 0 },
				},
			};
			const msg = message.message as Record<string, unknown>;
			const modelVersion = g(root, "modelVersion");
			if (typeof modelVersion === "string") msg.model = modelVersion;
			const responseID = g(root, "responseId");
			if (typeof responseID === "string") msg.id = responseID;
			results.push({ event: "message_start", data: stringifyGo(message) });
			this.hasFirstResponse = true;
		}

		const parts = g(root, "candidates.0.content.parts");
		if (Array.isArray(parts)) {
			for (const partResult of parts) {
				if (hasUnsupportedPartPayload(partResult, ["text", "functionCall"])) {
					if (this.activeToolCall !== null) this.abortActiveToolCall();
					this.closeCurrentBlock(results);
					this.lastSignatureTarget = geminiClaudeUnsupportedSignatureTarget;
					this.currentThinkingHasText = false;
					continue;
				}
				if (!isRecord(partResult)) continue;
				const partText = partResult.text;
				const functionCall = partResult.functionCall;
				let thoughtSignature = partResult.thoughtSignature ?? partResult.thought_signature;
				let partSig = "";
				if (thoughtSignature !== undefined && typeof thoughtSignature === "string" && thoughtSignature !== "") {
					partSig = thoughtSignature;
				}
				const hasThoughtSignature = partSig !== "";
				const isThought = partResult.thought === true;
				const textExists = partText !== undefined && partText !== null;
				const textStr = typeof partText === "string" ? partText : "";
				const fcExists = functionCall !== undefined && functionCall !== null;

				if (hasThoughtSignature && (!textExists || textStr === "") && !fcExists) {
					if (this.responseType === RESPONSE_TYPE_THINKING && this.currentThinkingHasText) {
						this.appendSignatureDelta(partSig, results);
						continue;
					}
					if (this.activeToolCall !== null) {
						this.pendingToolThoughtSignatures.push(partSig);
						continue;
					}
					this.appendTrailingCarrierThinkingBlock(partSig, results);
					continue;
				}

				if (isThought) {
					if (hasThoughtSignature && (!textExists || textStr === "")) {
						if (this.responseType === RESPONSE_TYPE_THINKING && this.currentThinkingHasText) {
							this.appendSignatureDelta(partSig, results);
						} else if (this.activeToolCall !== null) {
							this.pendingToolThoughtSignatures.push(partSig);
						} else {
							this.appendCarrierThinkingBlock(partSig, results);
						}
						continue;
					}
					if (this.activeToolCall !== null) {
						if (!textExists || textStr === "") continue;
						this.abortActiveToolCall();
					}
					if (this.responseType === RESPONSE_TYPE_THINKING) {
						results.push({
							event: "content_block_delta",
							data: stringifyGo({
								type: "content_block_delta",
								index: this.responseIndex,
								delta: { type: "thinking_delta", thinking: textStr },
							}),
						});
						this.hasContent = true;
					} else {
						this.closeCurrentBlock(results);
						this.currentThinkingHasText = false;
						results.push(
							{
								event: "content_block_start",
								data: stringifyGo({
									type: "content_block_start",
									index: this.responseIndex,
									content_block: { type: "thinking", thinking: "" },
								}),
							},
							{
								event: "content_block_delta",
								data: stringifyGo({
									type: "content_block_delta",
									index: this.responseIndex,
									delta: { type: "thinking_delta", thinking: textStr },
								}),
							},
						);
						this.responseType = RESPONSE_TYPE_THINKING;
						this.hasContent = true;
					}
					if (textStr !== "") {
						this.currentThinkingHasText = true;
						this.lastSignatureTarget = "text";
					}
					if (hasThoughtSignature) this.appendSignatureDelta(partSig, results);
					continue;
				}

				// visible text / functionCall / standalone signature
				if (fcExists && isRecord(functionCall)) {
					const rawToolName = typeof functionCall.name === "string" ? functionCall.name.trim() : "";
					const clientToolName = rawToolName;

					const active = this.activeToolCall;
					if (active !== null && active.canContinueWith(functionCall)) {
						this.sawToolCall = true;
						this.hasVisibleOutput = true;
						const pushed = active.assembler.pushFunctionCall(functionCall);
						if (active.assembler.err() !== null) {
							this.abortActiveToolCall();
							continue;
						}
						if (this.currentToolIsParameterless) {
							if (pushed.done && !this.currentToolInputEmitted) {
								results.push(...this.emitPartialJson(active.index, "{}"));
								this.currentToolInputEmitted = true;
								this.currentToolPendingEmpty = false;
							}
						} else if (pushed.delta !== "") {
							results.push(...this.emitPartialJson(active.index, pushed.delta));
							this.currentToolInputEmitted = true;
							this.currentToolPendingEmpty = false;
						}
						if (hasThoughtSignature) this.pendingToolThoughtSignatures.push(partSig);
						if (pushed.done) {
							this.activeToolCall = null;
							this.flushPendingToolInput(results);
							results.push({
								event: "content_block_stop",
								data: stringifyGo({ type: "content_block_stop", index: active.index }),
							});
							this.responseIndex = active.index + 1;
							this.responseType = RESPONSE_TYPE_NONE;
							if (this.pendingToolThoughtSignatures.length > 0) {
								const sigs = this.pendingToolThoughtSignatures;
								this.pendingToolThoughtSignatures = [];
								for (const sig of sigs) {
									this.appendCarrierThinkingBlock(
										encodeGeminiClaudeCarrierSignature(sig, "previous", "function"),
										results,
									);
								}
							}
						}
						continue;
					}

					if (isVertexStreamingFunctionCall(functionCall)) {
						if (this.activeToolCall !== null) this.abortActiveToolCall();
						if (rawToolName === "") {
							this.abortActiveToolCall();
							continue;
						}
						const upstreamID = typeof functionCall.id === "string" ? functionCall.id.trim() : "";
						const toolID = nextToolUseID(rawToolName);
						const vt = makeVertexToolCall(rawToolName, clientToolName, upstreamID, toolID, 0);
						const pushed = vt.assembler.pushFunctionCall(functionCall);
						if (vt.assembler.err() !== null) {
							this.hasIncompleteToolCall = true;
							continue;
						}
						this.sawToolCall = true;
						this.hasVisibleOutput = true;
						if (hasThoughtSignature) this.appendCarrierThinkingBlock(partSig, results);
						this.closeCurrentBlock(results);
						vt.index = this.responseIndex;
						this.currentToolName = clientToolName;
						this.currentToolIsParameterless = claudeToolIsParameterless(clientToolName, null);
						this.currentToolInputEmitted = false;
						this.currentToolPendingEmpty = false;
						this.currentToolInputOpen = false;
						results.push({
							event: "content_block_start",
							data: stringifyGo({
								type: "content_block_start",
								index: this.responseIndex,
								content_block: { type: "tool_use", id: toolID, name: clientToolName, input: {} },
							}),
						});
						this.responseType = RESPONSE_TYPE_TOOL;
						this.hasContent = true;
						this.lastSignatureTarget = "function";
						if (this.currentToolIsParameterless) {
							if (pushed.done) {
								results.push(...this.emitPartialJson(vt.index, "{}"));
								this.currentToolInputEmitted = true;
							}
						} else if (pushed.delta !== "") {
							results.push(...this.emitPartialJson(vt.index, pushed.delta));
							this.currentToolInputEmitted = true;
						}
						if (pushed.done) {
							this.flushPendingToolInput(results);
							results.push({
								event: "content_block_stop",
								data: stringifyGo({ type: "content_block_stop", index: vt.index }),
							});
							this.responseIndex = vt.index + 1;
							this.responseType = RESPONSE_TYPE_NONE;
						} else {
							this.activeToolCall = vt;
						}
						continue;
					}

					if (this.activeToolCall !== null) this.abortActiveToolCall();
					if (this.responseType === RESPONSE_TYPE_TOOL && rawToolName === "") {
						const fcArgs = functionCall.args;
						if (fcArgs !== undefined && fcArgs !== null) {
							this.sawToolCall = true;
							if (isRecord(fcArgs) && Object.keys(fcArgs).length > 0) this.hasVisibleOutput = true;
							let partialJSON = "";
							try {
								partialJSON = cleanClaudeToolArguments(stringifyGo(fcArgs));
							} catch {
								partialJSON = "";
							}
							if (this.currentToolIsParameterless) {
								if (!this.currentToolInputEmitted) {
									this.emitToolInput("{}", results);
									this.currentToolInputEmitted = true;
									this.currentToolPendingEmpty = false;
								}
							} else if (partialJSON === "{}") {
								if (!this.currentToolInputEmitted && !this.currentToolInputOpen) {
									this.currentToolPendingEmpty = true;
								}
							} else if (partialJSON !== "") {
								this.appendToolInputObject(partialJSON, results);
							}
						}
						if (hasThoughtSignature) this.pendingToolThoughtSignatures.push(partSig);
						continue;
					}
					if (!isGeminiNonEmptyFunctionCall(functionCall)) {
						if (hasThoughtSignature) this.appendTrailingCarrierThinkingBlock(partSig, results);
						continue;
					}
					this.sawToolCall = true;
					this.hasVisibleOutput = true;
					if (hasThoughtSignature) this.appendCarrierThinkingBlock(partSig, results);
					this.closeCurrentBlock(results);
					this.currentToolName = clientToolName;
					this.currentToolIsParameterless = claudeToolIsParameterless(clientToolName, null);
					this.currentToolInputEmitted = false;
					this.currentToolPendingEmpty = false;
					this.currentToolInputOpen = false;
					const toolID = nextToolUseID(rawToolName);
					results.push({
						event: "content_block_start",
						data: stringifyGo({
							type: "content_block_start",
							index: this.responseIndex,
							content_block: { type: "tool_use", id: toolID, name: clientToolName, input: {} },
						}),
					});
					const fcArgs = functionCall.args;
					if (fcArgs !== undefined && fcArgs !== null) {
						const partialJSON = cleanClaudeToolArguments(stringifyGo(fcArgs));
						if (this.currentToolIsParameterless) {
							if (!this.currentToolInputEmitted) {
								this.emitToolInput("{}", results);
								this.currentToolInputEmitted = true;
								this.currentToolPendingEmpty = false;
							}
						} else if (partialJSON === "{}") {
							this.currentToolPendingEmpty = true;
						} else if (partialJSON !== "") {
							this.appendToolInputObject(partialJSON, results);
						}
					}
					this.responseType = RESPONSE_TYPE_TOOL;
					this.hasContent = true;
					this.lastSignatureTarget = "function";
					continue;
				}

				if (textExists) {
					if (hasThoughtSignature && textStr === "") {
						if (this.responseType === RESPONSE_TYPE_THINKING && this.currentThinkingHasText) {
							this.appendSignatureDelta(partSig, results);
							continue;
						}
						if (this.activeToolCall !== null) {
							this.pendingToolThoughtSignatures.push(partSig);
							continue;
						}
						this.appendCarrierThinkingBlock(partSig, results);
						continue;
					}
					if (this.activeToolCall !== null) {
						if (textStr === "") continue;
						this.abortActiveToolCall();
					}
					if (hasThoughtSignature) this.appendCarrierThinkingBlock(partSig, results);
					if (this.responseType === RESPONSE_TYPE_TEXT) {
						results.push({
							event: "content_block_delta",
							data: stringifyGo({
								type: "content_block_delta",
								index: this.responseIndex,
								delta: { type: "text_delta", text: textStr },
							}),
						});
						this.hasContent = true;
					} else {
						this.closeCurrentBlock(results);
						results.push(
							{
								event: "content_block_start",
								data: stringifyGo({
									type: "content_block_start",
									index: this.responseIndex,
									content_block: { type: "text", text: "" },
								}),
							},
							{
								event: "content_block_delta",
								data: stringifyGo({
									type: "content_block_delta",
									index: this.responseIndex,
									delta: { type: "text_delta", text: textStr },
								}),
							},
						);
						this.responseType = RESPONSE_TYPE_TEXT;
						this.hasContent = true;
					}
					if (textStr !== "") {
						this.lastSignatureTarget = "text";
						if (textStr.trim() !== "") this.hasVisibleOutput = true;
					}
					if (hasThoughtSignature && textStr !== "") {
						results.push({
							event: "content_block_stop",
							data: stringifyGo({ type: "content_block_stop", index: this.responseIndex }),
						});
						this.responseIndex++;
						this.responseType = RESPONSE_TYPE_NONE;
					}
					continue;
				}

				if (hasThoughtSignature) {
					if (this.activeToolCall !== null) {
						this.pendingToolThoughtSignatures.push(partSig);
						continue;
					}
					this.appendCarrierThinkingBlock(partSig, results);
					continue;
				}
			}
		}

		const finish = g(root, "candidates.0.finishReason");
		const hasFinishReason = typeof finish === "string" && finish.trim() !== "";
		if (hasFinishReason) {
			this.finishReason = finish as string;
			this.sawFinishReason = true;
			this.flushPendingToolInput(results);
		}

		const usageResult = g(root, "usageMetadata");
		if (usageResult !== undefined && usageResult !== null) {
			this.lastUsage = usageResult;
			const cached = typeof g(usageResult, "cachedContentTokenCount") === "number" ? (g(usageResult, "cachedContentTokenCount") as number) : 0;
			let prompt = (typeof g(usageResult, "promptTokenCount") === "number" ? (g(usageResult, "promptTokenCount") as number) : 0) - cached;
			if (prompt < 0) prompt = 0;
			let output =
				(typeof g(usageResult, "candidatesTokenCount") === "number" ? (g(usageResult, "candidatesTokenCount") as number) : 0) +
				(typeof g(usageResult, "thoughtsTokenCount") === "number" ? (g(usageResult, "thoughtsTokenCount") as number) : 0);
			const total = typeof g(usageResult, "totalTokenCount") === "number" ? (g(usageResult, "totalTokenCount") as number) : 0;
			const promptRaw = typeof g(usageResult, "promptTokenCount") === "number" ? (g(usageResult, "promptTokenCount") as number) : 0;
			if (output === 0 && total > 0) {
				output = Math.max(0, total - promptRaw);
			}
			this.inputTokens = prompt;
			this.outputTokens = output;
			this.cachedTokens = cached;
		}

		if (isGeminiMalformedFunctionCall(this.finishReason, this.hasVisibleOutput) && !this.hasFinalEvents) {
			this.closeCurrentBlock(results);
			results.push({ event: "error", data: geminiMalformedFunctionCallErrorPayload });
			this.hasFinalEvents = true;
			this.hasMalformedError = true;
			return results;
		}

		if (usageResult !== undefined && usageResult !== null && hasFinishReason && !this.hasFinalEvents && this.activeToolCall === null && !this.hasIncompleteToolCall) {
			if (!this.hasContent && this.hasFirstResponse) {
				results.push({
					event: "content_block_start",
					data: stringifyGo({
						type: "content_block_start",
						index: this.responseIndex,
						content_block: { type: "text", text: "" },
					}),
				});
				this.responseType = RESPONSE_TYPE_TEXT;
				this.hasContent = true;
			}
			if (this.hasContent) {
				this.closeCurrentBlock(results);
				this.emitMessageDelta(results);
			}
		}

		return results;
	}

	finish(): StreamEnd {
		const results: SseEvent[] = [];
		// Gemini streams terminate on finishReason; [DONE] may never arrive.
		if (this.sawFinishReason || this.hasFinalEvents) {
			this.emitFinalEvents(results);
		}
		const terminated = this.hasFinalEvents || this.sawFinishReason;
		return {
			events: results,
			terminated,
			usage: this.lastUsage === null ? null : { protocol: "gemini", usage: this.lastUsage },
		};
	}
}
