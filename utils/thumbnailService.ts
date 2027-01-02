import type { TFile } from 'obsidian';

/** Browser-storage backed LRU for small WebP thumbnails. */
interface DiskEntry {
	blob?: Blob;
	failed?: boolean;
	savedAt: number;
}

type DiskHit = { kind: 'blob'; blob: Blob } | { kind: 'failed' };

const STORE_NAME = 'entries';
const SAVED_AT_INDEX = 'savedAt';
const PRUNE_EVERY_WRITES = 25;

class ThumbnailDiskCache {
	private dbPromise: Promise<IDBDatabase | null> | null = null;
	private closed = false;
	private unavailable = false;
	private writes = 0;
	private pruning = false;

	constructor(
		private readonly dbName: string,
		private readonly maxEntries: number,
		private readonly failureTtlMs: number,
	) {}

	async get(key: string): Promise<DiskHit | null> {
		const db = await this.open();
		if (!db) return null;

		return new Promise<DiskHit | null>((resolve) => {
			let settled = false;
			const finish = (value: DiskHit | null): void => {
				if (settled) return;
				settled = true;
				resolve(value);
			};
			try {
				const transaction = db.transaction(STORE_NAME, 'readonly');
				const request = transaction.objectStore(STORE_NAME).get(key);
				request.onsuccess = () => {
					const entry = request.result as DiskEntry | undefined;
					if (!entry || typeof entry !== 'object') {
						finish(null);
						return;
					}
					if (entry.failed) {
						if (Date.now() - entry.savedAt > this.failureTtlMs) {
							void this.deleteKey(key);
							finish(null);
						} else {
							finish({ kind: 'failed' });
						}
						return;
					}
					if (isBlob(entry.blob)) {
						finish({ kind: 'blob', blob: entry.blob });
						return;
					}
					finish(null);
				};
				request.onerror = () => finish(null);
				transaction.onabort = () => finish(null);
			} catch {
				finish(null);
			}
		});
	}

	async putBlob(key: string, blob: Blob): Promise<void> {
		await this.put(key, { blob, savedAt: Date.now() });
	}

	async putFailure(key: string): Promise<void> {
		await this.put(key, { failed: true, savedAt: Date.now() });
	}

	private async put(key: string, entry: DiskEntry): Promise<void> {
		if (this.closed || this.unavailable) return;
		const db = await this.open();
		if (!db || this.closed) return;

		await new Promise<void>((resolve) => {
			try {
				const transaction = db.transaction(STORE_NAME, 'readwrite');
				transaction.objectStore(STORE_NAME).put(entry, key);
				transaction.oncomplete = () => resolve();
				transaction.onerror = () => resolve();
				transaction.onabort = () => resolve();
			} catch {
				resolve();
			}
		});

		this.writes++;
		if (this.writes % PRUNE_EVERY_WRITES === 0) void this.prune();
	}

	private async deleteKey(key: string): Promise<void> {
		if (this.closed) return;
		const db = await this.open();
		if (!db) return;
		try {
			const transaction = db.transaction(STORE_NAME, 'readwrite');
			transaction.objectStore(STORE_NAME).delete(key);
		} catch {
			// Best-effort cleanup of stale entries.
		}
	}

	private async prune(): Promise<void> {
		if (this.pruning || this.closed || this.unavailable) return;
		this.pruning = true;
		try {
			const db = await this.open();
			if (!db) return;
			await new Promise<void>((resolve) => {
				let settled = false;
				const finish = (): void => {
					if (settled) return;
					settled = true;
					resolve();
				};
				try {
					const transaction = db.transaction(STORE_NAME, 'readwrite');
					const store = transaction.objectStore(STORE_NAME);
					const countRequest = store.count();
					countRequest.onerror = () => finish();
					countRequest.onsuccess = () => {
						let excess = countRequest.result - this.maxEntries;
						if (excess <= 0) {
							finish();
							return;
						}
						let cursorRequest: IDBRequest<IDBCursorWithValue | null>;
						try {
							cursorRequest = store.index(SAVED_AT_INDEX).openCursor();
						} catch {
							cursorRequest = store.openCursor();
						}
						cursorRequest.onerror = () => finish();
						cursorRequest.onsuccess = () => {
							const cursor = cursorRequest.result;
							if (!cursor || excess <= 0) {
								finish();
								return;
							}
							cursor.delete();
							excess--;
							cursor.continue();
						};
					};
					transaction.oncomplete = () => finish();
					transaction.onerror = () => finish();
					transaction.onabort = () => finish();
				} catch {
					finish();
				}
			});
		} finally {
			this.pruning = false;
		}
	}

	private open(): Promise<IDBDatabase | null> {
		if (this.closed || this.unavailable) return Promise.resolve(null);
		if (this.dbPromise) return this.dbPromise;
		const factory = typeof indexedDB !== 'undefined' ? indexedDB : null;
		if (!factory) {
			this.unavailable = true;
			return Promise.resolve(null);
		}

		this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
			let settled = false;
			const finish = (value: IDBDatabase | null): void => {
				if (settled) return;
				settled = true;
				resolve(value);
			};
			try {
				const request = factory.open(this.dbName, 1);
				request.onupgradeneeded = () => {
					const db = request.result;
					if (db.objectStoreNames.contains(STORE_NAME)) return;
					const store = db.createObjectStore(STORE_NAME);
					store.createIndex(SAVED_AT_INDEX, 'savedAt');
				};
				request.onsuccess = () => finish(request.result);
				request.onerror = () => {
					this.unavailable = true;
					finish(null);
				};
				request.onblocked = () => finish(null);
			} catch {
				this.unavailable = true;
				finish(null);
			}
		});
		return this.dbPromise;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		const promise = this.dbPromise;
		this.dbPromise = null;
		if (promise) {
			void promise.then((db) => db?.close()).catch(() => undefined);
		}
	}
}

function isBlob(value: unknown): value is Blob {
	if (value instanceof Blob) return true;
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as Blob).size === 'number' &&
		typeof (value as Blob).arrayBuffer === 'function'
	);
}

interface ThumbnailSubscriber {
	resolve: (value: string | null) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
}

interface QueuedJob {
	job: ThumbnailJob;
	run: () => Promise<void>;
}

interface ThumbnailJob {
	key: string;
	file: TFile;
	controller: AbortController;
	subscribers: Set<ThumbnailSubscriber>;
	settled: boolean;
}

export interface ThumbnailServiceOptions {
	/** IndexedDB database name for the persistent LRU. */
	diskName: string;
	maxMemoryEntries: number;
	maxConcurrentJobs: number;
	maxPersistedEntries: number;
	failureTtlMs?: number;
	/**
	 * When true, an already running job is allowed to finish (and cache its
	 * result) after its last subscriber cancels, instead of being aborted.
	 */
	keepActiveOnCancel?: boolean;
}

/**
 * Shared pipeline for lazily generated, cancelable file thumbnails:
 * memory LRU of object URLs, persistent IndexedDB LRU of WebP blobs, job
 * deduplication, concurrency limiting and subscriber reference counting.
 */
export abstract class CachedThumbnailService {
	protected readonly cache = new Map<string, string>();
	protected readonly pending = new Map<string, ThumbnailJob>();
	protected readonly queue: QueuedJob[] = [];
	protected activeJobs = 0;
	protected disposed = false;

	private readonly failures = new Map<string, number>();
	private readonly disk: ThumbnailDiskCache;
	private readonly maxMemoryEntries: number;
	private readonly maxConcurrentJobs: number;
	private readonly failureTtlMs: number;
	private readonly keepActiveOnCancel: boolean;
	private readonly maxFailures = 1024;

	constructor(options: ThumbnailServiceOptions) {
		this.maxMemoryEntries = options.maxMemoryEntries;
		this.maxConcurrentJobs = options.maxConcurrentJobs;
		this.failureTtlMs = options.failureTtlMs ?? 24 * 60 * 60 * 1000;
		this.keepActiveOnCancel = options.keepActiveOnCancel ?? false;
		this.disk = new ThumbnailDiskCache(
			options.diskName,
			options.maxPersistedEntries,
			this.failureTtlMs,
		);
	}

	protected abstract isSupported(file: TFile): boolean;

	/** Produces a downscaled WebP blob, or null when no thumbnail exists. */
	protected abstract loadThumbnail(file: TFile, signal: AbortSignal): Promise<Blob | null>;

	protected onDispose(): void {}

	getThumbnail(file: TFile, signal?: AbortSignal): Promise<string | null> {
		if (this.disposed || signal?.aborted || !this.isSupported(file)) {
			return Promise.resolve(null);
		}

		const key = this.keyFor(file);
		const cached = this.cache.get(key);
		if (cached) {
			// Refresh LRU position and hand out another reference to the URL.
			this.cache.delete(key);
			this.cache.set(key, cached);
			return Promise.resolve(cached);
		}

		if (this.isFailureCached(key)) return Promise.resolve(null);

		let job = this.pending.get(key);
		const created = !job;
		if (!job) {
			job = {
				key,
				file,
				controller: new AbortController(),
				subscribers: new Set(),
				settled: false,
			};
			this.pending.set(key, job);
		}

		const promise = this.subscribe(job, signal);
		if (created && !job.settled) this.enqueue(job);
		return promise;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;

		for (const job of Array.from(this.pending.values())) {
			job.controller.abort();
			this.finishJob(job, null);
		}
		this.queue.length = 0;
		this.pending.clear();

		for (const url of this.cache.values()) URL.revokeObjectURL(url);
		this.cache.clear();
		this.failures.clear();
		this.disk.close();
		this.onDispose();
	}

	protected keyFor(file: TFile): string {
		return `${file.path}|${file.stat.mtime}|${file.stat.size}`;
	}

	private subscribe(job: ThumbnailJob, signal?: AbortSignal): Promise<string | null> {
		if (signal?.aborted) return Promise.resolve(null);
		return new Promise<string | null>((resolve) => {
			const subscriber: ThumbnailSubscriber = { resolve, signal };
			job.subscribers.add(subscriber);
			if (signal) {
				const onAbort = (): void => {
					this.removeSubscriber(job, subscriber);
				};
				subscriber.onAbort = onAbort;
				signal.addEventListener('abort', onAbort, { once: true });
			}
			if (signal?.aborted) this.removeSubscriber(job, subscriber);
		});
	}

	private removeSubscriber(job: ThumbnailJob, subscriber: ThumbnailSubscriber): void {
		if (!job.subscribers.delete(subscriber)) return;
		this.cleanupSubscriber(subscriber);
		// An aborted caller must still observe completion; otherwise its promise
		// (and the tile/media closures in its `.then` handlers) stays pending
		// forever even though the job is cancelled or finishes for other callers.
		subscriber.resolve(null);
		if (job.subscribers.size === 0 && !job.settled) {
			this.cancelJob(job);
		}
	}

	private cleanupSubscriber(subscriber: ThumbnailSubscriber): void {
		if (subscriber.signal && subscriber.onAbort) {
			subscriber.signal.removeEventListener('abort', subscriber.onAbort);
			subscriber.onAbort = undefined;
		}
	}

	private cancelJob(job: ThumbnailJob): void {
		if (job.settled) return;
		const queuedIndex = this.queue.findIndex((item) => item.job === job);
		if (queuedIndex !== -1) {
			this.queue.splice(queuedIndex, 1);
			job.controller.abort();
			this.finishJob(job, null);
			return;
		}
		if (this.keepActiveOnCancel) {
			// The operation is already in flight and cannot be interrupted;
			// keep it in `pending` so its result is cached for the next scroll.
			return;
		}
		job.controller.abort();
		this.finishJob(job, null);
	}

	private finishJob(job: ThumbnailJob, value: string | null): void {
		if (job.settled) return;
		job.settled = true;
		if (this.pending.get(job.key) === job) this.pending.delete(job.key);
		for (const subscriber of job.subscribers) {
			this.cleanupSubscriber(subscriber);
			subscriber.resolve(value);
		}
		job.subscribers.clear();
	}

	private enqueue(job: ThumbnailJob): void {
		if (job.settled || this.disposed) return;
		const queued: QueuedJob = {
			job,
			run: () => this.runJob(job),
		};
		this.queue.push(queued);
		this.drainQueue();
	}

	private drainQueue(): void {
		while (
			!this.disposed &&
			this.activeJobs < this.maxConcurrentJobs &&
			this.queue.length > 0
		) {
			const queued = this.queue.shift();
			if (!queued) return;
			if (queued.job.settled) continue;
			this.activeJobs++;
			void queued
				.run()
				.catch(() => undefined)
				.finally(() => {
					this.activeJobs--;
					this.drainQueue();
				});
		}
	}

	private async runJob(job: ThumbnailJob): Promise<void> {
		if (job.settled || this.disposed) return;
		const signal = job.controller.signal;
		let value: string | null = null;

		try {
			const diskHit = await this.disk.get(job.key);
			if (job.settled || this.disposed) return;

			if (diskHit?.kind === 'blob') {
				const url = URL.createObjectURL(diskHit.blob);
				if (job.settled || this.disposed) {
					URL.revokeObjectURL(url);
					return;
				}
				this.remember(job.key, url);
				value = url;
			} else if (diskHit?.kind === 'failed') {
				this.rememberFailure(job.key);
				value = null;
			} else {
				const blob = await this.loadThumbnail(job.file, signal);
				if (job.settled || this.disposed) return;
				if (blob) {
					const url = URL.createObjectURL(blob);
					this.remember(job.key, url);
					value = url;
					void this.disk.putBlob(job.key, blob).catch(() => undefined);
				} else {
					this.rememberFailure(job.key);
					value = null;
					void this.disk.putFailure(job.key).catch(() => undefined);
				}
			}
		} catch (error) {
			if (!job.settled && !this.disposed && !signal.aborted) {
				console.debug(
					`Visual Vault Browser: no thumbnail for ${job.file.path}`,
					error,
				);
				this.rememberFailure(job.key);
				value = null;
				void this.disk.putFailure(job.key).catch(() => undefined);
			}
		} finally {
			if (!job.settled && !this.disposed) this.finishJob(job, value);
		}
	}

	private remember(key: string, url: string): void {
		const previous = this.cache.get(key);
		if (previous && previous !== url) URL.revokeObjectURL(previous);
		this.cache.delete(key);
		this.cache.set(key, url);
		while (this.cache.size > this.maxMemoryEntries) {
			const oldestKey = this.cache.keys().next().value;
			if (oldestKey === undefined) return;
			const oldestUrl = this.cache.get(oldestKey);
			this.cache.delete(oldestKey);
			if (oldestUrl) URL.revokeObjectURL(oldestUrl);
		}
	}

	private isFailureCached(key: string): boolean {
		const timestamp = this.failures.get(key);
		if (timestamp === undefined) return false;
		if (Date.now() - timestamp > this.failureTtlMs) {
			this.failures.delete(key);
			return false;
		}
		return true;
	}

	private rememberFailure(key: string): void {
		this.failures.delete(key);
		this.failures.set(key, Date.now());
		while (this.failures.size > this.maxFailures) {
			const oldest = this.failures.keys().next().value;
			if (oldest === undefined) return;
			this.failures.delete(oldest);
		}
	}
}
