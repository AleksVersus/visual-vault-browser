import { App, Modal, TAbstractFile, TFile, normalizePath } from 'obsidian';
import { getFileNameError } from '../utils/renameValidation';

/**
 * Small rename prompt. Files keep their extension (only the basename is
 * editable); folders edit the full name. Renaming itself is delegated to
 * `app.fileManager.renameFile` so Obsidian updates links everywhere.
 */
export class RenameModal extends Modal {
	private errorEl: HTMLElement | null = null;
	private submitting = false;

	constructor(
		app: App,
		private readonly entry: TAbstractFile,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('mfb-rename-modal');

		const isFile = this.entry instanceof TFile;
		const initialValue = isFile ? this.entry.basename : this.entry.name;
		const extension = isFile && this.entry.extension ? `.${this.entry.extension}` : '';

		contentEl.createEl('h2', {
			cls: 'mfb-rename-title',
			text: isFile ? 'Rename file' : 'Rename folder',
		});

		const row = contentEl.createDiv({ cls: 'mfb-rename-input-row' });
		const input = row.createEl('input', {
			cls: 'mfb-rename-input',
			type: 'text',
			value: initialValue,
			attr: {
				'aria-label': 'New name',
				spellcheck: 'false',
				autocomplete: 'off',
			},
		});
		if (extension) {
			row.createSpan({ cls: 'mfb-rename-suffix', text: extension });
		}

		this.errorEl = contentEl.createDiv({ cls: 'mfb-rename-error' });

		const actions = contentEl.createDiv({ cls: 'mfb-rename-actions' });
		const cancelButton = actions.createEl('button', {
			text: 'Cancel',
			attr: { type: 'button' },
		});
		const renameButton = actions.createEl('button', {
			cls: 'mod-cta',
			text: 'Rename',
			attr: { type: 'button' },
		});

		cancelButton.addEventListener('click', () => this.close());
		renameButton.addEventListener('click', () => {
			void this.submit(input, extension);
		});
		input.addEventListener('keydown', (event) => {
			if (event.key === 'Enter') {
				event.preventDefault();
				void this.submit(input, extension);
			}
		});
		input.addEventListener('input', () => this.setError(''));

		window.setTimeout(() => {
			if (!this.contentEl.contains(input)) return;
			input.focus();
			input.select();
		}, 0);
	}

	onClose(): void {
		this.contentEl.empty();
		this.errorEl = null;
	}

	private setError(message: string): void {
		if (this.errorEl) this.errorEl.textContent = message;
	}

	private async submit(input: HTMLInputElement, extension: string): Promise<void> {
		if (this.submitting) return;

		const liveEntry = this.app.vault.getAbstractFileByPath(this.entry.path);
		if (!liveEntry) {
			this.setError('This item no longer exists.');
			return;
		}

		const newName = input.value.trim();
		const nameError = getFileNameError(newName);
		if (nameError) {
			this.setError(nameError);
			input.focus();
			return;
		}

		const isFile = liveEntry instanceof TFile;
		const currentName = isFile ? liveEntry.basename : liveEntry.name;
		if (newName === currentName) {
			this.close();
			return;
		}

		const finalName = isFile && extension ? `${newName}${extension}` : newName;
		const parent = liveEntry.parent;
		const parentPath = parent && parent.path !== '/' ? parent.path : '';
		const newPath = normalizePath(parentPath ? `${parentPath}/${finalName}` : finalName);

		if (newPath === liveEntry.path) {
			this.close();
			return;
		}
		if (this.app.vault.getAbstractFileByPath(newPath)) {
			this.setError(`"${finalName}" already exists in this folder.`);
			input.focus();
			return;
		}

		this.submitting = true;
		try {
			await this.app.fileManager.renameFile(liveEntry, newPath);
			this.close();
		} catch (error) {
			console.error(
				`Visual Vault Browser: failed to rename ${liveEntry.path} -> ${newPath}`,
				error,
			);
			this.setError(`Could not rename "${liveEntry.name}".`);
		} finally {
			this.submitting = false;
		}
	}
}
