// Ported from CLIProxyAPI internal/util/responses_tools.go @ 47f18e4
import { arr, qualifyToolName, rec, sanitizeToolName, str, toolDescription, toolName, toolParameters, type Rec } from "./util.ts";

export type GeminiToolMaps = {
	forward: Map<string, string>;
	reverse: Map<string, { name: string; namespace: string; custom: boolean }>;
};

export function geminiFunctionName(name: string): string {
	const cleaned = name.replace(/[^a-zA-Z0-9_.-]/g, "_");
	const trimmed = cleaned.slice(0, 64);
	return trimmed === "" ? "tool" : trimmed;
}

export function buildGeminiFunctionDeclarations(body: Rec): { declarations: Rec[]; maps: GeminiToolMaps } {
	const declarations: Rec[] = [];
	const forward = new Map<string, string>();
	const reverse = new Map<string, { name: string; namespace: string; custom: boolean }>();
	const add = (tool: unknown, namespace = "") => {
		const t = rec(tool);
		const type = str(t.type);
		if (type === "namespace") {
			const ns = str(t.name);
			for (const child of arr(t.tools ?? t.children)) add(child, ns);
			return;
		}
		if (type !== "" && type !== "function" && type !== "custom") return;
		const name = toolName(t);
		if (name === "") return;
		const qualified = namespace === "" ? name : qualifyToolName(namespace, name);
		const geminiName = geminiFunctionName(qualified);
		const custom = type === "custom";
		const declaration: Rec = {
			name: geminiName,
			description: toolDescription(t),
			parametersJsonSchema: custom
				? { type: "object", properties: { input: { type: "string" } }, required: ["input"] }
				: (toolParameters(t) ?? { type: "object", properties: {} }),
		};
		if (t.strict !== undefined) declaration.strict = t.strict;
		declarations.push(declaration);
		forward.set(qualified, geminiName);
		reverse.set(geminiName, { name, namespace, custom });
	};
	for (const tool of arr(body.tools)) add(tool);
	for (const item of arr(body.input)) {
		const entry = rec(item);
		if (str(entry.type) === "additional_tools") for (const tool of arr(entry.tools)) add(tool);
	}
	return { declarations, maps: { forward, reverse } };
}

export function mapGeminiToolName(maps: GeminiToolMaps, name: string, namespace = ""): string {
	const qualified = namespace === "" ? name : qualifyToolName(namespace, name);
	return maps.forward.get(qualified) ?? maps.forward.get(name) ?? geminiFunctionName(qualified);
}

export function unmapGeminiToolName(maps: GeminiToolMaps, name: string): { name: string; namespace: string; custom: boolean } {
	return maps.reverse.get(name) ?? { name, namespace: "", custom: false };
}

export { sanitizeToolName };
