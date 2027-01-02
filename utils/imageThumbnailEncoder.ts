import { toOwnedArrayBuffer } from './archiveFormat';

export interface ThumbnailEncodeOptions {
	/** Maximum width/height of the produced thumbnail. */
	maxDimension: number;
	/** WebP/JPEG quality for newly encoded thumbnails. */
	quality?: number;
	/**
	 * Return the original bytes when the image already fits within
	 * maxDimension, avoiding a pointless re-encode of small images.
	 */
	keepSmallOriginal?: boolean;
}

interface ImageDimensions {
	width: number;
	height: number;
}

/**
 * Decodes an image off the main thread where possible, resizes it with
 * createImageBitmap's native resize path and encodes a small thumbnail blob.
 * Falls back to original bytes for images that are already thumbnail-sized.
 */
export async function createScaledThumbnailBlob(
	bytes: Uint8Array,
	mime: string,
	signal: AbortSignal,
	options: ThumbnailEncodeOptions,
): Promise<Blob | null> {
	if (signal.aborted || bytes.byteLength === 0) return null;
	const maxDimension = options.maxDimension;
	const known = readImageDimensions(bytes);
	const originalFits =
		known !== null && Math.max(known.width, known.height) <= maxDimension;
	let sourceBlob: Blob | null = null;
	const getSourceBlob = (): Blob => {
		if (!sourceBlob) {
			sourceBlob = new Blob([toOwnedArrayBuffer(bytes)], { type: mime });
		}
		return sourceBlob;
	};

	if (known && originalFits && options.keepSmallOriginal !== false) {
		return signal.aborted ? null : getSourceBlob();
	}

	// Chromium's createImageBitmap decodes a JPEG at full resolution before
	// resizing it. WebCodecs ImageDecoder can use JPEG DCT scaling instead, so
	// large photos are decoded at a fraction of their pixel count. Fall through
	// to createImageBitmap when WebCodecs is unavailable or rejects the image.
	if (mime === 'image/jpeg' && known && !originalFits) {
		const frame = await decodeScaledJpegFrame(
			bytes,
			known,
			maxDimension,
			signal,
		);
		if (frame) {
			try {
				if (signal.aborted) return null;
				const scale = Math.min(
					1,
					maxDimension / Math.max(frame.displayWidth, frame.displayHeight),
				);
				const width = Math.max(1, Math.round(frame.displayWidth * scale));
				const height = Math.max(1, Math.round(frame.displayHeight * scale));
				return await encodeBitmap(
					frame,
					width,
					height,
					mime,
					signal,
					options.quality,
				);
			} finally {
				frame.close();
			}
		}
		if (signal.aborted) return null;
	}

	const originalBlob = getSourceBlob();
	let bitmap: ImageBitmap | null = null;
	let decodedAtOriginalSize = false;
	try {
		if (
			known &&
			!originalFits &&
			typeof createImageBitmap === 'function'
		) {
			const scale = Math.min(
				1,
				maxDimension / Math.max(known.width, known.height),
			);
			const targetWidth = Math.max(1, Math.round(known.width * scale));
			const targetHeight = Math.max(1, Math.round(known.height * scale));
			bitmap = await createImageBitmap(originalBlob, {
				resizeWidth: targetWidth,
				resizeHeight: targetHeight,
				resizeQuality: 'high',
			});
		} else {
			// Unknown format or no header dimensions available: decode fully to
			// learn the size and fall back to the original only if it already fits.
			decodedAtOriginalSize = true;
			bitmap = await createImageBitmap(originalBlob);
		}

		if (signal.aborted || bitmap.width <= 0 || bitmap.height <= 0) return null;
		if (
			decodedAtOriginalSize &&
			Math.max(bitmap.width, bitmap.height) <= maxDimension &&
			options.keepSmallOriginal !== false
		) {
			return originalBlob;
		}

		const scale = Math.min(
			1,
			maxDimension / Math.max(bitmap.width, bitmap.height),
		);
		const width = Math.max(1, Math.round(bitmap.width * scale));
		const height = Math.max(1, Math.round(bitmap.height * scale));
		return await encodeBitmap(bitmap, width, height, mime, signal, options.quality);
	} catch (error) {
		if (!signal.aborted) {
			console.debug('Visual Vault Browser: could not decode image thumbnail', error);
		}
		return null;
	} finally {
		bitmap?.close();
	}
}

/**
 * Decodes a JPEG at a reduced DCT scale via WebCodecs ImageDecoder when
 * available. The decoder may pick a scale below the requested dimensions and
 * Chromium rejects requests below the 1/8 scale, so ask for up to 2x the target
 * size (clamped to the source size and at least 1/8) to stay at or above it.
 */
async function decodeScaledJpegFrame(
	bytes: Uint8Array,
	known: ImageDimensions,
	maxDimension: number,
	signal: AbortSignal,
): Promise<VideoFrame | null> {
	if (typeof ImageDecoder !== 'function') return null;
	const scale = Math.min(
		1,
		maxDimension / Math.max(known.width, known.height),
	);
	const targetWidth = Math.max(1, Math.round(known.width * scale));
	const targetHeight = Math.max(1, Math.round(known.height * scale));
	const desiredWidth = Math.min(
		known.width,
		Math.max(targetWidth * 2, Math.ceil(known.width / 8)),
	);
	const desiredHeight = Math.min(
		known.height,
		Math.max(targetHeight * 2, Math.ceil(known.height / 8)),
	);

	let decoder: ImageDecoder | null = null;
	let frame: VideoFrame | null = null;
	const onAbort = (): void => {
		decoder?.reset();
	};
	try {
		decoder = new ImageDecoder({
			data: bytes,
			type: 'image/jpeg',
			desiredWidth,
			desiredHeight,
		});
		signal.addEventListener('abort', onAbort, { once: true });
		if (signal.aborted) {
			decoder.reset();
			return null;
		}
		const result = await decoder.decode();
		frame = result.image;
		if (
			signal.aborted ||
			frame.displayWidth <= 0 ||
			frame.displayHeight <= 0
		) {
			frame.close();
			frame = null;
			return null;
		}
		const decoded = frame;
		frame = null;
		return decoded;
	} catch {
		frame?.close();
		frame = null;
		return null;
	} finally {
		signal.removeEventListener('abort', onAbort);
		decoder?.close();
	}
}

async function encodeBitmap(
	bitmap: CanvasImageSource,
	width: number,
	height: number,
	sourceMime: string,
	signal: AbortSignal,
	quality = 0.82,
): Promise<Blob | null> {
	if (signal.aborted) return null;
	// JPEG sources have no alpha channel: JPEG encoding is much cheaper and
	// usually smaller. Everything else keeps transparency via WebP.
	const outputMime = sourceMime === 'image/jpeg' ? 'image/jpeg' : 'image/webp';

	if (typeof OffscreenCanvas !== 'undefined') {
		const canvas = new OffscreenCanvas(width, height);
		const context = canvas.getContext('2d');
		if (context) {
			context.imageSmoothingEnabled = true;
			context.imageSmoothingQuality = 'high';
			context.drawImage(bitmap, 0, 0, width, height);
			try {
				const blob = await canvas.convertToBlob({
					type: outputMime,
					quality,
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
			outputMime,
			quality,
		);
	});
}

/** Reads image dimensions from common raster headers without decoding pixels. */
export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
	if (bytes.byteLength < 10) return null;

	// PNG: 8-byte signature + IHDR chunk (width/height at offsets 16 and 20).
	if (
		bytes.byteLength >= 24 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47
	) {
		const width = readU32BE(bytes, 16);
		const height = readU32BE(bytes, 20);
		return width > 0 && height > 0 ? { width, height } : null;
	}

	// GIF: logical screen width/height little-endian at offsets 6/8.
	if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
		const width = readU16LE(bytes, 6);
		const height = readU16LE(bytes, 8);
		return width > 0 && height > 0 ? { width, height } : null;
	}

	// JPEG: walk markers until a Start Of Frame segment.
	if (bytes[0] === 0xff && bytes[1] === 0xd8) {
		return readJpegDimensions(bytes);
	}

	// BMP: DIB header dimensions at offsets 18/22.
	if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.byteLength >= 26) {
		const width = readI32LE(bytes, 18);
		const height = Math.abs(readI32LE(bytes, 22));
		return width > 0 && height > 0 ? { width, height } : null;
	}

	// WebP: RIFF container with VP8 / VP8L / VP8X chunk.
	if (
		bytes.byteLength >= 30 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return readWebpDimensions(bytes);
	}

	return null;
}

function readJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
	let offset = 2;
	const length = bytes.byteLength;
	while (offset + 4 <= length) {
		if (bytes[offset] !== 0xff) {
			offset++;
			continue;
		}
		let marker = bytes[offset + 1] ?? 0;
		while (marker === 0xff && offset + 2 < length) {
			offset++;
			marker = bytes[offset + 1] ?? 0;
		}
		offset += 2;
		if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			continue;
		}
		if (marker === 0xd9 || marker === 0xda) break;
		if (offset + 2 > length) break;
		const segmentLength = (bytes[offset]! << 8) | bytes[offset + 1]!;
		if (segmentLength < 2) break;
		const isSof =
			(marker >= 0xc0 && marker <= 0xc3) ||
			(marker >= 0xc5 && marker <= 0xc7) ||
			(marker >= 0xc9 && marker <= 0xcb) ||
			(marker >= 0xcd && marker <= 0xcf);
		if (isSof) {
			if (offset + 7 > length) break;
			const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
			const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
			return width > 0 && height > 0 ? { width, height } : null;
		}
		offset += segmentLength;
	}
	return null;
}

function readWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
	const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
	if (chunk === 'VP8X') {
		const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
		const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
		return width > 0 && height > 0 ? { width, height } : null;
	}
	if (chunk === 'VP8 ') {
		if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
		const width = readU16LE(bytes, 26) & 0x3fff;
		const height = readU16LE(bytes, 28) & 0x3fff;
		return width > 0 && height > 0 ? { width, height } : null;
	}
	if (chunk === 'VP8L') {
		if (bytes[20] !== 0x2f) return null;
		const bits =
			(bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
		const width = (bits & 0x3fff) + 1;
		const height = ((bits >>> 14) & 0x3fff) + 1;
		return { width, height };
	}
	return null;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
	return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readU32BE(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset]! << 24) |
			(bytes[offset + 1]! << 16) |
			(bytes[offset + 2]! << 8) |
			bytes[offset + 3]!) >>>
		0
	);
}

function readI32LE(bytes: Uint8Array, offset: number): number {
	return (
		bytes[offset]! |
		(bytes[offset + 1]! << 8) |
		(bytes[offset + 2]! << 16) |
		(bytes[offset + 3]! << 24)
	);
}
