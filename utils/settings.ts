export type SortMode = 'name' | 'date' | 'size' | 'custom';
export type TileSize = 'compact' | 'normal' | 'large';

export interface VaultBrowserSettings {
	/** Default sort mode for newly opened browser tabs. */
	sortMode: SortMode;
	/** Default tile size for newly opened browser tabs. */
	tileSize: TileSize;
	/** Manual tile order per folder path (arrays of entry names). Sparse: only customised folders are present. */
	customOrder: Record<string, string[]>;
	/** Last confirmed batch rename template. */
	batchRenameTemplate: string;
}

export const DEFAULT_SETTINGS: VaultBrowserSettings = {
	sortMode: 'name',
	tileSize: 'normal',
	customOrder: {},
	batchRenameTemplate: '',
};

export const SORT_MODES: readonly SortMode[] = ['name', 'date', 'size', 'custom'];

export const SORT_OPTIONS: ReadonlyArray<{ value: SortMode; label: string }> = [
	{ value: 'name', label: 'Name' },
	{ value: 'date', label: 'Date modified' },
	{ value: 'size', label: 'Size' },
	{ value: 'custom', label: 'Custom' },
];

export const TILE_SIZE_ORDER: readonly TileSize[] = ['compact', 'normal', 'large'];

export const TILE_SIZE_LABELS: Record<TileSize, string> = {
	compact: 'Compact',
	normal: 'Normal',
	large: 'Large',
};

export function isSortMode(value: unknown): value is SortMode {
	return typeof value === 'string' && (SORT_MODES as readonly string[]).includes(value);
}

export function isTileSize(value: unknown): value is TileSize {
	return typeof value === 'string' && (TILE_SIZE_ORDER as readonly string[]).includes(value);
}

export function normalizeSettings(raw: unknown): VaultBrowserSettings {
	const settings: VaultBrowserSettings = {
		sortMode: DEFAULT_SETTINGS.sortMode,
		tileSize: DEFAULT_SETTINGS.tileSize,
		customOrder: {},
		batchRenameTemplate: DEFAULT_SETTINGS.batchRenameTemplate,
	};

	if (!isRecord(raw)) return settings;

	if (isSortMode(raw.sortMode)) settings.sortMode = raw.sortMode;
	if (isTileSize(raw.tileSize)) settings.tileSize = raw.tileSize;
	if (typeof raw.batchRenameTemplate === 'string') {
		settings.batchRenameTemplate = raw.batchRenameTemplate;
	}

	if (isRecord(raw.customOrder)) {
		for (const [folderPath, value] of Object.entries(raw.customOrder)) {
			if (!Array.isArray(value)) continue;
			const names = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
			if (names.length > 0) settings.customOrder[folderPath] = names;
		}
	}

	return settings;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
