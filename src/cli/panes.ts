// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ProgramInstallResult } from "../lib/programs/index.js";
import { printError, printNote, printOk } from "./argv.js";
import { writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const HELP = `pancode panes install [--force|-f] [--json]

install  Install PanCode's terminal pane host and its files pane. The
         installers provision both, \`pancode upgrade\` refreshes both after
         an npm, pnpm, or Bun upgrade when panes were already installed, and
         bare launch updates an already-installed pane host on a pin bump
         (without blocking launch on the files pane). Run this when an
         installer could not fetch them or after a fresh \`npm install -g\`.
         Nothing is downloaded for a component whose pinned copy is already
         installed unless --force is given. Each component's outcome is
         reported separately; exits non-zero when either component could not
         be installed. --json prints one JSON result document (the pane host's
         fields plus a \`filesPane\` object) whether or not anything was
         downloaded.
`;

const INSTALL_FLAGS: ReadonlySet<string> = new Set(["--force", "-f", "--json"]);

function usageFailure(path: ReadonlyArray<string>, slug: ErrorSlug, message: string, json: boolean): number {
	writeCliFailure({ path, slug, message, json });
	return 2;
}

/**
 * Run one component install inside its own error boundary so an unexpected rejection
 * (such as a malformed mirror URL or I/O throw) still produces a structured outcome and
 * never suppresses the other component or the JSON receipt.
 */
async function safeInstallComponent(
	id: string,
	force: boolean,
	installProgram: typeof import("../lib/programs/index.js").installProgram,
	findPinnedProgram: typeof import("../lib/programs/index.js").findPinnedProgram,
): Promise<ProgramInstallResult> {
	try {
		return await installProgram(id, { force });
	} catch (error) {
		const version = findPinnedProgram(id)?.version ?? "unknown";
		return {
			ok: false,
			id,
			version,
			dir: "",
			binaries: [],
			documents: [],
			skipped: false,
			pruned: [],
			pruneFailed: [],
			failureKind: "other",
			message: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * The user-facing verb for the pane layer's setup.
 *
 * Panes are the feature; the backing program is managed through `pancode
 * programs`. This command reports PanCode pane readiness without naming the
 * backing binary or its filesystem paths.
 */
export async function runPanesCommand(argv: ReadonlyArray<string> = []): Promise<number> {
	const [subcommand, ...rest] = argv;
	if (argv.includes("--help") || argv.includes("-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	if (subcommand === "_run") {
		const { runPaneCommandRunner } = await import("./panes-run.js");
		return await runPaneCommandRunner(rest);
	}
	if (subcommand === "_arena") {
		const { runArenaPaneViewer } = await import("./arena-pane.js");
		return await runArenaPaneViewer(rest);
	}
	const json = argv.includes("--json");
	if (subcommand === undefined) {
		process.stderr.write(HELP);
		return 2;
	}
	if (subcommand !== "install") {
		const unknownFlag = subcommand.startsWith("-");
		return usageFailure(
			["panes"],
			unknownFlag ? "unknown_flag" : "unknown_command",
			unknownFlag ? `unknown flag: ${subcommand}` : `unknown command: ${subcommand}`,
			json,
		);
	}
	const unknown = rest.find((arg) => !INSTALL_FLAGS.has(arg));
	if (unknown !== undefined) {
		const unknownFlag = unknown.startsWith("-");
		return usageFailure(
			["panes", "install"],
			unknownFlag ? "unknown_flag" : "usage",
			unknownFlag ? `unknown flag: ${unknown}` : `unexpected argument: ${unknown}`,
			json,
		);
	}
	const { describePaneHostInstallFailure, findPinnedProgram, installProgram } = await import("../lib/programs/index.js");
	const force = rest.includes("--force") || rest.includes("-f");
	const host = await safeInstallComponent("herdr", force, installProgram, findPinnedProgram);
	const hostPruneFailed = host.pruneFailed.map((item) => item.version);
	const hostCleanup =
		hostPruneFailed.length === 0
			? ""
			: `; could not remove older terminal pane host ${hostPruneFailed.length === 1 ? "version" : "versions"} ${hostPruneFailed.join(", ")}`;
	const message = !host.ok
		? `terminal pane host could not be installed: ${describePaneHostInstallFailure(host.failureKind)}`
		: host.skipped
			? `terminal pane host ${host.version} is already installed; nothing downloaded${hostCleanup}`
			: `terminal pane host ${host.version} installed${hostCleanup}`;
	// The files pane engine is provisioned on every run, whether or not the pane host already was.
	const files = await safeInstallComponent("yazi", force, installProgram, findPinnedProgram);
	const filesPruneFailed = files.pruneFailed.map((item) => item.version);
	const filesCleanup =
		filesPruneFailed.length === 0
			? ""
			: `; could not remove older files pane ${filesPruneFailed.length === 1 ? "version" : "versions"} ${filesPruneFailed.join(", ")}`;
	const filesMessage = !files.ok
		? `files pane could not be installed: ${describePaneHostInstallFailure(files.failureKind, "files pane")}`
		: files.skipped
			? `files pane ${files.version} is already installed; nothing downloaded${filesCleanup}`
			: `files pane ${files.version} installed${filesCleanup}`;
	const filesPane = {
		ok: files.ok,
		version: files.version,
		skipped: files.skipped,
		pruned: files.pruned,
		pruneFailed: filesPruneFailed,
		...(files.failureKind ? { failureKind: files.failureKind } : {}),
		message: filesMessage,
	};
	if (json) {
		process.stdout.write(
			`${JSON.stringify(
				{
					ok: host.ok,
					version: host.version,
					skipped: host.skipped,
					pruned: host.pruned,
					pruneFailed: hostPruneFailed,
					...(host.failureKind ? { failureKind: host.failureKind } : {}),
					message,
					filesPane,
				},
				null,
				2,
			)}\n`,
		);
	} else {
		if (!host.ok) printError(message);
		else if (hostPruneFailed.length > 0) printNote(message);
		else if (host.skipped) process.stdout.write(`${message}\n`);
		else printOk(message);
		if (!files.ok) printError(filesMessage);
		else if (filesPruneFailed.length > 0) printNote(filesMessage);
		else if (files.skipped) process.stdout.write(`${filesMessage}\n`);
		else printOk(filesMessage);
	}
	// Explicit `panes install` fails when either the pane host or the files pane could not be installed;
	// installers and bare startup treat both outcomes as non-fatal.
	return host.ok && files.ok ? 0 : 1;
}
