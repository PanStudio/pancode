// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { pancodeStateDir } from "../core/xdg.js";
import {
	grantTelemetryConsent,
	readTelemetryConsent,
	resolveConsentWorkspace,
	revokeTelemetryConsent,
} from "../domains/telemetry/consent.js";
import { applyTelemetryPrune, DEFAULT_PRUNE_POLICY, planTelemetryPrune } from "../domains/telemetry/retention.js";
import { printError } from "./argv.js";
import { formatBytes } from "./install-presenter.js";
import { leafUsage } from "./lib/help.js";
import { writeCliFailure } from "./lib/json-out.js";
import { leaves as telemetryLeaves } from "./specs/telemetry.js";

const HELP = `pancode ${leafUsage(telemetryLeaves, "telemetry consent")}
pancode ${leafUsage(telemetryLeaves, "telemetry prune")}
pancode telemetry verify <session | scope-dir | archive> [--imported <install-id>] [--json]
pancode telemetry verify --run <run-id> [--imported <install-id>] [--json]
pancode ${leafUsage(telemetryLeaves, "telemetry doctor")}
pancode ${leafUsage(telemetryLeaves, "telemetry quota")}
pancode ${leafUsage(telemetryLeaves, "telemetry health")}
pancode ${leafUsage(telemetryLeaves, "telemetry runs")}

consent records, for this operator, that research content capture may run in a
project (default: the current directory) and everything under it. Capture also
needs telemetry.mode: research and telemetry.research.content: true. The record
lives in PanCode's state directory, never in the project. --revoke deletes
it; content captured before that stays in the sessions that recorded it. --list
shows every consent.

prune lists, oldest first, the telemetry it would remove: session call journals
and their objects past --days (90) or over --max-gib (1) in total, unreferenced
run journals by the same rule, objects no record cites, and research content
past --research-days (30) or over --research-max-gib (4). It never touches a
live or locked session or run, a fork parent a kept child reads, or a run a
kept journal references, and a session it cannot fully read keeps
its objects. Research content expires before the records that cite it, which
then read as missing.
The run ledger is not a telemetry journal and stays. Nothing
is deleted without --apply, which re-checks each owner first and prints every
file it removed.

verify checks a sealed scope directory (a session, run or process directory under
the telemetry root) with nothing but its own files: every segment and object
bundle.json lists against its size and sha256, the journal hash chain from the
first segment header, and the seal record's head, line count and file lists. It
prints verified, unsealed (live or never sealed) or failed with the first
mismatch, and exits 0 only when the scope verifies, 2 on a usage error. Given a share
archive, it verifies the archive's manifest and every bundle in it the same way.

doctor shows the effective capture mode for the current directory against what
settings request, the research content consent that covers it, the newest
session journal's health through the read model (records, skipped and damaged
lines, gaps, duplicates), and the seal state of every session, run and process
scope: a scope with bundle.json is verified as verify does, any other counts as
unsealed. It exits 1 when a seal fails, the consent store is unreadable or the
newest journal has damaged lines.

quota, health and runs print the DTO ACP's telemetry methods return, read from
the state directory: quota from the readings this host journaled (no provider is
polled), health for this process, runs for the worker runs a session referenced.
`;

async function runPrune(argv: ReadonlyArray<string>): Promise<number> {
	const policy = { ...DEFAULT_PRUNE_POLICY };
	const numeric: Record<string, (value: number) => void> = {
		"--days": (value) => {
			policy.days = value;
		},
		"--max-gib": (value) => {
			policy.maxBytes = value * 1024 ** 3;
		},
		"--research-days": (value) => {
			policy.researchDays = value;
		},
		"--research-max-gib": (value) => {
			policy.researchMaxBytes = value * 1024 ** 3;
		},
	};
	let apply = false;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index] as string;
		const set = numeric[arg];
		const value = Number(argv[index + 1]);
		if (arg === "--apply") apply = true;
		else if (set && Number.isFinite(value) && value > 0) {
			set(value);
			index += 1;
		} else {
			printError(set ? `telemetry prune: ${arg} needs a positive number` : `telemetry prune: unexpected argument: ${arg}`);
			process.stderr.write(HELP);
			return 2;
		}
	}
	const stateDir = pancodeStateDir();
	let plan: Awaited<ReturnType<typeof planTelemetryPrune>>;
	try {
		plan = await planTelemetryPrune(stateDir, policy);
	} catch (error) {
		printError(`cannot plan telemetry prune: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	for (const hold of plan.held) process.stdout.write(`kept ${hold.path} (${hold.reason})\n`);
	const total = plan.remove.reduce((sum, action) => sum + action.bytes, 0);
	if (!apply) {
		for (const action of plan.remove)
			process.stdout.write(`would remove ${action.path} (${formatBytes(action.bytes)}, ${action.reason})\n`);
		process.stdout.write(
			`dry run: ${plan.remove.length} file(s), ${formatBytes(total)} of ${formatBytes(plan.standardBytes)} standard and ${formatBytes(plan.researchBytes)} research telemetry; nothing removed (pass --apply)\n`,
		);
		return 0;
	}
	const result = await applyTelemetryPrune(plan);
	for (const action of result.removed)
		process.stdout.write(`removed ${action.path} (${formatBytes(action.bytes)}, ${action.reason})\n`);
	for (const skipped of result.skipped) process.stdout.write(`skipped ${skipped.path} (${skipped.reason})\n`);
	const removed = result.removed.reduce((sum, action) => sum + action.bytes, 0);
	process.stdout.write(
		`removed ${result.removed.length} file(s), ${formatBytes(removed)}; skipped ${result.skipped.length}\n`,
	);
	return 0;
}

function runConsent(argv: ReadonlyArray<string>): number {
	let projectArg: string | undefined;
	let revoke = false;
	let list = false;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--revoke") revoke = true;
		else if (arg === "--list") list = true;
		else if (arg === "--project" && projectArg === undefined && argv[index + 1]?.startsWith("--") === false) {
			projectArg = argv[index + 1];
			index += 1;
		} else {
			printError(
				arg === "--project"
					? "telemetry consent: --project needs one directory"
					: `telemetry consent: unexpected argument: ${arg}`,
			);
			process.stderr.write(HELP);
			return 2;
		}
	}
	if (list && (revoke || projectArg !== undefined)) {
		printError("telemetry consent: --list cannot be combined with --revoke or --project");
		process.stderr.write(HELP);
		return 2;
	}
	const stateDir = pancodeStateDir();
	if (list) {
		const read = readTelemetryConsent(stateDir);
		if (read.error) {
			printError(`telemetry consent store is unreadable: ${read.error}`);
			return 1;
		}
		if (read.entries.length === 0) process.stdout.write("no project has research content consent\n");
		for (const entry of read.entries)
			process.stdout.write(
				`${entry.workspace}  granted ${entry.grantedAt} by ${entry.grantedBy.user}@${entry.grantedBy.host}\n`,
			);
		return 0;
	}
	const requested = projectArg ?? process.cwd();
	let workspace: string;
	try {
		workspace = resolveConsentWorkspace(requested);
	} catch (error) {
		// A project that no longer exists can still be revoked by the path it was granted under.
		if (!revoke) {
			printError(`cannot resolve project ${requested}: ${error instanceof Error ? error.message : String(error)}`);
			return 1;
		}
		workspace = resolve(requested);
	}
	try {
		if (revoke) {
			const removed = revokeTelemetryConsent(stateDir, workspace);
			process.stdout.write(
				removed
					? `revoked research content consent for ${workspace} (granted ${removed.grantedAt} by ${removed.grantedBy.user}@${removed.grantedBy.host}); content already captured stays in the sessions that recorded it\n`
					: `no research content consent is recorded for ${workspace}\n`,
			);
			return 0;
		}
		const granted = grantTelemetryConsent(stateDir, workspace);
		process.stdout.write(
			`${granted.existed ? "research content consent already recorded" : "recorded research content consent"} for ${workspace} (${granted.entry.grantedAt}); capture runs there only with telemetry.mode: research and telemetry.research.content: true\n`,
		);
		return 0;
	} catch (error) {
		printError(`cannot update telemetry consent: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

/** The read model's commands; its module, the folds and the session loader load only for them. */
const READ_COMMANDS = new Set(["inspect", "calls", "cost", "cache", "timeline", "why-stopped", "explain"]);

/** The read model's request/reply snapshots, the CLI routes for ACP's quota, health and runs methods. */
const SNAPSHOT_COMMANDS = new Set(["quota", "health", "runs"]);

/**
 * The help a leaf prints for `--help`. Each leaf parser refuses flags it does not
 * know, so without this `telemetry share --help` answered "--help needs a value"
 * and the others exited 2 with an unknown-flag error.
 */
async function leafHelp(command: string): Promise<string | null> {
	if (READ_COMMANDS.has(command)) return (await import("./telemetry-read.js")).READ_HELP;
	if (command === "share" || command === "import") return (await import("./telemetry-share.js")).SHARE_HELP;
	if (command === "insights") return (await import("./telemetry-insights.js")).INSIGHTS_HELP;
	if (command === "consent" || command === "prune" || command === "doctor" || SNAPSHOT_COMMANDS.has(command))
		return HELP;
	if (command === "tokens") return (await import("./telemetry-tokens.js")).TOKENS_HELP;
	if (command === "surfaces") return (await import("./telemetry-surfaces.js")).SURFACES_HELP;
	return null;
}

export async function runTelemetryCommand(argv: ReadonlyArray<string>): Promise<number> {
	if (argv[0] === "--help" || argv[0] === "-h") {
		process.stdout.write(await fullHelp());
		return 0;
	}
	if (argv[0] !== undefined && (argv.includes("--help") || argv.includes("-h"))) {
		const help = await leafHelp(argv[0]);
		if (help !== null) {
			process.stdout.write(help);
			return 0;
		}
	}
	// The group's summary offers `--json`, so it may stand before the subcommand as well as after it.
	if (argv[0] === "--json") {
		const rest = argv.filter((arg) => arg !== "--json");
		if (rest.length > 0) return runTelemetryCommand([...rest, "--json"]);
		writeCliFailure({
			path: ["telemetry"],
			slug: "usage",
			message: "--json needs a report, such as health, quota or inspect <session>",
			json: true,
		});
		return 2;
	}
	if (argv[0] !== undefined && READ_COMMANDS.has(argv[0]))
		return (await import("./telemetry-read.js")).runTelemetryReadCommand(argv);
	if (argv[0] === "consent") return runConsent(argv.slice(1));
	if (argv[0] === "share") return (await import("./telemetry-share.js")).runTelemetryShare(argv.slice(1));
	if (argv[0] === "import") return (await import("./telemetry-share.js")).runTelemetryImport(argv.slice(1));
	if (argv[0] === "prune") return runPrune(argv.slice(1));
	if (argv[0] === "verify") return (await import("./telemetry-verify.js")).runTelemetryVerify(argv.slice(1));
	if (argv[0] === "doctor") return (await import("./telemetry-doctor.js")).runTelemetryDoctor(argv.slice(1));
	if (argv[0] === "insights") return (await import("./telemetry-insights.js")).runTelemetryInsights(argv.slice(1));
	if (argv[0] === "tokens") return (await import("./telemetry-tokens.js")).runTelemetryTokens(argv.slice(1));
	if (argv[0] === "surfaces") return (await import("./telemetry-surfaces.js")).runTelemetrySurfaces(argv.slice(1));
	if (argv[0] !== undefined && SNAPSHOT_COMMANDS.has(argv[0]))
		return (await import("./telemetry-snapshot.js")).runTelemetrySnapshot(argv);
	if (argv[0] !== undefined) printError(`unknown telemetry command: ${argv[0]}`);
	process.stderr.write(await fullHelp());
	return 2;
}

async function fullHelp(): Promise<string> {
	const sections = [
		(await import("./telemetry-read.js")).READ_HELP,
		HELP,
		(await import("./telemetry-share.js")).SHARE_HELP,
		(await import("./telemetry-insights.js")).INSIGHTS_HELP,
		(await import("./telemetry-tokens.js")).TOKENS_HELP,
		(await import("./telemetry-surfaces.js")).SURFACES_HELP,
	];
	// Each subcommand's usage block starts after a blank line, not straight under the previous paragraph.
	return `${sections.map((section) => section.trimEnd()).join("\n\n")}\n`;
}
