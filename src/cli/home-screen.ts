// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pre-boot home screen for new PanCode windows and launches started in the home or a system folder.
 *
 * Runs in the CLI process before the session starts, so a picked folder becomes `process.cwd()` first.
 * Uses `promptSelect` and `promptText` from `./select.js` and colors from the core palette (`theme-token-hex.ts`),
 * never importing `src/interactive/**` so Stage 0 boundaries stay intact.
 */
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import chalk from "chalk";
import { relative } from "../core/format-time.js";
import { GLYPH } from "../core/glyphs.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { isLauncherWindow } from "../core/terminal-host.js";
import { colorDepth } from "../core/terminal-preferences.js";
import { type PaletteColor, paletteProjection } from "../core/theme-token-hex.js";
import { workspaceConcern } from "../core/workspace-concern.js";
import type { OfferedStarter } from "../domains/plugins/index.js";
import { validateReadableSessionForHome } from "../domains/session/history.js";
import {
	buildHomeEntries,
	type HomeEntriesInput,
	type HomeEntry,
	type HomeSection,
} from "../domains/session/home-entries.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { promptSelect, promptText, type SelectChoice } from "./select.js";
import { displayWidth, terminalColumns, truncate } from "./text-layout.js";
import { expandFolderInput, validateFolderPath } from "./workspace-check.js";

const ESC = "\u001B";
const BEL = "\u0007";

/** A first prompt an installed skill or plugin offers (#117). Choosing it asks for the folder to open it in. */
interface StarterEntry {
	kind: "starter";
	text: string;
}

/** `starter` is the first prompt the operator chose; it goes into the message box and is never sent from here. */
export type HomeScreenResult =
	| { kind: "open"; dir: string; starter?: string }
	| { kind: "resume"; dir: string; id: string; starter?: string }
	| { kind: "start-here"; dir: string; starter?: string }
	| { kind: "relaunch" }
	| { kind: "exit" }
	| { kind: "cancel" };

export interface RunHomeScreenOptions {
	cwd?: string;
	home?: string;
	env?: Readonly<Record<string, string | undefined>>;
	/** Pre-consumed launcher window verdict (when the caller already consumed and deleted the one-launch marker). */
	launcherWindow?: boolean;
	sources?: HomeEntriesInput["sources"];
	/** First prompts of the installed skills and plugins, asked only once the screen is drawn. */
	starters?: () => Promise<ReadonlyArray<OfferedStarter>>;
	/** Validate a resume pick before leaving Home; returns an error message or null when readable. */
	validateResume?: (id: string, dir: string, recordedCwd?: string) => string | null;
	/** Called on top-level Home focus-in; returns true when the host should relaunch onto an activated build. */
	onFocusIn?: () => boolean;
	select?: typeof promptSelect;
	text?: typeof promptText;
	chdir?: (dir: string) => void;
	output?: Pick<NodeJS.WriteStream, "write" | "columns" | "rows" | "isTTY">;
	now?: number;
	/** One-shot startup notice (e.g. vanished recent folder fallback) shown on the opening Home screen. */
	notice?: string;
}

function displayPath(dir: string, home: string): string {
	const rel = path.relative(home, dir);
	if (rel.length === 0) return "~";
	return !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join("/")}` : dir;
}

function createHomePalette(env: Readonly<Record<string, string | undefined>>) {
	const depth = colorDepth(env as NodeJS.ProcessEnv);
	const paint = (color: PaletteColor, text: string, bold = false): string => {
		if (depth === "none") return bold ? chalk.bold(text) : text;
		const [hex, index] = paletteProjection(color, null);
		if (depth === "truecolor") {
			const styled = chalk.hex(hex);
			return bold ? styled.bold(text) : styled(text);
		}
		if (depth === "256") {
			const styled = chalk.ansi256(index);
			return bold ? styled.bold(text) : styled(text);
		}
		const fallback =
			color === "error"
				? chalk.red
				: color === "orangeFocal"
					? chalk.blue
					: color === "cyanFocal" || color === "cyanReading"
						? chalk.green
						: chalk.white;
		return bold ? fallback.bold(text) : fallback(text);
	};
	return {
		wordmark: (): string => `${paint("cyanFocal", "Pan", true)}${paint("orangeFocal", "Code", true)}`,
		section: (title: string): string => paint("cyanReading", title, true),
		selected: (label: string): string => paint("cyanFocal", label, true),
		marker: (active: boolean): string => `${active ? paint("cyanFocal", GLYPH.cursor) : " "} `,
		dim: (text: string): string => (depth === "none" ? text : chalk.dim(text)),
		notice: (text: string): string => paint("orangeFocal", text),
		error: (text: string): string => paint("error", text),
	};
}

function formatEntryHint(entry: HomeEntry, narrow: boolean, now: number): string | undefined {
	if (entry.kind === "project") {
		const display = sanitizeCallTargetText(entry.display);
		if (narrow) return display;
		if (entry.sessions !== null) {
			const count = `${entry.sessions} ${entry.sessions === 1 ? "session" : "sessions"}`;
			const age = entry.lastActivityAt !== null ? relative(entry.lastActivityAt, now) : null;
			const meta = age !== null && age !== "—" ? `${age} ${GLYPH.sep} ${count}` : count;
			return `${display}  ${meta}`;
		}
		return entry.hint ? `${display}  ${sanitizeCallTargetText(entry.hint)}` : display;
	}
	if (entry.kind === "resume") {
		const project = sanitizeCallTargetText(entry.project);
		const head = entry.liveState !== undefined ? `${entry.liveState} ${GLYPH.sep} ${project}` : project;
		if (narrow) return head;
		const age = entry.lastActivityAt !== null ? relative(entry.lastActivityAt, now) : null;
		return age !== null && age !== "—" ? `${head}  ${age}` : head;
	}
	return sanitizeCallTargetText(entry.hint);
}

function buildSelectChoices(
	sections: ReadonlyArray<HomeSection>,
	narrow: boolean,
	now: number,
): SelectChoice<HomeEntry>[] {
	const choices: SelectChoice<HomeEntry>[] = [];
	for (const section of sections) {
		for (const entry of section.entries) {
			const hint = formatEntryHint(entry, narrow, now);
			const mark =
				entry.kind === "resume" && entry.liveState !== undefined
					? `${entry.liveState === "waiting" ? GLYPH.warn : GLYPH.running} `
					: "";
			choices.push({
				value: entry,
				label: `${mark}${sanitizeCallTargetText(entry.label)}`,
				...(hint !== undefined ? { hint } : {}),
				...(narrow ? {} : { section: section.title }),
			});
		}
	}
	return choices;
}

function titleRow(
	canonical: string,
	canonicalHome: string,
	columns: number,
	palette: ReturnType<typeof createHomePalette>,
): string {
	const wordmark = palette.wordmark();
	if (columns < 50) return wordmark;
	const location =
		canonical === canonicalHome ? "~/ (home)" : sanitizeCallTargetText(displayPath(canonical, canonicalHome));
	const maxRowWidth = Math.min(columns - 2, 78);
	const wordmarkWidth = "PanCode".length;
	const availableLocation = Math.max(8, maxRowWidth - wordmarkWidth - 2);
	const trimmedLocation = truncate(location, availableLocation);
	const gap = Math.max(2, maxRowWidth - wordmarkWidth - displayWidth(trimmedLocation));
	return `${wordmark}${" ".repeat(gap)}${palette.dim(trimmedLocation)}`;
}

/**
 * Show the pre-boot home screen and apply the operator's pick (`chdir`, folder creation for New project, and one
 * handover line before the session takes the terminal). Escape or `q` exits cleanly with `{ kind: "exit" }`.
 */
export async function runHomeScreen(options: RunHomeScreenOptions = {}): Promise<HomeScreenResult> {
	const canonical = realpathSync(options.cwd ?? process.cwd());
	const canonicalHome = realpathSync(options.home ?? homedir());
	const env = options.env ?? process.env;
	const select = options.select ?? promptSelect;
	const text = options.text ?? promptText;
	const chdir = options.chdir ?? ((dir: string) => process.chdir(dir));
	const output = options.output ?? process.stdout;
	const now = options.now ?? Date.now();
	const palette = createHomePalette(env);
	const launcher = options.launcherWindow ?? isLauncherWindow(env);
	const validateResume =
		options.validateResume ??
		((id: string, dir: string, recordedCwd?: string): string | null => {
			const checked = validateReadableSessionForHome(id, dir, recordedCwd);
			return checked.ok ? null : checked.message;
		});

	if (output.isTTY) output.write(`${ESC}]0;PanCode${BEL}`);

	const sections = buildHomeEntries({
		cwd: canonical,
		home: canonicalHome,
		...(options.sources !== undefined ? { sources: options.sources } : {}),
	});
	const columns = terminalColumns(output, env);
	const rows = typeof output.rows === "number" && output.rows > 0 ? output.rows : 24;
	const narrow = columns < 60 || rows < 16;
	const choices = buildSelectChoices(sections, narrow, now);
	const baseHeading = ["", titleRow(canonical, canonicalHome, columns, palette)];
	let starter = "";
	const askStarters = options.starters;
	const starterChoices = askStarters
		? async (): Promise<SelectChoice<HomeEntry | StarterEntry>[]> =>
				(await askStarters()).map(({ text, from }) => ({
					value: { kind: "starter", text },
					// The pack leads and the text follows, so a long prompt never narrows the folder column above.
					label: from,
					hint: text,
					section: "Try asking",
				}))
		: undefined;

	let lastError: string | null = null;
	let startupNotice: string | null = options.notice ? sanitizeCallTargetText(options.notice) : null;
	const announceOpening = (dir: string): void => {
		const target = sanitizeCallTargetText(displayPath(dir, canonicalHome));
		output.write(`${palette.dim(`Opening ${target}${GLYPH.ellipsis}`)}\n`);
	};
	/**
	 * Revalidate destination folder at selection time (defending against a symlink swap or deletion while the Home menu
	 * was open): confirms it is a real directory whose canonical path is neither home nor a system folder.
	 */
	const resolveProjectTarget = (target: string, create: boolean): string | null => {
		try {
			if (create) makeDirectorySync(target);
			if (!statSync(target).isDirectory()) {
				lastError = `Could not open ${sanitizeCallTargetText(target)}: not a folder`;
				return null;
			}
			const real = realpathSync(target);
			if (!statSync(real).isDirectory()) {
				lastError = `Could not open ${sanitizeCallTargetText(target)}: not a folder`;
				return null;
			}
			const targetConcern = workspaceConcern(real, canonicalHome);
			if (targetConcern !== null) {
				lastError =
					targetConcern === "home"
						? `Refused to open ${sanitizeCallTargetText(target)}: resolves to your home folder.`
						: `Refused to open ${sanitizeCallTargetText(target)}: resolves to a system or shared folder.`;
				return null;
			}
			return real;
		} catch (err) {
			lastError = `Could not open ${sanitizeCallTargetText(target)}: ${sanitizeCallTargetText(err instanceof Error ? err.message : String(err))}`;
			return null;
		}
	};
	const tryChdir = (real: string): boolean => {
		try {
			chdir(real);
			return true;
		} catch (err) {
			lastError = `Could not open ${sanitizeCallTargetText(real)}: ${sanitizeCallTargetText(err instanceof Error ? err.message : String(err))}`;
			return false;
		}
	};

	for (;;) {
		const banner = lastError
			? palette.error(lastError)
			: startupNotice
				? palette.notice(startupNotice)
				: starter
					? palette.notice(`Choose where to ask: ${starter}`)
					: null;
		const heading = banner ? [...baseHeading, "", banner] : baseHeading;
		lastError = null;
		startupNotice = null;
		let relaunch = false;
		const result = await select<HomeEntry | StarterEntry>({
			heading,
			choices,
			initialIndex: 0,
			backLabel: starter ? "back" : launcher ? "close window" : "exit",
			clearOnExit: true,
			// A narrow screen has no room for the text beside the name of its pack.
			...(starterChoices && !starter && !narrow ? { lateChoices: starterChoices } : {}),
			formatSection: palette.section,
			formatSelected: palette.selected,
			formatMarker: palette.marker,
			...(options.onFocusIn
				? {
						onFocusIn: () => {
							if (!options.onFocusIn?.()) return false;
							relaunch = true;
							return true;
						},
					}
				: {}),
		});
		if (relaunch) return { kind: "relaunch" };
		if (result.kind === "quit" && result.cancelled === true) return { kind: "cancel" };
		if (result.kind === "back" && starter) {
			starter = "";
			continue;
		}
		if (result.kind !== "selected") return { kind: "exit" };
		const picked = result.value;
		if (picked.kind === "starter") {
			starter = picked.text;
			continue;
		}
		const chosen = starter ? { starter } : {};
		if (picked.kind === "start-here") {
			let liveReal: string;
			try {
				if (!statSync(canonical).isDirectory()) {
					lastError = `Could not open ${sanitizeCallTargetText(canonical)}: not a folder`;
					continue;
				}
				liveReal = realpathSync(canonical);
			} catch (err) {
				lastError = `Could not open ${sanitizeCallTargetText(canonical)}: ${sanitizeCallTargetText(err instanceof Error ? err.message : String(err))}`;
				continue;
			}
			const liveConcern = workspaceConcern(liveReal, canonicalHome);
			if (liveConcern !== null) {
				const safePath = sanitizeCallTargetText(liveReal);
				const safeShort = sanitizeCallTargetText(displayPath(liveReal, canonicalHome));
				const liveColumns = terminalColumns(output, env);
				const liveRows = typeof output.rows === "number" && output.rows > 0 ? output.rows : 24;
				const compactConfirm = liveColumns < 60 || liveRows < 16;
				const confirmHeading = compactConfirm
					? [
							`Open ${safeShort}? (${liveConcern === "home" ? "home folder" : "system folder"})`,
							"PanCode can read/edit files and run commands here.",
						]
					: [
							"",
							"Open this folder?",
							"",
							`  ${safePath}`,
							"",
							liveConcern === "home"
								? "This is your home folder. It includes personal files and application settings."
								: "This is a system or shared folder. Changes here can affect more than one project.",
							"PanCode can read files and, depending on permissions, edit files and run commands.",
							"Open a project folder instead if you did not intend this scope.",
						];
				const confirm = await select<boolean>({
					heading: confirmHeading,
					choices: [
						{ value: false, label: "No, go back" },
						{ value: true, label: "Yes, open this folder" },
					],
					initialIndex: 0,
					backLabel: "back",
					clearOnExit: true,
					formatSelected: palette.selected,
					formatMarker: palette.marker,
				});
				if (confirm.kind === "quit") return confirm.cancelled === true ? { kind: "cancel" } : { kind: "exit" };
				if (confirm.kind !== "selected" || !confirm.value) continue;
			}
			announceOpening(liveReal);
			return { kind: "start-here", dir: liveReal, ...chosen };
		}
		if (picked.kind === "project") {
			const real = resolveProjectTarget(picked.dir, false);
			if (real !== null && tryChdir(real)) {
				announceOpening(real);
				return { kind: "open", dir: real, ...chosen };
			}
			continue;
		}
		if (picked.kind === "resume") {
			const real = resolveProjectTarget(picked.dir, false);
			if (real === null) continue;
			const resumeIssue = validateResume(picked.id, real, picked.recordedCwd);
			if (resumeIssue !== null) {
				lastError = sanitizeCallTargetText(resumeIssue);
				continue;
			}
			if (tryChdir(real)) {
				announceOpening(real);
				return { kind: "resume", dir: real, id: picked.id, ...chosen };
			}
			continue;
		}
		const creating = picked.kind === "new-project";
		const answer = await text({
			heading: ["", creating ? "New project folder" : "Open a folder"],
			placeholder: "~/projects/my-project",
			hint: creating
				? "creates the folder if it does not exist and opens PanCode there"
				: "path to an existing project folder (~/... or absolute)",
			backLabel: "back",
			clearOnExit: true,
			validate: (value) => validateFolderPath(value, canonical, canonicalHome, !creating),
		});
		if (answer.kind === "quit") return { kind: "cancel" };
		if (answer.kind === "back") continue;
		// Revalidate right before creating or entering in case the path changed while the field was open.
		const recheck = validateFolderPath(answer.value, canonical, canonicalHome, !creating);
		if (recheck !== null) {
			lastError = sanitizeCallTargetText(recheck);
			continue;
		}
		const real = resolveProjectTarget(expandFolderInput(answer.value, canonical, canonicalHome), creating);
		if (real !== null && tryChdir(real)) {
			announceOpening(real);
			return { kind: "open", dir: real, ...chosen };
		}
	}
}
