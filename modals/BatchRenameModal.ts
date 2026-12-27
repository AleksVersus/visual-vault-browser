import { App, Modal } from 'obsidian';
import {
	buildBatchRenamePlan,
	type BatchRenameFile,
	type BatchRenameOutcome,
	type BatchRenamePlan,
} from '../utils/batchRename';

export interface BatchRenameModalOptions {
	files: readonly BatchRenameFile[];
	existingNames: readonly string[];
	skippedFolders: number;
	initialTemplate: string;
	onConfirm: (template: string) => Promise<BatchRenameOutcome>;
}

const PREVIEW_ROW_LIMIT = 100;

export class BatchRenameModal extends Modal {
	private input: HTMLInputElement | null = null;
	private errorEl: HTMLElement | null = null;
	private previewEl: HTMLElement | null = null;
	private renameButton: HTMLButtonElement | null = null;
	private cancelButton: HTMLButtonElement | null = null;
	private plan: BatchRenamePlan | null = null;
	private submitting = false;

	constructor(
		app: App,
		private readonly options: BatchRenameModalOptions,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('mfb-batch-modal');

		const { files, skippedFolders } = this.options;
		contentEl.createEl('h2', { cls: 'mfb-batch-title', text: 'Batch rename' });

		const summaryParts = [`${files.length} ${files.length === 1 ? 'file' : 'files'} selected`];
		if (skippedFolders > 0) {
			summaryParts.push(`${skippedFolders} ${skippedFolders === 1 ? 'folder' : 'folders'} skipped`);
		}
		contentEl.createDiv({ cls: 'mfb-batch-summary', text: summaryParts.join(' · ') });

		const field = contentEl.createDiv({ cls: 'mfb-batch-field' });
		const input = field.createEl('input', {
			cls: 'mfb-batch-template',
			type: 'text',
			value: this.options.initialTemplate,
			attr: {
				placeholder: 'новое_имя_{N0-12}_{C1-1}',
				'aria-label': 'Name template',
				spellcheck: 'false',
				autocomplete: 'off',
			},
		});
		this.input = input;
		field.createDiv({
			cls: 'mfb-batch-hint',
			text: 'Example: новое_имя_{N0-12}_{C1-1} — {N a-b} takes characters a–b of the current name (0-based, inclusive); {C d-s} is a d-digit counter starting at s.',
		});

		this.errorEl = contentEl.createDiv({ cls: 'mfb-batch-error' });
		this.previewEl = contentEl.createDiv({ cls: 'mfb-batch-preview' });

		const actions = contentEl.createDiv({ cls: 'mfb-batch-actions' });
		const cancelButton = actions.createEl('button', {
			text: 'Cancel',
			attr: { type: 'button' },
		});
		this.cancelButton = cancelButton;
		const renameButton = actions.createEl('button', {
			cls: 'mod-cta',
			text: 'Rename',
			attr: { type: 'button' },
		});
		this.renameButton = renameButton;

		cancelButton.addEventListener('click', () => {
			if (!this.submitting) this.close();
		});
		renameButton.addEventListener('click', () => {
			void this.submit();
		});
		input.addEventListener('input', () => {
			this.setError('');
			this.updatePreview();
		});
		input.addEventListener('keydown', (event) => {
			if (event.key === 'Enter') {
				event.preventDefault();
				void this.submit();
			} else if (event.key === 'Escape' && !this.submitting) {
				event.preventDefault();
				this.close();
			}
		});

		this.updatePreview();
		window.setTimeout(() => {
			if (this.input !== input || !this.contentEl.contains(input)) return;
			input.focus();
			input.select();
		}, 0);
	}

	onClose(): void {
		this.input = null;
		this.errorEl = null;
		this.previewEl = null;
		this.renameButton = null;
		this.cancelButton = null;
		this.plan = null;
		this.submitting = false;
		this.contentEl.empty();
	}

	private updatePreview(): void {
		const input = this.input;
		const previewEl = this.previewEl;
		if (!input || !previewEl) return;

		const plan = buildBatchRenamePlan({
			template: input.value,
			files: this.options.files,
			existingNames: this.options.existingNames,
		});
		this.plan = plan;
		previewEl.empty();

		if (plan.templateError) {
			this.setError(plan.templateError);
			previewEl.createDiv({
				cls: 'mfb-batch-preview-empty',
				text: 'Fix the template to preview the new names.',
			});
			this.refreshRenameButton();
			return;
		}

		this.setError('');
		const visibleRows = plan.rows.slice(0, PREVIEW_ROW_LIMIT);
		const list = previewEl.createDiv({ cls: 'mfb-batch-list' });
		for (const row of visibleRows) {
			const rowEl = list.createDiv({ cls: 'mfb-batch-row' });
			if (row.unchanged) rowEl.addClass('is-unchanged');
			if (row.error) rowEl.addClass('is-error');
			rowEl.createSpan({ cls: 'mfb-batch-old', text: row.sourceName });
			rowEl.createSpan({ cls: 'mfb-batch-arrow', text: '→' });
			rowEl.createSpan({ cls: 'mfb-batch-new', text: row.newName });
			if (row.unchanged) {
				rowEl.createSpan({ cls: 'mfb-batch-tag', text: 'unchanged' });
			}
			if (row.error) {
				rowEl.createDiv({ cls: 'mfb-batch-row-error', text: row.error });
			}
		}
		if (plan.rows.length > visibleRows.length) {
			previewEl.createDiv({
				cls: 'mfb-batch-more',
				text: `…and ${plan.rows.length - visibleRows.length} more`,
			});
		}
		this.refreshRenameButton();
	}

	private refreshRenameButton(): void {
		const button = this.renameButton;
		if (!button) return;
		const plan = this.plan;
		button.disabled =
			this.submitting || !plan || plan.templateError !== null || plan.hasErrors;
	}

	private setError(message: string): void {
		if (this.errorEl) this.errorEl.textContent = message;
	}

	private setSubmitting(value: boolean): void {
		this.submitting = value;
		this.contentEl.toggleClass('is-submitting', value);
		if (this.input) this.input.disabled = value;
		if (this.cancelButton) this.cancelButton.disabled = value;
		this.refreshRenameButton();
	}

	private async submit(): Promise<void> {
		if (this.submitting) return;
		const input = this.input;
		if (!input) return;

		this.updatePreview();
		const plan = this.plan;
		if (!plan || plan.templateError || plan.hasErrors) return;

		const template = input.value.trim();
		this.setSubmitting(true);
		this.setError('');

		let outcome: BatchRenameOutcome;
		try {
			outcome = await this.options.onConfirm(template);
		} catch (error) {
			console.error('Visual Vault Browser: batch rename failed', error);
			if (!this.input) return;
			this.setSubmitting(false);
			this.setError('Batch rename failed. See the developer console for details.');
			return;
		}

		if (!this.input) return;
		if (outcome.ok) {
			this.close();
			return;
		}
		this.setSubmitting(false);
		this.setError(describeOutcome(outcome));
	}
}

function describeOutcome(outcome: BatchRenameOutcome): string {
	if (outcome.failures.length === 0) return '';
	const shown = outcome.failures.slice(0, 3);
	const more =
		outcome.failures.length > shown.length
			? ` (+${outcome.failures.length - shown.length} more)`
			: '';
	return `Renamed ${outcome.renamed} of ${outcome.total}. ${shown.join(' ')}${more}`;
}
