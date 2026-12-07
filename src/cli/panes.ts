// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { printError, printNote, printOk } from "./argv.js";
import { writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const HELP = `pancode panes install [--force|-f] [--json]

install  Install PanCode's terminal pane host. The installer provisions it,
         and PanCode installs a new pin on launch after an upgrade. Run this
         when the installer could not fetch it or after \`npm install -g\`; a
         launch without it says so once. Nothing is downloaded when PanCode's
         pinned pane host is already installed unless --force is given.
         --json prints one JSON result document whether or not anything was
         downloaded.
`;

const INSTALL_FLAGS: ReadonlySet<string> = new Set(["--force", "-f", "--json"]);

function usageFailure(path: ReadonlyArray<string>, slug: ErrorSlug, message: string, json: boolean): number {
	writeCliFailure({ path, slug, message, json });
	return 2;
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
	const { describePaneHostInstallFailure, installProgram } = await import("../lib/programs/index.js");
	const { ok, version, skipped, pruned, pruneFailed, failureKind } = await installProgram("herdr", {
		force: rest.includes("--force") || rest.includes("-f"),
	});
	const hostPruneFailed = pruneFailed.map((item) => item.version);
	const cleanup =
		hostPruneFailed.length === 0
			? ""
			: `; could not remove older terminal pane host ${hostPruneFailed.length === 1 ? "version" : "versions"} ${hostPruneFailed.join(", ")}`;
	const message = !ok
		? `terminal pane host could not be installed: ${describePaneHostInstallFailure(failureKind)}`
		: skipped
			? `terminal pane host ${version} is already installed; nothing downloaded${cleanup}`
			: `terminal pane host ${version} installed${cleanup}`;
	if (json) {
		process.stdout.write(
			`${JSON.stringify(
				{
					ok,
					version,
					skipped,
					pruned,
					pruneFailed: hostPruneFailed,
					...(failureKind ? { failureKind } : {}),
					message,
				},
				null,
				2,
			)}\n`,
		);
	} else if (!ok) printError(message);
	else if (hostPruneFailed.length > 0) printNote(message);
	else if (skipped) process.stdout.write(`${message}\n`);
	else printOk(message);
	return ok ? 0 : 1;
}
