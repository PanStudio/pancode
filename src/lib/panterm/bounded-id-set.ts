// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** Record `id` in a FIFO-bounded Set (not LRU: re-adding an existing id does not move it). */
export function rememberBoundedId(set: Set<string>, id: string, limit: number): void {
	set.add(id);
	if (set.size > limit) {
		const oldest = set.values().next().value;
		if (oldest !== undefined) set.delete(oldest);
	}
}
