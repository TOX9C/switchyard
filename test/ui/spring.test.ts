import assert from "node:assert/strict";
import { test } from "node:test";
import { animateSpring, project, rubberband, SPRINGS, step } from "../../ui/motion/spring.ts";
import type { SpringParams, SpringState } from "../../ui/motion/spring.ts";

// A clock the test advances by hand: each frame() call queues one callback.
function manualClock() {
	let t = 0;
	let queue: (() => void)[] = [];
	return {
		now: () => t,
		frame: (cb: () => void) => {
			queue.push(cb);
			return queue.length;
		},
		cancel: () => {
			queue = [];
		},
		advance(ms: number) {
			t += ms;
			const run = queue;
			queue = [];
			for (const cb of run) cb();
		},
		get pending() {
			return queue.length;
		},
	};
}

function run(params: SpringParams, seconds: number, dt = 1 / 120): number[] {
	let s: SpringState = { value: 0, velocity: 0, target: 100, params };
	const out: number[] = [];
	for (let t = 0; t < seconds; t += dt) {
		s = step(s, dt);
		out.push(s.value);
	}
	return out;
}

test("each spring settles at its target", () => {
	for (const params of Object.values(SPRINGS)) {
		const values = run(params, 2);
		assert.ok(Math.abs((values.at(-1) ?? 0) - 100) < 0.01, JSON.stringify(params));
	}
});

test("a critically damped spring never overshoots, even launched toward the target", () => {
	let s: SpringState = { value: 0, velocity: 400, target: 100, params: SPRINGS.default };
	let max = 0;
	for (let i = 0; i < 400; i++) {
		s = step(s, 1 / 120);
		max = Math.max(max, s.value);
	}
	assert.ok(max <= 100 + 1e-9, `peaked at ${max}`);
});

test("an under-damped spring overshoots", () => {
	assert.ok(Math.max(...run(SPRINGS.flick, 1)) > 100);
});

test("step is exact regardless of frame size", () => {
	const fine = run(SPRINGS.flick, 0.5, 1 / 240).at(-1) ?? 0;
	const coarse = run(SPRINGS.flick, 0.5, 1 / 30).at(-1) ?? 0;
	assert.ok(Math.abs(fine - coarse) < 1, `${fine} vs ${coarse}`);
});

test("retargeting mid-flight keeps position and velocity continuous", () => {
	const clock = manualClock();
	const seen: number[] = [];
	const spring = animateSpring({ value: 0, onUpdate: (v) => seen.push(v), clock });
	spring.to(100);
	for (let i = 0; i < 3; i++) clock.advance(1000 / 60);
	const before = spring.state;
	assert.ok(before.velocity > 0 && before.value > 0 && before.value < 100);

	spring.to(-100);
	assert.equal(spring.state.value, before.value);
	assert.equal(spring.state.velocity, before.velocity);

	// The next frame still moves forward: momentum carries before it turns.
	clock.advance(1000 / 60);
	assert.ok((seen.at(-1) ?? 0) > before.value);
	for (let i = 0; i < 200; i++) clock.advance(1000 / 60);
	assert.ok(Math.abs(spring.state.value + 100) < 0.01);
	assert.equal(clock.pending, 0);
});

test("a handed-off velocity starts the spring moving at that speed", () => {
	const clock = manualClock();
	const spring = animateSpring({ value: 0, onUpdate: () => {}, clock });
	spring.to(0, { velocity: 1000 });
	clock.advance(1);
	assert.ok(spring.state.value > 0.9 && spring.state.value < 1.1, String(spring.state.value));
});

test("onRest fires once at the exact target", () => {
	const clock = manualClock();
	const rests: number[] = [];
	const spring = animateSpring({ value: 0, onUpdate: () => {}, onRest: (v) => rests.push(v), clock });
	spring.to(50);
	for (let i = 0; i < 200; i++) clock.advance(1000 / 60);
	assert.deepEqual(rests, [50]);
});

test("set jumps without animating", () => {
	const clock = manualClock();
	const seen: number[] = [];
	const spring = animateSpring({ value: 0, onUpdate: (v) => seen.push(v), clock });
	spring.to(100);
	spring.set(42);
	assert.equal(clock.pending, 0);
	assert.deepEqual(seen, [42]);
	assert.equal(spring.state.velocity, 0);
});

test("project throws further with more velocity and a gentler rate", () => {
	assert.equal(project(0), 0);
	assert.ok(project(1000) > project(500));
	assert.ok(project(1000, 0.998) > project(1000, 0.99));
	assert.ok(Math.abs(project(1000) - 499) < 1);
	assert.ok(project(-1000) < 0);
});

test("rubberband resists more the further it is pulled", () => {
	const near = rubberband(10, 400);
	const far = rubberband(400, 400);
	assert.ok(near < 10 && near > 5);
	assert.ok(far < 400 * 0.55);
	assert.ok(rubberband(800, 400) - rubberband(400, 400) < far);
	assert.equal(rubberband(-10, 400), -near);
});
