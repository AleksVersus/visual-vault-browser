import { App, TFile } from 'obsidian';
import { createByteSource } from './fileByteSource';
import { createScaledThumbnailBlob } from './imageThumbnailEncoder';
import { CachedThumbnailService } from './thumbnailService';

const RASTER_IMAGE_EXTENSIONS = new Set([
	'png',
	'jpg',
	'jpeg',
	'gif',
	'webp',
	'bmp',
	'avif',
]);

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	bmp: 'image/bmp',
	avif: 'image/avif',
};

const MAX_CONCURRENT_JOBS = 2;
const MAX_MEMORY_CACHE_ENTRIES = 400;
const MAX_PERSISTED_CACHE_ENTRIES = 1500;
const MAX_SOURCE_BYTES = 256 * 1024 * 1024;
const MAX_THUMBNAIL_DIMENSION = 384;
const THUMBNAIL_QUALITY = 0.82;

/**
 * Generates small cached previews for raster images so tiles never keep
 * full-resolution bitmaps in the DOM. SVG is intentionally excluded: it is
 * already vector data and renders cheaply from its original resource.
 */
export class ImageThumbnailService extends CachedThumbnailService {
	constructor(private readonly app: App) {
		super({
			diskName: 'vvb-image-thumbnails',
			maxMemoryEntries: MAX_MEMORY_CACHE_ENTRIES,
			maxConcurrentJobs: MAX_CONCURRENT_JOBS,
			maxPersistedEntries: MAX_PERSISTED_CACHE_ENTRIES,
			// Decoding/resizing an image cannot be interrupted once Chromium has
			// started it; letting that bounded active job finish and storing the
			// result prevents repeating the same expensive decode on scroll.
			keepActiveOnCancel: true,
		});
	}

	/** Whether this file should go through the raster-thumbnail pipeline. */
	isRasterImage(file: TFile): boolean {
		return RASTER_IMAGE_EXTENSIONS.has(file.extension.toLowerCase());
	}

	protected isSupported(file: TFile): boolean {
		return this.isRasterImage(file);
	}

	protected async loadThumbnail(file: TFile, signal: AbortSignal): Promise<Blob | null> {
		if (file.stat.size <= 0 || file.stat.size > MAX_SOURCE_BYTES) return null;
		const mime = MIME_BY_EXTENSION[file.extension.toLowerCase()];
		if (!mime) return null;

		const source = await createByteSource(this.app, file, signal);
		try {
			const data = await source.readAll();
			if (signal.aborted) return null;
			return await createScaledThumbnailBlob(data, mime, signal, {
				maxDimension: MAX_THUMBNAIL_DIMENSION,
				quality: THUMBNAIL_QUALITY,
				keepSmallOriginal: true,
			});
		} finally {
			await source.close().catch(() => undefined);
		}
	}
}
