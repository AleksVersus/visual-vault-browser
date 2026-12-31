import { App, FileSystemAdapter, Platform, TFile } from 'obsidian';
import type { ByteSource } from './archiveFormat';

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

interface NodeRequireHost {
	require?: (id: string) => unknown;
}

declare const require: ((id: string) => unknown) | undefined;

function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	if (typeof DOMException !== 'undefined') {
		throw new DOMException('The operation was aborted.', 'AbortError');
	}
	const error = new Error('The operation was aborted.');
	error.name = 'AbortError';
	throw error;
}

/**
 * Opens a vault file for ranged reads. On desktop the file is read directly
 * through Node's fs promises, so archive readers never load whole archives into
 * memory. Mobile and fallback environments use the vault adapter instead.
 */
export async function createByteSource(
	app: App,
	file: TFile,
	signal?: AbortSignal,
): Promise<ByteSource> {
	throwIfAborted(signal);
	const fs = getNodeFsPromises();
	const adapter = app.vault.adapter;

	if (fs && Platform.isDesktopApp && adapter instanceof FileSystemAdapter) {
		let handle: NodeFileHandle | null = null;
		try {
			const basePath = adapter.getBasePath().replace(/[\\/]+$/, '');
			const fullPath = `${basePath}/${file.path}`;
			handle = await fs.open(fullPath, 'r');
			const stat = await handle.stat();
			const opened = handle;
			handle = null;
			return {
				size: stat.size,
				async read(offset: number, length: number): Promise<Uint8Array> {
					throwIfAborted(signal);
					if (length <= 0 || offset >= stat.size) return new Uint8Array(0);
					const requested = Math.min(length, stat.size - offset);
					const buffer = new Uint8Array(requested);
					let total = 0;
					while (total < requested) {
						throwIfAborted(signal);
						const { bytesRead } = await opened.read(
							buffer,
							total,
							requested - total,
							offset + total,
						);
						if (bytesRead <= 0) break;
						total += bytesRead;
					}
					throwIfAborted(signal);
					return total === requested ? buffer : buffer.slice(0, total);
				},
				async readAll(): Promise<Uint8Array> {
					throwIfAborted(signal);
					if (stat.size <= 0) return new Uint8Array(0);
					const buffer = new Uint8Array(stat.size);
					let total = 0;
					while (total < stat.size) {
						throwIfAborted(signal);
						const { bytesRead } = await opened.read(
							buffer,
							total,
							stat.size - total,
							total,
						);
						if (bytesRead <= 0) break;
						total += bytesRead;
					}
					throwIfAborted(signal);
					return total === stat.size ? buffer : buffer.slice(0, total);
				},
				async close(): Promise<void> {
					await opened.close();
				},
			};
		} catch (error) {
			if (handle) await handle.close().catch(() => undefined);
			// Fall through to the vault adapter when the direct fs handle is
			// unavailable, but never retry an aborted operation.
			if (signal?.aborted || isAbortError(error)) throw error;
		}
	}

	throwIfAborted(signal);
	const buffer = await app.vault.adapter.readBinary(file.path);
	throwIfAborted(signal);
	const data = new Uint8Array(buffer);
	return {
		size: data.byteLength,
		async read(offset: number, length: number): Promise<Uint8Array> {
			throwIfAborted(signal);
			if (length <= 0 || offset >= data.byteLength) return new Uint8Array(0);
			return data.slice(offset, Math.min(offset + length, data.byteLength));
		},
		async readAll(): Promise<Uint8Array> {
			throwIfAborted(signal);
			return data;
		},
		async close(): Promise<void> {
			// Nothing to release for an in-memory buffer.
		},
	};
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === 'AbortError';
}

function getNodeFsPromises(): NodeFsPromises | null {
	if (!Platform.isDesktopApp) return null;

	const windowHost =
		typeof window !== 'undefined' ? (window as unknown as NodeRequireHost) : null;
	const bareRequire = typeof require === 'function' ? require : null;
	const req = windowHost?.require ?? bareRequire;
	if (typeof req !== 'function') return null;

	try {
		const fsModule = req('fs') as { promises?: NodeFsPromises } | undefined;
		return fsModule?.promises ?? null;
	} catch {
		return null;
	}
}
