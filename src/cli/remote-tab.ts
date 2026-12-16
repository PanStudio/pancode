// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Internal lazy CLI seam for host-owned persistent herdr sessions (`pancode remote-tab`), behind `pancode --persist`
 * and `pancode session start|reattach`.
 *
 * Hidden from public `--help` and `--help --all`. Keeps local interactive boot and defaults untouched, with strict
 * managed-launcher enforcement (no caller-supplied commands or env accepted).
 */

import { relaunchScript } from "../core/relaunch-script.js";
import { liveSessionView, ownerOnThisHost } from "../lib/heartbeat/heartbeat.js";
import {
	attachRemoteTabHostSession,
	cleanupManagedRemoteTabs,
	createRemoteTabHostSession,
	detachRemoteTabHostSession,
	endRemoteTabHostSession,
	findManagedRemoteTabForOwner,
	inspectRemoteTabHostSession,
	listManagedRemoteTabs,
	REMOTE_TAB_EXIT_CODES,
	type RemoteTabLifecycleState,
	remoteTabHostIdentity,
	resolveManagedPancodeCliEntry,
} from "../lib/herdr/remote-tab-host.js";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import { parseCommandFlags } from "./lib/flags.js";

const USAGE = `usage: pancode remote-tab <identity|create|status|detach|end|list|cleanup> [options]
  internal: manages host-owned persistent herdr sessions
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

function lifecycleExitCode(status: RemoteTabLifecycleState, fallback: number): number {
	if (status === "unknown") return REMOTE_TAB_EXIT_CODES.unknown;
	if (status === "ended") return REMOTE_TAB_EXIT_CODES.ended;
	return fallback;
}

async function runCreate(args: ReadonlyArray<string>): Promise<number> {
	const parsed = parseCommandFlags(args, {
		json: { kind: "boolean" },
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
	const result = await createRemoteTabHostSession({
		...(cwd !== undefined ? { cwd } : {}),
		...(memberId !== undefined ? { memberId } : {}),
	});
	if (json) writeJson(result);
	else if (result.ok) process.stdout.write(`${result.ref}\n`);
	else process.stderr.write(`pancode remote-tab create: ${result.error}\n`);
	return result.ok ? REMOTE_TAB_EXIT_CODES.ok : REMOTE_TAB_EXIT_CODES.failed;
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
	if (sub === "status" || sub === "detach" || sub === "end") return runRefSubcommand(sub, rest);
	if (sub === "list" || sub === "cleanup") return runListOrCleanup(sub, rest);
	process.stderr.write(`pancode remote-tab: unknown subcommand '${sub}'\n${USAGE}`);
	return REMOTE_TAB_EXIT_CODES.usage;
}
