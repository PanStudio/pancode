// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Internal lazy CLI seam for host-owned remote-tab sessions (`pancode remote-tab`).
 *
 * Hidden from public `--help` and `--help --all`. Keeps local interactive boot
 * and defaults untouched while giving Phase 1 and Phase 2 a real callable
 * host-side entry point with strict managed-launcher enforcement (no remote
 * commands or env accepted).
 */

import {
	attachRemoteTabHostSession,
	cleanupManagedRemoteTabs,
	createRemoteTabHostSession,
	detachRemoteTabHostSession,
	endRemoteTabHostSession,
	fenceDeadRemoteTabViewer,
	inspectRemoteTabHostSession,
	listManagedRemoteTabs,
	REMOTE_TAB_EXIT_CODES,
	type RemoteTabLifecycleState,
	remoteTabHostIdentity,
	resolveManagedPancodeCliEntry,
} from "../lib/herdr/remote-tab-host.js";
import { buildRemoteTabHostArgv, runRemoteTabViewerLoop } from "../lib/panterm/remote-tab.js";
import { runRemoteLaneBridge } from "./remote-lane.js";

const USAGE = `usage: pancode remote-tab <identity|create|attach|status|detach|end|list|cleanup|lane-bridge> [options]
  internal: manages host-owned persistent herdr sessions for remote tabs
`;

function writeJson(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value)}\n`);
}

function parseValueFlag(args: ReadonlyArray<string>, index: number, flag: string): string | null {
	const next = args[index + 1];
	if (next === undefined || next.startsWith("-")) {
		process.stderr.write(`pancode remote-tab: ${flag} requires a value\n`);
		return null;
	}
	return next;
}

function parsePositiveInt(raw: string, flag: string): number | null {
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== raw) {
		process.stderr.write(`pancode remote-tab: ${flag} must be a positive integer\n`);
		return null;
	}
	return parsed;
}

function lifecycleExitCode(status: RemoteTabLifecycleState, fallback: number): number {
	if (status === "unknown") return REMOTE_TAB_EXIT_CODES.unknown;
	if (status === "ended") return REMOTE_TAB_EXIT_CODES.ended;
	return fallback;
}

async function readTicketFromStdin(): Promise<string | null> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of process.stdin) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
		total += buf.byteLength;
		if (total > 512) return null;
		chunks.push(buf);
	}
	const raw = Buffer.concat(chunks)
		.toString("utf8")
		.replace(/\r?\n$/u, "")
		.trim();
	return raw.length > 0 && raw.length <= 256 ? raw : null;
}

async function runCreate(args: ReadonlyArray<string>): Promise<number> {
	let cwd: string | undefined;
	let memberId: string | undefined;
	let json = false;
	let ticketStdin = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] ?? "";
		if (arg === "--json") json = true;
		else if (arg === "--ticket-stdin") ticketStdin = true;
		else if (arg === "--cwd" || arg === "--member") {
			const value = parseValueFlag(args, i, arg);
			if (value === null) return REMOTE_TAB_EXIT_CODES.usage;
			if (arg === "--cwd") cwd = value;
			else memberId = value;
			i += 1;
		} else {
			process.stderr.write(`pancode remote-tab create: unexpected argument '${arg}'\n`);
			return REMOTE_TAB_EXIT_CODES.usage;
		}
	}
	let mailLaunchToken: string | undefined;
	if (ticketStdin) {
		const token = await readTicketFromStdin();
		if (token === null) {
			process.stderr.write("pancode remote-tab create: --ticket-stdin requires a non-empty bounded token on stdin\n");
			return REMOTE_TAB_EXIT_CODES.usage;
		}
		mailLaunchToken = token;
	}
	const result = await createRemoteTabHostSession({
		...(cwd !== undefined ? { cwd } : {}),
		...(memberId !== undefined ? { memberId } : {}),
		...(mailLaunchToken !== undefined ? { mailLaunchToken } : {}),
	});
	if (json) writeJson(result);
	else if (result.ok) process.stdout.write(`${result.ref}\n`);
	else process.stderr.write(`pancode remote-tab create: ${result.error}\n`);
	return result.ok ? REMOTE_TAB_EXIT_CODES.ok : REMOTE_TAB_EXIT_CODES.failed;
}

async function runAttach(args: ReadonlyArray<string>): Promise<number> {
	let ref: string | undefined;
	let reconnect = false;
	let maxAttempts: number | undefined;
	let initialDelayMs: number | undefined;
	let budgetMs: number | undefined;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] ?? "";
		if (arg === "--reconnect") reconnect = true;
		else if (arg === "--max-attempts" || arg === "--initial-delay-ms" || arg === "--budget-ms") {
			const value = parseValueFlag(args, i, arg);
			if (value === null) return REMOTE_TAB_EXIT_CODES.usage;
			const num = parsePositiveInt(value, arg);
			if (num === null) return REMOTE_TAB_EXIT_CODES.usage;
			if (arg === "--max-attempts") maxAttempts = num;
			else if (arg === "--initial-delay-ms") initialDelayMs = num;
			else budgetMs = num;
			i += 1;
		} else if (arg.startsWith("-")) {
			process.stderr.write(`pancode remote-tab attach: unexpected flag '${arg}'\n`);
			return REMOTE_TAB_EXIT_CODES.usage;
		} else if (ref === undefined) {
			ref = arg;
		} else {
			process.stderr.write(`pancode remote-tab attach: unexpected argument '${arg}'\n`);
			return REMOTE_TAB_EXIT_CODES.usage;
		}
	}
	if (ref === undefined) {
		process.stderr.write("pancode remote-tab attach: missing <ref>\n");
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	if (!reconnect) {
		const result = await attachRemoteTabHostSession(ref);
		if (!result.ok && result.error) process.stderr.write(`pancode remote-tab attach: ${result.error}\n`);
		return result.exitCode;
	}
	const result = await runRemoteTabViewerLoop({
		ref,
		spawnSpec: {
			file: process.execPath,
			args: [resolveManagedPancodeCliEntry(), ...buildRemoteTabHostArgv({ kind: "attach", ref })],
		},
		inspectStatus: async () => (await inspectRemoteTabHostSession(ref)).status,
		onViewerDrop: async () => fenceDeadRemoteTabViewer(ref),
		...(maxAttempts !== undefined ? { maxAttempts } : {}),
		...(initialDelayMs !== undefined ? { initialDelayMs } : {}),
		...(budgetMs !== undefined ? { budgetMs } : {}),
	});
	if (result.outcome === "unknown") return REMOTE_TAB_EXIT_CODES.unknown;
	if (result.outcome === "ended") {
		return result.lastExitCode === REMOTE_TAB_EXIT_CODES.ok && result.lastSignal === null
			? REMOTE_TAB_EXIT_CODES.ok
			: REMOTE_TAB_EXIT_CODES.ended;
	}
	if (result.outcome === "busy") return REMOTE_TAB_EXIT_CODES.busy;
	if (result.outcome === "disconnected") return REMOTE_TAB_EXIT_CODES.viewerDropped;
	return REMOTE_TAB_EXIT_CODES.ok;
}

async function runRefSubcommand(verb: "status" | "detach" | "end", args: ReadonlyArray<string>): Promise<number> {
	let ref: string | undefined;
	let json = false;
	for (const arg of args) {
		if (arg === "--json") json = true;
		else if (arg.startsWith("-")) {
			process.stderr.write(`pancode remote-tab ${verb}: unexpected flag '${arg}'\n`);
			return REMOTE_TAB_EXIT_CODES.usage;
		} else if (ref === undefined) {
			ref = arg;
		} else {
			process.stderr.write(`pancode remote-tab ${verb}: unexpected argument '${arg}'\n`);
			return REMOTE_TAB_EXIT_CODES.usage;
		}
	}
	if (ref === undefined) {
		process.stderr.write(`pancode remote-tab ${verb}: missing <ref>\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	if (verb === "status") {
		const report = await inspectRemoteTabHostSession(ref);
		if (json) writeJson(report);
		else {
			const pidPart = report.livePid !== null ? ` pid=${report.livePid}` : "";
			const viewerPart = report.viewerPid !== null ? ` viewer=${report.viewerPid}` : "";
			process.stdout.write(`${report.ref} ${report.status}${pidPart}${viewerPart}\n`);
		}
		return lifecycleExitCode(report.status, REMOTE_TAB_EXIT_CODES.ok);
	}
	const action = verb === "detach" ? await detachRemoteTabHostSession(ref) : await endRemoteTabHostSession(ref);
	if (json) writeJson(action);
	else if (action.ok) process.stdout.write(`${action.ref} ${action.status}\n`);
	else process.stderr.write(`pancode remote-tab ${verb}: ${action.error ?? action.status}\n`);
	return action.ok ? REMOTE_TAB_EXIT_CODES.ok : lifecycleExitCode(action.status, REMOTE_TAB_EXIT_CODES.failed);
}

async function runListOrCleanup(verb: "list" | "cleanup", args: ReadonlyArray<string>): Promise<number> {
	let json = false;
	for (const arg of args) {
		if (arg === "--json") json = true;
		else {
			process.stderr.write(`pancode remote-tab ${verb}: unexpected argument '${arg}'\n`);
			return REMOTE_TAB_EXIT_CODES.usage;
		}
	}
	if (verb === "list") {
		const entries = await listManagedRemoteTabs();
		if (json) writeJson({ entries });
		else {
			for (const entry of entries) {
				const pidPart = entry.livePid !== null ? ` pid=${entry.livePid}` : "";
				const orphanPart = entry.orphan ? " orphan" : "";
				process.stdout.write(`${entry.ref} ${entry.status}${pidPart}${orphanPart}\n`);
			}
		}
		return REMOTE_TAB_EXIT_CODES.ok;
	}
	const cleaned = await cleanupManagedRemoteTabs();
	if (json) writeJson(cleaned);
	else {
		process.stdout.write(
			`removed=${cleaned.removedRefs.length} stopped=${cleaned.stoppedSessions.length} preserved=${cleaned.preservedLiveRefs.length}\n`,
		);
	}
	return REMOTE_TAB_EXIT_CODES.ok;
}

function runIdentity(args: ReadonlyArray<string>): number {
	let json = false;
	for (const arg of args) {
		if (arg === "--json") json = true;
		else {
			process.stderr.write(`pancode remote-tab identity: unexpected argument '${arg}'\n`);
			return REMOTE_TAB_EXIT_CODES.usage;
		}
	}
	const identity = remoteTabHostIdentity();
	if (json) writeJson(identity);
	else process.stdout.write(`${identity.protocol} ${identity.pancodeVersion} ${identity.buildId ?? ""}\n`);
	return REMOTE_TAB_EXIT_CODES.ok;
}

export async function runRemoteTabCommand(args: ReadonlyArray<string>): Promise<number> {
	const sub = args[0];
	if (sub === undefined || sub === "--help" || sub === "-h") {
		process.stdout.write(USAGE);
		return REMOTE_TAB_EXIT_CODES.ok;
	}
	const rest = args.slice(1);
	if (sub === "identity") return runIdentity(rest);
	if (sub === "create") return runCreate(rest);
	if (sub === "attach") return runAttach(rest);
	if (sub === "status" || sub === "detach" || sub === "end") return runRefSubcommand(sub, rest);
	if (sub === "list" || sub === "cleanup") return runListOrCleanup(sub, rest);
	if (sub === "lane-bridge") {
		const ref = rest[0];
		if (ref === undefined || rest.length !== 1 || ref.startsWith("-")) {
			process.stderr.write("pancode remote-tab lane-bridge: expected <ref>\n");
			return REMOTE_TAB_EXIT_CODES.usage;
		}
		return runRemoteLaneBridge(ref);
	}
	process.stderr.write(`pancode remote-tab: unknown subcommand '${sub}'\n${USAGE}`);
	return REMOTE_TAB_EXIT_CODES.usage;
}
