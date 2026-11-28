import { useCallback, useEffect, useState } from "preact/hooks";
import { callFromHash, logsHash } from "./logs-model.ts";

// The selected call lives in the URL as #/logs?call=<id>, so a link opens
// it and Back closes it. Opening from the list pushes one history entry;
// moving the selection replaces it, so Back always lands on the plain list.
// Closing pops our own entry, or rewrites a deep link that arrived from
// outside.

const MARK = "switchyard.logs.call";

function ownsEntry(): boolean {
	return (history.state as Record<string, unknown> | null)?.[MARK] === true;
}

export type CallSelection = {
	selected: string | null;
	open: (id: string) => void;
	move: (id: string) => void;
	close: () => void;
};

export function useCallSelection(): CallSelection {
	const [selected, setSelected] = useState<string | null>(() => callFromHash(window.location.hash));

	useEffect(() => {
		const sync = () => setSelected(callFromHash(window.location.hash));
		window.addEventListener("hashchange", sync);
		window.addEventListener("popstate", sync);
		return () => {
			window.removeEventListener("hashchange", sync);
			window.removeEventListener("popstate", sync);
		};
	}, []);

	const open = useCallback((id: string) => {
		if (callFromHash(window.location.hash) !== null) history.replaceState(history.state, "", logsHash(id));
		else history.pushState({ [MARK]: true }, "", logsHash(id));
		setSelected(id);
	}, []);

	const move = useCallback((id: string) => {
		history.replaceState(history.state, "", logsHash(id));
		setSelected(id);
	}, []);

	const close = useCallback(() => {
		if (callFromHash(window.location.hash) === null) return setSelected(null);
		if (ownsEntry()) {
			history.back();
			return;
		}
		history.replaceState(history.state, "", logsHash(null));
		setSelected(null);
	}, []);

	return { selected, open, move, close };
}
