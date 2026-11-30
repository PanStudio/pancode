// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { makeDirectorySync } from "../core/make-directory.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { canSelect, promptSelect, promptText } from "./select.js";

export type WorkspaceConcern = "home" | "system" | null;

export interface ConfirmStartupWorkspaceOptions {
	afterSetup?: boolean;
	/** Injectable test seams; defaults read the real home, terminal and process cwd. */
	home?: string;
	canSelect?: () => boolean;
	select?: typeof promptSelect;
	text?: typeof promptText;
	chdir?: (dir: string) => void;
}

const COMMON_PROJECT_CONTAINERS = new Set([
	"projects",
	"src",
	"code",
	"dev",
	"workspace",
	"workspaces",
	"work",
	"repos",
	"git",
	"desktop",
	"documents",
]);

const PROJECT_MARKERS = [
	".git",
	"PANCODE.md",
	"package.json",
	"pyproject.toml",
	"Cargo.toml",
	"go.mod",
	"Makefile",
	"CMakeLists.txt",
	"pom.xml",
	"build.gradle",
] as const;

const MAX_SCAN_ENTRIES = 200;
const MAX_SUGGESTED_PROJECTS = 8;

/** Inputs are canonical paths so a symlink cannot hide a broad workspace. */
export function workspaceConcern(cwd: string, home: string): WorkspaceConcern {
	if (cwd === home || ["/home", "/Users"].includes(path.dirname(cwd)) || cwd === "/root") return "home";
	// macOS keeps /etc, /tmp and /var in /private behind links from the root, so
	// their canonical paths start there. Judge them by the names the lists use.
	const named = /^\/private\/(?:etc|tmp|var)(?:\/|$)/u.test(cwd) ? cwd.slice("/private".length) : cwd;
	const under = (root: string) => named === root || named.startsWith(`${root}${path.sep}`);
	const shared = ["/home", "/Users", "/private", "/tmp", "/var/tmp", "/opt", "/srv", "/mnt", "/media"];
	if (named === path.parse(named).root || shared.includes(named)) return "system";
	if (["/var/tmp", "/var/folders", "/usr/local/src"].some(under)) return null;
	return [
		"/etc",
		"/usr",
		"/bin",
		"/sbin",
		"/lib",
		"/lib64",
		"/boot",
		"/dev",
		"/proc",
		"/sys",
		"/run",
		"/var",
		"/System",
		"/Library",
	].some(under)
		? "system"
		: null;
}

function expandFolderInput(raw: string, base: string, canonicalHome: string): string {
	const trimmed = raw.trim();
	if (trimmed === "~") return canonicalHome;
	if (trimmed.startsWith("~/") || trimmed.startsWith(`~${path.sep}`)) {
		return path.resolve(canonicalHome, trimmed.slice(2));
	}
	return path.resolve(base, trimmed);
}

/** Canonicalizes a path that may not exist yet by resolving its nearest existing ancestor. */
function canonicalizeCandidate(target: string): string {
	const segments: string[] = [];
	let current = path.resolve(target);
	while (!existsSync(current)) {
		const parent = path.dirname(current);
		if (parent === current) break;
		segments.unshift(path.basename(current));
		current = parent;
	}
	try {
		return path.join(realpathSync(current), ...segments);
	} catch {
		return path.resolve(target);
	}
}

function projectMarkerHint(dir: string): string | null {
	for (const marker of PROJECT_MARKERS) {
		if (existsSync(path.join(dir, marker))) {
			return marker === ".git" ? "git repository" : "project";
		}
	}
	return null;
}

function displayUnderHome(dir: string, canonicalHome: string): string {
	const rel = path.relative(canonicalHome, dir);
	if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
		return `~/${rel.split(path.sep).join("/")}`;
	}
	return dir;
}

function discoverProjectFolders(canonicalHome: string): Array<{ dir: string; label: string; hint: string }> {
	const candidates: Array<{ dir: string; label: string; hint: string }> = [];
	const seen = new Set<string>();
	const containers: string[] = [];
	let scanned = 0;

	const inspectDir = (dir: string, depth: number): void => {
		if (scanned >= MAX_SCAN_ENTRIES) return;
		let entries: string[];
		try {
			entries = readdirSync(dir).sort((a, b) => a.localeCompare(b));
		} catch {
			return;
		}
		for (const name of entries) {
			if (scanned >= MAX_SCAN_ENTRIES) return;
			if (name.startsWith(".") || name === "node_modules") continue;
			scanned += 1;
			const full = path.join(dir, name);
			let real: string;
			try {
				const stat = lstatSync(full);
				if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
				real = realpathSync(full);
			} catch {
				continue;
			}
			if (seen.has(real) || workspaceConcern(real, canonicalHome) !== null) continue;
			const hint = projectMarkerHint(real);
			if (hint !== null) {
				seen.add(real);
				candidates.push({ dir: real, label: displayUnderHome(real, canonicalHome), hint });
				continue;
			}
			if (depth === 0 && COMMON_PROJECT_CONTAINERS.has(name.toLowerCase())) containers.push(real);
		}
	};

	inspectDir(canonicalHome, 0);
	for (const container of containers) inspectDir(container, 1);
	candidates.sort((a, b) => a.label.localeCompare(b.label));
	return candidates.slice(0, MAX_SUGGESTED_PROJECTS);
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
): Promise<boolean> {
	const suggested = concern === "home" ? discoverProjectFolders(canonicalHome) : [];
	const baseHeading = [
		"",
		"Choose a project folder",
		"",
		`  ${sanitizeCallTargetText(canonical)}`,
		"",
		concern === "home"
			? "This is your home folder. It includes personal files and application settings."
			: "This is a system or shared folder. Changes here can affect more than one project.",
		"PanCode can read files and, depending on permissions, edit files and run commands.",
		"Pick a project folder to open now, enter a path, or create a new folder.",
		"",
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
		const choices: Array<{ value: AfterSetupChoice; label: string; hint?: string }> = [
			...suggested.map((item) => ({
				value: { kind: "open", dir: item.dir } as AfterSetupChoice,
				label: sanitizeCallTargetText(item.label),
				hint: item.hint,
			})),
			{
				value: { kind: "enter" },
				label: "Enter an existing project folder path",
				hint: "~/... or absolute path",
			},
			{
				value: { kind: "create" },
				label: "Create a new project folder",
				hint: "creates the folder and opens PanCode there",
			},
			{ value: { kind: "stay" }, label: "Open this folder anyway" },
			{ value: { kind: "exit" }, label: "Exit for now", hint: "cd into a project and run pancode later" },
		];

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

		if (result.value.kind === "enter") {
			const entered = await io.text({
				heading: ["", "Project folder path"],
				hint: "path to an existing project folder (~/... or absolute)",
				backLabel: "back",
				clearOnExit: true,
				validate: (value) => {
					if (value.trim().length === 0) return "Enter a folder path.";
					const resolved = expandFolderInput(value, canonical, canonicalHome);
					if (!existsSync(resolved)) return `Folder not found: ${resolved}`;
					let targetConcern: WorkspaceConcern;
					try {
						if (!statSync(resolved).isDirectory()) return `Not a folder: ${resolved}`;
						targetConcern = workspaceConcern(realpathSync(resolved), canonicalHome);
					} catch (err) {
						return err instanceof Error ? err.message : String(err);
					}
					if (targetConcern === "home") return "Choose a project folder inside home rather than home itself.";
					if (targetConcern === "system") return "Choose a project folder rather than a system or shared folder.";
					return null;
				},
			});
			if (entered.kind === "quit") return false;
			if (entered.kind === "back") continue;
			if (tryEnter(expandFolderInput(entered.value, canonical, canonicalHome), false)) return true;
			continue;
		}

		const created = await io.text({
			heading: ["", "New project folder"],
			...(concern === "home" ? { placeholder: "~/projects/my-project" } : {}),
			hint: "creates the folder if it does not exist and opens PanCode there",
			backLabel: "back",
			clearOnExit: true,
			validate: (value) => {
				if (value.trim().length === 0) return "Enter a folder path to create.";
				const resolved = expandFolderInput(value, canonical, canonicalHome);
				if (existsSync(resolved)) {
					try {
						if (!statSync(resolved).isDirectory()) return `A file already exists at ${resolved}`;
					} catch (err) {
						return err instanceof Error ? err.message : String(err);
					}
				}
				const targetConcern = workspaceConcern(canonicalizeCandidate(resolved), canonicalHome);
				if (targetConcern === "home") return "Choose a subfolder inside home rather than home itself.";
				if (targetConcern === "system") return "Cannot use a system or shared folder as a project folder.";
				return null;
			},
		});
		if (created.kind === "quit") return false;
		if (created.kind === "back") continue;
		if (tryEnter(expandFolderInput(created.value, canonical, canonicalHome), true)) return true;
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
	const heading = [
		"",
		"Open this workspace?",
		"",
		`  ${sanitizeCallTargetText(canonical)}`,
		"",
		concern === "home"
			? "This is your home folder. It includes personal files and application settings."
			: "This is a system or shared folder. Changes here can affect more than one project.",
		"PanCode can read files and, depending on permissions, edit files and run commands.",
		options.afterSetup
			? "PanCode works in a project folder: cd into one and run pancode there."
			: "Open a project folder instead if you did not intend this scope.",
		"",
	];
	const interactive = options.canSelect ?? canSelect;
	if (!interactive()) {
		process.stderr.write(
			`${heading.join("\n")}\nStart from a project folder or use a terminal to confirm this workspace.\n`,
		);
		return false;
	}
	const select = options.select ?? promptSelect;
	const text = options.text ?? promptText;
	const chdir = options.chdir ?? ((dir: string) => process.chdir(dir));
	if (options.afterSetup) {
		return promptAfterSetupWorkspace(canonical, canonicalHome, concern, { select, text, chdir });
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
