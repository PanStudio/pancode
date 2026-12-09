// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Pure editor-terminal detection shared by `pancode doctor`, the sidebar rail, the
 * terminal probes, and image/opener paths.
 */

export type EditorTerminalId = "vscode" | "jetbrains" | "zed";

export interface EditorTerminal {
	readonly id: EditorTerminalId;
	/** Display name for diagnostics, notices and docs. */
	readonly name: string;
	/** Environment signal that identified the editor terminal. */
	readonly signal: string;
}

function isTruthyEnv(value: string | undefined): boolean {
	if (value === undefined) return false;
	const trimmed = value.trim().toLowerCase();
	return trimmed.length > 0 && trimmed !== "0" && trimmed !== "false";
}

/**
 * Detect whether `env` belongs to an editor's integrated terminal:
 *   - VS Code family (`TERM_PROGRAM=vscode`: VS Code, Cursor, Windsurf, VSCodium,
 *     including Remote-SSH and WSL terminals)
 *   - JetBrains (`TERMINAL_EMULATOR=JetBrains-JediTerm`)
 *   - Zed (`ZED_TERM`)
 */
export function detectEditorTerminal(
	env: Readonly<Record<string, string | undefined>> = process.env,
): EditorTerminal | null {
	if ((env.TERM_PROGRAM ?? "").trim().toLowerCase() === "vscode") {
		return { id: "vscode", name: "VS Code", signal: "TERM_PROGRAM=vscode" };
	}
	if ((env.TERMINAL_EMULATOR ?? "").trim().toLowerCase() === "jetbrains-jediterm") {
		return { id: "jetbrains", name: "JetBrains", signal: "TERMINAL_EMULATOR=JetBrains-JediTerm" };
	}
	if (isTruthyEnv(env.ZED_TERM)) {
		return { id: "zed", name: "Zed", signal: "ZED_TERM" };
	}
	return null;
}
