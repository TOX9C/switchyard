import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { RefObject } from "preact";
import { animateSpring, SPRINGS } from "../motion/spring.ts";
import type { SpringHandle } from "../motion/spring.ts";

export const NARROW_QUERY = "(max-width: 899px)";
const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";

export function useMediaQuery(query: string): boolean {
	const [match, setMatch] = useState(() => window.matchMedia(query).matches);
	useEffect(() => {
		const mq = window.matchMedia(query);
		const on = () => setMatch(mq.matches);
		on();
		mq.addEventListener("change", on);
		return () => mq.removeEventListener("change", on);
	}, [query]);
	return match;
}

export function prefersReducedMotion(): boolean {
	return window.matchMedia(REDUCED_QUERY).matches;
}

// A selection indicator (nav pill, segmented thumb) that springs between
// items. `activeKey` names the item; the item is the child of `container`
// carrying data-key={activeKey}. The indicator element gets its box as
// inline transform/width/height, so one element morphs rather than each
// item swapping a background.
export function useSlidingIndicator(
	container: RefObject<HTMLElement>,
	indicator: RefObject<HTMLElement>,
	activeKey: string | null,
): void {
	const springs = useRef<{ x: SpringHandle; y: SpringHandle; w: SpringHandle; h: SpringHandle } | null>(null);
	const box = useRef({ x: 0, y: 0, w: 0, h: 0 });

	useLayoutEffect(() => {
		const el = indicator.current;
		if (el === null) return;
		const paint = () => {
			const b = box.current;
			el.style.transform = `translate(${b.x}px, ${b.y}px)`;
			el.style.width = `${b.w}px`;
			el.style.height = `${b.h}px`;
		};
		const make = (k: keyof typeof box.current) =>
			animateSpring({
				value: 0,
				params: SPRINGS.default,
				onUpdate: (v) => {
					box.current = { ...box.current, [k]: v };
					paint();
				},
			});
		springs.current = { x: make("x"), y: make("y"), w: make("w"), h: make("h") };
		return () => {
			for (const s of Object.values(springs.current ?? {})) s.stop();
		};
	}, []);

	const first = useRef(true);
	useLayoutEffect(() => {
		const root = container.current;
		const el = indicator.current;
		const s = springs.current;
		if (root === null || el === null || s === null) return;

		const place = (animate: boolean) => {
			const item = activeKey === null ? null : root.querySelector<HTMLElement>(`[data-key="${CSS.escape(activeKey)}"]`);
			el.style.opacity = item === null ? "0" : "1";
			if (item === null) return;
			const target = { x: item.offsetLeft, y: item.offsetTop, w: item.offsetWidth, h: item.offsetHeight };
			for (const k of ["x", "y", "w", "h"] as const) {
				if (animate) s[k].to(target[k]);
				else s[k].set(target[k]);
			}
		};
		place(!first.current && !prefersReducedMotion());
		first.current = false;

		// Layout changes (collapse, resize, fonts) move the item: follow without
		// animating so the pill never lags a reflow.
		// The observer reports once on observe; skip it or it cancels the slide.
		let initial = true;
		const ro = new ResizeObserver(() => {
			if (initial) initial = false;
			else place(false);
		});
		ro.observe(root);
		return () => ro.disconnect();
	}, [activeKey]);
}

// Keeps an element mounted through its exit animation. `state` is "in"
// while open and "out" while leaving; call `done` from onAnimationEnd.
export function usePresence(open: boolean): { mounted: boolean; state: "in" | "out"; done: () => void } {
	const [mounted, setMounted] = useState(open);
	useEffect(() => {
		if (open) setMounted(true);
		else if (prefersReducedMotion()) setMounted(false);
	}, [open]);
	return {
		mounted: mounted || open,
		state: open ? "in" : "out",
		done: () => {
			if (!open) setMounted(false);
		},
	};
}

const FOCUSABLE =
	'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Moves focus into `root` while active, keeps Tab inside it, and gives focus
// back to whatever had it before.
export function useFocusTrap(root: RefObject<HTMLElement>, active: boolean): void {
	useEffect(() => {
		const el = root.current;
		if (!active || el === null) return;
		const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const first = el.querySelector<HTMLElement>("[autofocus]") ?? el;
		first.focus({ preventScroll: true });
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Tab") return;
			const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => n.offsetParent !== null);
			const head = items[0];
			const tail = items.at(-1);
			if (head === undefined || tail === undefined) {
				e.preventDefault();
				return;
			}
			if (e.shiftKey && (document.activeElement === head || document.activeElement === el)) {
				e.preventDefault();
				tail.focus();
			} else if (!e.shiftKey && document.activeElement === tail) {
				e.preventDefault();
				head.focus();
			}
		};
		el.addEventListener("keydown", onKey);
		return () => {
			el.removeEventListener("keydown", onKey);
			if (previous !== null && previous.isConnected) previous.focus({ preventScroll: true });
		};
	}, [active]);
}
