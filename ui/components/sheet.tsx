import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { animateSpring, project, rubberband, SPRINGS } from "../motion/spring.ts";
import type { SpringHandle } from "../motion/spring.ts";
import { NARROW_QUERY, prefersReducedMotion, useFocusTrap, useMediaQuery } from "./hooks.ts";

// Modal sheet. A right-hand inspector on wide windows, a bottom sheet under
// 900px. It enters from its edge and leaves the same way.
//
//   <Sheet open={id !== null} onClose={() => setId(null)} label="Call detail">
//     <header data-sheet-drag>…</header>
//     …body…
//   </Sheet>
//
// Drag any [data-sheet-drag] element (and the bottom sheet's grabber)
// toward the edge to dismiss. Release follows the finger's velocity: the
// projected resting point decides close or stay, and a flick lands on the
// bouncier spring. Esc and the scrim close it; focus is trapped inside and
// returned on close. Children stay rendered through the exit.

const FLICK = 300; // px/s; slower releases settle without bounce
const VELOCITY_WINDOW = 80; // ms of pointer history used for release velocity

export function Sheet(props: {
	open: boolean;
	onClose: () => void;
	label: string;
	children?: ComponentChildren;
}): JSX.Element | null {
	const narrow = useMediaQuery(NARROW_QUERY);
	const [mounted, setMounted] = useState(props.open);
	const panel = useRef<HTMLDivElement>(null);
	const scrim = useRef<HTMLDivElement>(null);
	const spring = useRef<SpringHandle | null>(null);
	const lastChildren = useRef<ComponentChildren>(props.children);
	if (props.open) lastChildren.current = props.children;
	const openRef = useRef(props.open);
	openRef.current = props.open;

	const unmount = () => {
		spring.current?.stop();
		spring.current = null;
		setMounted(false);
	};

	const size = () => {
		const el = panel.current;
		if (el === null) return 0;
		return (narrow ? el.offsetHeight : el.offsetWidth) + 24;
	};

	const paint = (offset: number) => {
		const el = panel.current;
		if (el === null) return;
		el.style.transform = narrow ? `translateY(${offset}px)` : `translateX(${offset}px)`;
		const s = size();
		if (scrim.current !== null) scrim.current.style.opacity = String(s > 0 ? Math.max(0, 1 - offset / s) : 1);
	};

	useEffect(() => {
		if (props.open) setMounted(true);
	}, [props.open]);

	// Enter and exit. The spring starts from wherever the sheet is, so
	// reopening mid-exit reverses smoothly.
	useLayoutEffect(() => {
		if (!mounted || panel.current === null) return;
		if (spring.current === null) {
			spring.current = animateSpring({
				value: size(),
				params: SPRINGS.sheet,
				onUpdate: paint,
				// Unmount once the exit settles; a reopen mid-exit retargets instead.
				onRest: () => {
					if (!openRef.current) unmount();
				},
			});
			paint(size());
		}
		const s = spring.current;
		if (prefersReducedMotion()) {
			s.set(props.open ? 0 : size());
			if (!props.open) unmount();
			return;
		}
		s.to(props.open ? 0 : size(), { params: SPRINGS.sheet });
	}, [props.open, mounted]);

	useEffect(() => {
		if (!props.open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				props.onClose();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [props.open, props.onClose]);

	useFocusTrap(panel, props.open && mounted);

	const onPointerDown = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
		const target = e.target as HTMLElement;
		if (target.closest("[data-sheet-drag], .sheet-grabber") === null) return;
		if (target.closest("button, a, input, select, textarea") !== null) return;
		const s = spring.current;
		const el = panel.current;
		if (s === null || el === null) return;
		el.setPointerCapture(e.pointerId);
		s.stop();
		const start = narrow ? e.clientY : e.clientX;
		const origin = s.state.value; // grab from where it is, mid-flight too
		const history: { t: number; p: number }[] = [{ t: e.timeStamp, p: origin }];
		const dim = size();

		const move = (ev: PointerEvent) => {
			const raw = origin + ((narrow ? ev.clientY : ev.clientX) - start);
			const offset = raw < 0 ? rubberband(raw, dim) : raw;
			history.push({ t: ev.timeStamp, p: offset });
			while (history.length > 2 && ev.timeStamp - (history[0]?.t ?? 0) > VELOCITY_WINDOW) history.shift();
			s.set(offset);
		};
		const up = (ev: PointerEvent) => {
			el.removeEventListener("pointermove", move);
			el.removeEventListener("pointerup", up);
			el.removeEventListener("pointercancel", up);
			const first = history[0];
			const last = history.at(-1);
			const dt = first !== undefined && last !== undefined ? (last.t - first.t) / 1000 : 0;
			const velocity = dt > 0 && first !== undefined && last !== undefined ? (last.p - first.p) / dt : 0;
			const params = Math.abs(velocity) > FLICK ? SPRINGS.flick : SPRINGS.sheet;
			const resting = s.state.value + project(velocity);
			if (ev.type !== "pointercancel" && resting > dim / 2) {
				s.to(dim, { velocity, params: SPRINGS.sheet });
				props.onClose();
			} else {
				s.to(0, { velocity, params });
			}
		};
		el.addEventListener("pointermove", move);
		el.addEventListener("pointerup", up);
		el.addEventListener("pointercancel", up);
	};

	if (!mounted) return null;
	return (
		<div class={narrow ? "sheet-layer bottom" : "sheet-layer side"}>
			<div class="sheet-scrim" ref={scrim} onClick={props.onClose} />
			<div
				class="sheet"
				ref={panel}
				role="dialog"
				aria-modal="true"
				aria-label={props.label}
				tabindex={-1}
				onPointerDown={onPointerDown}
			>
				{narrow && <div class="sheet-grabber" aria-hidden="true" />}
				{props.open ? props.children : lastChildren.current}
			</div>
		</div>
	);
}
