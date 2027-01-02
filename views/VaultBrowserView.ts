import {
	ItemView,
	Menu,
	Notice,
	Platform,
	TAbstractFile,
	TFile,
	TFolder,
	WorkspaceLeaf,
	normalizePath,
	setIcon,
} from 'obsidian';
import type { Vault, ViewStateResult } from 'obsidian';
import type VisualVaultBrowserPlugin from '../main';
import { BatchRenameModal } from '../modals/BatchRenameModal';
import { RenameModal } from '../modals/RenameModal';
import {
	buildBatchRenamePlan,
	type BatchRenameFile,
	type BatchRenameOutcome,
} from '../utils/batchRename';
import {
	ARCHIVE_EXTENSIONS,
	IMAGE_EXTENSIONS,
	VIDEO_EXTENSIONS,
	iconForExtension,
} from '../utils/fileKinds';
import {
	SORT_OPTIONS,
	TILE_SIZE_LABELS,
	TILE_SIZE_ORDER,
	isSortMode,
	isTileSize,
	type SortMode,
	type TileSize,
} from '../utils/settings';

export const VIEW_TYPE_VAULT_BROWSER = 'visual-vault-browser';

const MFB_FILE_DRAG_TYPE = 'application/x-mfb-file';
const MFB_FOLDER_DRAG_TYPE = 'application/x-mfb-folder';
const MFB_ENTRIES_DRAG_TYPE = 'application/x-mfb-entries';
const MAX_NAME_LENGTH = 22;
const REORDER_AUTOSCROLL_EDGE_PX = 48;
const REORDER_AUTOSCROLL_MAX_PX = 22;
const VIRTUALIZATION_MIN_ENTRIES = 80;
const VIRTUALIZATION_VIEWPORT_MULTIPLIER = 3;
const VIRTUAL_OVERSCAN_ROWS = 2;
/** Reused by every sort; constructing Intl.Collator is expensive. */
const NAME_COLLATOR = new Intl.Collator(undefined, {
	numeric: true,
	sensitivity: 'base',
});
/** Maximum detached tile roots kept for reuse while scrolling. */
const MAX_TILE_POOL_SIZE = 96;

interface TileBinding {
	entry: BrowserEntry;
	controller: AbortController;
}

type PendingVaultEvent =
	| { type: 'create'; file: TAbstractFile }
	| { type: 'delete'; file: TAbstractFile }
	| { type: 'rename'; file: TAbstractFile; oldPath: string }
	| { type: 'modify'; file: TFile };

type BrowserEntry = TFile | TFolder;
type TileDragKind = 'file' | 'folder';
type ReorderPlacement = 'before' | 'after';
type ArrowKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

interface SortInfo {
	kind: 'folder' | 'file';
	name: string;
	mtime: number;
	size: number;
}

interface TileDragState {
	sourcePath: string;
	sourcePaths: string[];
	sourceKind: TileDragKind;
	sourceTile: HTMLElement;
	/** Reorder insertion target (file tile, folder tile edge zone, or append to end). */
	targetPath: string | null;
	targetTile: HTMLElement | null;
	placement: ReorderPlacement | null;
	/** Folder tile under the pointer's centre zone (drop = move the dragged file(s) into it). */
	folderTargetPath: string | null;
	folderTargetTile: HTMLElement | null;
	lastX: number;
	lastY: number;
	autoScrollFrame: number | null;
	autoScrollSpeed: number;
	onKeyDown: (event: KeyboardEvent) => void;
	onBlur: () => void;
}

interface ResolvedDragTarget {
	targetTile: HTMLElement | null;
	targetPath: string | null;
	placement: ReorderPlacement | null;
	folderTile: HTMLElement | null;
	folderPath: string | null;
}

interface EntriesDragPayload {
	paths: string[];
	primary: string;
	kind: 'file' | 'folder' | 'mixed' | 'folder-only';
}

interface BatchRenameJob {
	index: number;
	sourceName: string;
	sourcePath: string;
	currentPath: string;
	targetName: string;
	targetPath: string;
	extension: string;
	done: boolean;
	error: string | null;
}

const EMPTY_DRAG_TARGET: ResolvedDragTarget = {
	targetTile: null,
	targetPath: null,
	placement: null,
	folderTile: null,
	folderPath: null,
};

interface VirtualMetrics {
	columns: number;
	tileWidth: number;
	rowHeight: number;
	stride: number;
	rowGap: number;
}

interface SortedEntriesCache {
	folderPath: string;
	folder: TFolder;
	sortMode: SortMode;
	customKey: string;
	entries: BrowserEntry[];
}

const EMPTY_INDEX = new Map<string, number>();

interface PaneMenuInspection {
	hasClose: boolean;
	hasPin: boolean;
	hasPopout: boolean;
	hasSplit: boolean;
}

/**
 * Older Obsidian versions populate the "More options" menu with split/close/pin
 * items themselves. Inspect the (internal) menu items so we do not duplicate them.
 */
function inspectPaneMenuExisting(menu: Menu): PaneMenuInspection {
	const result: PaneMenuInspection = {
		hasClose: false,
		hasPin: false,
		hasPopout: false,
		hasSplit: false,
	};
	const items = (
		menu as unknown as {
			items?: Array<{ section?: string; iconEl?: HTMLElement }>;
		}
	).items;
	if (!Array.isArray(items)) return result;

	for (const item of items) {
		if (!item) continue;
		if (item.section === 'close') result.hasClose = true;
		if (item.section === 'pane') result.hasPin = true;
		const iconEl = item.iconEl;
		if (iconEl?.querySelector('.lucide-pin, .lucide-pin-off')) result.hasPin = true;
		if (iconEl?.querySelector('.lucide-picture-in-picture')) result.hasPopout = true;
		if (iconEl?.querySelector('.lucide-separator-vertical, .lucide-separator-horizontal')) {
			result.hasSplit = true;
		}
	}
	return result;
}

/**
 * Chromium hides `DataTransfer.getData()` during `dragenter`/`dragover`
 * (protected mode), so the payload written at `dragstart` is remembered here
 * to let other views of this plugin resolve and accept the drag while hovering.
 */
let activeEntriesDragPayload: EntriesDragPayload | null = null;

interface InternalDragData {
	type: string;
	file?: unknown;
	files?: unknown;
}

interface InternalDragManager {
	draggable?: InternalDragData | null;
	handleDrag?: (el: HTMLElement, callback: (event: DragEvent) => InternalDragData | null) => void;
	dragFile?: (event: DragEvent, file: TFile, source?: string) => InternalDragData;
	dragFiles?: (event: DragEvent, files: BrowserEntry[], source?: string) => InternalDragData | null;
}

/**
 * An ItemView that acts as a "live window" into a vault folder.
 * State is always derived from the vault, never duplicated.
 */
export class VaultBrowserView extends ItemView {
	private folderPath = '';
	private sortMode: SortMode;
	private tileSize: TileSize;
	private isOpen = false;
	private gridEl: HTMLElement | null = null;
	private emptyEl: HTMLElement | null = null;
	private tabHeaderEl: HTMLElement | null = null;
	private readonly selectedPaths = new Set<string>();
	private selectionAnchor: string | null = null;
	/** Last tile the user selected/focused: Enter acts on it even in a multi-selection. */
	private activePath: string | null = null;
	private pasteInFlight = false;
	private tileDrag: TileDragState | null = null;
	/** Pointer went down on a tile checkbox or delete button: block tile drags until release. */
	private checkboxDragBlock = false;
	private unsubscribeSettings: (() => void) | null = null;
	private readonly tiles = new Map<string, HTMLElement>();
	private readonly tilePool: HTMLElement[] = [];
	/**
	 * Virtualized mode keeps a fixed set of tile roots attached to the grid and
	 * orders them with CSS `order`. Removing/re-inserting tile roots triggers a
	 * full style recalculation in Obsidian; in-place rebinding does not.
	 */
	private readonly virtualSlots: HTMLElement[] = [];
	private readonly virtualSpareTiles: HTMLElement[] = [];
	private readonly tileBindings = new Map<HTMLElement, TileBinding>();
	private readonly dragBoundTiles = new WeakSet<HTMLElement>();
	private readonly tileVideoStops = new Map<HTMLElement, () => void>();
	private readonly deletingPaths = new Set<string>();
	private mediaObserver: IntersectionObserver | null = null;
	private readonly mediaCallbacks = new WeakMap<Element, () => void>();
	private readonly tileMediaCleanups = new Map<HTMLElement, () => void>();
	/** All entries of the current folder in display order (independent of which tiles are mounted). */
	private entries: BrowserEntry[] = [];
	/** Parent of the viewed folder (null at vault root): shown as a fixed `..` tile. */
	private parentFolder: TFolder | null = null;
	/** Synthetic `..` tile: navigation + drop target only, never selectable or draggable. */
	private parentTile: HTMLElement | null = null;
	private virtualActive = false;
	private virtualMetrics: VirtualMetrics | null = null;
	private virtualBodyEl: HTMLElement | null = null;
	private virtualScrollFrame: number | null = null;
	private virtualScrollHandler: (() => void) | null = null;
	private virtualResizeObserver: ResizeObserver | null = null;
	private virtualLastWidth = 0;
	private virtualGridOffset = 0;
	private virtualViewportHeight = 0;
	private virtualPadTop = '';
	private virtualPadBottom = '';
	private sortedEntriesCache: SortedEntriesCache | null = null;
	private gridSyncScheduled = false;
	private gridSyncToken = 0;
	private initialRenderTimer: number | null = null;
	/** Vault events relevant to this folder are coalesced into one refresh per task. */
	private pendingVaultEvents: PendingVaultEvent[] = [];
	private vaultEventFlushScheduled = false;
	private pendingFullRender = false;
	/** Defer vault refreshes while a batch rename is running and flush once at the end. */
	private batchRenameInProgress = false;
	/** Hidden/inactive tabs release DOM, media and pending work until shown again. */
	private suspended = false;
	private visibilityObserver: IntersectionObserver | null = null;
	private suspendSelection: {
		selected: string[];
		anchor: string | null;
		active: string | null;
	} | null = null;

	constructor(leaf: WorkspaceLeaf, private readonly plugin: VisualVaultBrowserPlugin) {
		super(leaf);
		this.sortMode = plugin.settings.sortMode;
		this.tileSize = plugin.settings.tileSize;
	}

	getViewType(): string {
		return VIEW_TYPE_VAULT_BROWSER;
	}

	getDisplayText(): string {
		const folder = this.getFolder();
		if (folder && folder.path !== '/') return folder.name;
		return 'Vault Browser';
	}

	getIcon(): string {
		return 'layout-grid';
	}

	getFolderPath(): string {
		return this.folderPath;
	}

	async onOpen(): Promise<void> {
		this.isOpen = true;
		this.contentEl.tabIndex = -1;
		this.unsubscribeSettings = this.plugin.onSettingsChange(() => this.handleSettingsChange());
		this.registerVaultEvents();
		this.registerInteractionEvents();
		this.registerVisibilityEvents();
		// Obsidian calls `setState()` right after `onOpen()`. Rendering now would
		// build the whole grid for the default root folder and immediately throw
		// it away for the requested folder. Defer until the state has arrived.
		if (this.isContainerVisible()) this.scheduleInitialRender();
		else this.suspendView();
	}

	private scheduleInitialRender(): void {
		const win = this.containerEl.ownerDocument.defaultView ?? window;
		if (this.initialRenderTimer !== null) win.clearTimeout(this.initialRenderTimer);
		this.initialRenderTimer = win.setTimeout(() => {
			this.initialRenderTimer = null;
			if (this.isOpen && !this.suspended) this.render();
		}, 0);
	}

	private cancelInitialRender(): void {
		if (this.initialRenderTimer === null) return;
		const win = this.containerEl.ownerDocument.defaultView ?? window;
		win.clearTimeout(this.initialRenderTimer);
		this.initialRenderTimer = null;
	}

	/**
	 * Moves DOM focus back into the browser view so native controls (sort
	 * dropdown, tile-size slider) cannot keep arrow keys trapped after use.
	 */
	focusBrowser(): void {
		if (!this.isOpen) return;
		this.contentEl.focus({ preventScroll: true });
	}

	async onClose(): Promise<void> {
		this.isOpen = false;
		this.suspended = false;
		this.suspendSelection = null;
		this.visibilityObserver?.disconnect();
		this.visibilityObserver = null;
		this.releaseViewDom();
		this.unsubscribeSettings?.();
		this.unsubscribeSettings = null;
		this.selectedPaths.clear();
		this.selectionAnchor = null;
		this.activePath = null;
		this.tabHeaderEl?.removeClass('mfb-tab-drop-target');
		this.tabHeaderEl = null;
	}

	/** Tears down DOM/media without dropping the view's folder or subscriptions. */
	private releaseViewDom(): void {
		this.cancelInitialRender();
		if (this.tileDrag) this.finishTileDrag();
		this.teardownVirtualization();
		this.clearMediaLoaders();
		this.gridSyncToken++;
		this.gridSyncScheduled = false;
		this.pendingVaultEvents = [];
		this.pendingFullRender = false;
		for (const tile of this.tiles.values()) this.disposeTile(tile);
		this.tiles.clear();
		for (const tile of this.tilePool) this.disposeTile(tile);
		this.tilePool.length = 0;
		this.entries = [];
		// Vault events are ignored while suspended/closed; drop the memoized
		// folder listing so the next render reflects anything that changed.
		this.sortedEntriesCache = null;
		this.parentFolder = null;
		this.parentTile = null;
		this.gridEl = null;
		this.emptyEl = null;
		this.contentEl.removeClass('is-drop-target');
		this.contentEl.removeClass('is-reordering');
		this.tabHeaderEl?.removeClass('mfb-tab-drop-target');
		this.contentEl.empty();
	}

	private registerVisibilityEvents(): void {
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', () => this.syncVisibility()),
		);
		this.registerEvent(
			this.app.workspace.on('layout-change', () => this.syncVisibility()),
		);
		const doc = this.containerEl.ownerDocument;
		this.registerDomEvent(doc, 'visibilitychange', () => this.syncVisibility());
		const win = doc.defaultView;
		if (win && typeof win.IntersectionObserver === 'function') {
			this.visibilityObserver = new win.IntersectionObserver(
				() => this.syncVisibility(),
				{ threshold: 0 },
			);
			this.visibilityObserver.observe(this.containerEl);
		}
	}

	private isContainerVisible(): boolean {
		if (!this.isOpen) return false;
		const el = this.containerEl;
		if (!el.isConnected) return false;
		const doc = el.ownerDocument;
		if (doc.visibilityState === 'hidden') return false;
		const check = (
			el as HTMLElement & {
				checkVisibility?: (options?: {
					checkVisibilityCSS?: boolean;
					visibilityProperty?: boolean;
				}) => boolean;
			}
		).checkVisibility;
		if (typeof check === 'function') {
			try {
				if (!check.call(el, { checkVisibilityCSS: true, visibilityProperty: true })) {
					return false;
				}
			} catch {
				if (!check.call(el)) return false;
			}
		}
		const rects = el.getClientRects();
		if (rects.length === 0) return false;
		for (let index = 0; index < rects.length; index++) {
			const rect = rects[index];
			if (rect && rect.width > 0 && rect.height > 0) return true;
		}
		return false;
	}

	private syncVisibility(): void {
		if (!this.isOpen) return;
		const visible = this.isContainerVisible();
		if (!visible && !this.suspended) this.suspendView();
		else if (visible && this.suspended) this.resumeView();
	}

	/** Releases resources while this leaf is an inactive/hidden tab. */
	private suspendView(): void {
		if (this.suspended) return;
		this.suspended = true;
		this.suspendSelection = {
			selected: Array.from(this.selectedPaths),
			anchor: this.selectionAnchor,
			active: this.activePath,
		};
		this.releaseViewDom();
	}

	private resumeView(): void {
		if (!this.suspended) return;
		this.suspended = false;
		const snapshot = this.suspendSelection;
		this.suspendSelection = null;
		this.render();
		if (!snapshot) return;
		const validPaths = new Set(this.entries.map((entry) => entry.path));
		for (const path of snapshot.selected) {
			if (validPaths.has(path)) this.setTileSelected(path, true);
		}
		if (snapshot.anchor && validPaths.has(snapshot.anchor)) {
			this.selectionAnchor = snapshot.anchor;
		}
		if (snapshot.active && validPaths.has(snapshot.active)) {
			this.activePath = snapshot.active;
		}
	}

	/**
	 * Obsidian 1.16+ no longer adds tab-management actions to the view header
	 * "More options" menu (it adds them only to the tab-header context menu).
	 * A custom ItemView without `addAction()` buttons therefore gets an empty
	 * menu and the three-dot button does nothing, so populate it explicitly.
	 */
	onPaneMenu(menu: Menu, source: string): void {
		super.onPaneMenu(menu, source);
		if (source !== 'more-options') return;

		const leaf = this.leaf as WorkspaceLeaf & { pinned?: boolean };
		const workspace = this.app.workspace;
		const existing = inspectPaneMenuExisting(menu);

		const addItem = (
			title: string,
			icon: string,
			section: string,
			callback: () => void,
		): void => {
			menu.addItem((item) =>
				item.setTitle(title).setIcon(icon).setSection(section).onClick(callback),
			);
		};

		if (!existing.hasClose) {
			const root = leaf.getRoot();
			const inSidebar = root === workspace.leftSplit || root === workspace.rightSplit;
			const parent = leaf.parent as unknown as { children?: WorkspaceLeaf[] };
			const siblings = Array.isArray(parent?.children) ? parent.children : [];
			const isPinned = (item: WorkspaceLeaf): boolean =>
				Boolean((item as WorkspaceLeaf & { pinned?: boolean }).pinned);
			const index = siblings.indexOf(leaf);

			addItem('Close tab', 'lucide-x', 'close', () => leaf.detach());

			if (!inSidebar) {
				const otherTabs = siblings.filter((item) => item !== leaf && !isPinned(item));
				const tabsAfter =
					index >= 0 ? siblings.slice(index + 1).filter((item) => !isPinned(item)) : [];
				const allTabs = siblings.filter((item) => !isPinned(item));

				if (otherTabs.length > 0) {
					addItem('Close other tabs', 'lucide-x', 'close', () => {
						for (const item of otherTabs) item.detach();
					});
				}
				if (tabsAfter.length > 0) {
					addItem('Close tabs to the right', 'lucide-x', 'close', () => {
						for (const item of tabsAfter) item.detach();
					});
				}
				if (allTabs.length > 0 && !(allTabs.length === 1 && allTabs[0] === leaf)) {
					addItem('Close all tabs', 'lucide-x', 'close', () => {
						for (const item of allTabs) item.detach();
					});
				}
			}
		}

		if (!existing.hasPin) {
			const pinned = Boolean(leaf.pinned);
			addItem(
				pinned ? 'Unpin tab' : 'Pin tab',
				pinned ? 'lucide-pin-off' : 'lucide-pin',
				'pane',
				() => leaf.togglePinned(),
			);
		}

		if (
			!existing.hasPopout &&
			Platform.isDesktopApp &&
			typeof workspace.moveLeafToPopout === 'function'
		) {
			addItem('Move to new window', 'lucide-picture-in-picture', 'open', () => {
				workspace.moveLeafToPopout(leaf);
			});
		}

		if (!existing.hasSplit && !Platform.isPhone) {
			addItem('Split right', 'lucide-separator-vertical', 'open', () => {
				void workspace.duplicateLeaf(leaf, 'vertical');
			});
			addItem('Split down', 'lucide-separator-horizontal', 'open', () => {
				void workspace.duplicateLeaf(leaf, 'horizontal');
			});
		}
	}

	getState(): Record<string, unknown> {
		return {
			folderPath: this.folderPath,
			sortMode: this.sortMode,
			tileSize: this.tileSize,
		};
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		if (isRecord(state)) {
			if (typeof state.folderPath === 'string') {
				this.folderPath = normalizeFolderPath(state.folderPath);
			}
			if (isSortMode(state.sortMode)) this.sortMode = state.sortMode;
			if (isTileSize(state.tileSize)) this.tileSize = state.tileSize;
		}
		await super.setState(state, result);
		if (this.isOpen && !this.suspended) this.render();
		this.updateTabTitle();
	}

	private setFolder(path: string): void {
		this.folderPath = normalizeFolderPath(path);
		if (!this.suspended) this.render();
		this.updateTabTitle();
	}

	private getFolder(): TFolder | null {
		if (!this.folderPath) return this.app.vault.getRoot();
		const abstractFile = this.app.vault.getAbstractFileByPath(this.folderPath);
		return abstractFile instanceof TFolder ? abstractFile : null;
	}

	private render(): void {
		if (!this.isOpen) return;
		this.cancelInitialRender();
		if (this.tileDrag) this.finishTileDrag();

		this.teardownVirtualization();
		const { contentEl } = this;
		this.clearMediaLoaders();
		contentEl.empty();
		contentEl.addClass('mfb-root');
		contentEl.dataset.sortMode = this.sortMode;
		contentEl.dataset.tileSize = this.tileSize;
		this.selectedPaths.clear();
		this.selectionAnchor = null;
		this.activePath = null;
		this.gridSyncToken++;
		this.gridSyncScheduled = false;
		this.pendingVaultEvents = [];
		this.pendingFullRender = false;
		for (const tile of this.tiles.values()) this.disposeTile(tile);
		this.tiles.clear();
		for (const tile of this.tilePool) this.disposeTile(tile);
		this.tilePool.length = 0;
		this.entries = [];
		this.parentFolder = null;
		this.parentTile = null;
		this.gridEl = null;
		this.emptyEl = null;
		this.contentEl.removeClass('is-drop-target');

		const folder = this.getFolder();

		const header = contentEl.createDiv({ cls: 'mfb-header' });
		this.renderBreadcrumbs(header, folder);

		const controls = header.createDiv({ cls: 'mfb-controls' });
		this.renderSortSelect(controls);
		this.renderSizeSlider(controls);

		const refreshButton = controls.createEl('button', {
			cls: 'clickable-icon mfb-refresh',
			attr: { type: 'button', 'aria-label': 'Refresh', title: 'Refresh' },
		});
		setIcon(refreshButton, 'refresh-cw');
		refreshButton.addEventListener('click', () => this.render());

		const body = contentEl.createDiv({ cls: 'mfb-body' });

		if (!folder) {
			body.createDiv({ cls: 'mfb-empty is-visible', text: `Folder not found: ${this.folderPath}` });
			return;
		}

		const grid = body.createDiv({ cls: 'mfb-grid' });
		const empty = body.createDiv({ cls: 'mfb-empty', text: 'This folder is empty.' });
		this.gridEl = grid;
		this.emptyEl = empty;
		this.attachGridDnD(grid);

		const parentFolder =
			folder.path !== '/' && folder.path !== '' ? folder.parent : null;
		this.parentFolder = parentFolder;
		this.parentTile = parentFolder ? this.createParentTile(parentFolder) : null;

		this.entries = this.getSortedEntriesForFolder(folder).slice();
		this.syncGridWithEntries();
		this.updateEmptyState();
	}

	/**
	 * Full sorts are memoized for the lifetime of the view and invalidated by
	 * vault events and custom-order changes (captured in the cache key).
	 */
	private getSortedEntriesForFolder(folder: TFolder): BrowserEntry[] {
		const order = this.plugin.settings.customOrder[this.folderPath];
		const customKey = order ? order.join('\u0000') : '';
		const cache = this.sortedEntriesCache;
		if (
			cache &&
			cache.folderPath === this.folderPath &&
			cache.folder === folder &&
			cache.sortMode === this.sortMode &&
			cache.customKey === customKey
		) {
			return cache.entries;
		}
		const entries = getSortedEntries(folder, this.sortMode, this.getCurrentCustomIndex());
		this.sortedEntriesCache = {
			folderPath: this.folderPath,
			folder,
			sortMode: this.sortMode,
			customKey,
			entries,
		};
		return entries;
	}

	private renderSortSelect(parent: HTMLElement): void {
		const select = parent.createEl('select', {
			cls: 'dropdown mfb-sort-select',
			attr: { 'aria-label': 'Sort by', title: 'Sort by' },
		});
		for (const option of SORT_OPTIONS) {
			select.createEl('option', { text: option.label, attr: { value: option.value } });
		}
		select.value = this.sortMode;
		select.addEventListener('change', () => {
			if (isSortMode(select.value)) this.setSortMode(select.value);
			this.focusBrowser();
		});
	}

	private renderSizeSlider(parent: HTMLElement): void {
		const sizeControl = parent.createDiv({ cls: 'mfb-size-control' });
		const icon = sizeControl.createSpan({ cls: 'mfb-size-icon' });
		setIcon(icon, 'layout-grid');

		const sizeIndex = Math.max(0, TILE_SIZE_ORDER.indexOf(this.tileSize));
		const slider = sizeControl.createEl('input', {
			cls: 'mfb-size-slider',
			type: 'range',
			attr: {
				min: '0',
				max: String(TILE_SIZE_ORDER.length - 1),
				step: '1',
				'aria-label': 'Tile size',
			},
		});
		slider.value = String(sizeIndex);
		slider.addEventListener('input', () => {
			const size = TILE_SIZE_ORDER[Number(slider.value)];
			if (size) this.setTileSize(size);
		});
		// After pointer interaction the slider keeps focus and its handler
		// would consider every arrow press an "editable" key. Return focus to
		// the grid; keyboard users can still Tab into the slider and step it.
		slider.addEventListener('pointerup', () => this.focusBrowser());
		slider.addEventListener('pointercancel', () => this.focusBrowser());

		this.updateSizeControlLabel(sizeControl);
	}

	private updateSizeControlLabel(sizeControl: HTMLElement): void {
		const label = `Tile size: ${TILE_SIZE_LABELS[this.tileSize]}`;
		sizeControl.title = label;
		sizeControl.setAttribute('aria-label', label);
	}

	private setSortMode(mode: SortMode): void {
		if (this.sortMode === mode) return;
		if (this.tileDrag) this.finishTileDrag();
		this.sortMode = mode;
		this.contentEl.dataset.sortMode = mode;
		this.plugin.setDefaultSortMode(mode);
		this.applySortToGrid();
	}

	private setTileSize(size: TileSize): void {
		if (this.tileSize === size) return;
		this.tileSize = size;
		this.contentEl.dataset.tileSize = size;
		this.plugin.setDefaultTileSize(size);

		const slider = this.contentEl.querySelector<HTMLInputElement>('.mfb-size-slider');
		const index = TILE_SIZE_ORDER.indexOf(size);
		if (slider && Number(slider.value) !== index) slider.value = String(index);

		const sizeControl = this.contentEl.querySelector<HTMLElement>('.mfb-size-control');
		if (sizeControl) this.updateSizeControlLabel(sizeControl);

		if (this.virtualActive) this.recomputeVirtualLayout();
	}

	private settingsChangeScheduled = false;

	private handleSettingsChange(): void {
		if (!this.isOpen || this.suspended || this.sortMode !== 'custom') return;
		if (this.batchRenameInProgress) return;
		if (this.settingsChangeScheduled) return;
		this.settingsChangeScheduled = true;
		queueMicrotask(() => {
			this.settingsChangeScheduled = false;
			if (!this.isOpen || this.suspended || this.sortMode !== 'custom') return;
			if (this.batchRenameInProgress) return;
			this.applySortToGrid();
		});
	}

	private applySortToGrid(): void {
		const grid = this.gridEl;
		if (!grid) return;
		const folder = this.getFolder();
		if (!folder) return;

		const sorted = this.getSortedEntriesForFolder(folder);
		if (sameEntryOrder(this.entries, sorted)) return;

		const body = this.getBodyEl();
		const scrollTop = body?.scrollTop ?? 0;
		this.entries = sorted.slice();
		this.syncGridWithEntries();
		if (body && body.scrollTop !== scrollTop) body.scrollTop = scrollTop;
	}

	/** Coalesces multiple vault events in the same task into one grid sync. */
	private requestGridSync(): void {
		if (!this.isOpen) return;
		if (!this.gridEl) {
			this.render();
			return;
		}
		if (this.gridSyncScheduled) return;
		this.gridSyncScheduled = true;
		const token = ++this.gridSyncToken;
		queueMicrotask(() => {
			if (token !== this.gridSyncToken || !this.isOpen || !this.gridEl) return;
			this.gridSyncScheduled = false;
			this.syncGridWithEntries();
			this.updateEmptyState();
		});
	}

	private syncGridWithEntries(): void {
		const grid = this.gridEl;
		if (!grid) return;

		const itemCount = this.entries.length + (this.parentTile ? 1 : 0);
		if (this.shouldVirtualize(itemCount)) {
			if (!this.virtualActive) {
				this.enableVirtualization();
			} else if (!this.virtualMetrics) {
				this.recomputeVirtualLayout();
			} else {
				this.renderVirtualWindow();
			}
			this.updateEmptyState();
			return;
		}

		if (this.virtualActive) {
			this.teardownVirtualization();
			this.setVirtualPadding(grid, '', '');
		}
		this.renderAllTiles();
		this.updateEmptyState();
	}

	/**
	 * Only virtualize when the folder has enough items to be worth keeping a
	 * windowed set of tiles. Small folders render everything; densely filled
	 * panes still virtualize once the list exceeds a few viewports.
	 */
	private shouldVirtualize(itemCount: number): boolean {
		if (itemCount < VIRTUALIZATION_MIN_ENTRIES) return false;

		const grid = this.gridEl;
		const body = this.getBodyEl();
		if (!grid || !body) return true;

		const viewportHeight = body.clientHeight;
		if (viewportHeight <= 0) return true;

		const metrics = this.virtualMetrics ?? measureVirtualMetrics(grid);
		if (!metrics) return true;

		const visibleRows = Math.ceil(viewportHeight / metrics.stride);
		const visibleTiles = Math.max(1, visibleRows * metrics.columns);
		return (
			itemCount >=
			Math.max(
				VIRTUALIZATION_MIN_ENTRIES,
				visibleTiles * VIRTUALIZATION_VIEWPORT_MULTIPLIER,
			)
		);
	}

	private enableVirtualization(): void {
		const grid = this.gridEl;
		const body = this.getBodyEl();
		if (!grid || !body) return;

		this.teardownVirtualization();
		this.virtualActive = true;
		this.virtualBodyEl = body;

		this.virtualScrollHandler = () => this.scheduleVirtualScroll();
		body.addEventListener('scroll', this.virtualScrollHandler, { passive: true });

		if (typeof ResizeObserver !== 'undefined') {
			this.virtualResizeObserver = new ResizeObserver(() => this.handleVirtualResize());
			this.virtualResizeObserver.observe(body);
		}

		this.recomputeVirtualLayout();
	}

	private teardownVirtualization(): void {
		if (this.virtualScrollFrame !== null) {
			const win = this.containerEl.ownerDocument.defaultView ?? window;
			win.cancelAnimationFrame(this.virtualScrollFrame);
			this.virtualScrollFrame = null;
		}
		this.virtualResizeObserver?.disconnect();
		this.virtualResizeObserver = null;
		if (this.virtualBodyEl && this.virtualScrollHandler) {
			this.virtualBodyEl.removeEventListener('scroll', this.virtualScrollHandler);
		}
		this.virtualBodyEl = null;
		this.virtualScrollHandler = null;
		if (this.virtualSlots.length > 0) {
			const owned = new Set(this.virtualSlots);
			for (const [path, tile] of Array.from(this.tiles)) {
				if (owned.has(tile)) this.tiles.delete(path);
			}
			for (const tile of this.virtualSlots) {
				this.unbindTile(tile);
				tile.remove();
			}
			this.virtualSlots.length = 0;
			this.virtualSpareTiles.length = 0;
		}
		if (this.parentTile) {
			if (this.parentTile.parentElement === this.gridEl) this.parentTile.remove();
			this.parentTile.removeAttribute('style');
			this.parentTile.className = 'mfb-tile mfb-folder-tile mfb-parent-tile';
		}
		this.virtualMetrics = null;
		this.virtualLastWidth = 0;
		this.virtualGridOffset = 0;
		this.virtualViewportHeight = 0;
		this.virtualPadTop = '';
		this.virtualPadBottom = '';
		this.virtualActive = false;
	}

	private scheduleVirtualScroll(): void {
		if (!this.virtualActive || this.virtualScrollFrame !== null) return;
		const win = this.containerEl.ownerDocument.defaultView ?? window;
		this.virtualScrollFrame = win.requestAnimationFrame(() => {
			this.virtualScrollFrame = null;
			if (!this.virtualActive) return;
			this.renderVirtualWindow();
		});
	}

	private handleVirtualResize(): void {
		if (!this.virtualActive) return;
		const grid = this.gridEl;
		if (!grid) return;
		const body = this.virtualBodyEl;
		if (body) this.virtualViewportHeight = body.clientHeight;
		if (!this.virtualMetrics || grid.clientWidth !== this.virtualLastWidth) {
			this.recomputeVirtualLayout();
		} else {
			this.ensureVirtualSlots();
			this.renderVirtualWindow();
		}
	}

	private recomputeVirtualLayout(): void {
		const grid = this.gridEl;
		if (!grid) return;
		const metrics = measureVirtualMetrics(grid);
		this.virtualMetrics = metrics;
		if (!metrics) return;
		this.virtualLastWidth = grid.clientWidth;
		const body = this.virtualBodyEl;
		if (body) {
			const bodyRect = body.getBoundingClientRect();
			const gridRect = grid.getBoundingClientRect();
			this.virtualGridOffset = gridRect.top - bodyRect.top + body.scrollTop;
			this.virtualViewportHeight = body.clientHeight;
		}
		this.ensureVirtualSlots();
		this.renderVirtualWindow();
	}

	/**
	 * Preallocates enough hidden tile roots for the largest window so scrolling
	 * never inserts/removes root nodes. The roots stay attached and are rebound
	 * in place with CSS `order` driving their visual position.
	 */
	private ensureVirtualSlots(): void {
		const grid = this.gridEl;
		const metrics = this.virtualMetrics;
		if (!grid || !metrics || !this.virtualActive) return;

		if (this.parentTile && this.parentTile.parentElement !== grid) {
			this.parentTile.removeAttribute('style');
			this.parentTile.style.display = 'none';
			grid.appendChild(this.parentTile);
		}

		const total = this.entries.length + (this.parentTile ? 1 : 0);
		const overscanPx = VIRTUAL_OVERSCAN_ROWS * metrics.stride;
		const viewportHeight =
			this.virtualViewportHeight || this.virtualBodyEl?.clientHeight || 0;
		const maxRows = Math.max(
			1,
			Math.ceil((viewportHeight + overscanPx * 2) / metrics.stride) + 1,
		);
		const desired = Math.min(total, maxRows * metrics.columns);
		while (this.virtualSlots.length < desired) {
			const tile = createDiv({ cls: 'mfb-virtual-spare' });
			grid.appendChild(tile);
			this.virtualSlots.push(tile);
			this.virtualSpareTiles.push(tile);
		}
	}

	private renderVirtualWindow(): void {
		const grid = this.gridEl;
		const body = this.virtualBodyEl;
		const metrics = this.virtualMetrics;
		if (!grid || !body || !metrics) return;

		const hasParent = this.parentTile !== null;
		const itemOffset = hasParent ? 1 : 0;
		const total = this.entries.length + itemOffset;
		if (total === 0) {
			for (const [path, tile] of Array.from(this.tiles)) {
				this.tiles.delete(path);
				this.releaseTile(tile);
			}
			this.setParentTileVisible(false);
			if (this.virtualPadTop || this.virtualPadBottom) {
				this.virtualPadTop = '';
				this.virtualPadBottom = '';
				this.setVirtualPadding(grid, '', '');
			}
			return;
		}

		const totalRows = Math.ceil(total / metrics.columns);
		// Grid offset and viewport height are measured only on layout changes;
		// scroll frames just read scrollTop and compute the visible range.
		const viewTop = body.scrollTop - this.virtualGridOffset;
		const viewBottom = viewTop + (this.virtualViewportHeight || body.clientHeight);
		const overscanPx = VIRTUAL_OVERSCAN_ROWS * metrics.stride;

		let startRow = Math.floor((viewTop - overscanPx) / metrics.stride);
		let endRow = Math.ceil((viewBottom + overscanPx) / metrics.stride);
		startRow = Math.max(0, Math.min(totalRows - 1, startRow));
		endRow = Math.max(startRow + 1, Math.min(totalRows, endRow));

		const startIndex = startRow * metrics.columns;
		const endIndex = Math.min(total, endRow * metrics.columns);
		const wantParent = hasParent && startIndex === 0;
		const entryStartIndex = Math.max(0, startIndex - itemOffset);
		const entryEndIndex = Math.min(
			this.entries.length,
			Math.max(entryStartIndex, endIndex - itemOffset),
		);
		const desiredEntries = this.entries.slice(entryStartIndex, entryEndIndex);
		const desiredPaths = new Set(desiredEntries.map((entry) => entry.path));
		const dragSourcePaths = new Set(this.tileDrag?.sourcePaths ?? []);

		for (const [path, tile] of Array.from(this.tiles)) {
			if (desiredPaths.has(path)) continue;
			if (dragSourcePaths.has(path)) {
				// Keep dragged sources attached so the browser delivers `dragend`
				// even after they scrolled out of the window, but take them out of
				// the grid flow so they do not occupy cells.
				tile.addClass('is-reorder-pinned');
				continue;
			}
			this.tiles.delete(path);
			this.releaseTile(tile);
		}

		this.setParentTileVisible(wantParent);

		for (let index = 0; index < desiredEntries.length; index++) {
			const entry = desiredEntries[index];
			if (!entry) continue;
			let tile = this.tiles.get(entry.path);
			if (!tile) {
				tile = this.acquireVirtualTile(entry);
				this.tiles.set(entry.path, tile);
			}
			tile.removeClass('is-reorder-pinned');
			if (dragSourcePaths.has(entry.path)) {
				tile.addClass('is-reorder-dragging');
			} else if (tile.hasClass('is-reorder-dragging')) {
				tile.removeClass('is-reorder-dragging');
			}
			// CSS `order` only needs to preserve relative order. Global item
			// indices stay stable while scrolling, so existing tiles are not
			// restyled and their subtrees are not invalidated.
			const order = String(entryStartIndex + index + itemOffset);
			if (tile.style.order !== order) tile.style.order = order;
		}

		const padTop = `${startRow * metrics.stride}px`;
		const padBottom = `${(totalRows - endRow) * metrics.stride}px`;
		if (padTop !== this.virtualPadTop || padBottom !== this.virtualPadBottom) {
			this.virtualPadTop = padTop;
			this.virtualPadBottom = padBottom;
			// Direct padding (not inherited CSS custom properties) keeps the
			// spacer change from invalidating styles on every rendered tile.
			this.setVirtualPadding(grid, padTop, padBottom);
		}
	}

	private setVirtualPadding(grid: HTMLElement, top: string, bottom: string): void {
		grid.style.paddingTop = top;
		grid.style.paddingBottom = bottom;
	}

	private setParentTileVisible(visible: boolean): void {
		const tile = this.parentTile;
		if (!tile) return;
		if (visible) {
			tile.removeClass('is-drag-over');
			tile.removeClass('mfb-virtual-spare');
			tile.addClass('mfb-tile');
			if (tile.style.display === 'none') tile.style.display = '';
			if (tile.style.order !== '0') tile.style.order = '0';
		} else {
			if (tile.hasClass('mfb-tile')) {
				tile.removeClass('mfb-tile');
				tile.addClass('mfb-virtual-spare');
			}
			if (tile.style.display !== 'none') tile.style.display = 'none';
		}
	}

	private renderAllTiles(): void {
		const grid = this.gridEl;
		if (!grid) return;

		const body = this.getBodyEl();
		const scrollTop = body?.scrollTop ?? 0;
		const desiredPaths = new Set(this.entries.map((entry) => entry.path));

		for (const [path, tile] of Array.from(this.tiles)) {
			if (desiredPaths.has(path)) continue;
			this.tiles.delete(path);
			this.releaseTile(tile);
		}

		// The synthetic parent tile always stays first in the grid.
		if (this.parentTile && grid.firstElementChild !== this.parentTile) {
			grid.insertBefore(this.parentTile, grid.firstElementChild);
		}

		let reference = this.parentTile
			? this.parentTile.nextElementSibling
			: grid.firstElementChild;
		for (const entry of this.entries) {
			let tile = this.tiles.get(entry.path);
			if (!tile) {
				tile = this.acquireTile(entry);
				this.tiles.set(entry.path, tile);
			}
			if (tile === reference) {
				reference = reference.nextElementSibling;
				continue;
			}
			grid.insertBefore(tile, reference);
		}

		if (body && body.scrollTop !== scrollTop) body.scrollTop = scrollTop;
	}

	private getCurrentCustomIndex(): Map<string, number> {
		if (this.sortMode !== 'custom') return EMPTY_INDEX;
		return getCustomIndexMap(this.plugin.settings.customOrder[this.folderPath]);
	}

	private registerVaultEvents(): void {
		this.registerEvent(
			this.app.vault.on('create', (file) => this.handleCreate(file)),
		);
		this.registerEvent(
			this.app.vault.on('delete', (file) => this.handleDelete(file)),
		);
		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => this.handleRename(file, oldPath)),
		);
		this.registerEvent(
			this.app.vault.on('modify', (file) => this.handleModify(file)),
		);
	}

	private registerInteractionEvents(): void {
		const doc = this.containerEl.ownerDocument;
		// Capture phase so focused controls or child handlers cannot swallow
		// view-level shortcuts before the browser sees them.
		this.registerDomEvent(doc, 'keydown', (event) => this.handleKeyDown(event), true);
		this.registerDomEvent(this.containerEl, 'click', (event) => this.handleContainerClick(event));
		const activateFromBrowser = (): void => {
			if (this.app.workspace.activeLeaf !== this.leaf) {
				this.app.workspace.setActiveLeaf(this.leaf, { focus: false });
			}
		};
		this.registerDomEvent(this.containerEl, 'mousedown', activateFromBrowser, true);
		this.registerDomEvent(this.containerEl, 'focusin', activateFromBrowser, true);

		// Safety net for tile drags: clear the state even if `dragend` is lost
		// (e.g. the source tile was detached or the drop happened outside Obsidian).
		this.registerDomEvent(doc, 'dragend', () => this.finishTileDrag(), true);
		this.registerDomEvent(doc, 'drop', () => this.finishTileDrag());
		this.registerDomEvent(doc, 'mouseup', () => (this.checkboxDragBlock = false), true);
		this.registerDomEvent(
			doc,
			'mousedown',
			() => {
				if (this.tileDrag) this.finishTileDrag();
			},
			true,
		);

		this.attachDropTarget(
			this.containerEl,
			() => this.getFolder(),
			(active) => this.contentEl.toggleClass('is-drop-target', active),
			true,
			{ ignoreNestedFolderTiles: true },
		);

		const tabHeaderEl = getLeafTabHeader(this.leaf);
		if (tabHeaderEl) {
			this.tabHeaderEl = tabHeaderEl;
			this.attachDropTarget(
				tabHeaderEl,
				() => this.getFolder(),
				(active) => tabHeaderEl.toggleClass('mfb-tab-drop-target', active),
				true,
				{ stopPropagation: true },
			);
		}
	}

	private handleKeyDown(event: KeyboardEvent): void {
		if (!this.isOpen) return;
		if (isEditableTarget(event.target)) return;
		if (hasOpenModal(this.containerEl.ownerDocument)) return;
		if (!this.isKeyboardTarget(event)) return;

		const mod = event.ctrlKey || event.metaKey;
		const noModifiers = !event.ctrlKey && !event.metaKey && !event.altKey;

		if (noModifiers && isArrowKey(event.key)) {
			event.preventDefault();
			event.stopPropagation();
			this.moveSelectionByArrow(event.key, event.shiftKey);
			return;
		}

		if (noModifiers && event.key === 'Backspace') {
			if (!this.parentFolder) return;
			event.preventDefault();
			event.stopPropagation();
			if (!event.repeat) this.setFolder(this.parentFolder.path);
			return;
		}

		if (noModifiers && event.key === 'Enter') {
			if (isNativeControlTarget(event.target)) return;
			const entry = this.getActiveEntry();
			if (!entry) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.repeat) return;
			if (entry instanceof TFolder) {
				this.setFolder(entry.path);
			} else {
				this.plugin.openInDefaultApp(entry);
			}
			return;
		}

		if (mod && !event.altKey && !event.shiftKey) {
			const letter = event.key.toLowerCase();
			const isSelectAll = event.code === 'KeyA' || letter === 'a';
			const isCut = event.code === 'KeyX' || letter === 'x';
			const isPaste = event.code === 'KeyV' || letter === 'v';
			if (isSelectAll || isCut || isPaste) {
				event.preventDefault();
				event.stopPropagation();
				if (event.repeat) return;
				if (isSelectAll) this.selectAllEntries();
				else if (isCut) this.cutSelection();
				else void this.pasteCutEntries();
				return;
			}
		}

		if (noModifiers && event.key === 'Delete') {
			if (event.repeat) return;
			const entries = this.getSelectedEntries();
			if (entries.length === 0) return;

			event.preventDefault();
			event.stopPropagation();
			void this.trashEntries(entries);
		}
	}

	/**
	 * A view owns keyboard shortcuts when its leaf is the workspace active
	 * leaf, or when the event/active element is inside this view (popout
	 * windows and clicks that have not yet propagated to the workspace).
	 */
	private isKeyboardTarget(event: KeyboardEvent): boolean {
		if (this.app.workspace.activeLeaf === this.leaf) return true;
		const active = this.containerEl.ownerDocument.activeElement;
		if (active instanceof Node && this.containerEl.contains(active)) return true;
		return event.target instanceof Node && this.containerEl.contains(event.target);
	}

	private moveSelectionByArrow(key: ArrowKey, extend: boolean): void {
		const count = this.entries.length;
		if (count === 0) return;

		const columns = this.getGridColumns();
		let delta = 0;
		if (key === 'ArrowLeft') delta = -1;
		else if (key === 'ArrowRight') delta = 1;
		else if (key === 'ArrowUp') delta = -columns;
		else delta = columns;

		const ordered = this.entries.map((entry) => entry.path);
		let anchorIndex = this.selectionAnchor ? ordered.indexOf(this.selectionAnchor) : -1;

		if (!extend) {
			let activeIndex = anchorIndex;
			if (activeIndex === -1) {
				activeIndex = ordered.findIndex((path) => this.selectedPaths.has(path));
			}
			const targetIndex =
				activeIndex === -1
					? delta < 0
						? count - 1
						: 0
					: clampIndex(activeIndex + delta, count);
			const targetPath = ordered[targetIndex];
			if (!targetPath) return;
			this.selectOnly(targetPath);
			this.ensureEntryVisible(targetPath);
			return;
		}

		if (anchorIndex === -1) {
			const selectedIndex = ordered.findIndex((path) => this.selectedPaths.has(path));
			if (selectedIndex === -1) {
				const startIndex = delta < 0 ? count - 1 : 0;
				const startPath = ordered[startIndex];
				if (!startPath) return;
				this.selectOnly(startPath);
				this.ensureEntryVisible(startPath);
				return;
			}
			this.selectionAnchor = ordered[selectedIndex] ?? null;
			anchorIndex = selectedIndex;
		}

		const anchorPath = ordered[anchorIndex];
		if (!anchorPath) return;
		this.selectionAnchor = anchorPath;
		const focusIndex = this.getSelectionFocusIndex(ordered, anchorIndex);
		const targetIndex = clampIndex(focusIndex + delta, count);
		const targetPath = ordered[targetIndex];
		if (!targetPath) return;
		this.selectRange(targetPath);
		this.ensureEntryVisible(targetPath);
	}

	private getSelectionFocusIndex(ordered: readonly string[], anchorIndex: number): number {
		let min = -1;
		let max = -1;
		for (let index = 0; index < ordered.length; index++) {
			const path = ordered[index];
			if (!path || !this.selectedPaths.has(path)) continue;
			if (min === -1) min = index;
			max = index;
		}
		if (max > anchorIndex) return max;
		if (min !== -1 && min < anchorIndex) return min;
		return anchorIndex;
	}

	private getGridColumns(): number {
		if (this.virtualMetrics) return Math.max(1, this.virtualMetrics.columns);
		const grid = this.gridEl;
		if (!grid) return 1;
		const width = grid.clientWidth;
		if (width <= 0) return 1;
		const style =
			grid.ownerDocument.defaultView?.getComputedStyle(grid) ?? getComputedStyle(grid);
		const gap = parseFloat(style.columnGap) || parseFloat(style.gap) || 0;
		const minTile = parseFloat(style.getPropertyValue('--mfb-tile-min')) || 150;
		return Math.max(1, Math.floor((width + gap) / (minTile + gap)));
	}

	private ensureEntryVisible(path: string): void {
		const index = this.entries.findIndex((entry) => entry.path === path);
		if (index === -1) return;
		const body = this.getBodyEl();
		if (!body) return;

		if (this.virtualActive && this.virtualMetrics && this.gridEl) {
			const offset = this.parentTile ? 1 : 0;
			const displayIndex = index + offset;
			const { columns, rowHeight, stride } = this.virtualMetrics;
			const row = Math.floor(displayIndex / columns);
			const rowTop = row * stride;
			const rowBottom = rowTop + rowHeight;
			if (rowTop < body.scrollTop) {
				body.scrollTop = rowTop;
				this.renderVirtualWindow();
			} else if (rowBottom > body.scrollTop + body.clientHeight) {
				body.scrollTop = rowBottom - body.clientHeight;
				this.renderVirtualWindow();
			} else if (!this.tiles.has(path)) {
				this.renderVirtualWindow();
			}
		}

		const tile = this.tiles.get(path);
		if (!tile) return;
		const bodyRect = body.getBoundingClientRect();
		const tileRect = tile.getBoundingClientRect();
		if (tileRect.top < bodyRect.top) {
			body.scrollTop -= bodyRect.top - tileRect.top;
		} else if (tileRect.bottom > bodyRect.bottom) {
			body.scrollTop += tileRect.bottom - bodyRect.bottom;
		}
	}

	private selectAllEntries(): void {
		if (this.entries.length === 0) return;
		const entryPaths = new Set(this.entries.map((entry) => entry.path));
		for (const selected of Array.from(this.selectedPaths)) {
			if (!entryPaths.has(selected)) this.setTileSelected(selected, false);
		}
		for (const path of entryPaths) {
			if (!this.selectedPaths.has(path)) this.setTileSelected(path, true);
		}
		const firstPath = this.entries[0]?.path ?? null;
		this.selectionAnchor = firstPath;
		if (!this.activePath || !entryPaths.has(this.activePath)) {
			this.activePath = firstPath;
		}
	}

	private cutSelection(): void {
		const cutPaths = this.entries
			.map((entry) => entry.path)
			.filter((path) => this.selectedPaths.has(path));
		if (cutPaths.length === 0) return;
		this.plugin.setCutPaths(cutPaths);
	}

	private async pasteCutEntries(): Promise<void> {
		if (this.pasteInFlight) return;
		const cutPaths = this.plugin.getCutPaths();
		if (cutPaths.length === 0) return;
		const destination = this.getFolder();
		if (!destination) return;

		const entries: BrowserEntry[] = [];
		for (const path of cutPaths) {
			const entry = this.app.vault.getAbstractFileByPath(path);
			if (isBrowserEntry(entry)) entries.push(entry);
		}
		if (entries.length === 0) {
			this.plugin.clearCutPaths();
			return;
		}

		this.pasteInFlight = true;
		try {
			const moved = await this.moveEntriesToFolder(entries, destination);
			if (moved > 0) this.plugin.clearCutPaths();
		} finally {
			this.pasteInFlight = false;
		}
	}

	syncCutVisuals(): void {
		const cutPaths = new Set(this.plugin.getCutPaths());
		for (const [path, tile] of this.tiles) {
			tile.toggleClass('is-cut', cutPaths.has(path));
		}
	}

	private getSelectedEntries(): BrowserEntry[] {
		const entries: BrowserEntry[] = [];
		for (const path of Array.from(this.selectedPaths)) {
			const entry = this.app.vault.getAbstractFileByPath(path);
			if (isBrowserEntry(entry)) entries.push(entry);
		}
		return entries;
	}

	private getDeleteTargets(entry: BrowserEntry): BrowserEntry[] {
		if (this.selectedPaths.has(entry.path) && this.selectedPaths.size > 1) {
			const selected = this.getSelectedEntries();
			if (selected.length > 0) return selected;
		}
		return [entry];
	}

	private handleContainerClick(event: MouseEvent): void {
		if (isWithinTile(event.target)) return;
		this.clearSelection();
	}

	private handleCreate(file: TAbstractFile): void {
		if (!this.isOpen || this.suspended) return;

		if (this.folderPath && file.path === this.folderPath) {
			this.requestFullRender();
			return;
		}

		if (getParentPath(file.path) !== this.folderPath) return;
		this.queueVaultEvent({ type: 'create', file });
	}

	private handleDelete(file: TAbstractFile): void {
		if (!this.isOpen || this.suspended) return;

		if (this.isCurrentFolderOrAncestor(file.path)) {
			this.requestFullRender();
			return;
		}

		if (getParentPath(file.path) !== this.folderPath) return;
		this.queueVaultEvent({ type: 'delete', file });
	}

	private handleRename(file: TAbstractFile, oldPath: string): void {
		if (!this.isOpen) return;

		if (this.isCurrentFolderOrAncestor(oldPath)) {
			if (oldPath === this.folderPath) {
				this.folderPath = normalizeFolderPath(file.path);
			} else {
				const suffix = this.folderPath.slice(oldPath.length);
				this.folderPath = normalizeFolderPath(`${file.path}${suffix}`);
			}
			this.updateTabTitle();
			if (!this.suspended) this.requestFullRender();
			return;
		}

		// A folder was moved/renamed to the path this view was waiting for.
		if (this.folderPath && file.path === this.folderPath) {
			this.updateTabTitle();
			if (!this.suspended) this.requestFullRender();
			return;
		}

		if (this.suspended) return;
		const wasVisible = getParentPath(oldPath) === this.folderPath;
		const isVisible = getParentPath(file.path) === this.folderPath;
		if (!wasVisible && !isVisible) return;
		this.queueVaultEvent({ type: 'rename', file, oldPath });
	}

	private handleModify(file: TAbstractFile): void {
		if (!this.isOpen || this.suspended || !(file instanceof TFile)) return;
		if (getParentPath(file.path) !== this.folderPath) return;
		this.queueVaultEvent({ type: 'modify', file });
	}

	private requestFullRender(): void {
		this.pendingFullRender = true;
		this.queueVaultEventFlush();
	}

	private queueVaultEvent(event: PendingVaultEvent): void {
		this.pendingVaultEvents.push(event);
		this.queueVaultEventFlush();
	}

	private queueVaultEventFlush(): void {
		if (this.vaultEventFlushScheduled || this.batchRenameInProgress) return;
		this.vaultEventFlushScheduled = true;
		queueMicrotask(() => {
			this.vaultEventFlushScheduled = false;
			if (!this.isOpen) {
				this.pendingVaultEvents = [];
				this.pendingFullRender = false;
				return;
			}
			this.flushVaultEvents();
		});
	}

	/**
	 * Applies all vault events collected in the current task with a single
	 * folder rebuild and at most one grid sync. Bulk operations (batch rename,
	 * mass import/delete) therefore cost O(n log n) instead of O(n^2), and only
	 * events touching the viewed folder enter the queue at all.
	 */
	private flushVaultEvents(): void {
		const events = this.pendingVaultEvents;
		const needsFullRender = this.pendingFullRender;
		this.pendingVaultEvents = [];
		this.pendingFullRender = false;

		if (needsFullRender) {
			this.sortedEntriesCache = null;
			this.render();
			return;
		}
		if (events.length === 0) return;

		const modifiedPaths = new Set<string>();
		let hasStructuralChange = false;

		for (const event of events) {
			if (event.type === 'rename') {
				hasStructuralChange = true;
				const wasSelected = this.selectedPaths.has(event.oldPath);
				const wasAnchor = this.selectionAnchor === event.oldPath;
				const wasActive = this.activePath === event.oldPath;
				const isVisible =
					isBrowserEntry(event.file) &&
					getParentPath(event.file.path) === this.folderPath;

				if (wasSelected) this.selectedPaths.delete(event.oldPath);
				if (wasAnchor) this.selectionAnchor = null;
				if (wasActive) this.activePath = null;
				if (isVisible && wasSelected) this.selectedPaths.add(event.file.path);
				if (isVisible && wasAnchor) this.selectionAnchor = event.file.path;
				if (isVisible && wasActive) this.activePath = event.file.path;
			} else if (event.type === 'delete') {
				hasStructuralChange = true;
				this.selectedPaths.delete(event.file.path);
				if (this.selectionAnchor === event.file.path) this.selectionAnchor = null;
				if (this.activePath === event.file.path) this.activePath = null;
				modifiedPaths.delete(event.file.path);
			} else if (event.type === 'create') {
				hasStructuralChange = true;
			} else if (event.type === 'modify') {
				modifiedPaths.add(event.file.path);
			}
		}

		const folder = this.getFolder();
		if (!folder) {
			this.render();
			return;
		}

		// A modify-only refresh cannot change the order in name/custom modes,
		// because names and custom indices are unaffected by mtime/size. Keep
		// the sorted-list cache and update just the affected tile(s).
		const orderAffected =
			hasStructuralChange || this.sortMode === 'date' || this.sortMode === 'size';
		if (orderAffected) {
			this.sortedEntriesCache = null;
			const nextEntries = this.getSortedEntriesForFolder(folder);
			const validPaths = new Set(nextEntries.map((entry) => entry.path));
			for (const path of Array.from(this.selectedPaths)) {
				if (!validPaths.has(path)) this.selectedPaths.delete(path);
			}
			if (this.selectionAnchor && !validPaths.has(this.selectionAnchor)) {
				this.selectionAnchor = null;
			}
			if (this.activePath && !validPaths.has(this.activePath)) {
				this.activePath = null;
			}

			this.entries = nextEntries.slice();
		}

		// Force remount of changed files so previews pick up the new mtime/size
		// (vault.getResourcePath embeds mtime for cache busting).
		for (const path of modifiedPaths) {
			const tile = this.tiles.get(path);
			if (!tile) continue;
			this.tiles.delete(path);
			this.releaseTile(tile);
		}

		this.syncGridWithEntries();
		this.updateEmptyState();
	}

	/**
	 * Removes matching entries and their tile from the view. `movedFile` is passed
	 * on rename: Obsidian mutates `file.path` in place, so the entry in `entries`
	 * can already carry the new path while its tile is still keyed by the old one.
	 * Matching by object identity and checking both tile keys avoids resurrecting
	 * the tile for a file that has left the folder.
	 */
	private removeEntry(path: string, movedFile?: TAbstractFile): void {
		const matches = (entry: BrowserEntry): boolean =>
			entry.path === path || (movedFile !== undefined && entry === movedFile);
		const hasNewPath = movedFile !== undefined && movedFile.path !== path;
		const tileKeys: string[] = hasNewPath && movedFile ? [path, movedFile.path] : [path];

		let tile: HTMLElement | undefined;
		let tileKey: string | null = null;
		for (const key of tileKeys) {
			const candidate = this.tiles.get(key);
			if (candidate) {
				tile = candidate;
				tileKey = key;
				break;
			}
		}

		const hasEntry = this.entries.some(matches);
		if (!hasEntry && !tile) {
			this.deselectPath(path);
			if (hasNewPath && movedFile) this.deselectPath(movedFile.path);
			return;
		}

		this.entries = this.entries.filter((entry) => !matches(entry));
		if (tile && tileKey !== null) {
			this.tiles.delete(tileKey);
			this.releaseTile(tile);
		}
		this.deselectPath(path);
		if (hasNewPath && movedFile) this.deselectPath(movedFile.path);
		this.requestGridSync();
		this.updateEmptyState();
	}

	private updateEmptyState(): void {
		// A non-root folder always has the `..` tile, so the grid stays visible
		// even when the folder itself has no children.
		const isEmpty = this.entries.length === 0 && this.parentTile === null;
		this.gridEl?.toggleClass('is-empty', isEmpty);
		this.emptyEl?.toggleClass('is-visible', isEmpty);
	}

	private isCurrentFolderOrAncestor(path: string): boolean {
		if (!this.folderPath) return false;
		return path === this.folderPath || this.folderPath.startsWith(`${path}/`);
	}

	private setTileSelected(path: string, selected: boolean): void {
		const tile = this.tiles.get(path);
		const checkbox = tile?.querySelector<HTMLInputElement>('.mfb-checkbox');
		if (checkbox) checkbox.checked = selected;
		if (selected) {
			this.selectedPaths.add(path);
			tile?.addClass('is-selected');
		} else {
			this.selectedPaths.delete(path);
			tile?.removeClass('is-selected');
		}
	}

	private deselectPath(path: string): void {
		this.setTileSelected(path, false);
		if (this.selectionAnchor === path) this.selectionAnchor = null;
		if (this.activePath === path) this.activePath = null;
	}

	private selectOnly(path: string): void {
		for (const selected of Array.from(this.selectedPaths)) {
			if (selected !== path) this.setTileSelected(selected, false);
		}
		this.setTileSelected(path, true);
		this.selectionAnchor = path;
		this.activePath = path;
	}

	private toggleSelection(path: string): void {
		const selected = !this.selectedPaths.has(path);
		this.setTileSelected(path, selected);
		this.selectionAnchor = path;
		if (selected) {
			this.activePath = path;
		} else if (this.activePath === path) {
			this.activePath = Array.from(this.selectedPaths).pop() ?? null;
		}
	}

	private selectRange(targetPath: string): void {
		const anchor = this.selectionAnchor;
		const ordered = this.entries.map((entry) => entry.path);
		const start = anchor ? ordered.indexOf(anchor) : -1;
		const end = ordered.indexOf(targetPath);
		if (start === -1 || end === -1) {
			this.selectOnly(targetPath);
			return;
		}

		const from = Math.min(start, end);
		const to = Math.max(start, end);
		const range = new Set(ordered.slice(from, to + 1));

		for (const selected of Array.from(this.selectedPaths)) {
			if (!range.has(selected)) this.setTileSelected(selected, false);
		}
		for (const path of range) {
			if (!this.selectedPaths.has(path)) this.setTileSelected(path, true);
		}
		this.activePath = targetPath;
	}

	private clearSelection(): void {
		if (this.selectedPaths.size === 0) return;
		for (const path of Array.from(this.selectedPaths)) this.setTileSelected(path, false);
		this.selectionAnchor = null;
		this.activePath = null;
	}

	/** Entry targeted by Enter: the last tile selected/focused. */
	private getActiveEntry(): BrowserEntry | null {
		const candidate =
			this.activePath && this.selectedPaths.has(this.activePath)
				? this.activePath
				: this.selectionAnchor && this.selectedPaths.has(this.selectionAnchor)
					? this.selectionAnchor
					: Array.from(this.selectedPaths).pop();
		if (!candidate) return null;
		return this.entries.find((entry) => entry.path === candidate) ?? null;
	}

	isBatchRenameAvailable(): boolean {
		return this.isOpen && !hasOpenModal(this.containerEl.ownerDocument);
	}

	openBatchRename(): void {
		if (!this.isBatchRenameAvailable()) return;

		const files: BatchRenameFile[] = [];
		let skippedFolders = 0;
		for (const entry of this.entries) {
			if (!this.selectedPaths.has(entry.path)) continue;
			if (entry instanceof TFolder) {
				skippedFolders++;
				continue;
			}
			files.push({
				path: entry.path,
				name: entry.name,
				basename: entry.basename,
				extension: entry.extension,
			});
		}
		if (files.length === 0) {
			new Notice('Select files to rename');
			return;
		}

		const folder = this.getFolder();
		const existingNames = folder ? folder.children.map((child) => child.name) : [];
		const modal = new BatchRenameModal(this.app, {
			files,
			existingNames,
			skippedFolders,
			initialTemplate: this.plugin.settings.batchRenameTemplate,
			onConfirm: (template) => this.confirmBatchRename(template, files),
		});
		modal.open();
	}

	private async confirmBatchRename(
		template: string,
		files: readonly BatchRenameFile[],
	): Promise<BatchRenameOutcome> {
		this.plugin.setBatchRenameTemplate(template);
		const result = await this.executeBatchRename(template, files);

		if (result.failures.length > 0) {
			console.error('Visual Vault Browser: batch rename finished with errors', result.failures);
			const shown = result.failures.slice(0, 2).join(' ');
			const more =
				result.failures.length > 2 ? ` (+${result.failures.length - 2} more)` : '';
			new Notice(
				`Renamed ${result.renamed} of ${result.total}. ${result.failures.length} failed: ${shown}${more}`,
				8000,
			);
		} else if (result.total === 0) {
			new Notice('No files needed renaming.');
		} else {
			new Notice(`Renamed ${result.renamed} of ${result.total}`);
		}
		return result;
	}

	private async executeBatchRename(
		template: string,
		files: readonly BatchRenameFile[],
	): Promise<BatchRenameOutcome> {
		const folderPath = files[0] ? getParentPath(files[0].path) : this.folderPath;
		const folder = folderPath
			? this.app.vault.getAbstractFileByPath(folderPath)
			: this.app.vault.getRoot();
		const existingNames = folder instanceof TFolder ? folder.children.map((child) => child.name) : [];

		const plan = buildBatchRenamePlan({ template, files, existingNames });
		if (plan.templateError) {
			return { ok: false, total: 0, renamed: 0, failures: [plan.templateError] };
		}

		const actionable = plan.rows.filter((row) => !row.unchanged);
		const total = actionable.length;
		const failures: string[] = [];
		const jobs: BatchRenameJob[] = [];

		for (const row of actionable) {
			if (row.error) {
				failures.push(`${row.sourceName}: ${row.error}`);
				continue;
			}
			const live = this.app.vault.getAbstractFileByPath(row.sourcePath);
			if (!(live instanceof TFile)) {
				failures.push(`${row.sourceName}: file no longer exists.`);
				continue;
			}
			if (live.name !== row.sourceName) {
				failures.push(`${row.sourceName}: file was changed or renamed outside the batch.`);
				continue;
			}
			const parentPath = getParentPath(live.path);
			const targetPath = normalizePath(parentPath ? `${parentPath}/${row.newName}` : row.newName);
			const snapshot = files[row.index];
			if (!snapshot) {
				failures.push(`${row.sourceName}: file is no longer part of the selection.`);
				continue;
			}
			jobs.push({
				index: row.index,
				sourceName: row.sourceName,
				sourcePath: row.sourcePath,
				currentPath: live.path,
				targetName: row.newName,
				targetPath,
				extension: snapshot.extension,
				done: false,
				error: null,
			});
		}

		this.batchRenameInProgress = true;
		let renamed = 0;
		try {
			renamed = await this.runBatchRenameJobs(jobs, failures);
		} finally {
			this.batchRenameInProgress = false;
			if (this.pendingVaultEvents.length > 0 || this.pendingFullRender) {
				this.queueVaultEventFlush();
			} else if (this.sortMode === 'custom') {
				this.handleSettingsChange();
			}
		}
		return { ok: failures.length === 0, total, renamed, failures };
	}

	private async runBatchRenameJobs(
		jobs: BatchRenameJob[],
		failures: string[],
	): Promise<number> {
		let renamed = 0;
		if (jobs.length === 0) return renamed;

		const reserved = new Set<string>();
		for (const job of jobs) {
			reserved.add(job.targetPath.toLowerCase());
			reserved.add(job.currentPath.toLowerCase());
		}
		const token = Date.now().toString(36);
		const maxSteps = jobs.length * 4 + 16;
		let steps = 0;

		while (jobs.some((job) => !job.done && !job.error)) {
			if (++steps > maxSteps) {
				for (const job of jobs) {
					if (job.done || job.error) continue;
					job.error = `${job.sourceName}: batch rename did not finish due to conflicting names.`;
					failures.push(job.error);
				}
				break;
			}

			const remaining = jobs.filter((job) => !job.done && !job.error);
			let acted = false;

			for (const job of remaining) {
				const current = this.app.vault.getAbstractFileByPath(job.currentPath);
				if (!(current instanceof TFile)) {
					job.error = `${job.sourceName}: file no longer exists.`;
					failures.push(job.error);
					acted = true;
					break;
				}

				const occupant = this.app.vault.getAbstractFileByPath(job.targetPath);
				if (occupant && occupant !== current) {
					// Target is still occupied by another file; wait for it to move.
					continue;
				}

				const caseOnly =
					current.path !== job.targetPath &&
					current.path.toLowerCase() === job.targetPath.toLowerCase();
				if (occupant === current || (occupant === null && caseOnly)) {
					// Case-only rename can collide with itself on a case-insensitive
					// file system: go through a temporary name first.
					if (!(await this.moveBatchJobToTemp(job, reserved, token, failures))) {
						acted = true;
						break;
					}
					acted = true;
					break;
				}

				try {
					await this.app.fileManager.renameFile(current, job.targetPath);
					job.currentPath = job.targetPath;
					job.done = true;
					renamed++;
				} catch (error) {
					console.error(
						`Visual Vault Browser: failed to rename ${job.currentPath} -> ${job.targetPath}`,
						error,
					);
					job.error = `${job.sourceName}: could not rename.`;
					failures.push(job.error);
				}
				acted = true;
				break;
			}
			if (acted) continue;

			// No free target: either a foreign item occupies a target (error) or
			// the remaining jobs form a cycle (break it with a temporary name).
			const foreignBlocked = remaining.find((job) => {
				const occupant = this.app.vault.getAbstractFileByPath(job.targetPath);
				if (!occupant) return false;
				const current = this.app.vault.getAbstractFileByPath(job.currentPath);
				if (occupant === current) return false;
				return !remaining.some(
					(other) =>
						other !== job &&
						this.app.vault.getAbstractFileByPath(other.currentPath) === occupant,
				);
			});
			if (foreignBlocked) {
				foreignBlocked.error = `${foreignBlocked.sourceName}: "${foreignBlocked.targetName}" already exists in this folder.`;
				failures.push(foreignBlocked.error);
				continue;
			}

			const first = remaining[0];
			if (!first) break;
			await this.moveBatchJobToTemp(first, reserved, token, failures);
		}

		return renamed;
	}

	private async moveBatchJobToTemp(
		job: BatchRenameJob,
		reserved: Set<string>,
		token: string,
		failures: string[],
	): Promise<boolean> {
		const current = this.app.vault.getAbstractFileByPath(job.currentPath);
		if (!(current instanceof TFile)) {
			job.error = `${job.sourceName}: file no longer exists.`;
			failures.push(job.error);
			return false;
		}

		const folderPath = getParentPath(job.sourcePath);
		const extension = job.extension ? `.${job.extension}` : '';
		let tempPath = '';
		for (let attempt = 0; ; attempt++) {
			const name = `mfb-batch-tmp-${token}-${job.index}-${attempt}${extension}`;
			const candidate = normalizePath(folderPath ? `${folderPath}/${name}` : name);
			if (reserved.has(candidate.toLowerCase())) continue;
			if (this.app.vault.getAbstractFileByPath(candidate)) continue;
			tempPath = candidate;
			break;
		}

		try {
			await this.app.fileManager.renameFile(current, tempPath);
			job.currentPath = tempPath;
			reserved.add(tempPath.toLowerCase());
			return true;
		} catch (error) {
			console.error(`Visual Vault Browser: failed to rename ${job.currentPath} -> ${tempPath}`, error);
			job.error = `${job.sourceName}: could not rename.`;
			failures.push(job.error);
			return false;
		}
	}

	private async trashEntries(entries: BrowserEntry[]): Promise<void> {
		for (const entry of entries) {
			await this.trashEntry(entry);
		}
	}

	private async trashEntry(entry: BrowserEntry): Promise<void> {
		if (this.deletingPaths.has(entry.path)) return;

		const liveEntry = this.app.vault.getAbstractFileByPath(entry.path);
		if (!isBrowserEntry(liveEntry)) return;

		this.deletingPaths.add(entry.path);
		try {
			const removed = await this.app.fileManager.trashFile(liveEntry);
			if (removed) this.deselectPath(entry.path);
		} catch (error) {
			console.error(`Visual Vault Browser: failed to delete ${entry.path}`, error);
			new Notice(`Could not delete "${entry.name}"`);
		} finally {
			this.deletingPaths.delete(entry.path);
		}
	}

	private resolveLiveFolder(path: string): TFolder | null {
		if (!path || path === '/') return this.app.vault.getRoot();
		const entry = this.app.vault.getAbstractFileByPath(path);
		return entry instanceof TFolder ? entry : null;
	}

	private async moveEntriesToFolder(entries: readonly BrowserEntry[], destination: TFolder): Promise<number> {
		const liveDestination = this.resolveLiveFolder(destination.path);
		if (!liveDestination) return 0;

		let moved = 0;
		for (const entry of entries) {
			const liveEntry = this.app.vault.getAbstractFileByPath(entry.path);
			if (!isBrowserEntry(liveEntry)) continue;
			if (liveEntry.parent === liveDestination) continue;
			// Never move a folder into itself or into its own descendant.
			if (liveEntry instanceof TFolder) {
				const destPath = liveDestination.path === '/' ? '' : liveDestination.path;
				if (destPath === liveEntry.path || destPath.startsWith(`${liveEntry.path}/`)) continue;
			}

			const newPath = getAvailableFilePath(this.app.vault, liveDestination, liveEntry.name);
			if (newPath === liveEntry.path) continue;

			try {
				await this.app.fileManager.renameFile(liveEntry, newPath);
				moved++;
			} catch (error) {
				console.error(`Visual Vault Browser: failed to move ${entry.path} -> ${newPath}`, error);
				new Notice(`Could not move "${liveEntry.name}"`);
			}
		}
		return moved;
	}

	private getInternalDragManager(): InternalDragManager | null {
		const app = this.app as typeof this.app & { dragManager?: InternalDragManager };
		return app.dragManager ?? null;
	}

	/**
	 * Obsidian's drag manager attaches a permanent, anonymous dragstart listener
	 * to the element. Attach it once per tile and dispatch to the tile's current
	 * binding so recycled tiles always drag their current entry.
	 */
	private ensureTileDragBinding(tile: HTMLElement): void {
		if (this.dragBoundTiles.has(tile)) return;
		const dragManager = this.getInternalDragManager();
		const handleDrag = dragManager?.handleDrag;
		if (!dragManager || !handleDrag) return;
		this.dragBoundTiles.add(tile);
		handleDrag.call(dragManager, tile, (event) => {
			const entry = this.tileBindings.get(tile)?.entry;
			if (!entry) return null;
			return entry instanceof TFolder
				? this.dragFolderWithManager(event, entry, tile)
				: this.dragFileWithManager(event, entry, tile);
		});
	}

	private dragFileWithManager(
		event: DragEvent,
		file: TFile,
		tile: HTMLElement,
	): InternalDragData | null {
		const dragManager = this.getInternalDragManager();
		const dragFile = dragManager?.dragFile;
		if (!dragManager || !dragFile) return null;
		if (!this.beginTileDrag(event, file.path, 'file', tile)) {
			event.preventDefault();
			return null;
		}
		const entries = this.getDraggedLiveEntries(file.path);
		const dragPaths = entries.length > 0 ? entries.map((entry) => entry.path) : [file.path];
		this.setDragTransferData(event.dataTransfer, dragPaths, file.path, 'file');
		if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
		// Hand the whole selection to Obsidian's drag system so external
		// targets (File Explorer, editor, canvas) receive every dragged
		// entry. Our MIME payload stays available for in-plugin targets.
		if (entries.length > 1 && dragManager.dragFiles) {
			return dragManager.dragFiles.call(dragManager, event, entries);
		}
		return dragFile.call(dragManager, event, file);
	}

	private dragFolderWithManager(
		event: DragEvent,
		folder: TFolder,
		tile: HTMLElement,
	): InternalDragData | null {
		const dragManager = this.getInternalDragManager();
		const dragFiles = dragManager?.dragFiles;
		if (!dragManager || !dragFiles) return null;
		if (!this.beginTileDrag(event, folder.path, 'folder', tile)) {
			event.preventDefault();
			return null;
		}
		const entries = this.getDraggedLiveEntries(folder.path);
		const dragPaths = entries.length > 0 ? entries.map((entry) => entry.path) : [folder.path];
		this.setDragTransferData(event.dataTransfer, dragPaths, folder.path, 'folder');
		if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
		// A single folder stays plugin-only (reorder / cross-tab move); a
		// multi-selection is handed to Obsidian so external targets receive it.
		if (entries.length > 1) {
			return dragFiles.call(dragManager, event, entries);
		}
		return null;
	}

	private attachFileDrag(tile: HTMLElement, file: TFile): void {
		const dragManager = this.getInternalDragManager();

		// Use Obsidian's internal drag manager when available so drops on the
		// File Explorer, editor, canvas and tabs behave like native file drags.
		if (dragManager?.handleDrag && dragManager.dragFile) {
			this.ensureTileDragBinding(tile);
			tile.draggable = true;
			return;
		}

		tile.draggable = true;
		this.addTileListener(tile, tile, 'dragstart', (event) => {
			const drag = event as DragEvent;
			if (!this.beginTileDrag(drag, file.path, 'file', tile)) {
				drag.preventDefault();
				return;
			}
			const dataTransfer = drag.dataTransfer;
			if (!dataTransfer) return;
			const dragPaths = this.getDraggedSourcePaths(file.path);
			this.setDragTransferData(dataTransfer, dragPaths, file.path, 'file');
			dataTransfer.setData('text/plain', dragPaths.join('\n'));
			dataTransfer.effectAllowed = 'move';
		});
	}

	private attachFolderDrag(tile: HTMLElement, folder: TFolder): void {
		const dragManager = this.getInternalDragManager();

		if (dragManager?.handleDrag && dragManager.dragFiles) {
			this.ensureTileDragBinding(tile);
			tile.draggable = true;
			return;
		}

		tile.draggable = true;
		this.addTileListener(tile, tile, 'dragstart', (event) => {
			const drag = event as DragEvent;
			if (!this.beginTileDrag(drag, folder.path, 'folder', tile)) {
				drag.preventDefault();
				return;
			}
			const dataTransfer = drag.dataTransfer;
			if (!dataTransfer) return;
			const dragPaths = this.getDraggedSourcePaths(folder.path);
			this.setDragTransferData(dataTransfer, dragPaths, folder.path, 'folder');
			dataTransfer.effectAllowed = 'move';
		});
	}

	private getDraggedSourcePaths(sourcePath: string): string[] {
		const state = this.tileDrag;
		if (state && state.sourcePath === sourcePath && state.sourcePaths.length > 0) {
			return [...state.sourcePaths];
		}
		if (this.selectedPaths.has(sourcePath) && this.selectedPaths.size > 1) {
			const paths = this.entries
				.map((entry) => entry.path)
				.filter((path) => this.selectedPaths.has(path));
			if (paths.includes(sourcePath)) return paths;
		}
		return [sourcePath];
	}

	private getDraggedLiveEntries(sourcePath: string): BrowserEntry[] {
		const entries: BrowserEntry[] = [];
		for (const path of this.getDraggedSourcePaths(sourcePath)) {
			const entry = this.app.vault.getAbstractFileByPath(path);
			if (isBrowserEntry(entry)) entries.push(entry);
		}
		return entries;
	}

	private setDragTransferData(
		dataTransfer: DataTransfer | null,
		paths: string[],
		primaryPath: string,
		kind: TileDragKind,
	): void {
		if (!dataTransfer) return;
		const payload: EntriesDragPayload = { paths, primary: primaryPath, kind };
		activeEntriesDragPayload = payload;
		dataTransfer.setData(MFB_ENTRIES_DRAG_TYPE, JSON.stringify(payload));
		dataTransfer.setData(kind === 'folder' ? MFB_FOLDER_DRAG_TYPE : MFB_FILE_DRAG_TYPE, primaryPath);
	}

	/**
	 * Starts a native drag that may either reorder the tile inside this grid or
	 * keep its regular meaning (move a file into a folder / another drop target).
	 * The final action is decided on drop.
	 */
	private beginTileDrag(
		event: DragEvent,
		sourcePath: string,
		sourceKind: TileDragKind,
		sourceTile: HTMLElement,
	): boolean {
		// Dragging from the checkbox or delete button never starts a tile drag.
		if (this.checkboxDragBlock) return false;
		if (
			event.target instanceof Element &&
			event.target.closest('.mfb-checkbox, .mfb-delete')
		) {
			return false;
		}

		const live = this.app.vault.getAbstractFileByPath(sourcePath);
		if (!isBrowserEntry(live) || getParentPath(live.path) !== this.folderPath) return false;
		if (this.tileDrag) this.finishTileDrag();

		// Dragging a selected tile drags the whole selection (in grid order).
		// Dragging an unselected tile keeps the old single-tile behavior.
		const sourcePaths =
			this.selectedPaths.has(sourcePath) && this.selectedPaths.size > 1
				? this.entries.map((entry) => entry.path).filter((path) => this.selectedPaths.has(path))
				: [sourcePath];
		if (!sourcePaths.includes(sourcePath)) sourcePaths.push(sourcePath);
		if (sourcePaths.length === 1) this.selectOnly(sourcePath);

		const doc = this.containerEl.ownerDocument;
		const win = doc.defaultView ?? window;
		const state: TileDragState = {
			sourcePath,
			sourcePaths,
			sourceKind,
			sourceTile,
			targetPath: null,
			targetTile: null,
			placement: null,
			folderTargetPath: null,
			folderTargetTile: null,
			lastX: event.clientX,
			lastY: event.clientY,
			autoScrollFrame: null,
			autoScrollSpeed: 0,
			onKeyDown: () => undefined,
			onBlur: () => undefined,
		};
		state.onKeyDown = (keyEvent) => {
			if (keyEvent.key !== 'Escape') return;
			this.finishTileDrag();
		};
		state.onBlur = () => this.finishTileDrag();

		this.tileDrag = state;
		doc.addEventListener('keydown', state.onKeyDown, true);
		win.addEventListener('blur', state.onBlur);

		// Apply the visual state one frame later so the browser captures the
		// native drag image before the source tiles fade out.
		win.requestAnimationFrame(() => {
			if (this.tileDrag !== state) return;
			for (const path of state.sourcePaths) {
				this.tiles.get(path)?.addClass('is-reorder-dragging');
			}
			this.contentEl.addClass('is-reordering');
		});
		return true;
	}

	private finishTileDrag(): void {
		const state = this.tileDrag;
		if (!state) return;
		this.tileDrag = null;

		const doc = this.containerEl.ownerDocument;
		const win = doc.defaultView ?? window;
		doc.removeEventListener('keydown', state.onKeyDown, true);
		win.removeEventListener('blur', state.onBlur);
		this.stopTileDragAutoScroll(state);

		for (const path of state.sourcePaths) {
			const tile = this.tiles.get(path);
			tile?.removeClass('is-reorder-dragging');
			tile?.removeClass('is-reorder-pinned');
		}
		this.contentEl.removeClass('is-reordering');
		this.clearDragTargetVisuals(state);

		// Drop pinned source tiles that are outside the virtual window again.
		if (this.isOpen && this.virtualActive && this.gridEl) this.renderVirtualWindow();

		activeEntriesDragPayload = null;

		// Safety net: cross-tab drops can move files before/without this view
		// seeing a vault rename in time. Drop entries whose current path is no
		// longer inside the viewed folder after the drop handler finishes.
		win.setTimeout(() => {
			if (!this.isOpen) return;
			const stale = this.entries.filter((entry) => getParentPath(entry.path) !== this.folderPath);
			for (const entry of stale) this.removeEntry(entry.path, entry);
		}, 0);
	}

	private isTileDragSourceAlive(state: TileDragState): boolean {
		const source = this.app.vault.getAbstractFileByPath(state.sourcePath);
		return isBrowserEntry(source) && getParentPath(source.path) === this.folderPath;
	}

	private attachGridDnD(grid: HTMLElement): void {
		grid.addEventListener('dragenter', (event) => this.handleGridDragOver(event));
		grid.addEventListener('dragover', (event) => this.handleGridDragOver(event));
		grid.addEventListener('dragleave', (event) => this.handleGridDragLeave(event));
		grid.addEventListener('drop', (event) => this.handleGridDrop(event));
	}

	private handleGridDragOver(event: DragEvent): void {
		const state = this.tileDrag;
		if (!this.isOpen || !state) return;

		state.lastX = event.clientX;
		state.lastY = event.clientY;
		if (!this.isTileDragSourceAlive(state)) {
			this.finishTileDrag();
			return;
		}

		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
		this.updateTileDragTarget(state);
		this.updateTileDragAutoScroll(state);
	}

	private handleGridDragLeave(event: DragEvent): void {
		const state = this.tileDrag;
		const grid = this.gridEl;
		if (!state || !grid) return;

		const related = event.relatedTarget;
		if (related instanceof Node && grid.contains(related)) return;
		if (related === null) {
			// Chromium may report a null relatedTarget when a tile is swapped
			// under the pointer by virtualization; only a real exit counts.
			const rect = grid.getBoundingClientRect();
			if (
				state.lastX >= rect.left &&
				state.lastX <= rect.right &&
				state.lastY >= rect.top &&
				state.lastY <= rect.bottom
			) {
				return;
			}
		}

		// Left the grid: stop autoscroll and hide indicators, but keep the drag
		// state alive — dropping on the tab header or outside the view is valid.
		state.autoScrollSpeed = 0;
		this.stopTileDragAutoScroll(state);
		this.clearDragTargetVisuals(state);
	}

	private handleGridDrop(event: DragEvent): void {
		const state = this.tileDrag;
		if (!state) return;

		state.lastX = event.clientX;
		state.lastY = event.clientY;
		this.updateTileDragTarget(state);

		event.preventDefault();
		event.stopPropagation();

		const { sourcePaths, targetPath, placement, folderTargetPath } = state;
		const folderTarget = folderTargetPath ? this.resolveLiveFolder(folderTargetPath) : null;

		this.finishTileDrag();

		if (folderTargetPath) {
			if (folderTarget instanceof TFolder) {
				const entries = sourcePaths
					.map((path) => this.app.vault.getAbstractFileByPath(path))
					.filter(isBrowserEntry)
					.filter((entry) => !(entry instanceof TFolder && entry.path === folderTargetPath));
				if (entries.length > 0) {
					void this.moveEntriesToFolder(entries, folderTarget);
				}
			}
			return;
		}

		if (targetPath && placement) {
			this.applyCustomReorderBlock(sourcePaths, targetPath, placement === 'after');
		}
	}

	private updateTileDragTarget(state: TileDragState): void {
		const grid = this.gridEl;
		if (!grid) return;
		const doc = this.containerEl.ownerDocument;
		const element = doc.elementFromPoint(state.lastX, state.lastY);
		const candidate = element instanceof Element ? element.closest<HTMLElement>('.mfb-tile') : null;
		const candidateInGrid = candidate !== null && grid.contains(candidate) ? candidate : null;

		let result = EMPTY_DRAG_TARGET;
		if (candidateInGrid) {
			if (candidateInGrid === this.parentTile && this.parentFolder) {
				// The whole `..` tile is a drop target: move the dragged entries
				// one level up into the parent folder.
				result = {
					targetTile: null,
					targetPath: null,
					placement: null,
					folderTile: candidateInGrid,
					folderPath: this.parentFolder.path,
				};
			} else {
				const path = candidateInGrid.dataset.path;
				if (
					path &&
					!state.sourcePaths.includes(path) &&
					this.tiles.get(path) === candidateInGrid &&
					!candidateInGrid.classList.contains('is-reorder-pinned')
				) {
					result = this.resolveDragTileTarget(candidateInGrid, path, state);
				}
				// Hovering a dragged tile clears the target.
			}
		} else {
			const body = this.getBodyEl();
			const overBody = element instanceof Node && body !== null && body.contains(element);
			if (overBody) result = this.resolveEmptyAreaTarget(state, grid);
		}

		const unchanged =
			state.targetTile === result.targetTile &&
			state.targetPath === result.targetPath &&
			state.placement === result.placement &&
			state.folderTargetTile === result.folderTile &&
			state.folderTargetPath === result.folderPath;
		if (unchanged) return;

		this.clearDragTargetVisuals(state);
		state.targetTile = result.targetTile;
		state.targetPath = result.targetPath;
		state.placement = result.placement;
		state.folderTargetTile = result.folderTile;
		state.folderTargetPath = result.folderPath;

		if (result.targetTile && result.placement) {
			result.targetTile.addClass(
				result.placement === 'before' ? 'is-reorder-before' : 'is-reorder-after',
			);
		}
		if (result.folderTile) result.folderTile.addClass('is-drag-over');
	}

	private resolveDragTileTarget(
		tile: HTMLElement,
		path: string,
		state: TileDragState,
	): ResolvedDragTarget {
		const rect = tile.getBoundingClientRect();
		const isFolder = tile.dataset.kind === 'folder';

		if (isFolder) {
			// Edges insert before/after the folder, the centre moves the dragged
			// entries (files and/or folders) into it.
			const band = Math.min(Math.max(rect.width * 0.25, 24), rect.width * 0.4);
			if (state.lastX < rect.left + band) {
				return { targetTile: tile, targetPath: path, placement: 'before', folderTile: null, folderPath: null };
			}
			if (state.lastX > rect.right - band) {
				return { targetTile: tile, targetPath: path, placement: 'after', folderTile: null, folderPath: null };
			}
			return { targetTile: null, targetPath: null, placement: null, folderTile: tile, folderPath: path };
		}

		return {
			targetTile: tile,
			targetPath: path,
			placement: state.lastX < rect.left + rect.width / 2 ? 'before' : 'after',
			folderTile: null,
			folderPath: null,
		};
	}

	private resolveEmptyAreaTarget(state: TileDragState, grid: HTMLElement): ResolvedDragTarget {
		let nearestTile: HTMLElement | null = null;
		let nearestPath: string | null = null;
		let nearestDistance = Infinity;
		let maxBottom = -Infinity;

		for (const [path, tile] of this.tiles) {
			if (state.sourcePaths.includes(path) || !grid.contains(tile)) continue;
			if (tile.classList.contains('is-reorder-pinned')) continue;
			const rect = tile.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) continue;
			if (rect.bottom > maxBottom) maxBottom = rect.bottom;

			const dx = Math.max(rect.left - state.lastX, 0, state.lastX - rect.right);
			const dy = Math.max(rect.top - state.lastY, 0, state.lastY - rect.bottom);
			const distance = dx * dx + dy * dy;
			if (distance < nearestDistance) {
				nearestDistance = distance;
				nearestTile = tile;
				nearestPath = path;
			}
		}

		if (!nearestTile || !nearestPath) return EMPTY_DRAG_TARGET;

		if (state.lastY > maxBottom) {
			// Empty space below the last row: append to the end of the folder.
			for (let index = this.entries.length - 1; index >= 0; index--) {
				const entry = this.entries[index];
				if (!entry || state.sourcePaths.includes(entry.path)) continue;
				const tile = this.tiles.get(entry.path);
				if (tile && grid.contains(tile)) {
					return { targetTile: tile, targetPath: entry.path, placement: 'after', folderTile: null, folderPath: null };
				}
			}
			return EMPTY_DRAG_TARGET;
		}

		return this.resolveDragTileTarget(nearestTile, nearestPath, state);
	}

	private clearDragTargetVisuals(state: TileDragState): void {
		if (state.targetTile) {
			state.targetTile.removeClass('is-reorder-before');
			state.targetTile.removeClass('is-reorder-after');
		}
		state.folderTargetTile?.removeClass('is-drag-over');
		state.targetTile = null;
		state.targetPath = null;
		state.placement = null;
		state.folderTargetTile = null;
		state.folderTargetPath = null;
	}

	private updateTileDragAutoScroll(state: TileDragState): void {
		const win = this.containerEl.ownerDocument.defaultView ?? window;
		const body = this.getBodyEl();
		let speed = 0;

		if (body && body.scrollHeight > body.clientHeight) {
			const rect = body.getBoundingClientRect();
			if (state.lastY < rect.top + REORDER_AUTOSCROLL_EDGE_PX) {
				const ratio =
					(rect.top + REORDER_AUTOSCROLL_EDGE_PX - state.lastY) / REORDER_AUTOSCROLL_EDGE_PX;
				speed = -Math.max(1, Math.ceil(ratio * REORDER_AUTOSCROLL_MAX_PX));
			} else if (state.lastY > rect.bottom - REORDER_AUTOSCROLL_EDGE_PX) {
				const ratio =
					(state.lastY - (rect.bottom - REORDER_AUTOSCROLL_EDGE_PX)) / REORDER_AUTOSCROLL_EDGE_PX;
				speed = Math.max(1, Math.ceil(ratio * REORDER_AUTOSCROLL_MAX_PX));
			}
			speed = Math.max(-REORDER_AUTOSCROLL_MAX_PX, Math.min(REORDER_AUTOSCROLL_MAX_PX, speed));
		}
		state.autoScrollSpeed = speed;

		if (speed === 0) {
			this.stopTileDragAutoScroll(state);
			return;
		}
		if (state.autoScrollFrame !== null) return;

		const step = () => {
			if (this.tileDrag !== state) {
				state.autoScrollFrame = null;
				return;
			}
			const bodyEl = this.getBodyEl();
			if (bodyEl && state.autoScrollSpeed !== 0) {
				const before = bodyEl.scrollTop;
				bodyEl.scrollTop += state.autoScrollSpeed;
				if (bodyEl.scrollTop !== before) this.updateTileDragTarget(state);
			}
			state.autoScrollFrame = win.requestAnimationFrame(step);
		};
		state.autoScrollFrame = win.requestAnimationFrame(step);
	}

	private stopTileDragAutoScroll(state: TileDragState): void {
		if (state.autoScrollFrame === null) return;
		const win = this.containerEl.ownerDocument.defaultView ?? window;
		win.cancelAnimationFrame(state.autoScrollFrame);
		state.autoScrollFrame = null;
	}

	private hasFileDrag(event: DragEvent): boolean {
		const dataTransfer = event.dataTransfer;
		if (!dataTransfer) return false;
		if (this.tileDrag) return false;
		if (
			dataTransfer.types.includes(MFB_FILE_DRAG_TYPE) ||
			dataTransfer.types.includes(MFB_FOLDER_DRAG_TYPE) ||
			dataTransfer.types.includes(MFB_ENTRIES_DRAG_TYPE)
		) {
			return true;
		}

		const dragData = this.getInternalDragManager()?.draggable;
		if (dragData?.type === 'file') return dragData.file instanceof TFile;
		if (dragData?.type === 'files' && Array.isArray(dragData.files)) {
			return dragData.files.some((entry) => isBrowserEntry(entry as TAbstractFile | null));
		}
		return false;
	}

	private getDraggedFile(event: DragEvent): TFile | null {
		const dragData = this.getInternalDragManager()?.draggable;
		if (dragData?.type === 'file' && dragData.file instanceof TFile) return dragData.file;

		const path = event.dataTransfer?.getData(MFB_FILE_DRAG_TYPE);
		if (!path) return null;
		const file = this.app.vault.getAbstractFileByPath(path);
		return file instanceof TFile ? file : null;
	}

	private readEntriesDragPayload(event: DragEvent): EntriesDragPayload | null {
		const dataTransfer = event.dataTransfer;
		const raw = dataTransfer?.getData(MFB_ENTRIES_DRAG_TYPE);
		let payload: EntriesDragPayload | null = null;
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as unknown;
				if (isRecord(parsed)) {
					const paths = Array.isArray(parsed.paths)
						? parsed.paths.filter((value): value is string => typeof value === 'string')
						: [];
					const primary = typeof parsed.primary === 'string' ? parsed.primary : paths[0] ?? '';
					const rawKind = parsed.kind;
					const kind: EntriesDragPayload['kind'] =
						rawKind === 'folder' ? 'folder-only' : rawKind === 'mixed' ? 'mixed' : 'file';
					if (paths.length === 0 && primary) paths.push(primary);
					if (paths.length > 0) payload = { paths, primary, kind };
				}
			} catch {
				payload = null;
			}
		}
		// During `dragenter`/`dragover` Chromium hides `getData()` (protected mode),
		// so fall back to the payload remembered at dragstart for our own drags.
		if (!payload && dataTransfer?.types.includes(MFB_ENTRIES_DRAG_TYPE)) {
			payload = activeEntriesDragPayload;
		}
		if (!payload) return null;

		const paths = [...payload.paths];
		const primary = payload.primary || paths[0] || '';
		if (paths.length === 0 && primary) paths.push(primary);
		if (paths.length === 0) return null;

		let kind = payload.kind;
		// Detect mixed selections from live entries when possible.
		if (kind === 'file' || kind === 'folder-only') {
			let hasFile = false;
			let hasFolder = false;
			for (const path of paths) {
				const entry = this.app.vault.getAbstractFileByPath(path);
				if (entry instanceof TFile) hasFile = true;
				else if (entry instanceof TFolder) hasFolder = true;
				if (hasFile && hasFolder) break;
			}
			if (hasFile && hasFolder) kind = 'mixed';
			else if (hasFolder && !hasFile) kind = 'folder-only';
			else if (hasFile) kind = 'file';
		}
		return { paths, primary, kind };
	}

	private getDraggedEntries(event: DragEvent): BrowserEntry[] {
		const payload = this.readEntriesDragPayload(event);
		if (payload && payload.paths.length > 0) {
			const entries: BrowserEntry[] = [];
			for (const path of payload.paths) {
				const entry = this.app.vault.getAbstractFileByPath(path);
				if (isBrowserEntry(entry)) entries.push(entry);
			}
			if (entries.length > 0) return entries;
		}
		// Native multi-item drags from Obsidian's File Explorer.
		const dragData = this.getInternalDragManager()?.draggable;
		if (dragData?.type === 'files' && Array.isArray(dragData.files)) {
			const entries = dragData.files.filter((entry): entry is BrowserEntry =>
				isBrowserEntry(entry as TAbstractFile | null),
			);
			if (entries.length > 0) return entries;
		}
		const single = this.getDraggedFile(event);
		return single ? [single] : [];
	}

	private getMovableDraggedEntries(event: DragEvent, destination: TFolder): BrowserEntry[] {
		return this.getDraggedEntries(event).filter((entry) => {
			if (entry.parent === destination) return false;
			if (entry instanceof TFolder) {
				const destPath = destination.path === '/' ? '' : destination.path;
				if (destPath === entry.path || destPath.startsWith(`${entry.path}/`)) return false;
			}
			return true;
		});
	}

	private attachDropTarget(
		target: HTMLElement,
		getDestination: () => TFolder | null,
		setHighlight: (active: boolean) => void,
		permanent: boolean,
		options: { ignoreNestedFolderTiles?: boolean; stopPropagation?: boolean } = {},
	): void {
		let highlighted = false;
		const setActive = (active: boolean) => {
			if (highlighted === active) return;
			highlighted = active;
			setHighlight(active);
		};

		const onDragOver = (event: DragEvent) => {
			if (!this.isOpen) return;
			if (options.ignoreNestedFolderTiles && isWithinFolderTile(event.target)) {
				// The folder tile has its own highlight; don't keep the parent lit.
				setActive(false);
				return;
			}
			if (!this.hasFileDrag(event)) {
				setActive(false);
				return;
			}

			const destination = getDestination();
			if (!destination) {
				setActive(false);
				return;
			}

			const movable = this.getMovableDraggedEntries(event, destination);
			if (movable.length === 0) {
				setActive(false);
				if (options.stopPropagation) event.stopPropagation();
				return;
			}

			event.preventDefault();
			if (options.stopPropagation) event.stopPropagation();
			if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
			setActive(true);
		};

		const onDragLeave = (event: DragEvent) => {
			const related = event.relatedTarget;
			if (related instanceof Node && target.contains(related)) return;
			setActive(false);
		};

		const onDrop = (event: DragEvent) => {
			if (options.ignoreNestedFolderTiles && isWithinFolderTile(event.target)) {
				setActive(false);
				return;
			}
			if (!this.hasFileDrag(event)) {
				setActive(false);
				return;
			}

			const destination = getDestination();
			const movable = destination ? this.getMovableDraggedEntries(event, destination) : [];
			if (!destination || movable.length === 0) {
				setActive(false);
				if (options.stopPropagation) event.stopPropagation();
				return;
			}

			event.preventDefault();
			event.stopPropagation();
			setActive(false);

			void this.moveEntriesToFolder(movable, destination);
		};

		if (permanent) {
			this.registerDomEvent(target, 'dragenter', (event) => onDragOver(event));
			this.registerDomEvent(target, 'dragover', (event) => onDragOver(event));
			this.registerDomEvent(target, 'dragleave', (event) => onDragLeave(event));
			this.registerDomEvent(target, 'drop', (event) => onDrop(event));
		} else {
			this.addTileListener(target, target, 'dragenter', (event) =>
				onDragOver(event as DragEvent),
			);
			this.addTileListener(target, target, 'dragover', (event) =>
				onDragOver(event as DragEvent),
			);
			this.addTileListener(target, target, 'dragleave', (event) =>
				onDragLeave(event as DragEvent),
			);
			this.addTileListener(target, target, 'drop', (event) => onDrop(event as DragEvent));
		}
	}

	private renderBreadcrumbs(parent: HTMLElement, folder: TFolder | null): void {
		const crumbs = parent.createDiv({ cls: 'mfb-breadcrumbs' });
		const path = folder ? folder.path : this.folderPath;
		const segments = path.split('/').filter(Boolean);
		const rootLabel = this.app.vault.getName() || 'Vault';
		const currentLabel = segments.length > 0 ? segments[segments.length - 1] ?? rootLabel : rootLabel;
		const fullPath = segments.length > 0 ? `${rootLabel}/${segments.join('/')}` : rootLabel;

		// Compact, always single-line trigger: breadcrumbs never wrap or grow the
		// header in their inactive state. The full trail opens as an overlay on
		// hover/focus so it doesn't shift the grid either.
		const trigger = crumbs.createEl('button', {
			cls: 'mfb-crumb mfb-breadcrumbs-trigger',
			attr: {
				type: 'button',
				title: fullPath,
				'aria-label': `Current folder: ${currentLabel}. Show full path`,
			},
		});
		setIcon(trigger.createSpan({ cls: 'mfb-breadcrumbs-icon' }), 'folder');
		trigger.createSpan({ cls: 'mfb-breadcrumbs-label', text: currentLabel });
		setIcon(trigger.createSpan({ cls: 'mfb-crumb-chevron' }), 'chevron-down');

		const trail = crumbs.createDiv({ cls: 'mfb-breadcrumbs-trail' });

		const root = trail.createEl('button', {
			cls: 'mfb-crumb',
			text: rootLabel,
			attr: { type: 'button' },
		});
		if (segments.length === 0) {
			root.addClass('is-current');
		} else {
			root.addEventListener('click', () => this.setFolder(''));
		}

		let accumulated = '';
		segments.forEach((segment, index) => {
			trail.createSpan({ cls: 'mfb-crumb-separator', text: '/' });
			accumulated = accumulated ? `${accumulated}/${segment}` : segment;

			const crumb = trail.createEl('button', {
				cls: 'mfb-crumb',
				text: segment,
				attr: { type: 'button' },
			});

			if (index === segments.length - 1) {
				crumb.addClass('is-current');
			} else {
				const target = accumulated;
				crumb.addEventListener('click', () => this.setFolder(target));
			}
		});
	}

	private createTile(entry: BrowserEntry): HTMLDivElement {
		const tile = createDiv({ cls: 'mfb-tile' });
		this.bindTile(tile, entry);
		return tile;
	}

	private acquireTile(entry: BrowserEntry): HTMLElement {
		if (this.virtualActive) return this.acquireVirtualTile(entry);
		const pooled = this.tilePool.pop();
		if (!pooled) return this.createTile(entry);
		this.bindTile(pooled, entry);
		return pooled;
	}

	/** Reuses an attached virtual slot, rebinding its contents in place. */
	private acquireVirtualTile(entry: BrowserEntry): HTMLElement {
		const grid = this.gridEl;
		let tile = this.virtualSpareTiles.pop();
		if (!tile) {
			tile = createDiv({ cls: 'mfb-tile' });
			this.virtualSlots.push(tile);
			grid?.appendChild(tile);
		}
		this.bindTile(tile, entry);
		return tile;
	}

	private releaseTile(tile: HTMLElement): void {
		if (this.virtualActive && this.virtualSlots.includes(tile)) {
			this.parkVirtualTile(tile);
			return;
		}
		this.unbindTile(tile);
		tile.remove();
		// Drop the old subtree so detached pooled tiles keep no stale media.
		tile.empty();
		if (this.tilePool.length < MAX_TILE_POOL_SIZE) this.tilePool.push(tile);
	}

	private parkVirtualTile(tile: HTMLElement): void {
		this.unbindTile(tile);
		tile.empty();
		tile.className = 'mfb-virtual-spare';
		tile.removeAttribute('style');
		tile.style.display = 'none';
		if (!this.virtualSpareTiles.includes(tile)) this.virtualSpareTiles.push(tile);
	}

	private bindTile(tile: HTMLElement, entry: BrowserEntry): void {
		this.unbindTile(tile);
		tile.className = 'mfb-tile';
		tile.removeAttribute('title');
		tile.removeAttribute('style');
		tile.draggable = false;
		delete tile.dataset.path;
		delete tile.dataset.kind;
		delete tile.dataset.name;
		delete tile.dataset.mtime;
		delete tile.dataset.size;
		tile.empty();

		const binding: TileBinding = { entry, controller: new AbortController() };
		this.tileBindings.set(tile, binding);
		if (entry instanceof TFolder) {
			this.populateFolderTile(tile, entry);
		} else {
			this.populateFileTile(tile, entry);
		}
		this.appendSelectionCheckbox(tile, entry);
		if (this.selectedPaths.has(entry.path)) tile.addClass('is-selected');
		if (this.plugin.isCutPath(entry.path)) tile.addClass('is-cut');
	}

	private unbindTile(tile: HTMLElement): void {
		const binding = this.tileBindings.get(tile);
		if (binding) {
			this.tileBindings.delete(tile);
			binding.controller.abort();
		}
		this.cleanupTileMedia(tile);
		this.stopTileVideo(tile);
	}

	/** Registers an event listener that is removed when the tile is recycled. */
	private addTileListener(
		tile: HTMLElement,
		target: EventTarget,
		type: string,
		listener: EventListenerOrEventListenerObject,
	): void {
		const signal = this.tileBindings.get(tile)?.controller.signal;
		if (signal) {
			target.addEventListener(type, listener, { signal });
		} else {
			target.addEventListener(type, listener);
		}
	}

	private appendSelectionCheckbox(tile: HTMLElement, entry: BrowserEntry): void {
		const checkbox = tile.createEl('input', {
			cls: 'mfb-checkbox',
			attr: {
				type: 'checkbox',
				draggable: 'false',
				'aria-label': `Select ${entry.name}`,
				title: 'Select',
			},
		});
		checkbox.checked = this.selectedPaths.has(entry.path);

		// Keep checkbox interactions away from the tile: they must not open the
		// file/folder, start a tile drag or reset the multi-selection.
		this.addTileListener(tile, checkbox, 'mousedown', (event) => {
			this.checkboxDragBlock = true;
			event.stopPropagation();
		});
		this.addTileListener(tile, checkbox, 'dragstart', (event) => {
			event.preventDefault();
			event.stopPropagation();
		});
		this.addTileListener(tile, checkbox, 'dblclick', (event) => event.stopPropagation());
		this.addTileListener(tile, checkbox, 'click', (event) => {
			event.stopPropagation();
			const click = event as MouseEvent;
			if (click.shiftKey) {
				this.selectRange(entry.path);
			} else {
				this.toggleSelection(entry.path);
			}
		});

		tile.prepend(checkbox);
	}

	private createParentTile(parent: TFolder): HTMLDivElement {
		const tile = createDiv({
			cls: 'mfb-tile mfb-folder-tile mfb-parent-tile',
			title: 'Parent folder',
		});
		tile.dataset.path = parent.path;
		tile.dataset.kind = 'folder';
		tile.dataset.name = '..';
		tile.dataset.mtime = '0';
		tile.dataset.size = '0';
		tile.draggable = false;

		const thumb = tile.createDiv({ cls: 'mfb-thumb' });
		const fallback = thumb.createDiv({ cls: 'mfb-fallback mfb-folder-fallback' });
		const icon = fallback.createDiv({ cls: 'mfb-file-icon' });
		setIcon(icon, 'folder');

		tile.createDiv({ cls: 'mfb-name', text: '..' });

		tile.addEventListener('click', (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.setFolder(parent.path);
		});
		tile.addEventListener('dragstart', (event) => {
			event.preventDefault();
			event.stopPropagation();
		});

		// Works as a drop target for files and folders from this grid, other
		// browser tabs and Obsidian/OS drags; it has no checkbox, context menu,
		// delete button or drag handlers, so it can never be selected or dragged.
		this.attachDropTarget(
			tile,
			() => this.parentFolder,
			(active) => tile.toggleClass('is-drag-over', active),
			false,
		);

		return tile;
	}

	private populateFolderTile(tile: HTMLElement, folder: TFolder): void {
		tile.addClass('mfb-folder-tile');
		tile.title = folder.name;
		tile.dataset.path = folder.path;
		tile.dataset.kind = 'folder';
		tile.dataset.name = folder.name;
		tile.dataset.mtime = '0';
		tile.dataset.size = '0';

		const thumb = tile.createDiv({ cls: 'mfb-thumb' });
		const fallback = thumb.createDiv({ cls: 'mfb-fallback mfb-folder-fallback' });
		const icon = fallback.createDiv({ cls: 'mfb-file-icon' });
		setIcon(icon, 'folder');

		tile.createDiv({ cls: 'mfb-name', text: truncateFileName(folder.name) });
		this.appendDeleteButton(tile, folder);

		this.attachFolderDrag(tile, folder);

		this.attachDropTarget(
			tile,
			() => folder,
			(active) => tile.toggleClass('is-drag-over', active),
			false,
		);

		this.addTileListener(tile, tile, 'mousedown', (event) => {
			const mouse = event as MouseEvent;
			if (mouse.button !== 0) return;
			if (mouse.shiftKey || mouse.ctrlKey || mouse.metaKey) return;
			// Keep a multi-selection intact on mousedown so a drag can move every
			// selected tile. A plain click still collapses + navigates in the click handler.
			if (this.selectedPaths.size > 1 && this.selectedPaths.has(folder.path)) return;
			this.selectOnly(folder.path);
		});
		this.addTileListener(tile, tile, 'click', (event) => {
			const click = event as MouseEvent;
			if (click.shiftKey) {
				event.preventDefault();
				this.selectRange(folder.path);
				return;
			}
			if (click.ctrlKey || click.metaKey) {
				event.preventDefault();
				this.toggleSelection(folder.path);
				return;
			}
			this.selectOnly(folder.path);
			this.setFolder(folder.path);
		});

		this.attachContextMenu(tile, folder);
	}

	private populateFileTile(tile: HTMLElement, file: TFile): void {
		const ext = file.extension.toLowerCase();
		tile.title = file.name;
		tile.dataset.path = file.path;
		tile.dataset.kind = 'file';
		tile.dataset.name = file.name;
		tile.dataset.mtime = String(file.stat.mtime);
		tile.dataset.size = String(file.stat.size);

		this.addTileListener(tile, tile, 'mousedown', (event) => {
			const mouse = event as MouseEvent;
			if (mouse.button !== 0) return;
			if (mouse.shiftKey || mouse.ctrlKey || mouse.metaKey) return;
			// Keep a multi-selection intact on mousedown so a drag can move every
			// selected tile. A plain click still collapses + opens in the click handler.
			if (this.selectedPaths.size > 1 && this.selectedPaths.has(file.path)) return;
			this.selectOnly(file.path);
		});
		this.addTileListener(tile, tile, 'click', (event) => {
			const click = event as MouseEvent;
			if (click.shiftKey) {
				event.preventDefault();
				this.selectRange(file.path);
				return;
			}
			if (click.ctrlKey || click.metaKey) {
				event.preventDefault();
				this.toggleSelection(file.path);
				return;
			}
			this.selectOnly(file.path);
			void this.plugin.openFile(file, this.leaf);
		});
		this.attachFileDrag(tile, file);
		this.attachContextMenu(tile, file);

		const thumb = tile.createDiv({ cls: 'mfb-thumb' });

		if (IMAGE_EXTENSIONS.has(ext)) {
			this.attachImagePreview(thumb, tile, file);
		} else if (VIDEO_EXTENSIONS.has(ext)) {
			this.attachVideoPreview(thumb, tile, file, ext);
		} else if (ARCHIVE_EXTENSIONS.has(ext)) {
			this.attachArchiveThumbnail(thumb, tile, file, ext);
		} else {
			const fallback = thumb.createDiv({ cls: 'mfb-fallback' });
			const icon = fallback.createDiv({ cls: 'mfb-file-icon' });
			setIcon(icon, iconForExtension(ext));
			fallback.createSpan({ cls: 'mfb-ext', text: ext ? ext.toUpperCase() : 'FILE' });
		}

		tile.createDiv({ cls: 'mfb-name', text: truncateFileName(file.name) });
		this.appendDeleteButton(tile, file);
	}

	private attachImagePreview(
		thumb: HTMLElement,
		tile: HTMLElement,
		file: TFile,
	): void {
		const service = this.plugin.imageThumbnails;
		if (!service || !service.isRasterImage(file)) {
			// SVG is already small vector data and can be shown directly.
			this.registerLazyMedia(tile, () => this.mountOriginalImage(thumb, file));
			return;
		}

		this.registerLazyMedia(tile, () => {
			const controller = new AbortController();
			let disposed = false;
			let cleanup: (() => void) | null = null;
			const mountOriginal = (): void => {
				if (disposed || cleanup || !tile.isConnected) return;
				cleanup = this.mountOriginalImage(thumb, file);
			};

			void service
				.getThumbnail(file, controller.signal)
				.then((url) => {
					if (disposed || !tile.isConnected) return;
					if (!url) {
						// Corrupt/unsupported raster or cache-unavailable fallback:
						// preserve the original preview instead of a blank tile.
						if (!controller.signal.aborted) mountOriginal();
						return;
					}
					const img = thumb.createEl('img', {
						attr: {
							src: url,
							alt: file.name,
							decoding: 'async',
							draggable: 'false',
						},
					});
					cleanup = () => {
						img.removeAttribute('src');
						img.remove();
					};
				})
				.catch(() => {
					if (!disposed && !controller.signal.aborted) mountOriginal();
				});

			return () => {
				disposed = true;
				controller.abort();
				if (cleanup) {
					cleanup();
					cleanup = null;
				}
			};
		});
	}

	private mountOriginalImage(thumb: HTMLElement, file: TFile): () => void {
		const img = thumb.createEl('img', {
			attr: {
				src: this.app.vault.getResourcePath(file),
				alt: file.name,
				loading: 'lazy',
				decoding: 'async',
				draggable: 'false',
			},
		});
		return () => {
			img.removeAttribute('src');
			img.remove();
		};
	}

	private attachVideoPreview(
		thumb: HTMLElement,
		tile: HTMLElement,
		file: TFile,
		ext: string,
	): void {
		// Video tiles show a lightweight placeholder. No <video> element or
		// decoder exists until the pointer actually hovers the tile, and the
		// element is torn down again on leave/dispose.
		const fallback = thumb.createDiv({ cls: 'mfb-fallback mfb-video-fallback' });
		const icon = fallback.createDiv({ cls: 'mfb-file-icon' });
		setIcon(icon, iconForExtension(ext));
		fallback.createSpan({
			cls: 'mfb-ext',
			text: ext ? ext.toUpperCase() : 'VIDEO',
		});

		this.registerLazyMedia(tile, () => {
			let disposed = false;
			let activeVideo: HTMLVideoElement | null = null;

			const stop = (): void => {
				const video = activeVideo;
				if (!video) return;
				activeVideo = null;
				if (this.tileVideoStops.get(tile) === stop) this.tileVideoStops.delete(tile);
				tile.removeClass('is-video-playing');
				video.pause();
				video.removeAttribute('src');
				video.load();
				video.remove();
				fallback.style.display = '';
			};

			const start = (): void => {
				if (disposed || activeVideo) return;
				// Only one video decoder may be active at a time across the view.
				this.stopOtherTileVideos(tile);
				fallback.style.display = 'none';
				const video = thumb.createEl('video', {
					attr: {
						src: this.app.vault.getResourcePath(file),
						preload: 'none',
						playsinline: '',
						draggable: 'false',
					},
				});
				video.muted = true;
				activeVideo = video;
				tile.addClass('is-video-playing');
				this.tileVideoStops.set(tile, stop);
				void video.play().catch(() => undefined);
			};

			this.addTileListener(tile, tile, 'mouseenter', start);
			this.addTileListener(tile, tile, 'mouseleave', stop);
			if (tile.matches(':hover')) start();

			return () => {
				disposed = true;
				tile.removeEventListener('mouseenter', start);
				tile.removeEventListener('mouseleave', stop);
				stop();
			};
		});
	}

	private attachArchiveThumbnail(
		thumb: HTMLElement,
		tile: HTMLElement,
		file: TFile,
		ext: string,
	): void {
		const fallback = thumb.createDiv({ cls: 'mfb-fallback' });
		const icon = fallback.createDiv({ cls: 'mfb-file-icon' });
		setIcon(icon, iconForExtension(ext));
		fallback.createSpan({ cls: 'mfb-ext', text: ext ? ext.toUpperCase() : 'FILE' });

		this.registerLazyMedia(tile, () => {
			const controller = new AbortController();
			let disposed = false;
			let pendingImg: HTMLImageElement | null = null;
			void this.plugin.archiveThumbnails
				.getThumbnail(file, controller.signal)
				.then((url) => {
					if (!url || disposed || !tile.isConnected) return;
					const img = createEl('img');
					pendingImg = img;
					img.decoding = 'async';
					img.draggable = false;
					img.alt = file.name;
					img.addEventListener(
						'load',
						() => {
							if (disposed || !thumb.isConnected) return;
							thumb.empty();
							thumb.appendChild(img);
							thumb.createDiv({
								cls: 'mfb-archive-mark',
								text: ext ? ext.toUpperCase() : 'FILE',
								attr: { 'aria-hidden': 'true' },
							});
						},
						{ once: true },
					);
					img.src = url;
				})
				.catch(() => undefined);
			return () => {
				disposed = true;
				controller.abort();
				if (pendingImg) {
					pendingImg.removeAttribute('src');
					pendingImg.remove();
					pendingImg = null;
				}
			};
		});
	}

	private registerLazyMedia(
		tile: HTMLElement,
		start: () => (() => void) | void,
	): void {
		let cancelled = false;
		let activated = false;
		let activeCleanup: (() => void) | null = null;
		let unobserve: (() => void) | null = null;

		const cancel = (): void => {
			if (cancelled) return;
			cancelled = true;
			if (unobserve) {
				unobserve();
				unobserve = null;
			}
			if (activeCleanup) {
				activeCleanup();
				activeCleanup = null;
			}
		};
		this.tileMediaCleanups.set(tile, cancel);

		const activate = (): void => {
			if (cancelled || activated) return;
			activated = true;
			if (unobserve) {
				unobserve();
				unobserve = null;
			}
			const cleanup = start();
			if (typeof cleanup === 'function') {
				activeCleanup = cleanup;
				if (cancelled) {
					cleanup();
					activeCleanup = null;
				}
			}
		};

		const observer = this.getMediaObserver();
		if (!observer) {
			activate();
			return;
		}

		this.mediaCallbacks.set(tile, activate);
		observer.observe(tile);
		unobserve = () => {
			this.mediaCallbacks.delete(tile);
			observer.unobserve(tile);
		};
	}

	private getMediaObserver(): IntersectionObserver | null {
		if (this.mediaObserver) return this.mediaObserver;

		const root = this.getBodyEl();
		if (!root) return null;
		const win = root.ownerDocument.defaultView ?? window;
		if (typeof win.IntersectionObserver !== 'function') return null;

		this.mediaObserver = new win.IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					const callback = this.mediaCallbacks.get(entry.target);
					if (!callback) continue;
					callback();
				}
			},
			{ root, rootMargin: '200px 0px' },
		);
		return this.mediaObserver;
	}

	private cleanupTileMedia(tile: HTMLElement): void {
		const cleanup = this.tileMediaCleanups.get(tile);
		if (cleanup) {
			this.tileMediaCleanups.delete(tile);
			cleanup();
		}
	}

	private disposeTile(tile: HTMLElement): void {
		this.unbindTile(tile);
		tile.remove();
	}

	private clearMediaLoaders(): void {
		for (const cleanup of Array.from(this.tileMediaCleanups.values())) cleanup();
		this.tileMediaCleanups.clear();
		for (const binding of this.tileBindings.values()) binding.controller.abort();
		this.tileBindings.clear();
		this.tileVideoStops.clear();
		this.mediaObserver?.disconnect();
		this.mediaObserver = null;
	}

	private stopTileVideo(tile: HTMLElement): void {
		const stop = this.tileVideoStops.get(tile);
		if (!stop) return;
		stop();
	}

	private stopOtherTileVideos(except: HTMLElement): void {
		for (const tile of Array.from(this.tileVideoStops.keys())) {
			if (tile !== except) this.stopTileVideo(tile);
		}
	}

	private attachContextMenu(tile: HTMLElement, entry: BrowserEntry): void {
		this.addTileListener(tile, tile, 'contextmenu', (event) => {
			event.preventDefault();
			event.stopPropagation();
			if (!this.selectedPaths.has(entry.path)) {
				this.selectOnly(entry.path);
			} else {
				this.selectionAnchor = entry.path;
				this.activePath = entry.path;
			}
			this.showTileMenu(event as MouseEvent, entry);
		});
	}

	private showTileMenu(event: MouseEvent, entry: BrowserEntry): void {
		const liveEntry = this.app.vault.getAbstractFileByPath(entry.path);
		if (!isBrowserEntry(liveEntry)) return;

		const menu = new Menu();

		menu.addItem((item) => {
			item
				.setTitle('Rename')
				.setIcon('pencil')
				.onClick(() => {
					const target = this.app.vault.getAbstractFileByPath(liveEntry.path);
					if (!isBrowserEntry(target)) return;
					new RenameModal(this.app, target).open();
				});
		});

		menu.addItem((item) => {
			item
				.setTitle('Delete')
				.setIcon('trash-2')
				.onClick(() => {
					void this.trashEntries(this.getDeleteTargets(liveEntry));
				});
		});

		menu.addSeparator();

		menu.addItem((item) => {
			item
				.setTitle('Show in system explorer')
				.setIcon('folder-open')
				.onClick(() => {
					this.plugin.showInSystemExplorer(liveEntry.path);
				});
		});

		if (liveEntry instanceof TFile) {
			menu.addItem((item) => {
				item
					.setTitle('Copy Obsidian URL')
					.setIcon('link')
					.onClick(() => {
						void this.copyObsidianUrl(liveEntry);
					});
			});
		}

		menu.showAtMouseEvent(event);
	}

	private async copyObsidianUrl(file: TFile): Promise<void> {
		const vaultName = encodeURIComponent(this.app.vault.getName());
		const filePath = encodeURIComponent(file.path);
		const url = `obsidian://open?vault=${vaultName}&file=${filePath}`;

		try {
			await navigator.clipboard.writeText(url);
			new Notice('Copied Obsidian URL');
		} catch (error) {
			console.error('Visual Vault Browser: failed to copy Obsidian URL', error);
			new Notice('Could not copy Obsidian URL');
		}
	}

	private appendDeleteButton(tile: HTMLElement, entry: BrowserEntry): void {
		const button = tile.createEl('button', {
			cls: 'mfb-delete clickable-icon',
			attr: {
				type: 'button',
				'aria-label': `Delete ${entry.name}`,
				title: 'Delete',
			},
		});
		setIcon(button, 'trash-2');
		this.addTileListener(tile, button, 'mousedown', () => (this.checkboxDragBlock = true));
		this.addTileListener(tile, button, 'dragstart', (event) => {
			event.preventDefault();
			event.stopPropagation();
		});
		this.addTileListener(tile, button, 'click', (event) => {
			event.preventDefault();
			event.stopPropagation();
			void this.trashEntry(entry);
		});
	}

	private getBodyEl(): HTMLElement | null {
		return this.contentEl.querySelector<HTMLElement>('.mfb-body');
	}

	private applyCustomReorderBlock(
		sourcePaths: readonly string[],
		targetPath: string,
		placeAfter: boolean,
	): void {
		const unique = new Set(sourcePaths);
		if (unique.size === 0) return;
		if (unique.has(targetPath)) return;
		const targetIndex = this.entries.findIndex((entry) => entry.path === targetPath);
		if (targetIndex === -1) return;

		const moving = this.entries.filter((entry) => unique.has(entry.path));
		if (moving.length !== unique.size) return;

		const body = this.getBodyEl();
		const scrollTop = body?.scrollTop ?? 0;
		const remaining = this.entries.filter((entry) => !unique.has(entry.path));
		if (remaining.length === this.entries.length) return;

		let insertIndex = remaining.findIndex((entry) => entry.path === targetPath);
		if (insertIndex === -1) return;
		if (placeAfter) insertIndex += 1;
		remaining.splice(insertIndex, 0, ...moving);
		if (sameEntryOrder(remaining, this.entries)) return;
		this.entries = remaining;

		// Reordering is allowed in any sort mode. The first manual reorder switches
		// the tab to Custom and freezes the full folder order as the manual order.
		if (this.sortMode !== 'custom') this.enterCustomModeFromCurrentOrder();
		this.plugin.setCustomOrder(
			this.folderPath,
			this.entries.map((entry) => entry.name),
		);
		this.syncGridWithEntries();
		if (body && body.scrollTop !== scrollTop) body.scrollTop = scrollTop;
	}

	/**
	 * Switches this tab to Custom without re-sorting: the current `entries` order
	 * (already containing the drop) becomes the manual order. The choice is
	 * remembered as the default sort mode for new tabs, like a manual switch in
	 * the sort dropdown.
	 */
	private enterCustomModeFromCurrentOrder(): void {
		if (this.sortMode === 'custom') return;
		this.sortMode = 'custom';
		this.contentEl.dataset.sortMode = 'custom';
		const select = this.contentEl.querySelector<HTMLSelectElement>('.mfb-sort-select');
		if (select) select.value = 'custom';
		this.plugin.setDefaultSortMode('custom');
	}

	private updateTabTitle(): void {
		// updateHeader is not part of the public typings, but leaves expose it at runtime.
		const leaf = this.leaf as WorkspaceLeaf & { updateHeader?: () => void };
		leaf.updateHeader?.();
	}
}

function normalizeFolderPath(path: string): string {
	return path === '/' ? '' : path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function isBrowserEntry(file: TAbstractFile | null): file is BrowserEntry {
	return file instanceof TFile || file instanceof TFolder;
}

function isArrowKey(key: string): key is ArrowKey {
	return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown';
}

function clampIndex(index: number, count: number): number {
	return Math.max(0, Math.min(count - 1, index));
}

function isEditableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	if (target.isContentEditable) return true;
	const tag = target.tagName;
	if (tag === 'INPUT') {
		const type = (target as HTMLInputElement).type;
		return type !== 'checkbox' && type !== 'radio' && type !== 'button';
	}
	return tag === 'TEXTAREA' || tag === 'SELECT';
}

function isNativeControlTarget(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest('button, a, input, select, textarea') !== null;
}

function hasOpenModal(doc: Document): boolean {
	for (const modal of Array.from(doc.querySelectorAll<HTMLElement>('.modal-container'))) {
		if (modal.classList.contains('is-hidden')) continue;
		if (modal.getClientRects().length > 0) return true;
	}
	return false;
}

function isWithinTile(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest('.mfb-tile') !== null;
}

function isWithinFolderTile(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest('.mfb-folder-tile') !== null;
}

function getLeafTabHeader(leaf: WorkspaceLeaf): HTMLElement | null {
	const candidate = (leaf as WorkspaceLeaf & { tabHeaderEl?: unknown }).tabHeaderEl;
	if (!candidate || typeof (candidate as HTMLElement).addEventListener !== 'function') return null;
	return candidate as HTMLElement;
}

function getParentPath(path: string): string {
	const index = path.lastIndexOf('/');
	return index === -1 ? '' : path.slice(0, index);
}

function toSortInfo(entry: BrowserEntry): SortInfo {
	if (entry instanceof TFolder) {
		return { kind: 'folder', name: entry.name, mtime: 0, size: 0 };
	}
	return {
		kind: 'file',
		name: entry.name,
		mtime: entry.stat.mtime,
		size: entry.stat.size,
	};
}

function measureVirtualMetrics(grid: HTMLElement): VirtualMetrics | null {
	const width = grid.clientWidth;
	if (width <= 0) return null;

	const style = grid.ownerDocument.defaultView?.getComputedStyle(grid) ?? getComputedStyle(grid);
	const gap = parseFloat(style.rowGap) || parseFloat(style.gap) || 0;
	const minTile = parseFloat(style.getPropertyValue('--mfb-tile-min')) || 150;
	const columns = Math.max(1, Math.floor((width + gap) / (minTile + gap)));
	// Columns have a fixed track width (`repeat(auto-fill, var(--mfb-tile-min))`),
	// so the probe must use the track width rather than a stretched column width.
	const tileWidth = minTile;

	const probe = createDiv({ cls: 'mfb-tile mfb-measure-probe' });
	probe.createDiv({ cls: 'mfb-thumb' });
	probe.createDiv({ cls: 'mfb-name', text: 'M' });
	probe.setCssProps({ width: `${tileWidth}px` });
	grid.appendChild(probe);
	const measuredHeight = probe.getBoundingClientRect().height;
	probe.remove();

	const rowHeight = measuredHeight > 0 ? measuredHeight : tileWidth + 32;
	return { columns, tileWidth, rowHeight, rowGap: gap, stride: rowHeight + gap };
}

function sameEntryOrder(a: readonly BrowserEntry[], b: readonly BrowserEntry[]): boolean {
	if (a.length !== b.length) return false;
	for (let index = 0; index < a.length; index++) {
		if (a[index]?.path !== b[index]?.path) return false;
	}
	return true;
}

function getKindRank(kind: string | undefined): number {
	return kind === 'folder' ? 0 : 1;
}

function getCustomIndexMap(order: string[] | undefined): Map<string, number> {
	const index = new Map<string, number>();
	if (!order) return index;
	order.forEach((name, position) => {
		if (!index.has(name)) index.set(name, position);
	});
	return index;
}

function compareDefault(a: SortInfo, b: SortInfo): number {
	const rankDiff = getKindRank(a.kind) - getKindRank(b.kind);
	if (rankDiff !== 0) return rankDiff;
	return compareByName(a.name, b.name);
}

function compareSortInfo(
	a: SortInfo,
	b: SortInfo,
	mode: SortMode,
	customIndex: Map<string, number>,
): number {
	if (mode === 'custom') {
		const aIndex = customIndex.get(a.name);
		const bIndex = customIndex.get(b.name);
		const aKnown = aIndex !== undefined;
		const bKnown = bIndex !== undefined;
		if (aKnown && bKnown) return aIndex - bIndex;
		if (aKnown) return -1;
		if (bKnown) return 1;
		return compareDefault(a, b);
	}

	const rankDiff = getKindRank(a.kind) - getKindRank(b.kind);
	if (rankDiff !== 0) return rankDiff;

	if (a.kind === 'file' && b.kind === 'file') {
		if (mode === 'date') {
			const diff = b.mtime - a.mtime;
			if (diff !== 0) return diff;
		} else if (mode === 'size') {
			const diff = b.size - a.size;
			if (diff !== 0) return diff;
		}
	}

	return compareByName(a.name, b.name);
}

function getSortedEntries(
	folder: TFolder,
	mode: SortMode,
	customIndex: Map<string, number>,
): BrowserEntry[] {
	const decorated: Array<{ entry: BrowserEntry; info: SortInfo }> = [];
	for (const child of folder.children) {
		if (!isBrowserEntry(child)) continue;
		decorated.push({ entry: child, info: toSortInfo(child) });
	}
	decorated.sort((a, b) => compareSortInfo(a.info, b.info, mode, customIndex));
	return decorated.map((item) => item.entry);
}

function compareByName(a: string, b: string): number {
	return NAME_COLLATOR.compare(a, b);
}

function truncateFileName(name: string, maxLength = MAX_NAME_LENGTH): string {
	if (name.length <= maxLength) return name;
	return `${name.slice(0, maxLength - 1)}…`;
}

function getAvailableFilePath(vault: Vault, folder: TFolder, fileName: string): string {
	const buildPath = (name: string): string =>
		folder.path === '/' || folder.path === ''
			? normalizePath(name)
			: normalizePath(`${folder.path}/${name}`);

	let candidate = buildPath(fileName);
	if (!vault.getAbstractFileByPath(candidate)) return candidate;

	const dotIndex = fileName.lastIndexOf('.');
	const hasExtension = dotIndex > 0;
	const base = hasExtension ? fileName.slice(0, dotIndex) : fileName;
	const extension = hasExtension ? fileName.slice(dotIndex) : '';

	for (let index = 1; index < 1000; index++) {
		candidate = buildPath(`${base} (${index})${extension}`);
		if (!vault.getAbstractFileByPath(candidate)) return candidate;
	}

	return buildPath(`${base} (${Date.now()})${extension}`);
}
