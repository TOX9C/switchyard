// Subscription catalog entries for the "Add provider" picker. Each entry
// pairs with a SignInFlow in src/oauth/flows.ts; workers append a single
// element so parallel merges stay trivial.
import type { CatalogEntry } from "./catalog.ts";

export const SUBSCRIPTION_ENTRIES: readonly CatalogEntry[] = [
	{
		id: "codex",
		name: "Codex (ChatGPT)",
		logo: "codex",
		group: "subscription",
		methods: ["oauth", "token-import"],
		description: "ChatGPT Plus/Pro Codex subscription: browser sign-in or import ~/.codex/auth.json.",
	},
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
