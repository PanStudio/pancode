// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { readLayeredSettings } from "../core/settings-layers.js";
import { scaffoldExtension } from "../domains/extensions/authoring/scaffold.js";
import { testExtensionPackage } from "../domains/extensions/authoring/test-runner.js";
import { validateExtensionPackage } from "../domains/extensions/authoring/validate.js";
import { printError } from "./argv.js";
import { leaves as extensionLeaves } from "./specs/extensions.js";

function leafUsage(leafPath: string): string {
	return `pancode ${extensionLeaves.find((leaf) => leaf.path.join(" ") === leafPath)?.usage ?? leafPath}`;
}

const HELP = `${leafUsage("extensions init")}
${leafUsage("extensions validate")}
${leafUsage("extensions test")}
`;

export async function runExtensionsAuthoring(argv: ReadonlyArray<string>): Promise<number> {
	const [command, ...args] = argv;
	let positional: string | undefined;
	let template: string | undefined;
	let out: string | undefined;
	let json = false;
	try {
		for (let index = 0; index < args.length; index++) {
			const arg = args[index];
			if (arg === "--help" || arg === "-h") {
				process.stdout.write(HELP);
				return 0;
			}
			if (arg === "--json" && command === "validate" && !json) {
				json = true;
				continue;
			}
			if (command === "init" && (arg === "--template" || arg === "--out")) {
				const value = args[++index];
				if (!value || value.startsWith("-") || (arg === "--template" ? template !== undefined : out !== undefined))
					throw new Error(`invalid ${arg}`);
				if (arg === "--template") template = value;
				else out = value;
				continue;
			}
			if (!arg || arg.startsWith("-") || positional) throw new Error(`unexpected argument: ${arg}`);
			positional = arg;
		}
		if (!positional || !["init", "validate", "test"].includes(command ?? ""))
			throw new Error("a package id or path is required");
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		process.stderr.write(HELP);
		return 2;
	}
	try {
		if (command === "init") {
			const path = scaffoldExtension(positional, {
				...(template === undefined ? {} : { template }),
				...(out === undefined ? {} : { dir: out }),
			});
			process.stdout.write(
				`Created ${positional} (${template ?? "status"}) at ${path}\nNext: pancode extensions validate ${path}\nThen: pancode extensions test ${path}\n`,
			);
			return 0;
		}
		if (command === "test") return await testExtensionPackage(resolve(positional));
		const report = await validateExtensionPackage(positional, {
			unixSockets: readLayeredSettings(process.cwd()).settings.safety.sandboxUnixSockets,
		});
		if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		else {
			process.stdout.write(`${report.valid ? "Valid" : "Invalid"}: ${report.path}\n`);
			for (const diagnostic of report.diagnostics)
				process.stdout.write(
					`${diagnostic.type}: ${diagnostic.message}${diagnostic.path ? ` (${diagnostic.path})` : ""}\n`,
				);
			if (report.envelope)
				process.stdout.write(
					`Capability envelope (operator consent):\n${JSON.stringify(report.envelope, null, 2)}\nSHA-256: ${report.envelopeDigest}\n`,
				);
			process.stdout.write(
				`Registration check: ${report.registration.status}${report.registration.reason ? ` (${report.registration.reason})` : ""}\n${report.registration.notice}\n`,
			);
		}
		return report.valid ? 0 : 1;
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 1;
	}
}
