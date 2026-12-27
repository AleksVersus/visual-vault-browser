import { getFileNameError } from './renameValidation';

export interface BatchRenameFile {
	/** Current path in the vault. */
	path: string;
	/** Current full file name including extension. */
	name: string;
	/** Current name without the extension. */
	basename: string;
	/** Extension without the leading dot ('' for files without one). */
	extension: string;
}

type BatchTemplatePart =
	| { kind: 'literal'; value: string }
	| { kind: 'name'; start: number; end: number }
	| { kind: 'counter'; digits: number; start: number };

export interface BatchRenameTemplate {
	parts: BatchTemplatePart[];
}

export type BatchTemplateParseResult =
	| { ok: true; template: BatchRenameTemplate }
	| { ok: false; error: string };

export interface BatchRenameRow {
	index: number;
	sourcePath: string;
	sourceName: string;
	newBasename: string;
	newName: string;
	/** The generated name equals the current one; the row keeps its numbering slot but is not renamed. */
	unchanged: boolean;
	error: string | null;
}

export interface BatchRenamePlan {
	templateError: string | null;
	rows: BatchRenameRow[];
	hasErrors: boolean;
}

export interface BatchRenamePlanInput {
	template: string;
	files: readonly BatchRenameFile[];
	/** Names of every item currently in the folder (files and folders), used for conflict checks. */
	existingNames: readonly string[];
}

export interface BatchRenameOutcome {
	ok: boolean;
	total: number;
	renamed: number;
	failures: string[];
}

const TEMPLATE_NAME_RANGE = /^N(\d+)-(\d+)$/;
const TEMPLATE_COUNTER_RANGE = /^C(\d+)-(\d+)$/;

export function parseBatchRenameTemplate(raw: string): BatchTemplateParseResult {
	const template = raw.trim();
	if (!template) return { ok: false, error: 'Template cannot be empty.' };

	const parts: BatchTemplatePart[] = [];
	let literal = '';
	const flushLiteral = (): void => {
		if (!literal) return;
		parts.push({ kind: 'literal', value: literal });
		literal = '';
	};

	for (let index = 0; index < template.length; index++) {
		const char = template[index];
		if (char === '{') {
			const close = template.indexOf('}', index + 1);
			if (close === -1) return { ok: false, error: 'Unclosed "{" in template.' };
			const inner = template.slice(index + 1, close);
			if (inner.includes('{')) return { ok: false, error: 'Unbalanced "{" in template.' };

			const placeholder = parsePlaceholder(inner);
			if (!placeholder.ok) return placeholder;
			flushLiteral();
			parts.push(placeholder.part);
			index = close;
			continue;
		}
		if (char === '}') return { ok: false, error: 'Unbalanced "}" in template.' };
		literal += char;
	}
	flushLiteral();

	if (parts.length === 0) return { ok: false, error: 'Template cannot be empty.' };
	return { ok: true, template: { parts } };
}

function parsePlaceholder(
	inner: string,
): { ok: true; part: BatchTemplatePart } | { ok: false; error: string } {
	const nameMatch = TEMPLATE_NAME_RANGE.exec(inner);
	if (nameMatch) {
		const start = Number(nameMatch[1]);
		const end = Number(nameMatch[2]);
		if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
			return { ok: false, error: `Name range {${inner}} is too large.` };
		}
		if (start > end) {
			return {
				ok: false,
				error: `Name range {${inner}} must start at or before its end.`,
			};
		}
		return { ok: true, part: { kind: 'name', start, end } };
	}

	const counterMatch = TEMPLATE_COUNTER_RANGE.exec(inner);
	if (counterMatch) {
		const digits = Number(counterMatch[1]);
		const start = Number(counterMatch[2]);
		if (!Number.isSafeInteger(start)) {
			return { ok: false, error: `Counter start {${inner}} is too large.` };
		}
		if (digits < 1 || digits > 10) {
			return { ok: false, error: 'Counter width must be between 1 and 10.' };
		}
		return { ok: true, part: { kind: 'counter', digits, start } };
	}

	if (!inner) {
		return { ok: false, error: 'Empty placeholder "{}". Use {N0-12} or {C1-1}.' };
	}
	return {
		ok: false,
		error: `Unknown placeholder "{${inner}}". Use {N0-12} or {C1-1}.`,
	};
}

/** Renders the new basename for one file. `index` is its 0-based position in display order. */
export function renderBatchName(
	template: BatchRenameTemplate,
	basename: string,
	index: number,
): string {
	const chars = Array.from(basename);
	let result = '';
	for (const part of template.parts) {
		if (part.kind === 'literal') {
			result += part.value;
		} else if (part.kind === 'name') {
			result += chars.slice(part.start, part.end + 1).join('');
		} else {
			result += String(part.start + index).padStart(part.digits, '0');
		}
	}
	return result;
}

export function buildBatchRenamePlan(input: BatchRenamePlanInput): BatchRenamePlan {
	const parsed = parseBatchRenameTemplate(input.template);
	if (!parsed.ok) {
		return { templateError: parsed.error, rows: [], hasErrors: true };
	}

	const rows: BatchRenameRow[] = input.files.map((file, index) => {
		const newBasename = renderBatchName(parsed.template, file.basename, index);
		const newName = newBasename + (file.extension ? `.${file.extension}` : '');
		return {
			index,
			sourcePath: file.path,
			sourceName: file.name,
			newBasename,
			newName,
			unchanged: newName === file.name,
			error: null,
		};
	});

	for (const row of rows) {
		if (!row.newBasename.trim()) {
			row.error = 'Name cannot be empty.';
			continue;
		}
		row.error = getFileNameError(row.newName);
	}

	// Duplicate target names (case-insensitive) are invalid even when the
	// colliding names come from the batch itself.
	const targets = new Map<string, BatchRenameRow[]>();
	for (const row of rows) {
		if (row.error) continue;
		const key = row.newName.toLowerCase();
		const list = targets.get(key);
		if (list) list.push(row);
		else targets.set(key, [row]);
	}
	for (const list of targets.values()) {
		if (list.length < 2) continue;
		for (const row of list) {
			row.error = `Duplicate target name "${row.newName}".`;
		}
	}

	// A target may equal another selected file's current name (chains/swaps are
	// resolved during execution), but must not clash with an item outside the
	// selection.
	const packageNames = new Set(input.files.map((file) => file.name.toLowerCase()));
	const outsideNames = new Set<string>();
	for (const name of input.existingNames) {
		const key = name.toLowerCase();
		if (!packageNames.has(key)) outsideNames.add(key);
	}
	for (const row of rows) {
		if (row.error) continue;
		if (outsideNames.has(row.newName.toLowerCase())) {
			row.error = `"${row.newName}" already exists in this folder.`;
		}
	}

	return {
		templateError: null,
		rows,
		hasErrors: rows.some((row) => row.error !== null),
	};
}
