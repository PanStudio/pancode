// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

interface ClaudeSetupIo {
	confirm?: (question: string) => Promise<boolean>;
	ensureSdk: (options: { confirm?: (question: string) => Promise<boolean> }) => Promise<void>;
	print(text: string): void;
}

type ClaudeSetupResult = { ok: true } | { ok: false; message: string };

/**
 * Prepare a `claude-sdk` connection: install the SDK component through the existing installer path
 * and report the neutral Claude login notice.
 */
export async function prepareClaudeSdk(io: ClaudeSetupIo): Promise<ClaudeSetupResult> {
	try {
		await io.ensureSdk(io.confirm ? { confirm: io.confirm } : {});
		io.print("Uses your installed Claude Code login through the Claude Agent SDK.");
		return { ok: true };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}
