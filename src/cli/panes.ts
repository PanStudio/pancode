// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { printError, printOk } from "./argv.js";
import { writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const HELP = `pancode panes install [--if-missing] [--force|-f] [--json]

install  Install PanCode's terminal pane host. The installer provisions it,
         and PanCode installs a new pin on launch after an upgrade. Run this
         when the installer could not fetch it or after \`npm install -g\`; a
         launch without it says so once. With --if-missing nothing is
         downloaded when PanCode's pinned pane host is already installed.
         --json prints one JSON result document whether or not anything was
         downloaded.
`;

const INSTALL_FLAGS: ReadonlySet<string> = new Set(["--if-missing", "--force", "-f", "--json"]);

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
	if (argv.includes("--help") || argv.includes("-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	const json = argv.includes("--json");
	const [subcommand, ...rest] = argv;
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
	if (rest.includes("--if-missing")) {
		const { resolveVendoredBinary } = await import("../lib/programs/index.js");
		const vendored = resolveVendoredBinary("herdr");
		if (vendored !== null) {
			const message = `terminal pane host ${vendored.version} is already installed; nothing downloaded`;
			if (json) {
				const document = {
					ok: true,
					version: vendored.version,
					skipped: true,
					pruned: [],
					message,
				};
				process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
				return 0;
			}
			process.stdout.write(`${message}\n`);
			return 0;
		}
	}
	const { installProgram } = await import("../lib/programs/index.js");
	const force = rest.includes("--force") || rest.includes("-f");
	const result = await installProgram("herdr", { force });
	const message = result.ok
		? `terminal pane host ${result.version} installed`
		: "terminal pane host could not be installed; run `pancode doctor` for details";
	if (json) {
		const document = {
			ok: result.ok,
			version: result.version,
			skipped: false,
			pruned: result.pruned,
			message,
		};
		process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
		return result.ok ? 0 : 1;
	}
	if (!result.ok) {
		printError(message);
		return 1;
	}
	printOk(message);
	return 0;
}
