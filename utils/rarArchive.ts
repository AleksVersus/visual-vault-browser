/**
 * RAR/CBR extraction backed by the official unrar sources compiled to WASM
 * (node-unrar-js). The WASM binary is bundled as bytes, so the reader works
 * fully offline and never writes anything to the vault.
 */

import {
	createExtractorFromData,
	type Extractor,
	type FileHeader,
} from 'node-unrar-js';
import wasmDataUrl from 'node-unrar-js/esm/js/unrar.wasm';
import {
	MAX_ARCHIVE_IMAGE_BYTES,
	MAX_RAR_ARCHIVE_BYTES,
	archiveImageMimeForEntry,
} from './archiveFormat';

/** How many usable image entries are tried before giving up on an archive. */
const MAX_RAR_IMAGE_CANDIDATES = 4;

export interface RarImage {
	bytes: Uint8Array;
	mime: string;
}

interface RarCandidate {
	name: string;
	mime: string;
}

let wasmBinary: ArrayBuffer | null = null;

function getWasmBinary(): ArrayBuffer {
	if (wasmBinary) return wasmBinary;
	// esbuild's `binary` loader relies on `Uint8Array.fromBase64`, which is
	// missing in older Chromium/Electron builds, so decode the data URL
	// ourselves with widely supported `atob`.
	const comma = wasmDataUrl.indexOf(',');
	const base64 = comma >= 0 ? wasmDataUrl.slice(comma + 1) : wasmDataUrl;
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	wasmBinary = bytes.buffer;
	return wasmBinary;
}

/**
 * Extracts the first usable unencrypted image from a RAR archive.
 * Header-encrypted, corrupt or unsupported archives resolve to `null`.
 */
export async function extractFirstRarImage(
	data: ArrayBuffer,
): Promise<RarImage | null> {
	if (data.byteLength < 8 || data.byteLength > MAX_RAR_ARCHIVE_BYTES) return null;

	try {
		const extractor = await createExtractorFromData({
			wasmBinary: getWasmBinary(),
			data,
		});

		for (const candidate of listImageCandidates(extractor)) {
			const bytes = readEntry(extractor, candidate.name);
			if (!bytes) continue;
			if (bytes.byteLength <= 0 || bytes.byteLength > MAX_ARCHIVE_IMAGE_BYTES) {
				continue;
			}
			return { bytes, mime: candidate.mime };
		}
		return null;
	} catch {
		// A missing password for encrypted headers, a damaged archive or an
		// unavailable WASM runtime all end up as "no thumbnail".
		return null;
	}
}

function listImageCandidates(extractor: Extractor<Uint8Array>): RarCandidate[] {
	const candidates: RarCandidate[] = [];
	try {
		const { fileHeaders } = extractor.getFileList();
		for (const header of fileHeaders) {
			if (candidates.length >= MAX_RAR_IMAGE_CANDIDATES) continue;
			if (!isUsableImageHeader(header)) continue;
			const mime = archiveImageMimeForEntry(header.name);
			if (!mime) continue;
			candidates.push({ name: header.name, mime });
		}
	} catch {
		// Encrypted headers or a corrupt archive: keep whatever was listed
		// before the failure (usually nothing).
	}
	return candidates;
}

function isUsableImageHeader(header: FileHeader): boolean {
	if (header.flags.directory || header.flags.encrypted) return false;
	if (header.unpSize <= 0 || header.unpSize > MAX_ARCHIVE_IMAGE_BYTES) return false;
	return true;
}

function readEntry(extractor: Extractor<Uint8Array>, name: string): Uint8Array | null {
	try {
		const { files } = extractor.extract({ files: [name] });
		for (const file of files) {
			if (file.fileHeader.name === name && file.extraction) {
				return file.extraction;
			}
		}
		return null;
	} catch {
		// A damaged entry: the caller may try the next candidate, reusing the
		// extractor (the failed generator has already closed its archive).
		return null;
	} finally {
		closeArchive(extractor);
	}
}

function closeArchive(extractor: Extractor<Uint8Array>): void {
	try {
		// `closeArc` is private in the typings, and breaking out of the lazy
		// `files` generator early skips its normal cleanup, so close it manually.
		(extractor as unknown as { closeArc?: () => void }).closeArc?.();
	} catch {
		// The generator already closed the archive on its error path.
	}
}
