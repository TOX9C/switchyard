// Runs one request on a second key when the first has not answered in time.
// Whichever answers first is kept and the other is aborted. Only the wait for
// response headers is raced, so nothing has reached the client yet.
export type LaneResult<R> = { ok: true; value: R } | { ok: false; error: unknown };
export type Settled<L, R> = { lane: L; result: LaneResult<R> };

export async function raceLanes<L, R>(options: {
	first: L;
	// Picks the second lane when the delay runs out; null keeps waiting on the first.
	second: () => L | null;
	afterMs: number;
	signal: AbortSignal;
	run: (lane: L, signal: AbortSignal) => Promise<R>;
	// An answer that ends the race. Anything else waits for the other lane.
	decisive: (value: R) => boolean;
	// Called for the lane that is not returned; result is null when it was aborted.
	onLoser: (lane: L, result: LaneResult<R> | null) => void;
	// Releases an answer that arrived after its lane was aborted.
	discard: (value: R) => void;
}): Promise<Settled<L, R>> {
	const { signal, run, decisive, onLoser, discard } = options;
	const launch = (lane: L) => {
		const abort = new AbortController();
		const done = run(lane, AbortSignal.any([signal, abort.signal])).then(
			(value): Settled<L, R> => ({ lane, result: { ok: true, value } }),
			(error: unknown): Settled<L, R> => ({ lane, result: { ok: false, error } }),
		);
		return { lane, abort, done };
	};

	const first = launch(options.first);
	const delay = Promise.withResolvers<null>();
	const timer = setTimeout(delay.resolve, options.afterMs, null);
	const early = await Promise.race([first.done, delay.promise]);
	clearTimeout(timer);
	if (early !== null) return early;

	const lane = signal.aborted ? null : options.second();
	if (lane === null) return first.done;
	const second = launch(lane);
	const settled = await Promise.race([first.done, second.done]);
	const other = settled.lane === first.lane ? second : first;
	if (signal.aborted || (settled.result.ok && decisive(settled.result.value))) {
		other.abort.abort();
		void other.done.then(({ result }) => { if (result.ok) discard(result.value); });
		onLoser(other.lane, null);
		return settled;
	}
	onLoser(settled.lane, settled.result);
	return other.done;
}
