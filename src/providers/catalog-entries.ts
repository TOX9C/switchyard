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
];
