import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { Toggle } from "../components.tsx";
import { KEY_LIMIT_DEFAULT, parseKeyLimit } from "./providers-model.ts";

// The provider-wide cap on open requests per key. Off stores 0 (unlimited);
// on shows a box for the number every key of this provider shares.
export function KeyLimitSetting(props: { limit: number; disabled: boolean; onSave: (limit: number) => void }): JSX.Element {
	const [pending, setPending] = useState<number | null>(null);
	const limit = pending ?? props.limit;
	const on = limit > 0;
	const [text, setText] = useState(String(on ? limit : KEY_LIMIT_DEFAULT));
	useEffect(() => {
		setPending(null);
		if (props.limit > 0) setText(String(props.limit));
	}, [props.limit]);

	const save = (next: number) => {
		if (next === props.limit) return;
		setPending(next);
		props.onSave(next);
	};
	const commit = () => {
		const n = parseKeyLimit(text);
		if (n === null) {
			setText(String(limit));
			return;
		}
		save(n);
	};

	return (
		<div class="pv-setting">
			<span class="pv-setting-text">
				<span class="pv-setting-label">Limit open requests per key</span>
				<span class="pv-setting-sub">
					{on
						? `Each key runs at most ${limit} at once; extra requests wait for a free key.`
						: "Keys take any number of requests at once."}
				</span>
			</span>
			{on && (
				<label class="pv-limit">
					<input
						class="input"
						type="number"
						inputMode="numeric"
						min={1}
						value={text}
						disabled={props.disabled}
						aria-label="Open requests per key"
						onInput={(e) => setText((e.target as HTMLInputElement).value)}
						onBlur={commit}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
						}}
					/>
					<span class="pv-limit-unit">per key</span>
				</label>
			)}
			<Toggle
				on={on}
				label="Limit open requests per key"
				disabled={props.disabled}
				onChange={(next) => save(next ? (parseKeyLimit(text) ?? KEY_LIMIT_DEFAULT) : 0)}
			/>
		</div>
	);
}
