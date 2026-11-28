import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { Icon } from "../icons.tsx";

// Completion and failure feedback: a glass capsule at the bottom centre.
//   toast("Copied")              confirmation
//   toast("Save failed", "bad")  a failed action
// <ToastHost /> is mounted once by the shell.

export type ToastTone = "ok" | "bad";

type ToastItem = { readonly id: number; readonly message: string; readonly tone: ToastTone; readonly leaving: boolean };

const SHOW_MS = 2400;
const listeners = new Set<(items: readonly ToastItem[]) => void>();
let items: readonly ToastItem[] = [];
let nextId = 1;

function publish(next: readonly ToastItem[]): void {
	items = next;
	for (const l of listeners) l(items);
}

function dismiss(id: number): void {
	publish(items.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
}

function remove(id: number): void {
	publish(items.filter((t) => t.id !== id));
}

export function toast(message: string, tone: ToastTone = "ok"): void {
	const id = nextId++;
	// One capsule at a time: a new message replaces the current one.
	publish([...items.map((t) => ({ ...t, leaving: true })), { id, message, tone, leaving: false }]);
	setTimeout(() => dismiss(id), SHOW_MS);
}

export function ToastHost(): JSX.Element {
	const [list, setList] = useState(items);
	useEffect(() => {
		listeners.add(setList);
		return () => {
			listeners.delete(setList);
		};
	}, []);
	return (
		<div class="toast-host" role="status" aria-live="polite">
			{list.map((t) => (
				<div
					key={t.id}
					class={`toast toast-${t.tone}${t.leaving ? " leaving" : ""}`}
					onAnimationEnd={() => {
						if (t.leaving) remove(t.id);
					}}
				>
					<Icon name={t.tone === "ok" ? "check" : "alert"} size={14} weight={2} />
					{t.message}
				</div>
			))}
		</div>
	);
}
