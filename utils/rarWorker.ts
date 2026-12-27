/**
 * Entry point of the RAR worker. The worker is bundled separately with the
 * WASM binary inlined and started from a Blob URL by `rarWorkerClient.ts`, so
 * heavy decompression never blocks the plugin's UI thread.
 */

import { toOwnedArrayBuffer } from './archiveFormat';
import { extractFirstRarImage } from './rarArchive';

interface RarWorkerRequest {
	id: number;
	data: ArrayBuffer;
}

interface RarWorkerImage {
	bytes: ArrayBuffer;
	mime: string;
}

type RarWorkerResponse =
	| { id: number; ok: true; image: RarWorkerImage | null }
	| { id: number; ok: false };

interface WorkerScope {
	onmessage: ((event: MessageEvent<RarWorkerRequest>) => void) | null;
	postMessage(message: RarWorkerResponse, transfer?: Transferable[]): void;
}

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (event) => {
	const request = event.data;
	if (
		!request ||
		typeof request.id !== 'number' ||
		!(request.data instanceof ArrayBuffer)
	) {
		return;
	}
	void handleRequest(request);
};

async function handleRequest(request: RarWorkerRequest): Promise<void> {
	try {
		const image = await extractFirstRarImage(request.data);
		if (!image) {
			scope.postMessage({ id: request.id, ok: true, image: null });
			return;
		}
		const bytes = toOwnedArrayBuffer(image.bytes);
		scope.postMessage(
			{ id: request.id, ok: true, image: { bytes, mime: image.mime } },
			[bytes],
		);
	} catch {
		scope.postMessage({ id: request.id, ok: false });
	}
}
