// Subscription-provider entries for the "Add provider" catalog. One line per
// provider so parallel ports merge cleanly; API-key and custom entries live
// elsewhere.
import type { CatalogEntry } from "./catalog.ts";

export const SUBSCRIPTION_ENTRIES: readonly CatalogEntry[] = [
	{
		id: "xai",
		name: "xAI (Grok)",
		logo: "xai",
		group: "subscription",
		methods: ["device-code", "token-import"],
		description: "Grok subscription via xAI device-code sign-in or a CLIProxyAPI xAI auth file.",
	},
	{
		id: "devin",
		name: "Devin",
		logo: "devin",
		group: "subscription",
		methods: ["oauth", "token-import"],
		description: "Devin (Cognition) subscription via PKCE sign-in or a pasted session token.",
	},
];
