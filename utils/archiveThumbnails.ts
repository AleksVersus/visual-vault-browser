import { App, FileSystemAdapter, Platform, TFile } from 'obsidian';
import { ARCHIVE_EXTENSIONS } from './fileKinds';
import {
	MAX_ARCHIVE_IMAGE_BYTES,
	MAX_RAR_ARCHIVE_BYTES,
	detectArchiveFormat,
	toOwnedArrayBuffer,
	type ByteSource,
} from './archiveFormat';
import { openZipArchive } from './zipArchive';
import {
	disposeRarExtractor,
	extractFirstRarImageAsync,
} from './rarWorkerClient';

const MAX_CONCURRENT_JOBS = 2;
const MAX_CACHE_ENTRIES = 160;
const MAX_CANDIDATE_ATTEMPTS = 4;
const MAX_THUMBNAIL_DIMENSION = 512;
const THUMBNAIL_QUALITY = 0.82;

interface NodeFileHandle {
	read(
		buffer: Uint8Array,
		offset: number,
		length: number,
		position: number,
	): Promise<{ bytesRead: number }>;
	stat(): Promise<{ size: number }>;
	close(): Promise<void>;
}

interface NodeFsPromises {
	open(path: string, flags: string): Promise<NodeFileHandle>;
}

interface QueuedJob {
	run: () => Promise<void>;
	cancel: () => void;
}

interface NodeRequireHost {
	require?: (id: string) => unknown;
}

declare const require: ((id: string) => unknown) | undefined;

/**
 * Extracts the first decodable image from a CBZ/ZIP or CBR/RAR archive and
 * keeps a small, downscaled object URL thumbnail. Shared by all browser tabs;
 * jobs are deduplicated, queued with a concurrency limit and cached by
 * path+mtime+size.
 */
export class ArchiveThumbnailService {
	private readonly cache = new Map<string, string>();
	private readonly pending = new Map<string, Promise<string | null>>();
	private readonly queue: QueuedJob[] = [];
	private activeJobs = 0;
	private disposed = false;

	constructor(private readonly app: App) {}

	getThumbnail(file: TFile): Promise<string | null> {
		if (this.disposed) return Promise.resolve(null);

		const extension = file.extension.toLowerCase();
		if (!ARCHIVE_EXTENSIONS.has(extension)) return Promise.resolve(null);

		const key = `${file.path}|${file.stat.mtime}|${file.stat.size}`;
		const cached = this.cache.get(key);
		if (cached) {
			// Refresh LRU position.
			this.cache.delete(key);
			this.cache.set(key, cached);
			return Promise.resolve(cached);
		}

		const existing = this.pending.get(key);
		if (existing) return existing;

		let resolvePromise!: (value: string | null) => void;
		const promise = new Promise<string | null>((resolve) => {
			resolvePromise = resolve;
		});
		this.pending.set(key, promise);

		let settled = false;
		const finish = (value: string | null): void => {
			if (settled) return;
			settled = true;
			this.pending.delete(key);
			if (this.disposed && value) {
				URL.revokeObjectURL(value);
				value = null;
			}
			resolvePromise(value);
		};

		this.enqueue({
			run: async () => {
				let result: string | null = null;
				try {
					result = await this.loadThumbnail(file);
				} catch (error) {
					console.debug(`Visual Vault Browser: no thumbnail for ${file.path}`, error);
				} finally {
					if (result && !this.disposed) {
						this.cache.set(key, result);
						this.trimCache();
					}
					finish(result);
				}
			},
			cancel: () => finish(null),
		});

		return promise;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;

		for (const job of this.queue.splice(0)) job.cancel();
		for (const url of this.cache.values()) URL.revokeObjectURL(url);
		this.cache.clear();
		this.pending.clear();
		disposeRarExtractor();
	}

	private enqueue(job: QueuedJob): void {
		this.queue.push(job);
		this.drainQueue();
	}

	private drainQueue(): void {
		while (
			!this.disposed &&
			this.activeJobs < MAX_CONCURRENT_JOBS &&
			this.queue.length > 0
		) {
			const job = this.queue.shift();
			if (!job) return;
			this.activeJobs++;
			void job
				.run()
				.catch(() => undefined)
				.finally(() => {
					this.activeJobs--;
					this.drainQueue();
				});
		}
	}

	private trimCache(): void {
		while (this.cache.size > MAX_CACHE_ENTRIES) {
			const oldestKey = this.cache.keys().next().value;
			if (oldestKey === undefined) return;
			const oldestUrl = this.cache.get(oldestKey);
			this.cache.delete(oldestKey);
			if (oldestUrl) URL.revokeObjectURL(oldestUrl);
		}
	}

	private async loadThumbnail(file: TFile): Promise<string | null> {
		const source = await createByteSource(this.app, file);
		try {
			// Trust the container signature over the extension, so a RAR file
			// mislabeled as .cbz (or vice versa) still gets its thumbnail.
			const format = detectArchiveFormat(await source.read(0, 8));
			if (format === 'zip') return await this.loadZipThumbnail(source);
			if (format === 'rar') return await this.loadRarThumbnail(source);
			return null;
		} finally {
			await source.close().catch(() => undefined);
		}
	}

	private async loadZipThumbnail(source: ByteSource): Promise<string | null> {
		const archive = await openZipArchive(source);
		if (!archive) return null;

		const attempts = archive.candidates.slice(0, MAX_CANDIDATE_ATTEMPTS);
		for (const candidate of attempts) {
			if (this.disposed) return null;
			try {
				const bytes = await archive.readEntry(candidate);
				const url = await createThumbnailUrl(bytes, candidate.mime);
				if (url) return url;
			} catch {
				// Corrupt/unsupported entry: try the next image candidate.
			}
		}
		return null;
	}

	private async loadRarThumbnail(source: ByteSource): Promise<string | null> {
		if (source.size <= 0 || source.size > MAX_RAR_ARCHIVE_BYTES) return null;

		const data = await source.readAll();
		if (this.disposed) return null;
		// The buffer is handed over to the worker (detached in this realm).
		const image = await extractFirstRarImageAsync(toOwnedArrayBuffer(data));
		if (!image || this.disposed) return null;
		return createThumbnailUrl(image.bytes, image.mime);
	}
}

async function createByteSource(app: App, file: TFile): Promise<ByteSource> {
	const fs = getNodeFsPromises();
	const adapter = app.vault.adapter;

	if (fs && Platform.isDesktopApp && adapter instanceof FileSystemAdapter) {
		try {
			const basePath = adapter.getBasePath().replace(/[\\/]+$/, '');
			const fullPath = `${basePath}/${file.path}`;
			const handle = await fs.open(fullPath, 'r');
			try {
				const stat = await handle.stat();
				return {
					size: stat.size,
					async read(offset: number, length: number): Promise<Uint8Array> {
						if (length <= 0 || offset >= stat.size) return new Uint8Array(0);
						const requested = Math.min(length, stat.size - offset);
						const buffer = new Uint8Array(requested);
						let total = 0;
						while (total < requested) {
							const { bytesRead } = await handle.read(
								buffer,
								total,
								requested - total,
								offset + total,
							);
							if (bytesRead <= 0) break;
							total += bytesRead;
						}
						return total === requested ? buffer : buffer.slice(0, total);
					},
					async readAll(): Promise<Uint8Array> {
						if (stat.size <= 0) return new Uint8Array(0);
						const buffer = new Uint8Array(stat.size);
						let total = 0;
						while (total < stat.size) {
							const { bytesRead } = await handle.read(
								buffer,
								total,
								stat.size - total,
								total,
							);
							if (bytesRead <= 0) break;
							total += bytesRead;
						}
						return total === stat.size ? buffer : buffer.slice(0, total);
					},
					async close(): Promise<void> {
						await handle.close();
					},
				};
			} catch (error) {
				await handle.close().catch(() => undefined);
				throw error;
			}
		} catch {
			// Fall through to the vault adapter (works on mobile as well).
		}
	}

	const buffer = await app.vault.adapter.readBinary(file.path);
	const data = new Uint8Array(buffer);
	return {
		size: data.byteLength,
		async read(offset: number, length: number): Promise<Uint8Array> {
			if (length <= 0 || offset >= data.byteLength) return new Uint8Array(0);
			return data.slice(offset, Math.min(offset + length, data.byteLength));
		},
		async readAll(): Promise<Uint8Array> {
			return data;
		},
		async close(): Promise<void> {
			// Nothing to release for an in-memory buffer.
		},
	};
}

function getNodeFsPromises(): NodeFsPromises | null {
	if (!Platform.isDesktopApp) return null;

	const globalHost = globalThis as unknown as NodeRequireHost;
	const windowHost = typeof window !== 'undefined' ? (window as unknown as NodeRequireHost) : null;
	const bareRequire = typeof require === 'function' ? require : null;
	const req = windowHost?.require ?? globalHost.require ?? bareRequire;
	if (typeof req !== 'function') return null;

	try {
		const fsModule = req('fs') as { promises?: NodeFsPromises } | undefined;
		return fsModule?.promises ?? null;
	} catch {
		return null;
	}
}

async function createThumbnailUrl(bytes: Uint8Array, mime: string): Promise<string | null> {
	if (bytes.byteLength > MAX_ARCHIVE_IMAGE_BYTES) return null;

	let bitmap: ImageBitmap | null = null;
	try {
		const blob = new Blob([toOwnedArrayBuffer(bytes)], { type: mime });
		bitmap = await createImageBitmap(blob);
		if (bitmap.width <= 0 || bitmap.height <= 0) return null;

		const scale = Math.min(
			1,
			MAX_THUMBNAIL_DIMENSION / Math.max(bitmap.width, bitmap.height),
		);
		const width = Math.max(1, Math.round(bitmap.width * scale));
		const height = Math.max(1, Math.round(bitmap.height * scale));
		const thumbnail = await encodeThumbnail(bitmap, width, height);
		return thumbnail ? URL.createObjectURL(thumbnail) : null;
	} catch {
		return null;
	} finally {
		bitmap?.close();
	}
}

async function encodeThumbnail(
	bitmap: ImageBitmap,
	width: number,
	height: number,
): Promise<Blob | null> {
	if (typeof OffscreenCanvas !== 'undefined') {
		const canvas = new OffscreenCanvas(width, height);
		const context = canvas.getContext('2d');
		if (context) {
			context.imageSmoothingEnabled = true;
			context.imageSmoothingQuality = 'high';
			context.drawImage(bitmap, 0, 0, width, height);
			try {
				return await canvas.convertToBlob({
					type: 'image/webp',
					quality: THUMBNAIL_QUALITY,
				});
			} catch {
				return null;
			}
		}
	}

	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	const context = canvas.getContext('2d');
	if (!context) return null;
	context.imageSmoothingEnabled = true;
	context.imageSmoothingQuality = 'high';
	context.drawImage(bitmap, 0, 0, width, height);

	return new Promise<Blob | null>((resolve) => {
		canvas.toBlob(
			(blob) => resolve(blob),
			'image/webp',
			THUMBNAIL_QUALITY,
		);
	});
}
