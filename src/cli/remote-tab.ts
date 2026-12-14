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

import { relaunchScript } from "../core/relaunch-script.js";
import { liveSessionView, ownerOnThisHost } from "../lib/heartbeat/heartbeat.js";
import {
	attachRemoteTabHostSession,
	cleanupManagedRemoteTabs,
	createRemoteTabHostSession,
	detachRemoteTabHostSession,
	endRemoteTabHostSession,
	fenceDeadRemoteTabViewer,
	findManagedRemoteTabForOwner,
	inspectRemoteTabHostSession,
	listManagedRemoteTabs,
	REMOTE_TAB_EXIT_CODES,
	type RemoteTabLifecycleState,
	remoteTabHostIdentity,
	resolveManagedPancodeCliEntry,
} from "../lib/herdr/remote-tab-host.js";
import { buildRemoteTabHostArgv, runRemoteTabViewerLoop } from "../lib/panterm/remote-tab.js";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import { parseCommandFlags } from "./lib/flags.js";
import { runRemoteLaneBridge } from "./remote-lane.js";

const USAGE = `usage: pancode remote-tab <identity|create|attach|status|detach|end|list|cleanup|lane-bridge> [options]
  internal: manages host-owned persistent herdr sessions for remote tabs
`;

function writeJson(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value)}\n`);
}

export async function runPersistentTerminal(request: { args: readonly string[] } | { id: string }): Promise<number> {
	const label = "id" in request ? "session reattach" : "--persist";
	const refuse = (message: string): number => {
		process.stderr.write(`pancode ${label}: ${message}\n`);
		return 1;
	};
	if (process.platform !== "linux") return refuse("persistent terminals require Linux with herdr");
	const herdrBinary = findExecutableOnPath("herdr");
	if (!herdrBinary) return refuse("herdr is required but was not found on PATH");
	if (!process.stdin.isTTY || !process.stdout.isTTY)
		return refuse("an interactive terminal is required; use ssh -t for a remote terminal");
	let ref: string;
	if ("id" in request) {
		const live = liveSessionView(request.id);
		if (!live || live.terminateRequested || ownerOnThisHost(live) !== "alive")
			return refuse("no live session with that id on this host; see pancode session list");
		const managed = live.record.surface === "tui" ? findManagedRemoteTabForOwner(live.record) : null;
		if (!managed) return refuse("this session has no persistent terminal; start one with pancode --persist");
		ref = managed;
	} else {
		const created = await createRemoteTabHostSession({
			cwd: process.cwd(),
			herdrBinary,
			env: { ...process.env, PANCODE_INTERACTIVE: "1" },
			managedLaunchArgv: [process.execPath, relaunchScript(resolveManagedPancodeCliEntry()), ...request.args],
		});
		if (!created.ok) return refuse(created.error);
		ref = created.ref;
	}
	const result = await attachRemoteTabHostSession(ref, { herdrBinary });
	if (!result.ok) process.stderr.write(`pancode ${label}: ${result.error ?? result.outcome}\n`);
	return result.exitCode;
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
	const parsed = parseCommandFlags(args, {
		json: { kind: "boolean" },
		"ticket-stdin": { kind: "boolean" },
		cwd: { kind: "value" },
		member: { kind: "value" },
	});
	if (!parsed.ok) {
		process.stderr.write(`pancode remote-tab create: ${parsed.message}\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	if (parsed.positional.length > 0) {
		process.stderr.write(`pancode remote-tab create: unexpected argument '${parsed.positional[0]}'\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	const cwd = parsed.flags.cwd;
	const memberId = parsed.flags.member;
	if (cwd === "") {
		process.stderr.write("pancode remote-tab create: --cwd requires a value\n");
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	if (memberId === "") {
		process.stderr.write("pancode remote-tab create: --member requires a value\n");
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	const json = parsed.flags.json === true;
	const ticketStdin = parsed.flags["ticket-stdin"] === true;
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
	const parsed = parseCommandFlags(args, {
		reconnect: { kind: "boolean" },
		"max-attempts": { kind: "value" },
		"initial-delay-ms": { kind: "value" },
		"budget-ms": { kind: "value" },
	});
	if (!parsed.ok) {
		process.stderr.write(`pancode remote-tab attach: ${parsed.message}\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	const [ref, extra] = parsed.positional;
	if (extra !== undefined) {
		process.stderr.write(`pancode remote-tab attach: unexpected argument '${extra}'\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	if (ref === undefined) {
		process.stderr.write("pancode remote-tab attach: missing <ref>\n");
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	const reconnect = parsed.flags.reconnect === true;
	let maxAttempts: number | undefined;
	if (parsed.flags["max-attempts"] !== undefined) {
		const num = parsePositiveInt(parsed.flags["max-attempts"], "--max-attempts");
		if (num === null) return REMOTE_TAB_EXIT_CODES.usage;
		maxAttempts = num;
	}
	let initialDelayMs: number | undefined;
	if (parsed.flags["initial-delay-ms"] !== undefined) {
		const num = parsePositiveInt(parsed.flags["initial-delay-ms"], "--initial-delay-ms");
		if (num === null) return REMOTE_TAB_EXIT_CODES.usage;
		initialDelayMs = num;
	}
	let budgetMs: number | undefined;
	if (parsed.flags["budget-ms"] !== undefined) {
		const num = parsePositiveInt(parsed.flags["budget-ms"], "--budget-ms");
		if (num === null) return REMOTE_TAB_EXIT_CODES.usage;
		budgetMs = num;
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
	const parsed = parseCommandFlags(args, { json: { kind: "boolean" } });
	if (!parsed.ok) {
		process.stderr.write(`pancode remote-tab ${verb}: ${parsed.message}\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	const [ref, extra] = parsed.positional;
	if (extra !== undefined) {
		process.stderr.write(`pancode remote-tab ${verb}: unexpected argument '${extra}'\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	if (ref === undefined) {
		process.stderr.write(`pancode remote-tab ${verb}: missing <ref>\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	const json = parsed.flags.json === true;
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
	const parsed = parseCommandFlags(args, { json: { kind: "boolean" } });
	if (!parsed.ok) {
		process.stderr.write(`pancode remote-tab ${verb}: ${parsed.message}\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	if (parsed.positional.length > 0) {
		process.stderr.write(`pancode remote-tab ${verb}: unexpected argument '${parsed.positional[0]}'\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	const json = parsed.flags.json === true;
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
	const parsed = parseCommandFlags(args, { json: { kind: "boolean" } });
	if (!parsed.ok) {
		process.stderr.write(`pancode remote-tab identity: ${parsed.message}\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	if (parsed.positional.length > 0) {
		process.stderr.write(`pancode remote-tab identity: unexpected argument '${parsed.positional[0]}'\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	const json = parsed.flags.json === true;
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
		const parsed = parseCommandFlags(rest, {});
		if (!parsed.ok || parsed.positional.length !== 1) {
			process.stderr.write("pancode remote-tab lane-bridge: expected <ref>\n");
			return REMOTE_TAB_EXIT_CODES.usage;
		}
		return runRemoteLaneBridge(parsed.positional[0] as string);
	}
	process.stderr.write(`pancode remote-tab: unknown subcommand '${sub}'\n${USAGE}`);
	return REMOTE_TAB_EXIT_CODES.usage;
}
