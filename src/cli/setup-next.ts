// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode setup --next` (hidden): the next step for this home in plain text, for the installers' closing
 * message. It reads the setup status and what PanCode would offer on first launch (environment variable names, a
 * local server's address, never a secret) and writes no settings, so running it does not make the home "returning".
 */
import { readSettings } from "../core/config.js";
import { readPancodeVersion } from "../core/package-root.js";
import { mainRoute } from "../core/route-layers.js";
import {
	formatComponentConnections,
	missingRuntimeComponents,
	type RuntimeComponentInspection,
} from "../domains/install/runtime-components.js";
import type { Candidate } from "../domains/install/setup-status.js";
import { describeMissing } from "../domains/install/setup-status.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import type { RuntimeComponentInspector } from "./default-connection.js";

const INDENT = "       ";

function foundName(candidate: Candidate<ConnectionDescriptor>): string {
	switch (candidate.source) {
		case "env-key":
			return candidate.label;
		case "local-server":
			return `a model server at ${candidate.label}`;
		case "stored-login":
			if (candidate.connection.runtime === "copilot-sdk") return "GitHub Copilot CLI";
			return `a stored sign-in for ${candidate.connection.runtime}`;
		default:
			return `connection ${candidate.connection.id}`;
	}
}

function extraMissingComponentLines(
	settings: ReturnType<typeof readSettings>,
	alreadyNamed: string | null,
	inspect?: RuntimeComponentInspector,
): string[] {
	return missingRuntimeComponents(settings, inspect)
		.filter((entry) => entry.id !== alreadyNamed)
		.map((entry) => {
			const who = formatComponentConnections(entry.connections);
			const inspection: RuntimeComponentInspection = entry.inspection;
			if (inspection.state === "broken") {
				return `${INDENT}Configured ${who} needs the ${entry.id} component, whose install is broken (${inspection.error}). Run: ${inspection.command}`;
			}
			if (inspection.state === "missing" && inspection.preparedPrefix !== undefined) {
				return `${INDENT}Configured ${who} needs the ${entry.id} component, which is missing from PANCODE_CLAUDE_SDK_DIR (${inspection.preparedPrefix}). Run: ${inspection.command}`;
			}
			return `${INDENT}Configured ${who} needs the ${entry.id} component, which is not installed. Run: ${inspection.command}`;
		});
}

/** The closing lines for the current state; the installer adds the PATH lines after them. */
export async function nextStepLines(
	probe: { readJson?: (url: string, signal: AbortSignal) => Promise<unknown> } = {},
	platform: NodeJS.Platform = process.platform,
	inspect?: RuntimeComponentInspector,
): Promise<string[]> {
	// Windows PowerShell 5.1 rejects `&&`; `;` runs in PowerShell 5.1 and 7 alike.
	const nextCommand = platform === "win32" ? "cd <your project>; pancode" : "cd <your project> && pancode";
	const lines = [`PanCode ${readPancodeVersion()} is installed.`, `Next:  ${nextCommand}`];
	let settings: ReturnType<typeof readSettings>;
	try {
		settings = readSettings();
	} catch {
		lines.push(`${INDENT}Your settings need a repair first. Run: pancode doctor`);
		return lines;
	}
	const { classifyDefaultConnection, firstMissing, firstRecordedMissing } = await import("./default-connection.js");
	if (classifyDefaultConnection(settings, inspect).kind === "usable") {
		const main = mainRoute(settings);
		lines.push(`${INDENT}Chat uses ${main?.connection ?? "(none)"}${main?.model ? ` / ${main.model}` : ""}.`);
		const gap = await firstRecordedMissing(settings);
		// Right after an install nothing has answered yet, which is no gap to report here.
		if (gap !== null && gap.kind !== "untested") lines.push(`${INDENT}${describeMissing(gap).sentence}`);
		lines.push(...extraMissingComponentLines(settings, null, inspect));
		return lines;
	}
	const missing = firstMissing(settings, inspect);
	if (missing !== null) {
		const described = describeMissing(missing);
		lines.push(`${INDENT}${described.sentence}`);
		if (described.command && !described.sentence.includes(described.command))
			lines.push(`${INDENT}Run: ${described.command}`);
		lines.push(...extraMissingComponentLines(settings, missing.kind === "component" ? missing.component : null, inspect));
		return lines;
	}
	const { getRuntimeRegistry } = await import("../domains/providers/registry.js");
	const { registerBuiltinRuntimes } = await import("../domains/providers/runtimes/builtins.js");
	const registry = getRuntimeRegistry();
	if (registry.list().length === 0) registerBuiltinRuntimes(registry);
	const { collectSetupCandidates } = await import("./detect-chat-routes.js");
	const found = (await collectSetupCandidates(settings, probe)).map(foundName);
	lines.push(
		`${INDENT}The first launch sets up a model and starts a short tour.${found.length > 0 ? ` Found: ${[...new Set(found)].join(", ")}.` : ""}`,
	);
	lines.push(...extraMissingComponentLines(settings, null, inspect));
	return lines;
}

const SETUP_USAGE =
	"usage: pancode setup --next\n  print the first-launch next steps (the installers' closing message)\n";

export async function runSetupCommand(args: ReadonlyArray<string>): Promise<number> {
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
		process.stdout.write(SETUP_USAGE);
		return 0;
	}
	if (args.length !== 1 || args[0] !== "--next") {
		process.stderr.write("usage: pancode setup --next\n");
		return 2;
	}
	process.stdout.write(`${(await nextStepLines()).join("\n")}\n`);
	return 0;
}
