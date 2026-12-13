// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import { vscodeCliCandidates } from "./editor-opener.js";
import { detectEditorTerminal } from "./editor-terminal.js";
import { makeDirectorySync } from "./make-directory.js";
import { shellQuote } from "./shell-quote.js";
import { pancodeStateDir, stateRootRemoved } from "./xdg.js";

type ExternalEditorProbe = (candidates: ReadonlyArray<string>) => string | null;

export interface ExternalEditResult {
	ok: boolean;
	text?: string;
	error?: string;
}

function defaultProbe(candidates: ReadonlyArray<string>, env: NodeJS.ProcessEnv = process.env): string | null {
	for (const candidate of candidates) {
		const resolved = findExecutableOnPath(candidate, { env });
		if (resolved !== null) return resolved;
	}
	return null;
}

function quoteEditorExecutable(executable: string): string {
	if (!/\s/u.test(executable)) return executable;
	return process.platform === "win32" ? `"${executable}"` : shellQuote(executable);
}

/** Build one Windows shell command line so paths with spaces stay intact without Node's DEP0190 warning. */
export function windowsEditorCommandLine(command: string, filePath: string): string {
	return `${command} "${filePath.replaceAll('"', '""')}"`;
}

function runEditor(command: string, filePath: string): ReturnType<typeof spawnSync> {
	if (process.platform === "win32") {
		return spawnSync(windowsEditorCommandLine(command, filePath), {
			stdio: "inherit",
			shell: true,
		});
	}
	return spawnSync(process.env.SHELL || "/bin/sh", ["-lc", `${command} ${shellQuote(filePath)}`], {
		stdio: "inherit",
	});
}

export function resolveExternalEditor(
	env: NodeJS.ProcessEnv = process.env,
	probe?: ExternalEditorProbe,
): string | null {
	const visual = env.VISUAL?.trim();
	if (visual) return visual;
	const editor = env.EDITOR?.trim();
	if (editor) return editor;
	const runProbe: ExternalEditorProbe = probe ?? ((candidates) => defaultProbe(candidates, env));
	if (detectEditorTerminal(env)?.id === "vscode") {
		const cli = runProbe(vscodeCliCandidates(env));
		if (cli) return `${quoteEditorExecutable(cli)} --wait --reuse-window`;
	}
	return runProbe(["nano", "vi"]);
}

/**
 * Open the text in the operator's editor through a 0600 file in `directory`, by default `editor-drafts` under the
 * state dir. Drafts such as the whole settings document never go to the shared temp dir, where a killed editor
 * would leave them outside PanCode's own directories.
 */
export function editTextExternally(
	initialText: string,
	command: string | null,
	extension = ".md",
	directory?: string,
): ExternalEditResult {
	if (!command) return { ok: false, error: "no external editor configured; set VISUAL or EDITOR" };
	// A draft must not bring back a state root that was removed while this process ran.
	if (stateRootRemoved()) return { ok: false, error: "the PanCode state directory was removed; restart PanCode" };
	let draftDirectory: string;
	try {
		draftDirectory = directory ?? join(pancodeStateDir(), "editor-drafts");
		makeDirectorySync(draftDirectory, 0o700);
	} catch (err) {
		return { ok: false, error: `cannot create the draft folder: ${err instanceof Error ? err.message : String(err)}` };
	}
	const tmpFile = join(draftDirectory, `pancode-editor-${process.pid}-${randomUUID()}${extension}`);
	try {
		writeFileSync(tmpFile, initialText, { encoding: "utf8", mode: 0o600, flag: "wx" });
		const result = runEditor(command, tmpFile);
		if (result.error) return { ok: false, error: result.error.message };
		if (result.status !== 0) return { ok: false, error: `external editor exited with code ${result.status ?? "?"}` };
		return { ok: true, text: readFileSync(tmpFile, "utf8").replace(/\n$/, "") };
	} finally {
		try {
			unlinkSync(tmpFile);
		} catch {
			// Best-effort cleanup; the editor may already have removed the file.
		}
	}
}
