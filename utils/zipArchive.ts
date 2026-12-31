/**
 * Minimal, dependency-free ZIP reader for picking the first image out of a
 * CBZ archive. It reads only the central directory and the selected entry, so
 * large archives are never loaded into memory as a whole on desktop.
 */

import {
	MAX_ARCHIVE_IMAGE_BYTES,
	archiveImageMimeForEntry,
	toOwnedArrayBuffer,
	type ByteSource,
} from './archiveFormat';

export interface ZipImageCandidate {
	name: string;
	mime: string;
	compressionMethod: number;
	crc32: number;
	compressedSize: number;
	uncompressedSize: number;
	localHeaderOffset: number;
}

export interface ZipArchive {
	readonly candidates: readonly ZipImageCandidate[];
	readEntry(candidate: ZipImageCandidate, signal?: AbortSignal): Promise<Uint8Array>;
}

const MAX_CENTRAL_DIRECTORY_BYTES = 32 * 1024 * 1024;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_ENTRY_SIGNATURE = 0x02014b50;
const LOCAL_ENTRY_SIGNATURE = 0x04034b50;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

interface CentralDirectoryInfo {
	entryCount: number;
	size: number;
	offset: number;
}

export async function openZipArchive(
	source: ByteSource,
	signal?: AbortSignal,
): Promise<ZipArchive | null> {
	throwIfAborted(signal);
	const directory = await readCentralDirectoryInfo(source, signal);
	if (!directory) return null;
	if (directory.size > MAX_CENTRAL_DIRECTORY_BYTES) return null;
	if (directory.offset + directory.size > source.size) return null;

	const bytes = await source.read(directory.offset, directory.size);
	throwIfAborted(signal);
	const candidates = parseCentralDirectory(bytes, directory.entryCount);

	return {
		candidates,
		async readEntry(candidate: ZipImageCandidate, entrySignal?: AbortSignal): Promise<Uint8Array> {
			throwIfAborted(entrySignal ?? signal);
			const bytes = await readZipEntry(source, candidate, entrySignal ?? signal);
			throwIfAborted(entrySignal ?? signal);
			return bytes;
		},
	};
}

function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	const error = new Error('The operation was aborted.');
	error.name = 'AbortError';
	throw error;
}

function parseCentralDirectory(
	bytes: Uint8Array,
	entryCount: number,
): ZipImageCandidate[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const candidates: ZipImageCandidate[] = [];
	let position = 0;

	for (let index = 0; index < entryCount; index++) {
		if (position + 46 > bytes.byteLength) break;
		if (view.getUint32(position, true) !== CENTRAL_ENTRY_SIGNATURE) break;

		const flags = view.getUint16(position + 8, true);
		const method = view.getUint16(position + 10, true);
		const crc32 = view.getUint32(position + 16, true);
		const rawCompressedSize = view.getUint32(position + 20, true);
		const rawUncompressedSize = view.getUint32(position + 24, true);
		const nameLength = view.getUint16(position + 28, true);
		const extraLength = view.getUint16(position + 30, true);
		const commentLength = view.getUint16(position + 32, true);
		const rawLocalHeaderOffset = view.getUint32(position + 42, true);

		const nameStart = position + 46;
		const extraStart = nameStart + nameLength;
		const extraEnd = extraStart + extraLength;
		const entryEnd = extraEnd + commentLength;
		if (entryEnd > bytes.byteLength) break;

		const name = decodeName(bytes.subarray(nameStart, extraStart));
		const { compressedSize, uncompressedSize, localHeaderOffset, hasAesExtra } =
			applyZip64Extra(view, extraStart, extraEnd, {
				compressedSize: rawCompressedSize,
				uncompressedSize: rawUncompressedSize,
				localHeaderOffset: rawLocalHeaderOffset,
			});

		position = entryEnd;

		const mime = archiveImageMimeForEntry(name);
		if (!mime) continue;
		if (name.endsWith('/') || name.endsWith('\\')) continue;
		if ((flags & 0x1) !== 0) continue; // ZipCrypto-encrypted entry
		if (method === 99 || hasAesExtra) continue; // WinZip AES-encrypted entry
		if (method !== 0 && method !== 8) continue; // only stored / deflate
		if (
			uncompressedSize <= 0 ||
			uncompressedSize > MAX_ARCHIVE_IMAGE_BYTES ||
			compressedSize > MAX_ARCHIVE_IMAGE_BYTES
		) {
			continue;
		}
		if (localHeaderOffset < 0 || localHeaderOffset >= Number.MAX_SAFE_INTEGER) continue;

		candidates.push({
			name,
			mime,
			compressionMethod: method,
			crc32,
			compressedSize,
			uncompressedSize,
			localHeaderOffset,
		});
	}

	return candidates;
}

function decodeName(bytes: Uint8Array): string {
	try {
		return new TextDecoder('utf-8').decode(bytes);
	} catch {
		return '';
	}
}

function applyZip64Extra(
	view: DataView,
	extraStart: number,
	extraEnd: number,
	base: { compressedSize: number; uncompressedSize: number; localHeaderOffset: number },
): {
	compressedSize: number;
	uncompressedSize: number;
	localHeaderOffset: number;
	hasAesExtra: boolean;
} {
	let { compressedSize, uncompressedSize, localHeaderOffset } = base;
	let hasAesExtra = false;
	let position = extraStart;

	while (position + 4 <= extraEnd) {
		const headerId = view.getUint16(position, true);
		const dataSize = view.getUint16(position + 2, true);
		const dataStart = position + 4;
		const dataEnd = dataStart + dataSize;
		if (dataEnd > extraEnd) break;

		if (headerId === 0x0001) {
			let cursor = dataStart;
			if (uncompressedSize === MAX_UINT32 && cursor + 8 <= dataEnd) {
				uncompressedSize = readUint64(view, cursor);
				cursor += 8;
			}
			if (compressedSize === MAX_UINT32 && cursor + 8 <= dataEnd) {
				compressedSize = readUint64(view, cursor);
				cursor += 8;
			}
			if (localHeaderOffset === MAX_UINT32 && cursor + 8 <= dataEnd) {
				localHeaderOffset = readUint64(view, cursor);
			}
		} else if (headerId === 0x9901) {
			hasAesExtra = true;
		}

		position = dataEnd;
	}

	return { compressedSize, uncompressedSize, localHeaderOffset, hasAesExtra };
}

async function readCentralDirectoryInfo(
	source: ByteSource,
	signal?: AbortSignal,
): Promise<CentralDirectoryInfo | null> {
	throwIfAborted(signal);
	if (source.size < 22) return null;

	const tailLength = Math.min(source.size, 22 + 65535);
	const tail = await source.read(source.size - tailLength, tailLength);
	throwIfAborted(signal);
	if (tail.byteLength < 22) return null;
	const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

	let eocdIndex = -1;
	let fallbackIndex = -1;
	for (let index = tail.byteLength - 22; index >= 0; index--) {
		if (view.getUint32(index, true) !== EOCD_SIGNATURE) continue;
		const commentLength = view.getUint16(index + 20, true);
		if (index + 22 + commentLength === tail.byteLength) {
			eocdIndex = index;
			break;
		}
		if (fallbackIndex === -1 && index + 22 + commentLength <= tail.byteLength) {
			fallbackIndex = index;
		}
	}
	if (eocdIndex === -1) eocdIndex = fallbackIndex;
	if (eocdIndex === -1) return null;

	const diskNumber = view.getUint16(eocdIndex + 4, true);
	const directoryDisk = view.getUint16(eocdIndex + 6, true);
	if (diskNumber !== 0 || directoryDisk !== 0) return null;

	let entryCount = view.getUint16(eocdIndex + 10, true);
	let size = view.getUint32(eocdIndex + 12, true);
	let offset = view.getUint32(eocdIndex + 16, true);

	const needsZip64 =
		entryCount === MAX_UINT16 ||
		size === MAX_UINT32 ||
		offset === MAX_UINT32;
	if (needsZip64) {
		const eocdAbsolute = source.size - tailLength + eocdIndex;
		const locator = await readZip64Locator(source, eocdAbsolute, signal);
		if (!locator) return null;
		entryCount = locator.entryCount;
		size = locator.size;
		offset = locator.offset;
	}

	// Validate that the computed central directory offset points at a central
	// directory entry (or, for an empty archive, at the EOCD itself).
	if (entryCount > 0) {
		if (size < 4) return null;
		const probe = await source.read(offset, 4);
		throwIfAborted(signal);
		if (probe.byteLength < 4) return null;
		const probeView = new DataView(probe.buffer, probe.byteOffset, probe.byteLength);
		if (probeView.getUint32(0, true) !== CENTRAL_ENTRY_SIGNATURE) return null;
	}

	return { entryCount, size, offset };
}

async function readZip64Locator(
	source: ByteSource,
	eocdAbsolute: number,
	signal?: AbortSignal,
): Promise<CentralDirectoryInfo | null> {
	throwIfAborted(signal);
	if (eocdAbsolute < 20) return null;
	const locatorBytes = await source.read(eocdAbsolute - 20, 20);
	throwIfAborted(signal);
	if (locatorBytes.byteLength < 20) return null;
	const locatorView = new DataView(
		locatorBytes.buffer,
		locatorBytes.byteOffset,
		locatorBytes.byteLength,
	);
	if (locatorView.getUint32(0, true) !== ZIP64_LOCATOR_SIGNATURE) return null;

	const zip64EocdOffset = readUint64(locatorView, 8);
	if (zip64EocdOffset < 0 || zip64EocdOffset + 56 > source.size) return null;

	const record = await source.read(zip64EocdOffset, 56);
	throwIfAborted(signal);
	if (record.byteLength < 56) return null;
	const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
	if (view.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) return null;

	return {
		entryCount: readUint64(view, 32),
		size: readUint64(view, 40),
		offset: readUint64(view, 48),
	};
}

async function readZipEntry(
	source: ByteSource,
	candidate: ZipImageCandidate,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	throwIfAborted(signal);
	if (candidate.localHeaderOffset + 30 > source.size) {
		throw new Error('Local header is outside of the archive');
	}
	const header = await source.read(candidate.localHeaderOffset, 30);
	throwIfAborted(signal);
	if (header.byteLength < 30) throw new Error('Truncated local header');
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	if (view.getUint32(0, true) !== LOCAL_ENTRY_SIGNATURE) {
		throw new Error('Invalid local header signature');
	}

	const nameLength = view.getUint16(26, true);
	const extraLength = view.getUint16(28, true);
	const dataStart = candidate.localHeaderOffset + 30 + nameLength + extraLength;
	if (dataStart < 0 || dataStart + candidate.compressedSize > source.size) {
		throw new Error('Compressed data is outside of the archive');
	}

	const compressed = await source.read(dataStart, candidate.compressedSize);
	throwIfAborted(signal);
	if (compressed.byteLength !== candidate.compressedSize) {
		throw new Error('Truncated compressed data');
	}

	let data: Uint8Array;
	if (candidate.compressionMethod === 0) {
		if (candidate.compressedSize !== candidate.uncompressedSize) {
			throw new Error('Invalid stored entry sizes');
		}
		data = compressed;
	} else if (candidate.compressionMethod === 8) {
		data = await inflateRaw(compressed, candidate.uncompressedSize, signal);
	} else {
		throw new Error(`Unsupported compression method ${candidate.compressionMethod}`);
	}
	throwIfAborted(signal);

	if (data.byteLength !== candidate.uncompressedSize) {
		throw new Error('Uncompressed size mismatch');
	}
	if (crc32(data) !== candidate.crc32) {
		throw new Error('CRC mismatch');
	}
	return data;
}

async function inflateRaw(
	input: Uint8Array,
	expectedSize: number,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	if (typeof DecompressionStream === 'undefined') {
		throw new Error('Deflate decompression is not supported on this platform');
	}
	throwIfAborted(signal);
	const limit = Math.min(expectedSize, MAX_ARCHIVE_IMAGE_BYTES);
	const stream = new Blob([toOwnedArrayBuffer(input)])
		.stream()
		.pipeThrough(new DecompressionStream('deflate-raw'));
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	try {
		while (true) {
			throwIfAborted(signal);
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > limit) {
				await reader.cancel();
				throw new Error('Decompressed image is too large');
			}
			chunks.push(value);
		}
	} catch (error) {
		await reader.cancel().catch(() => undefined);
		throw error;
	} finally {
		reader.releaseLock();
	}

	const result = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return result;
}

function readUint64(view: DataView, offset: number): number {
	const low = view.getUint32(offset, true);
	const high = view.getUint32(offset + 4, true);
	// Numbers above 2^53 cannot be represented exactly; treat them as invalid.
	if (high >= 0x200000) return Number.MAX_SAFE_INTEGER + 1;
	return high * 0x100000000 + low;
}

let crcTable: Uint32Array | null = null;

function crc32(data: Uint8Array): number {
	let table = crcTable;
	if (!table) {
		table = new Uint32Array(256);
		for (let index = 0; index < 256; index++) {
			let value = index;
			for (let bit = 0; bit < 8; bit++) {
				value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
			}
			table[index] = value >>> 0;
		}
		crcTable = table;
	}

	let crc = 0xffffffff;
	for (let index = 0; index < data.byteLength; index++) {
		crc = table[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}
