// Subscription catalog entries: providers connected through a SignInFlow in
// src/oauth/flows.ts rather than pasted API keys.
import type { CatalogEntry } from "./catalog.ts";

export const SUBSCRIPTION_ENTRIES: readonly CatalogEntry[] = [
	{
		id: "copilot",
		name: "GitHub Copilot",
		logo: "githubcopilot",
		group: "subscription",
		methods: ["device-code", "token-import"],
		description: "GitHub Copilot subscription: device-code sign-in with your GitHub account.",
	},
	{
		id: "kimi",
		name: "Kimi",
		logo: "kimi",
		group: "subscription",
		methods: ["device-code", "token-import"],
		description: "Kimi Code subscription: device-code sign-in, or paste the Kimi CLI auth file.",
	},
];
