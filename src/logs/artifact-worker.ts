import { isMarkedAsUntransferable, parentPort } from "node:worker_threads";
import type { ArtifactJob } from "./capture.ts";
import { compressArtifact, prepareArtifactForStorage } from "./artifact.ts";

const port = parentPort;
if (port === null) throw new Error("artifact worker requires a parent port");

port.on("message", ({ call, artifact }: ArtifactJob) => {
	try {
		const result = compressArtifact(prepareArtifactForStorage(call, artifact));
		// zstd can return a view into Node's non-transferable buffer pool.
		const bytes = result.compressed;
		const compressed = bytes.byteLength === bytes.buffer.byteLength && !isMarkedAsUntransferable(bytes.buffer)
			? bytes : Uint8Array.from(bytes);
		port.postMessage({ ...result, compressed }, [compressed.buffer as ArrayBuffer]);
	} catch {
		// Do not send payload-derived error text to the process log.
		port.postMessage(null);
	}
});
