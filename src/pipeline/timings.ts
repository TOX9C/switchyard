// Process-local counters. Keep labels fixed and never include request data.
function timing() {
	return { count: 0, totalMs: 0, maxMs: 0 };
}

export class PipelineTimings {
	readonly stages = {
		slotWait: timing(),
		backoff: timing(),
		upstreamHeaders: timing(),
		firstClientEvent: timing(),
	};
	queueRejections = 0;
	sharedWaits = 0;
	races = 0;

	observe(stage: keyof PipelineTimings["stages"], elapsed: number): void {
		const sample = this.stages[stage];
		const ms = Math.max(0, Math.round(elapsed));
		sample.count++;
		sample.totalMs += ms;
		sample.maxMs = Math.max(sample.maxMs, ms);
	}
}
