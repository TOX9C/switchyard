// Registry of subscription sign-in flows. The generic /api/oauth routes and
// the credential refresher dispatch through this list; one SignInFlow per
// provider. Keep additions to single lines so parallel provider ports merge
// cleanly.
import type { SignInFlow } from "./flow.ts";
import { createDevinFlow } from "./devin.ts";
import { createXaiFlow } from "./xai.ts";

export const SIGN_IN_FLOWS: readonly SignInFlow[] = [createXaiFlow(), createDevinFlow()];

export function signInFlowFor(provider: string): SignInFlow | null {
	return SIGN_IN_FLOWS.find((flow) => flow.provider === provider) ?? null;
}
