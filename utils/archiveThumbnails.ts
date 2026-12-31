import { App, TFile } from 'obsidian';
import { ARCHIVE_EXTENSIONS } from './fileKinds';
import {
	MAX_ARCHIVE_IMAGE_BYTES,
	MAX_RAR_ARCHIVE_BYTES,
	detectArchiveFormat,
	toOwnedArrayBuffer,
	type ByteSource,
} from './archiveFormat';
import { openZipArchive } from './zipArchive';
import { createByteSource } from './fileByteSource';
import {
	disposeRarExtractor,
	extractFirstRarImageAsync,
} from './rarWorkerClient';
import { CachedThumbnailService } from './thumbnailService';

const MAX_CONCURRENT_JOBS = 2;
const MAX_MEMORY_CACHE_ENTRIES = 320;
const MAX_PERSISTED_CACHE_ENTRIES = 2000;
const MAX_CANDIDATE_ATTEMPTS = 4;
const MAX_THUMBNAIL_DIMENSION = 512;
const THUMBNAIL_QUALITY = 0.82;

/**
 * Extracts the first decodable image from a CBZ/ZIP or CBR/RAR archive and
 * keeps a small, downscaled WebP thumbnail. Shared by all browser tabs: jobs
 * are deduplicated, queued with a concurrency limit, cancelable while queued
 * or active, cached in memory by path+mtime+size and persisted in IndexedDB.
 */
export class ArchiveThumbnailService extends CachedThumbnailService {
	constructor(private readonly app: App) {
		super({
			diskName: 'vvb-archive-thumbnails',
			maxMemoryEntries: MAX_MEMORY_CACHE_ENTRIES,
			maxConcurrentJobs: MAX_CONCURRENT_JOBS,
			maxPersistedEntries: MAX_PERSISTED_CACHE_ENTRIES,
		});
	}

	protected isSupported(file: TFile): boolean {
		return ARCHIVE_EXTENSIONS.has(file.extension.toLowerCase());
	}

	protected onDispose(): void {
		disposeRarExtractor();
	}

	protected async loadThumbnail(file: TFile, signal: AbortSignal): Promise<Blob | null> {
		const source = await createByteSource(this.app, file, signal);
		try {
			if (signal.aborted) return null;
			// Trust the container signature over the extension, so a RAR file
			// mislabeled as .cbz (or vice versa) still gets its thumbnail.
			const format = detectArchiveFormat(await source.read(0, 8));
			if (signal.aborted) return null;
			if (format === 'zip') return await this.loadZipThumbnail(source, signal);
			if (format === 'rar') return await this.loadRarThumbnail(source, signal);
			return null;
		} finally {
			await source.close().catch(() => undefined);
		}
	}

	protected async loadZipThumbnail(
		source: ByteSource,
		signal: AbortSignal,
	): Promise<Blob | null> {
		const archive = await openZipArchive(source, signal);
		if (!archive || signal.aborted) return null;

		const attempts = archive.candidates.slice(0, MAX_CANDIDATE_ATTEMPTS);
		for (const candidate of attempts) {
			if (signal.aborted) return null;
			try {
				const bytes = await archive.readEntry(candidate, signal);
				if (signal.aborted) return null;
				const thumbnail = await createThumbnailBlob(bytes, candidate.mime, signal);
				if (thumbnail) return thumbnail;
			} catch (error) {
				if (signal.aborted) return null;
				// Corrupt/unsupported entry: try the next image candidate.
				console.debug(
					`Visual Vault Browser: skipped archive entry ${candidate.name}`,
					error,
				);
			}
		}
		return null;
	}

	protected async loadRarThumbnail(
		source: ByteSource,
		signal: AbortSignal,
	): Promise<Blob | null> {
		if (source.size <= 0 || source.size > MAX_RAR_ARCHIVE_BYTES) return null;

		const data = await source.readAll();
		if (signal.aborted) return null;
		// The buffer is handed over to the worker (detached in this realm).
		const image = await extractFirstRarImageAsync(toOwnedArrayBuffer(data), signal);
		if (!image || signal.aborted) return null;
		return createThumbnailBlob(image.bytes, image.mime, signal);
	}
}

async function createThumbnailBlob(
	bytes: Uint8Array,
	mime: string,
	signal: AbortSignal,
): Promise<Blob | null> {
	if (signal.aborted || bytes.byteLength > MAX_ARCHIVE_IMAGE_BYTES) return null;

	let bitmap: ImageBitmap | null = null;
	try {
		const blob = new Blob([toOwnedArrayBuffer(bytes)], { type: mime });
		bitmap = await createImageBitmap(blob);
		if (signal.aborted || bitmap.width <= 0 || bitmap.height <= 0) return null;

		const scale = Math.min(
			1,
			MAX_THUMBNAIL_DIMENSION / Math.max(bitmap.width, bitmap.height),
		);
		const width = Math.max(1, Math.round(bitmap.width * scale));
		const height = Math.max(1, Math.round(bitmap.height * scale));
		const thumbnail = await encodeThumbnail(bitmap, width, height, signal);
		return thumbnail;
	} catch (error) {
		if (!signal.aborted) {
			console.debug('Visual Vault Browser: could not decode archive image', error);
		}
		return null;
	} finally {
		bitmap?.close();
	}
}

async function encodeThumbnail(
	bitmap: ImageBitmap,
	width: number,
	height: number,
	signal: AbortSignal,
): Promise<Blob | null> {
	if (signal.aborted) return null;
	if (typeof OffscreenCanvas !== 'undefined') {
		const canvas = new OffscreenCanvas(width, height);
		const context = canvas.getContext('2d');
		if (context) {
			context.imageSmoothingEnabled = true;
			context.imageSmoothingQuality = 'high';
			context.drawImage(bitmap, 0, 0, width, height);
			try {
				const blob = await canvas.convertToBlob({
					type: 'image/webp',
					quality: THUMBNAIL_QUALITY,
				});
				return signal.aborted ? null : blob;
			} catch {
				return null;
			}
		}
	}

	const canvas = createEl('canvas');
	canvas.width = width;
	canvas.height = height;
	const context = canvas.getContext('2d');
	if (!context) return null;
	context.imageSmoothingEnabled = true;
	context.imageSmoothingQuality = 'high';
	context.drawImage(bitmap, 0, 0, width, height);

	return new Promise<Blob | null>((resolve) => {
		canvas.toBlob(
			(blob) => resolve(signal.aborted ? null : blob),
			'image/webp',
			THUMBNAIL_QUALITY,
		);
	});
}
