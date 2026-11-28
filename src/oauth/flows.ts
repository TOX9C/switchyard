// Registry of subscription sign-in flows. The generic /api/oauth routes and
// the credential refresher dispatch through SIGN_IN_FLOWS; workers adding a
// provider append one element here.
import type { SignInFlow } from "./flow.ts";
import { antigravityFlow } from "./antigravity-flow.ts";
import { claudeCodeFlow } from "./claude-flow.ts";
import { codexSignInFlow } from "./codex.ts";
import { copilotSignInFlow } from "./copilot.ts";
import { kimiSignInFlow } from "./kimi.ts";
import { createDevinFlow } from "./devin.ts";
import { createXaiFlow } from "./xai.ts";

export const SIGN_IN_FLOWS: readonly SignInFlow[] = [
	antigravityFlow,
	claudeCodeFlow,
	codexSignInFlow,
	copilotSignInFlow,
	kimiSignInFlow,
	createXaiFlow(),
	createDevinFlow(),
];

// Stored account provider ids that share another provider's flow. "agy" is
// the legacy Antigravity id still present in older databases.
const FLOW_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
	agy: "antigravity",
};

export function signInFlow(
	provider: string,
	flows: readonly SignInFlow[] = SIGN_IN_FLOWS,
): SignInFlow | null {
	const canonical = FLOW_PROVIDER_ALIASES[provider] ?? provider;
	return flows.find((flow) => flow.provider === canonical) ?? null;
}
