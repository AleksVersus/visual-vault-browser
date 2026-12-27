/**
 * Shared helpers for comic archives (CBZ/CBR): byte access, format sniffing
 * and image-entry filtering used by both the ZIP and RAR readers.
 */

export interface ByteSource {
	readonly size: number;
	read(offset: number, length: number): Promise<Uint8Array>;
	/** Reads the whole archive into one owned buffer (needed for RAR). */
	readAll(): Promise<Uint8Array>;
	close(): Promise<void>;
}

export type ArchiveFormat = 'zip' | 'rar';

/** Raster formats that Chromium can decode into an ImageBitmap. */
const ARCHIVE_IMAGE_MIME: Readonly<Record<string, string>> = {
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	jfif: 'image/jpeg',
	png: 'image/png',
	gif: 'image/gif',
	webp: 'image/webp',
	bmp: 'image/bmp',
	avif: 'image/avif',
};

/** Upper bound for a single decompressed page image. */
export const MAX_ARCHIVE_IMAGE_BYTES = 64 * 1024 * 1024;

/**
 * RAR has to be loaded into memory as a whole (and node-unrar-js makes an
 * internal copy), so unusually large archives are rejected instead of risking
 * a renderer OOM.
 */
export const MAX_RAR_ARCHIVE_BYTES = 512 * 1024 * 1024;

/**
 * Returns an ArrayBuffer that owns exactly these bytes, so it can be detached
 * (transferred to a worker) or passed to a Blob without touching other views.
 */
export function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const buffer = bytes.buffer;
	if (
		buffer instanceof ArrayBuffer &&
		bytes.byteOffset === 0 &&
		bytes.byteLength === buffer.byteLength
	) {
		return buffer;
	}
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

/** Detects the real container format by signature, ignoring the file extension. */
export function detectArchiveFormat(header: Uint8Array): ArchiveFormat | null {
	// ZIP: local file header, end of central directory (empty archive) or
	// spanned-archive marker (PK\x03\x04 / PK\x05\x06 / PK\x07\x08).
	if (
		header.byteLength >= 4 &&
		header[0] === 0x50 &&
		header[1] === 0x4b &&
		((header[2] === 0x03 && header[3] === 0x04) ||
			(header[2] === 0x05 && header[3] === 0x06) ||
			(header[2] === 0x07 && header[3] === 0x08))
	) {
		return 'zip';
	}

	// RAR 1.5-4.x: "Rar!\x1A\x07\x00", RAR5: "Rar!\x1A\x07\x01\x00".
	if (
		header.byteLength >= 7 &&
		header[0] === 0x52 &&
		header[1] === 0x61 &&
		header[2] === 0x72 &&
		header[3] === 0x21 &&
		header[4] === 0x1a &&
		header[5] === 0x07
	) {
		if (header[6] === 0x00) return 'rar';
		if (header[6] === 0x01 && header.byteLength >= 8 && header[7] === 0x00) {
			return 'rar';
		}
	}

	return null;
}

/** Maps an archive entry path to an image MIME type, skipping service files. */
export function archiveImageMimeForEntry(name: string): string | null {
	const normalized = name.replace(/\\/g, '/');
	const lower = normalized.toLowerCase();
	if (!normalized || lower.endsWith('/')) return null;

	const segments = lower.split('/');
	if (segments.includes('__macosx')) return null;

	const base = segments[segments.length - 1] ?? '';
	if (!base || base.startsWith('._') || base === 'thumbs.db' || base === '.ds_store') {
		return null;
	}

	const dot = base.lastIndexOf('.');
	if (dot <= 0) return null;
	return ARCHIVE_IMAGE_MIME[base.slice(dot + 1)] ?? null;
}
