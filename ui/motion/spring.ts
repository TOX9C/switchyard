// Springs in Apple's terms: damping ratio (1 = no overshoot) and response
// (seconds to reach the target, roughly). Mass is 1, so stiffness is
// (2π / response)² and the damping coefficient is 4πζ / response.
//
// `step` is the closed-form solution, so it is exact for any dt and never
// blows up on a long frame. `animateSpring` drives it on rAF, starts from
// the live value and velocity, and keeps the velocity when retargeted.

export type SpringParams = { readonly damping: number; readonly response: number };

export type SpringState = {
	readonly value: number;
	readonly velocity: number;
	readonly target: number;
	readonly params: SpringParams;
};

export const SPRINGS = {
	default: { damping: 1, response: 0.35 },
	snappy: { damping: 1, response: 0.25 },
	sheet: { damping: 1, response: 0.3 },
	flick: { damping: 0.8, response: 0.3 },
	move: { damping: 1, response: 0.4 },
} as const satisfies Record<string, SpringParams>;

export function step(s: SpringState, dt: number): SpringState {
	const w0 = (2 * Math.PI) / s.params.response;
	const z = s.params.damping;
	const x0 = s.value - s.target;
	const v0 = s.velocity;
	let x: number;
	let v: number;
	if (Math.abs(z - 1) < 1e-6) {
		const b = v0 + w0 * x0;
		const e = Math.exp(-w0 * dt);
		x = e * (x0 + b * dt);
		v = e * (v0 - w0 * b * dt);
	} else if (z < 1) {
		const wd = w0 * Math.sqrt(1 - z * z);
		const a = (v0 + z * w0 * x0) / wd;
		const e = Math.exp(-z * w0 * dt);
		const c = Math.cos(wd * dt);
		const sn = Math.sin(wd * dt);
		x = e * (x0 * c + a * sn);
		v = e * ((a * wd - z * w0 * x0) * c - (x0 * wd + z * w0 * a) * sn);
	} else {
		const r = Math.sqrt(z * z - 1);
		const r1 = -w0 * (z - r);
		const r2 = -w0 * (z + r);
		const c2 = (v0 - r1 * x0) / (r2 - r1);
		const c1 = x0 - c2;
		x = c1 * Math.exp(r1 * dt) + c2 * Math.exp(r2 * dt);
		v = c1 * r1 * Math.exp(r1 * dt) + c2 * r2 * Math.exp(r2 * dt);
	}
	return { ...s, value: s.target + x, velocity: v };
}

// At rest once within half a pixel-ish of the target and nearly still.
export function isSettled(s: SpringState, precision = 0.01): boolean {
	return Math.abs(s.value - s.target) < precision && Math.abs(s.velocity) < precision * 10;
}

// Where a flick at `velocity` (units/s) comes to rest, using Apple's
// exponential-decay projection. 0.998 is normal scroll, 0.99 snappier.
export function project(velocity: number, rate = 0.998): number {
	return ((velocity / 1000) * rate) / (1 - rate);
}

// Progressive resistance past a boundary: `overshoot` px past the edge of a
// `dimension`-px surface moves this many px on screen.
export function rubberband(overshoot: number, dimension: number, constant = 0.55): number {
	return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

export type SpringHandle = {
	// Move toward a new target from wherever it is now, keeping velocity.
	// A `velocity` overrides the live one (a gesture handing off).
	to(target: number, opts?: { velocity?: number; params?: SpringParams }): void;
	// Jump with no animation (pointer tracking, reduced motion).
	set(value: number): void;
	stop(): void;
	readonly state: SpringState;
};

type Clock = {
	now(): number;
	frame(cb: () => void): number;
	cancel(id: number): void;
};

// Typed locally so the node scripts and tests that import the math (with no
// DOM lib) still typecheck.
const raf = globalThis as unknown as {
	requestAnimationFrame(cb: () => void): number;
	cancelAnimationFrame(id: number): void;
};

const browserClock: Clock = {
	now: () => performance.now(),
	frame: (cb) => raf.requestAnimationFrame(cb),
	cancel: (id) => raf.cancelAnimationFrame(id),
};

export function animateSpring(opts: {
	value: number;
	params?: SpringParams;
	onUpdate: (value: number) => void;
	onRest?: (value: number) => void;
	clock?: Clock;
}): SpringHandle {
	const clock = opts.clock ?? browserClock;
	let state: SpringState = { value: opts.value, velocity: 0, target: opts.value, params: opts.params ?? SPRINGS.default };
	let frame: number | null = null;
	let last = 0;

	const tick = () => {
		const now = clock.now();
		// Cap dt so a backgrounded tab resumes smoothly instead of teleporting.
		const dt = Math.min(0.064, (now - last) / 1000);
		last = now;
		state = step(state, dt);
		if (isSettled(state)) {
			state = { ...state, value: state.target, velocity: 0 };
			frame = null;
			opts.onUpdate(state.value);
			opts.onRest?.(state.value);
			return;
		}
		opts.onUpdate(state.value);
		frame = clock.frame(tick);
	};

	return {
		to(target, o) {
			state = {
				...state,
				target,
				velocity: o?.velocity ?? state.velocity,
				params: o?.params ?? state.params,
			};
			if (frame === null) {
				last = clock.now();
				frame = clock.frame(tick);
			}
		},
		set(value) {
			if (frame !== null) clock.cancel(frame);
			frame = null;
			state = { ...state, value, target: value, velocity: 0 };
			opts.onUpdate(value);
		},
		stop() {
			if (frame !== null) clock.cancel(frame);
			frame = null;
		},
		get state() {
			return state;
		},
	};
}
