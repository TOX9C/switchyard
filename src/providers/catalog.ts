// The "Add provider" catalog: every provider Switchyard can connect, and how.
// The Providers page lists only providers with at least one account; this
// catalog is what the Add provider picker shows (minus connected ones).
// Entries are data; subscription entries pair with a SignInFlow in
// src/oauth/flows.ts, API-key entries run on the OpenAI-compatible executor.
import type { Protocol } from "../protocols/types.ts";

export type AuthMethod =
	| "oauth" // browser sign-in (SignInFlow.completeRedirect)
	| "device-code" // RFC 8628 (SignInFlow.pollDevice)
	| "token-import" // paste the vendor CLI's auth file (SignInFlow.importToken)
	| "api-key"; // one or many keys, pasted

export type CatalogGroup = "subscription" | "api-key" | "custom";

export type CatalogEntry = {
	id: string;
	name: string;
	// Icon slug the UI maps to a bundled logo; "" falls back to a monogram.
	logo: string;
	group: CatalogGroup;
	methods: readonly AuthMethod[];
	description: string;
	// API-key providers: where requests go and in which wire format.
	baseUrl?: string;
	protocol?: Protocol;
	// Where the owner creates a key or reads setup steps.
	keyUrl?: string;
};

// The custom entry: the owner supplies id, base URL, protocol and keys.
export const CUSTOM_ENTRY: CatalogEntry = {
	id: "custom",
	name: "Custom (OpenAI-compatible)",
	logo: "",
	group: "custom",
	methods: ["api-key"],
	description: "Any OpenAI- or Anthropic-compatible endpoint: base URL plus API keys.",
};
