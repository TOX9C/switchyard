// Call finalization: writes the terminal call row, publishes the artifact
// and rolls the call into the usage tables.
import type { Account } from "../domain/account.ts";
import type { CallArtifact, CallState } from "../domain/call.ts";
import type { RawUsage } from "../protocols/types.ts";
import { breakdownFromRaw } from "../usage/accounting.ts";
import { recordCall } from "../usage/rollup.ts";
import type { CallPatch } from "../logs/rows.ts";
import type { PipelineDeps } from "./deps.ts";
import type { Prepared } from "./prepare.ts";

export function finishCall(
	deps: PipelineDeps,
	prepared: Prepared,
	state: CallState,
	patch: CallPatch,
	artifact: CallArtifact | null,
	usage: { raw: RawUsage | null; account: Account | null; firstByteAt: number | null },
): void {
	const now = deps.now ?? (() => Date.now());
	const endedAt = now();
	const tokens = breakdownFromRaw(usage.raw);
	deps.recorder.finish(prepared.call.id, { ...patch, state, endedAt, tokens }, artifact);
	if (state === "cancelled" || usage.account === null) return;
	const startedAt = prepared.call.startedAt;
	recordCall(deps.db, {
		now: endedAt,
		provider: String(prepared.parsed.provider),
		accountId: String(usage.account.id),
		model: String(prepared.parsed.model),
		clientProtocol: prepared.call.clientProtocol,
		ok: state === "done",
		tokens,
		latencyMs: endedAt - startedAt,
		ttftMs: usage.firstByteAt === null ? null : usage.firstByteAt - startedAt,
		genMs: state === "done" && usage.firstByteAt !== null ? endedAt - usage.firstByteAt : null,
	});
}
