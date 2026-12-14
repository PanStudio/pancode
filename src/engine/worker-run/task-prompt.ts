// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** Without a label, a worker can mistake a problem description for more background (#83). */
export function formatTaskPrompt(task: string): string {
	return `# Your task\n\n${task}`;
}
