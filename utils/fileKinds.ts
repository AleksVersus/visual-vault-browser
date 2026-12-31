import { TFile } from 'obsidian';

export const IMAGE_EXTENSIONS = new Set([
	'png',
	'jpg',
	'jpeg',
	'gif',
	'webp',
	'svg',
	'bmp',
	'avif',
]);

export const VIDEO_EXTENSIONS = new Set([
	'mp4',
	'webm',
	'mov',
	'ogv',
	'mkv',
	'm4v',
]);

export const AUDIO_EXTENSIONS = new Set([
	'mp3',
	'wav',
	'm4a',
	'ogg',
	'flac',
	'aac',
	'3gp',
]);

/** Comic book archives that can provide a tile thumbnail from their first image. */
export const ARCHIVE_EXTENSIONS = new Set(['cbz', 'cbr']);

/** Files Obsidian renders natively as media and that the smart click may reuse a tab for. */
const MEDIA_EXTENSIONS = new Set<string>([
	...IMAGE_EXTENSIONS,
	...VIDEO_EXTENSIONS,
	...AUDIO_EXTENSIONS,
	'pdf',
]);

export function isMediaFile(file: TFile): boolean {
	return MEDIA_EXTENSIONS.has(file.extension.toLowerCase());
}

export function iconForExtension(ext: string): string {
	switch (ext) {
		case 'pdf':
		case 'md':
		case 'txt':
		case 'rtf':
		case 'doc':
		case 'docx':
		case 'odt':
			return 'file-text';
		case 'psd':
		case 'ai':
		case 'eps':
		case 'xcf':
		case 'tif':
		case 'tiff':
		case 'heic':
			return 'image';
		case 'mp3':
		case 'wav':
		case 'm4a':
		case 'ogg':
		case 'flac':
		case 'aac':
		case '3gp':
			return 'music';
		case 'mp4':
		case 'webm':
		case 'mov':
		case 'ogv':
		case 'mkv':
		case 'm4v':
			return 'film';
		case 'cbz':
		case 'cbr':
		case 'zip':
		case 'rar':
		case '7z':
		case 'gz':
		case 'tar':
			return 'archive';
		case 'json':
		case 'js':
		case 'ts':
		case 'css':
		case 'html':
		case 'xml':
		case 'yml':
		case 'yaml':
			return 'file-code';
		default:
			return 'file';
	}
}
