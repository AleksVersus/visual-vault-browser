import { App, Notice, Plugin, TFile, TFolder, WorkspaceLeaf } from 'obsidian';
import { VaultBrowserView, VIEW_TYPE_VAULT_BROWSER } from './views/VaultBrowserView';
import {
	AUDIO_EXTENSIONS,
	IMAGE_EXTENSIONS,
	VIDEO_EXTENSIONS,
	isMediaFile,
} from './utils/fileKinds';
import {
	DEFAULT_SETTINGS,
	normalizeSettings,
	type VaultBrowserSettings,
	type SortMode,
	type TileSize,
} from './utils/settings';
import { ArchiveThumbnailService } from './utils/archiveThumbnails';
import { ImageThumbnailService } from './utils/imageThumbnails';

/** Extensions Obsidian renders in a workspace view out of the box. */
const FALLBACK_NATIVE_EXTENSIONS = new Set<string>([
	'md',
	'canvas',
	'base',
	'pdf',
	...IMAGE_EXTENSIONS,
	...VIDEO_EXTENSIONS,
	...AUDIO_EXTENSIONS,
]);

/** Internal fields that are present at runtime but not part of the public typings. */
interface InternalAppApi extends App {
	openWithDefaultApp?: (path: string) => void;
	showInFolder?: (path: string) => void;
	viewRegistry?: {
		typeByExtension?: Record<string, string>;
	};
}

export default class VisualVaultBrowserPlugin extends Plugin {
	settings: VaultBrowserSettings = { ...DEFAULT_SETTINGS, customOrder: {} };
	archiveThumbnails!: ArchiveThumbnailService;
	imageThumbnails!: ImageThumbnailService;
	private cutPaths: string[] = [];
	private lastViewerLeaf: WorkspaceLeaf | null = null;
	private nativeExtensionsCache: Set<string> | null = null;
	private saveTimer: number | null = null;
	private settingsNotifyScheduled = false;
	private readonly settingsListeners = new Set<() => void>();

	async onload(): Promise<void> {
		await this.loadSettings();
		this.archiveThumbnails = new ArchiveThumbnailService(this.app);
		this.imageThumbnails = new ImageThumbnailService(this.app);

		this.registerView(
			VIEW_TYPE_VAULT_BROWSER,
			(leaf) => new VaultBrowserView(leaf, this),
		);

		this.registerEvent(
			this.app.workspace.on('active-leaf-change', (leaf) => {
				this.rememberViewerLeaf(leaf);
			}),
		);

		this.app.workspace.onLayoutReady(() => {
			this.rememberViewerLeaf(this.app.workspace.getMostRecentLeaf());
			this.rememberViewerLeaf(this.app.workspace.activeLeaf);
		});

		this.addRibbonIcon('layout-grid', 'Open visual vault browser', () => {
			void this.openBrowser(this.getActiveFolderPath());
		});

		this.addCommand({
			id: 'open-folder-browser',
			name: 'Open vault browser',
			callback: () => {
				void this.openBrowser('');
			},
		});

		this.addCommand({
			id: 'open-folder-browser-active-folder',
			name: 'Open vault browser for current folder',
			callback: () => {
				void this.openBrowser(this.getActiveFolderPath());
			},
		});

		// No default hotkey: the user assigns one in Settings -> Hotkeys.
		this.addCommand({
			id: 'batch-rename',
			name: 'Batch rename selected files',
			checkCallback: (checking) => {
				const view = this.app.workspace.getActiveViewOfType(VaultBrowserView);
				if (!view || !view.isBatchRenameAvailable()) return false;
				if (!checking) view.openBatchRename();
				return true;
			},
		});

		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (!(file instanceof TFolder)) return;

				menu.addItem((item) => {
					item
						.setTitle('Open visual vault browser')
						.setIcon('layout-grid')
						.onClick(() => {
							void this.openBrowser(file.path);
						});
				});
			}),
		);

		// Keep manual tile order in sync with the vault independently of which
		// browser tabs are open (and when no browser tab is open at all).
		this.registerEvent(
			this.app.vault.on('delete', (file) => {
				if (file instanceof TFolder) this.removeCustomOrderFolder(file.path);
				this.removeFromCustomOrder(getParentPath(file.path), file.name);
			}),
		);

		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				if (file instanceof TFolder) this.renameCustomOrderFolder(oldPath, file.path);
				const oldParent = getParentPath(oldPath);
				const newParent = getParentPath(file.path);
				if (oldParent === newParent) {
					this.renameInCustomOrder(oldParent, getBaseName(oldPath), file.name);
				} else {
					this.removeFromCustomOrder(oldParent, getBaseName(oldPath));
				}
			}),
		);
	}

	async openBrowser(folderPath: string): Promise<void> {
		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({
			type: VIEW_TYPE_VAULT_BROWSER,
			active: true,
			state: { folderPath: normalizeFolderPath(folderPath) },
		});
		// `active: true` alone does not reliably make the new leaf the workspace
		// active leaf, and the keyboard controls require the browser view to be
		// active. `revealLeaf()` was added in a newer Obsidian version than our
		// minAppVersion, so call it only when available and fall back to
		// `setActiveLeaf()` on older versions.
		const workspace = this.app.workspace;
		const revealLeaf = (
			workspace as unknown as {
				revealLeaf?: (leaf: WorkspaceLeaf) => Promise<void>;
			}
		).revealLeaf;
		if (typeof revealLeaf === 'function') {
			await revealLeaf.call(workspace, leaf);
		}
		if (workspace.activeLeaf !== leaf) {
			workspace.setActiveLeaf(leaf, { focus: true });
		}
		if (leaf.view instanceof VaultBrowserView) {
			leaf.view.focusBrowser();
		}
	}

	/**
	 * Smart click:
	 * - natively rendered media (image/video/audio/PDF) reuses the last active
	 *   viewer tab, or opens in a new tab when there is none;
	 * - other natively rendered files (notes, canvases, …) open in a new tab so
	 *   the media viewer tab is never replaced by them;
	 * - files Obsidian cannot render natively never touch the viewer tab and are
	 *   opened with the OS default application.
	 */
	async openFile(file: TFile, sourceLeaf?: WorkspaceLeaf): Promise<void> {
		if (isMediaFile(file)) {
			const workspace = this.app.workspace;
			const sourceWasActive = sourceLeaf !== undefined && workspace.activeLeaf === sourceLeaf;
			const reusableViewer = this.getReusableViewerLeaf();
			const leaf = reusableViewer ?? workspace.getLeaf('tab');
			if (await this.openFileInLeaf(leaf, file)) {
				this.lastViewerLeaf = leaf;
				// Reusing a preview tab in another split must show the new media
				// without permanently stealing keyboard focus from the browser.
				// Otherwise the first click on a tile makes arrows and shortcuts
				// stop working in the browser until the user clicks it again.
				if (
					sourceWasActive &&
					sourceLeaf &&
					reusableViewer !== null &&
					leaf.parent !== sourceLeaf.parent
				) {
					workspace.setActiveLeaf(sourceLeaf, { focus: true });
					if (sourceLeaf.view instanceof VaultBrowserView) {
						sourceLeaf.view.focusBrowser();
					}
				}
			}
			return;
		}

		if (this.isNativelyRenderable(file)) {
			await this.openFileInLeaf(this.app.workspace.getLeaf('tab'), file);
			return;
		}

		this.openInDefaultApp(file);
	}

	private async openFileInLeaf(leaf: WorkspaceLeaf, file: TFile): Promise<boolean> {
		try {
			await leaf.openFile(file, { active: true });
			return true;
		} catch (error) {
			console.error(`Visual Vault Browser: failed to open ${file.path}`, error);
			new Notice(`Could not open "${file.name}"`);
			return false;
		}
	}

	private isNativelyRenderable(file: TFile): boolean {
		return this.getNativeExtensions().has(file.extension.toLowerCase());
	}

	private getNativeExtensions(): Set<string> {
		if (this.nativeExtensionsCache) return this.nativeExtensionsCache;

		const extensions = new Set<string>(FALLBACK_NATIVE_EXTENSIONS);
		const registry = (this.app as InternalAppApi).viewRegistry;
		const typeByExtension = registry?.typeByExtension;

		if (typeByExtension && typeof typeByExtension === 'object') {
			for (const ext of Object.keys(typeByExtension)) {
				extensions.add(ext.replace(/^\./, '').toLowerCase());
			}
		}

		this.nativeExtensionsCache = extensions;
		return extensions;
	}

	private getReusableViewerLeaf(): WorkspaceLeaf | null {
		const activeLeaf = this.app.workspace.activeLeaf;
		if (activeLeaf && this.isViewerLeaf(activeLeaf)) return activeLeaf;

		const remembered = this.lastViewerLeaf;
		if (remembered && this.isLeafAttached(remembered) && this.isViewerLeaf(remembered)) {
			return remembered;
		}

		// The workspace may be restored with a non-media leaf active, so the
		// remembered viewer can be missing even though a media tab is open.
		let found: WorkspaceLeaf | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (found === null && this.isViewerLeaf(leaf)) found = leaf;
		});
		return found;
	}

	private isViewerLeaf(leaf: WorkspaceLeaf): boolean {
		const file = getViewedFile(this.app, leaf);
		return file !== null && isMediaFile(file);
	}

	private isLeafAttached(target: WorkspaceLeaf): boolean {
		let attached = false;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf === target) attached = true;
		});
		return attached;
	}

	private rememberViewerLeaf(leaf: WorkspaceLeaf | null): void {
		if (leaf && this.isViewerLeaf(leaf)) {
			this.lastViewerLeaf = leaf;
		}
	}

	openInDefaultApp(file: TFile): void {
		const app = this.app as InternalAppApi;
		if (typeof app.openWithDefaultApp === 'function') {
			app.openWithDefaultApp(file.path);
			return;
		}
		new Notice(`Visual Vault Browser cannot open "${file.name}" natively.`);
	}

	async onExternalSettingsChange(): Promise<void> {
		await this.loadSettings();
		this.notifySettingsChanged();
	}

	onunload(): void {
		this.archiveThumbnails?.dispose();
		this.imageThumbnails?.dispose();
		if (this.saveTimer !== null) {
			window.clearTimeout(this.saveTimer);
			this.saveTimer = null;
			void this.saveSettings().catch((error) => {
				console.error('Visual Vault Browser: failed to save settings', error);
			});
		}
	}

	async loadSettings(): Promise<void> {
		const data: unknown = await this.loadData();
		this.settings = normalizeSettings(data);
	}

	private async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/** Debounced save: settings object is updated immediately, disk write follows shortly. */
	private requestSaveSettings(): void {
		if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			void this.saveSettings().catch((error) => {
				console.error('Visual Vault Browser: failed to save settings', error);
			});
		}, 300);
	}

	onSettingsChange(listener: () => void): () => void {
		this.settingsListeners.add(listener);
		return () => {
			this.settingsListeners.delete(listener);
		};
	}

	getCutPaths(): readonly string[] {
		return this.cutPaths;
	}

	isCutPath(path: string): boolean {
		return this.cutPaths.includes(path);
	}

	setCutPaths(paths: readonly string[]): void {
		this.cutPaths = [...new Set(paths)];
		this.refreshCutHighlights();
	}

	clearCutPaths(): void {
		if (this.cutPaths.length === 0) return;
		this.cutPaths = [];
		this.refreshCutHighlights();
	}

	private refreshCutHighlights(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_VAULT_BROWSER)) {
			if (leaf.view instanceof VaultBrowserView) leaf.view.syncCutVisuals();
		}
	}

	/** Coalesces bursts of custom-order updates (batch rename/delete) into one notification. */
	private notifySettingsChanged(): void {
		if (this.settingsNotifyScheduled) return;
		this.settingsNotifyScheduled = true;
		queueMicrotask(() => {
			this.settingsNotifyScheduled = false;
			for (const listener of Array.from(this.settingsListeners)) listener();
		});
	}

	/** Remembers the last used sort mode as the default for new tabs (does not affect open tabs). */
	setDefaultSortMode(sortMode: SortMode): void {
		if (this.settings.sortMode === sortMode) return;
		this.settings.sortMode = sortMode;
		this.requestSaveSettings();
	}

	/** Remembers the last used tile size as the default for new tabs (does not affect open tabs). */
	setDefaultTileSize(tileSize: TileSize): void {
		if (this.settings.tileSize === tileSize) return;
		this.settings.tileSize = tileSize;
		this.requestSaveSettings();
	}

	setBatchRenameTemplate(template: string): void {
		if (this.settings.batchRenameTemplate === template) return;
		this.settings.batchRenameTemplate = template;
		this.requestSaveSettings();
	}

	setCustomOrder(folderPath: string, names: string[]): void {
		const existing = this.settings.customOrder[folderPath];
		if (existing && arraysEqual(existing, names)) return;

		if (names.length === 0) {
			if (!existing) return;
			delete this.settings.customOrder[folderPath];
		} else {
			this.settings.customOrder[folderPath] = [...names];
		}
		this.notifySettingsChanged();
		this.requestSaveSettings();
	}

	renameInCustomOrder(folderPath: string, oldName: string, newName: string): void {
		if (oldName === newName) return;
		const order = this.settings.customOrder[folderPath];
		if (!order) return;

		let changed = false;
		const updated: string[] = [];
		const seen = new Set<string>();
		for (const name of order) {
			const mapped = name === oldName ? newName : name;
			if (mapped !== name) changed = true;
			if (seen.has(mapped)) {
				changed = true;
				continue;
			}
			seen.add(mapped);
			updated.push(mapped);
		}
		if (!changed) return;

		this.settings.customOrder[folderPath] = updated;
		this.notifySettingsChanged();
		this.requestSaveSettings();
	}

	removeFromCustomOrder(folderPath: string, name: string): void {
		const order = this.settings.customOrder[folderPath];
		if (!order) return;

		const updated = order.filter((item) => item !== name);
		if (updated.length === order.length) return;

		if (updated.length === 0) {
			delete this.settings.customOrder[folderPath];
		} else {
			this.settings.customOrder[folderPath] = updated;
		}
		this.notifySettingsChanged();
		this.requestSaveSettings();
	}

	removeCustomOrderFolder(folderPath: string): void {
		if (!folderPath) return;
		const order = this.settings.customOrder;
		const prefix = `${folderPath}/`;
		const keys: string[] = [];
		for (const key of Object.keys(order)) {
			if (key === folderPath || key.startsWith(prefix)) keys.push(key);
		}
		if (keys.length === 0) return;

		for (const key of keys) delete order[key];
		this.notifySettingsChanged();
		this.requestSaveSettings();
	}

	renameCustomOrderFolder(oldPath: string, newPath: string): void {
		if (!oldPath || oldPath === newPath) return;
		const order = this.settings.customOrder;
		const prefix = `${oldPath}/`;
		const keys = Object.keys(order);
		let changed = false;
		for (const key of keys) {
			if (key === oldPath || key.startsWith(prefix)) {
				changed = true;
				break;
			}
		}
		if (!changed) return;

		const next: Record<string, string[]> = {};
		for (const [key, names] of Object.entries(order)) {
			let nextKey = key;
			if (key === oldPath) {
				nextKey = newPath;
			} else if (key.startsWith(prefix)) {
				nextKey = `${newPath}${key.slice(oldPath.length)}`;
			}
			next[nextKey] = names;
		}
		this.settings.customOrder = next;
		this.notifySettingsChanged();
		this.requestSaveSettings();
	}

	/** Reveals a vault file or folder in the OS file explorer (desktop only). */
	showInSystemExplorer(path: string): void {
		const app = this.app as InternalAppApi;
		if (typeof app.showInFolder === 'function') {
			app.showInFolder(path);
			return;
		}
		new Notice('Showing items in the system explorer is not supported on this platform.');
	}

	private getActiveFolderPath(): string {
		const activeBrowser = this.app.workspace.getActiveViewOfType(VaultBrowserView);
		if (activeBrowser) return activeBrowser.getFolderPath();

		const activeFile = this.app.workspace.getActiveFile();
		if (activeFile?.parent) return normalizeFolderPath(activeFile.parent.path);

		return '';
	}
}

function getViewedFile(app: App, leaf: WorkspaceLeaf): TFile | null {
	const viewState = leaf.getViewState();
	const filePath = viewState.state?.file;
	if (typeof filePath !== 'string') return null;

	const abstractFile = app.vault.getAbstractFileByPath(filePath);
	return abstractFile instanceof TFile ? abstractFile : null;
}

function normalizeFolderPath(path: string): string {
	return path === '/' ? '' : path;
}

function getParentPath(path: string): string {
	const index = path.lastIndexOf('/');
	return index === -1 ? '' : path.slice(0, index);
}

function getBaseName(path: string): string {
	const index = path.lastIndexOf('/');
	return index === -1 ? path : path.slice(index + 1);
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let index = 0; index < a.length; index++) {
		if (a[index] !== b[index]) return false;
	}
	return true;
}
