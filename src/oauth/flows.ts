// Sign-in flow registry. Each OAuth-capable provider contributes one
// SignInFlow; the generic /api/oauth routes and the credential refresher
// dispatch through this list.
import type { SignInFlow } from "./flow.ts";
import { copilotSignInFlow } from "./copilot.ts";
import { kimiSignInFlow } from "./kimi.ts";

export const SIGN_IN_FLOWS: readonly SignInFlow[] = [copilotSignInFlow, kimiSignInFlow];
