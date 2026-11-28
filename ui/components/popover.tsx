import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import type { ComponentChildren, JSX, RefObject } from "preact";
import { usePresence } from "./hooks.ts";

// Glass popover anchored under its trigger, scaling out from the trigger's
// edge. Outside press and Esc close it; focus returns to the trigger.
//
//   const btn = useRef<HTMLButtonElement>(null);
//   <button ref={btn} onClick={() => setOpen((o) => !o)}>…</button>
//   <Popover anchor={btn} open={open} onClose={() => setOpen(false)} label="Columns">…</Popover>

const GAP = 6;
const MARGIN = 10;

export function Popover(props: {
	anchor: RefObject<HTMLElement>;
	open: boolean;
	onClose: () => void;
	label: string;
	align?: "start" | "end";
	children?: ComponentChildren;
}): JSX.Element | null {
	const presence = usePresence(props.open);
	const box = useRef<HTMLDivElement>(null);

	useLayoutEffect(() => {
		const el = box.current;
		const a = props.anchor.current;
		if (el === null || a === null || !presence.mounted) return;
		const r = a.getBoundingClientRect();
		const w = el.offsetWidth;
		const end = (props.align ?? "end") === "end";
		const left = Math.min(Math.max(MARGIN, end ? r.right - w : r.left), window.innerWidth - w - MARGIN);
		const below = r.bottom + GAP + el.offsetHeight < window.innerHeight - MARGIN;
		const top = below ? r.bottom + GAP : r.top - GAP - el.offsetHeight;
		el.style.left = `${left}px`;
		el.style.top = `${Math.max(MARGIN, top)}px`;
		// Grow from the trigger's centre on the facing edge.
		el.style.transformOrigin = `${r.left + r.width / 2 - left}px ${below ? 0 : el.offsetHeight}px`;
	}, [presence.mounted, props.open]);

	useEffect(() => {
		if (!props.open) return;
		const onDown = (e: PointerEvent) => {
			const t = e.target as Node;
			if (box.current?.contains(t) || props.anchor.current?.contains(t)) return;
			props.onClose();
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			props.onClose();
			props.anchor.current?.focus();
		};
		document.addEventListener("pointerdown", onDown, true);
		window.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown, true);
			window.removeEventListener("keydown", onKey);
		};
	}, [props.open, props.onClose]);

	if (!presence.mounted) return null;
	return (
		<div
			ref={box}
			class={`popover ${presence.state}`}
			role="dialog"
			aria-label={props.label}
			onAnimationEnd={presence.done}
		>
			{props.children}
		</div>
	);
}
