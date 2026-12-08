import { useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { ChipButton } from "./display.tsx";
import type { StatusTone } from "./display.tsx";
import { Popover } from "./popover.tsx";

// A title-row chip that explains itself in a popover on click or Enter.
//
//   <PopoverChip chip={<>3 not sampled</>} label="Accounts not sampled">…</PopoverChip>
export function PopoverChip(props: {
	chip: ComponentChildren;
	label: string;
	tone?: StatusTone;
	children?: ComponentChildren;
}): JSX.Element {
	const [open, setOpen] = useState(false);
	const btn = useRef<HTMLButtonElement>(null);
	return (
		<>
			<ChipButton tone={props.tone} btnRef={btn} expanded={open} onClick={() => setOpen((o) => !o)}>
				{props.chip}
			</ChipButton>
			<Popover anchor={btn} open={open} onClose={() => setOpen(false)} label={props.label}>
				<div class="chip-pop">{props.children}</div>
			</Popover>
		</>
	);
}
