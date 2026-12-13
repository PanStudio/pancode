// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { makeDirectorySync } from "../core/make-directory.js";
import { type WorkspaceConcern, workspaceConcern } from "../core/workspace-concern.js";
import { discoverProjectFolders, expandFolderInput, validateFolderPath } from "../domains/session/home-entries.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { canSelect, promptSelect, promptText } from "./select.js";

export { discoverProjectFolders, expandFolderInput, validateFolderPath, workspaceConcern };

interface ConfirmStartupWorkspaceOptions {
	afterSetup?: boolean;
	/** One-shot startup notice (e.g. vanished recent folder fallback) shown above the confirmation prompt. */
	notice?: string;
	/** Injectable test seams; defaults read the real home, terminal and process cwd. */
	home?: string;
	canSelect?: () => boolean;
	select?: typeof promptSelect;
	text?: typeof promptText;
	chdir?: (dir: string) => void;
}

function workspaceHeading(
	canonical: string,
	concern: Exclude<WorkspaceConcern, null>,
	title: string,
	closing: string,
): string[] {
	return [
		"",
		title,
		"",
		`  ${sanitizeCallTargetText(canonical)}`,
		"",
		concern === "home"
			? "This is your home folder. It includes personal files and application settings."
			: "This is a system or shared folder. Changes here can affect more than one project.",
		"PanCode can read files and, depending on permissions, edit files and run commands.",
		closing,
		"",
	];
}

type AfterSetupChoice =
	| { kind: "open"; dir: string }
	| { kind: "enter" }
	| { kind: "create" }
	| { kind: "stay" }
	| { kind: "exit" };

async function promptAfterSetupWorkspace(
	canonical: string,
	canonicalHome: string,
	concern: Exclude<WorkspaceConcern, null>,
	io: { select: typeof promptSelect; text: typeof promptText; chdir: (dir: string) => void },
	notice?: string,
): Promise<boolean> {
	const baseHeading = [
		...(notice ? ["", sanitizeCallTargetText(notice)] : []),
		...workspaceHeading(
			canonical,
			concern,
			"Choose a project folder",
			"Pick a project folder to open now, enter a path, or create a new folder.",
		),
	];
	const choices: Array<{ value: AfterSetupChoice; label: string; hint?: string }> = [
		...(concern === "home" ? discoverProjectFolders(canonicalHome) : []).map((item) => ({
			value: { kind: "open", dir: item.dir } satisfies AfterSetupChoice,
			label: sanitizeCallTargetText(item.label),
			hint: item.hint,
		})),
		{ value: { kind: "enter" }, label: "Enter an existing project folder path", hint: "~/... or absolute path" },
		{
			value: { kind: "create" },
			label: "Create a new project folder",
			hint: "creates the folder and opens PanCode there",
		},
		{ value: { kind: "stay" }, label: "Open this folder anyway" },
		{ value: { kind: "exit" }, label: "Exit for now", hint: "cd into a project and run pancode later" },
	];
	let lastError: string | null = null;
	const tryEnter = (target: string, create: boolean): boolean => {
		try {
			if (create) makeDirectorySync(target);
			io.chdir(realpathSync(target));
			return true;
		} catch (err) {
			lastError = `Could not open ${sanitizeCallTargetText(target)}: ${sanitizeCallTargetText(err instanceof Error ? err.message : String(err))}`;
			return false;
		}
	};

	for (;;) {
		const heading = lastError ? [...baseHeading, lastError, ""] : baseHeading;
		lastError = null;
		const result = await io.select<AfterSetupChoice>({
			heading,
			choices,
			initialIndex: 0,
			backLabel: "exit",
			clearOnExit: true,
		});
		if (result.kind !== "selected" || result.value.kind === "exit") return false;
		if (result.value.kind === "stay") return true;
		if (result.value.kind === "open") {
			if (tryEnter(result.value.dir, false)) return true;
			continue;
		}
		const creating = result.value.kind === "create";
		const answer = await io.text({
			heading: ["", creating ? "New project folder" : "Project folder path"],
			...(creating && concern === "home" ? { placeholder: "~/projects/my-project" } : {}),
			hint: creating
				? "creates the folder if it does not exist and opens PanCode there"
				: "path to an existing project folder (~/... or absolute)",
			backLabel: "back",
			clearOnExit: true,
			validate: (value) => validateFolderPath(value, canonical, canonicalHome, !creating),
		});
		if (answer.kind === "quit") return false;
		if (answer.kind === "back") continue;
		if (tryEnter(expandFolderInput(answer.value, canonical, canonicalHome), creating)) return true;
	}
}

/**
 * Runs before project configuration, hooks, or the interactive shell load. Right after a first-run setup the
 * user typed `pancode` where they were, usually home, so the question lets them pick or create a project folder
 * directly instead of forcing an exit.
 */
export async function confirmStartupWorkspace(
	cwd = process.cwd(),
	options: ConfirmStartupWorkspaceOptions = {},
): Promise<boolean> {
	const canonical = realpathSync(cwd);
	const canonicalHome = realpathSync(options.home ?? homedir());
	const concern = workspaceConcern(canonical, canonicalHome);
	if (concern === null) return true;
	const isInteractive = (options.canSelect ?? canSelect)();
	const select = options.select ?? promptSelect;
	const text = options.text ?? promptText;
	const chdir = options.chdir ?? ((dir: string) => process.chdir(dir));
	if (isInteractive && options.afterSetup) {
		return promptAfterSetupWorkspace(canonical, canonicalHome, concern, { select, text, chdir }, options.notice);
	}
	const heading = [
		...(options.notice ? ["", sanitizeCallTargetText(options.notice)] : []),
		...workspaceHeading(
			canonical,
			concern,
			"Open this workspace?",
			options.afterSetup
				? "PanCode works in a project folder: cd into one and run pancode there."
				: "Open a project folder instead if you did not intend this scope.",
		),
	];
	if (!isInteractive) {
		process.stderr.write(
			`${heading.join("\n")}\nStart from a project folder or use a terminal to confirm this workspace.\n`,
		);
		return false;
	}
	const result = await select({
		heading,
		choices: [
			{ value: false, label: "No, exit" },
			{ value: true, label: "Yes, open this folder" },
		],
		initialIndex: 0,
		backLabel: "cancel",
		clearOnExit: true,
	});
	return result.kind === "selected" && result.value;
}
