const INVALID_NAME_PATTERN = /[\\/:*?"<>|]/;
const WINDOWS_RESERVED_NAME_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Shared name validation for single and batch renames. Returns a user-facing
 * error message, or `null` when the name is acceptable for a file/folder name
 * inside a vault folder.
 */
export function getFileNameError(name: string): string | null {
	if (!name || !name.trim()) return 'Name cannot be empty.';
	if (name !== name.trim()) return 'Name cannot start or end with a space.';
	if (INVALID_NAME_PATTERN.test(name)) return 'Name cannot contain \\ / : * ? " < > |';
	if (name === '.' || name === '..') return 'Name cannot be "." or "..".';
	if (name.endsWith('.')) return 'Name cannot end with a dot.';

	// Windows reserves these device names with or without an extension.
	const base = name.split('.')[0] ?? '';
	if (WINDOWS_RESERVED_NAME_PATTERN.test(base)) {
		return `"${base}" is a reserved name on Windows.`;
	}
	return null;
}
