/**
 * Runs RAR extraction in one lazily created, reusable Web Worker so large
 * solid archives never block Obsidian's UI. Requests are serialized because
 * the underlying unrar WASM module processes one archive at a time anyway.
 */

import { extractFirstRarImage, type RarImage } from './rarArchive';

/** Inlined by esbuild from the separately bundled worker entry. */
declare const __RAR_WORKER_SOURCE__: string;

interface RarWorkerImage {
	bytes: ArrayBuffer;
	mime: string;
}

type RarWorkerResponse =
	| { id: number; ok: true; image: RarWorkerImage | null }
	| { id: number; ok: false };

interface PendingRequest {
	id: number;
	resolve: (image: RarImage | null) => void;
}

let sharedWorker: Worker | null = null;
let sharedWorkerUrl: string | null = null;
let workerUnavailable = false;
let pendingRequest: PendingRequest | null = null;
let requestSequence = 0;
let queue: Promise<void> = Promise.resolve();
/**
 * Incremented on dispose. Requests queued before a dispose belong to an older
 * generation and must not start a fresh worker after the plugin was unloaded.
 */
let generation = 0;

/**
 * Extracts the first usable RAR image, off the main thread when Workers are
 * available. The `data` buffer is transferred to the worker and detached.
 */
export function extractFirstRarImageAsync(data: ArrayBuffer): Promise<RarImage | null> {
	const requestGeneration = generation;
	const run = (): Promise<RarImage | null> => {
		if (requestGeneration !== generation) return Promise.resolve(null);
		return extractSerialized(data);
	};
	const result = queue.then(run, run);
	queue = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}

/** Terminates the worker and releases its WASM memory (plugin unload). */
export function disposeRarExtractor(): void {
	generation++;
	const pending = pendingRequest;
	pendingRequest = null;
	releaseWorker();
	pending?.resolve(null);
}

function extractSerialized(data: ArrayBuffer): Promise<RarImage | null> {
	if (workerUnavailable) return extractFirstRarImage(data);

	const worker = ensureWorker();
	if (!worker) {
		// Workers are blocked in this environment: unpack in-process rather than
		// dropping CBR thumbnails completely.
		return extractFirstRarImage(data);
	}
	return runInWorker(worker, data);
}

function ensureWorker(): Worker | null {
	if (sharedWorker) return sharedWorker;
	if (workerUnavailable) return null;
	if (
		typeof Worker !== 'function' ||
		typeof Blob !== 'function' ||
		typeof URL === 'undefined' ||
		typeof URL.createObjectURL !== 'function'
	) {
		workerUnavailable = true;
		return null;
	}
	if (typeof __RAR_WORKER_SOURCE__ !== 'string' || __RAR_WORKER_SOURCE__.length === 0) {
		workerUnavailable = true;
		return null;
	}

	let objectUrl: string | null = null;
	try {
		objectUrl = URL.createObjectURL(
			new Blob([__RAR_WORKER_SOURCE__], { type: 'text/javascript' }),
		);
		const worker = new Worker(objectUrl);
		worker.onmessage = handleWorkerMessage;
		worker.onerror = (event) => {
			event.preventDefault?.();
			handleWorkerFailure();
		};
		worker.onmessageerror = handleWorkerFailure;
		sharedWorker = worker;
		// Keep the URL alive while the worker exists so a deferred script load
		// can never race an immediate revoke; release it with the worker.
		sharedWorkerUrl = objectUrl;
		objectUrl = null;
		return worker;
	} catch {
		workerUnavailable = true;
		return null;
	} finally {
		if (objectUrl) {
			try {
				URL.revokeObjectURL(objectUrl);
			} catch {
				// Ignore: the URL is already unusable.
			}
		}
	}
}

function runInWorker(worker: Worker, data: ArrayBuffer): Promise<RarImage | null> {
	return new Promise<RarImage | null>((resolve) => {
		const id = ++requestSequence;
		pendingRequest = { id, resolve };
		try {
			worker.postMessage({ id, data }, [data]);
		} catch {
			pendingRequest = null;
			// The payload never reached the worker, so the bytes are still
			// usable in-process.
			resolve(extractFirstRarImage(data));
		}
	});
}

function handleWorkerMessage(event: MessageEvent<RarWorkerResponse>): void {
	const pending = pendingRequest;
	if (!pending) return;
	const response = event.data;
	if (!response || response.id !== pending.id) return;
	pendingRequest = null;
	if (response.ok && response.image) {
		pending.resolve({
			bytes: new Uint8Array(response.image.bytes),
			mime: response.image.mime,
		});
	} else {
		pending.resolve(null);
	}
}

function handleWorkerFailure(): void {
	releaseWorker();
	const pending = pendingRequest;
	pendingRequest = null;
	pending?.resolve(null);
}

function releaseWorker(): void {
	const worker = sharedWorker;
	sharedWorker = null;
	if (worker) {
		try {
			worker.terminate();
		} catch {
			// Already gone.
		}
	}
	const objectUrl = sharedWorkerUrl;
	sharedWorkerUrl = null;
	if (objectUrl) {
		try {
			URL.revokeObjectURL(objectUrl);
		} catch {
			// Already revoked.
		}
	}
}
