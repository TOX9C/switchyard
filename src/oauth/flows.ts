// Registry of subscription sign-in flows. The generic /api/oauth routes and
// the credential refresher dispatch through this list; each worker appends a
// single line so parallel merges stay trivial.
import type { SignInFlow } from "./flow.ts";
import { codexSignInFlow } from "./codex.ts";

export const SIGN_IN_FLOWS: readonly SignInFlow[] = [codexSignInFlow];
