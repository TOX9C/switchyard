import { parentPort } from "node:worker_threads";
import type { ArtifactJob } from "./capture.ts";
import { compressArtifact, prepareArtifactForStorage } from "./artifact.ts";

const port = parentPort;
if (port === null) throw new Error("artifact worker requires a parent port");

port.on("message", ({ call, artifact }: ArtifactJob) => {
	try {
		const result = compressArtifact(prepareArtifactForStorage(call, artifact));
		port.postMessage(result, [result.compressed.buffer as ArrayBuffer]);
	} catch {
		// Do not send payload-derived error text to the process log.
		port.postMessage(null);
	}
});
