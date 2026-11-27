// Ported from cliproxy/sdk/cliproxy/auth/selector.go @ 47f18e4
// (isAuthBlockedForModel / availabilityBlock, reduced to the Switchyard
// AccountState shape: account-level bench plus per-model benches).
import type { Account } from "../domain/account.ts";
import type { ModelId } from "../domain/ids.ts";
import type { AccountReason, AccountState, ModelReason } from "../domain/state.ts";

export type BlockReason =
	| "disabled"
	| "account"
	| AccountReason
	| ModelReason;

export type Block = {
	reason: BlockReason;
	// Absolute epoch-ms timestamp when the block lifts; null means it has no
	// known end (disabled accounts).
	until: number | null;
};

export function blockReason(
	account: Account,
	state: AccountState,
	model: ModelId,
	now: number,
): Block | null {
	if (!account.enabled) {
		return { reason: "disabled", until: null };
	}
	if (state.accountRetryAfter !== null && state.accountRetryAfter > now) {
		return {
			reason: state.accountReason ?? "account",
			until: state.accountRetryAfter,
		};
	}
	const modelState = state.models.get(model);
	if (modelState !== undefined && modelState.retryAfter !== null && modelState.retryAfter > now) {
		return { reason: modelState.reason ?? "transient", until: modelState.retryAfter };
	}
	return null;
}
