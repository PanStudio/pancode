// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync } from "node:fs";
import path from "node:path";
import { createStdioServerTransport } from "../acp/transport.js";
import { parseDuration } from "../core/duration.js";
import { MAX_TIMER_DELAY_MS } from "../core/timers.js";
import type { SessionToolLimits } from "../core/tool-limit-flags.js";
import { parseToolLimitList, toolLimitConflict, toolLimitConstraints } from "../core/tool-limit-flags.js";
import type { StartupAttach } from "../entry/boot-options.js";
import { parseAttachFlag, printError } from "./argv.js";
import { exitOnceWritten } from "./lib/exit.js";
import { restoreStdout, takeOverStdout, writeRawStdout } from "./output-guard.js";
import { leaves as acpLeaves, spec as acpSpec } from "./specs/acp.js";

const HELP = `pancode ${acpSpec.usage}
${acpLeaves.map((leaf) => `pancode ${leaf.usage}`).join("\n")}

Serve PanCode as an Agent Client Protocol v1 agent over stdio.

  --cwd PATH                       Pin this workspace: every session must name it. Without
                                   it, the first workspace request selects the root.
  --permission-timeout <duration>  How long a mediated permission request may wait for the
                                   client before the prompt expires, e.g. 30s, 5m, 10000ms
                                   (bare number: milliseconds). Defaults to the configured
                                   integrations.externalAgents.defaults.permissionTimeoutMs.
                                   A client's negotiated timeoutMs never overrides this flag.
  --attach observe|approve|pair  Admit local attach clients when a session opens (Unix only).
  --autonomy LEVEL         The most autonomy any session may run at: default or yolo.
                           It lowers the configured level, never raises it; with
                           default, a client's attempt to choose yolo is refused.
  --allow-tools NAMES      Limit the session's tools to these comma-separated
                           capabilities, as pancode run does; none disables all.
  --delegate-tools NAMES   Limit the tools the session's dispatched workers may hold.
  --deny-tools NAMES       Remove these capabilities from the session's tools, also
                           from an --allow-tools list; denying all of it is refused.
                           In these three lists a * glob names every matching tool,
                           e.g. mcp_radius__*.
  --read-only              Hold every session to the read-only ceiling: no file
                           outside the PanCode home changes.
  --guardian               Serve a read-only observer instead of an agent: the states of
                           the sessions and runs in the --cwd repository, linked
                           worktrees included. Takes --cwd and --grant-file only.
  --grant-file PATH        The grant --guardian needs: {"repository": "<absolute path>"}
                           in a file only you can open. Delete it to end that observer.
  auth login               Open interactive Quick Connect for terminal ACP authentication.

ACP frontends spawn this command; it is not meant to be run by hand. In the
terminal, delegation runs through /hub agents, /run and the dispatch board.
`;

interface AcpFlags {
	attach?: StartupAttach;
	cwd?: string;
	permissionTimeoutMs?: number;
	autonomyCeiling?: "default" | "yolo";
	toolLimits?: SessionToolLimits;
	readOnly?: true;
	guardian?: true;
	grantFile?: string;
}

/** Parsed flags, or the message explaining why the invocation is not usable. */
function parseAcpFlags(args: ReadonlyArray<string>): AcpFlags | string {
	const flags: AcpFlags = {};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		const value = args[index + 1];
		const admission = parseAttachFlag(args, index, flags.attach);
		if (admission) {
			if ("error" in admission) return admission.error;
			flags.attach = admission.value;
			index = admission.index;
			continue;
		}
		if (arg === "--cwd") {
			if (value === undefined) return "--cwd needs a directory";
			flags.cwd = path.resolve(value);
			index += 1;
			continue;
		}
		if (arg === "--permission-timeout") {
			if (value === undefined) return "--permission-timeout requires a duration";
			const parsed = parseDuration(value, { bareUnit: "ms" });
			if (!parsed.ok) return `--permission-timeout: ${parsed.message}`;
			if (parsed.ms > MAX_TIMER_DELAY_MS) {
				return `--permission-timeout must be at most ${MAX_TIMER_DELAY_MS}ms`;
			}
			flags.permissionTimeoutMs = parsed.ms;
			index += 1;
			continue;
		}
		if (arg === "--autonomy") {
			if (value !== "default" && value !== "yolo") return "--autonomy needs default or yolo";
			flags.autonomyCeiling = value;
			index += 1;
			continue;
		}
		if (arg === "--read-only") {
			flags.readOnly = true;
			continue;
		}
		if (arg === "--guardian") {
			flags.guardian = true;
			continue;
		}
		if (arg === "--grant-file") {
			if (value === undefined) return "--grant-file needs a path";
			flags.grantFile = path.resolve(value);
			index += 1;
			continue;
		}
		if (arg === "--allow-tools" || arg === "--delegate-tools" || arg === "--deny-tools") {
			if (value === undefined) return `${arg} needs comma-separated capability names, or none`;
			const names = parseToolLimitList(arg, value);
			if ("error" in names) return names.error;
			flags.toolLimits = {
				...flags.toolLimits,
				...toolLimitConstraints(arg, names),
			};
			const conflict = toolLimitConflict(flags.toolLimits);
			if (conflict !== undefined) return conflict;
			index += 1;
			continue;
		}
		return `unknown pancode acp option: ${arg ?? ""}`;
	}
	return flags;
}

/** Why a `--guardian` or `--grant-file` invocation is not usable, or null. */
function guardianFlagError(flags: AcpFlags, otherOptions: number): string | null {
	const { guardian, grantFile, cwd: _cwd, ...others } = flags;
	if (guardian === undefined) return grantFile === undefined ? null : "--grant-file applies only with --guardian";
	if (grantFile === undefined) return "--guardian needs --grant-file PATH";
	return Object.keys(others).length + otherOptions === 0 ? null : "--guardian takes only --cwd and --grant-file";
}

/**
 * The workspace root the server is pinned to, resolved and then canonicalized
 * through the filesystem. A symlinked launch path is the reason: `process.cwd()`
 * reports the physical path after chdir, so a session request carrying the same
 * string the process was launched with used to be refused as a different
 * workspace. One canonical form on both sides removes that class of mismatch.
 * Throws when the path cannot be resolved, which the caller reports as an
 * unusable `--cwd`.
 */
function resolveAcpCwd(value: string): string {
	return realpathSync(path.resolve(value));
}

export async function runAcpCommand(
	args: ReadonlyArray<string>,
	options: {
		apiKey?: string;
		noContextFiles?: boolean;
		noSkills?: boolean;
		noMcp?: boolean;
		skillPaths?: ReadonlyArray<string>;
	} = {},
): Promise<number> {
	const terminalAuth = args.at(-2) === "auth" && args.at(-1) === "login";
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	const flags = parseAcpFlags(terminalAuth ? args.slice(0, -2) : args);
	if (typeof flags === "string") {
		printError(flags);
		process.stderr.write(HELP);
		return 2;
	}
	const guardianError = guardianFlagError(flags, Object.keys(options).length + (terminalAuth ? 1 : 0));
	if (guardianError !== null) {
		printError(guardianError);
		return 2;
	}
	if (terminalAuth && flags.attach !== undefined) {
		printError("--attach requires an ACP session, not auth login");
		return 2;
	}
	// An explicit root is entered here and pinned on the front. Without one, the
	// open transport selects the root at the first workspace request before any
	// project graph loads. The guardian does not enter its root: failing here would
	// tell a missing repository from one it was not granted (#103).
	if (flags.cwd !== undefined && !flags.guardian) {
		try {
			process.chdir(resolveAcpCwd(flags.cwd));
		} catch {
			printError(`--cwd is not a directory this process can enter: ${flags.cwd}`);
			return 2;
		}
	}
	if (terminalAuth) return exitOnceWritten(await (await import("./configure.js")).runConfigureCommand(["--quick"]));
	takeOverStdout();
	try {
		// Both launch forms serve through the deferred front, so initialize is
		// answered before the orchestrator boots. What the client advertises there
		// (an attended surface, or none) decides which tools and ask routes the
		// boot builds, and an eager boot would have to guess it.
		const launchCwd = process.cwd();
		process.stdin.pause();
		const transport = createStdioServerTransport({
			writeWithCallback: writeRawStdout,
			diagnostics: (line) => process.stderr.write(`[pancode:acp] ${line}\n`),
		});
		process.stdin.pause();
		try {
			if (flags.grantFile !== undefined) {
				const { loadGuardianAcpServer } = await import("../acp/server-handshake.js");
				const { serveGuardianAcp } = await loadGuardianAcpServer();
				const serving = serveGuardianAcp({ transport, cwd: flags.cwd ?? launchCwd, grantFile: flags.grantFile });
				process.stdin.resume();
				const granted = await serving;
				// A client that keeps its end open would otherwise hold a refused process alive.
				process.stdin.destroy();
				if (granted) return 0;
				printError("guardian access denied");
				return 1;
			}
			const [{ serveDeferredAcp }, { ACP_DEFAULT_COMMANDS_CAPABILITY, createAcpHandshake }, { readPancodeVersionLabel }] =
				await Promise.all([
					import("../acp/deferred-boot.js"),
					import("../acp/server-handshake.js"),
					import("../core/build-info.js"),
				]);
			const handshake = createAcpHandshake({
				version: readPancodeVersionLabel(),
				session: true,
				loadSession: true,
				settings: true,
				routes: true,
				providers: true,
				commandsCapability: ACP_DEFAULT_COMMANDS_CAPABILITY,
				steer: true,
				dispatch: true,
				toolRegistry: true,
				bus: true,
				board: true,
				boardActions: true,
				branches: true,
				handoff: true,
				fleet: true,
				collectives: true,
				contextLedger: true,
				artifacts: true,
				extensions: true,
				hubReload: true,
				aside: true,
				workspace: true,
				images: true,
				interviews: true,
				elicitation: true,
				workerPermissions: true,
				...(flags.permissionTimeoutMs === undefined ? {} : { pinnedTimeoutMs: flags.permissionTimeoutMs }),
				shell: true,
				queueEdit: true,
				telemetry: true,
				jobs: true,
				ceiling: true,
			});
			const serving = serveDeferredAcp({
				transport,
				handshake,
				launchCwd,
				...(flags.cwd !== undefined ? { pinned: true } : {}),
				diagnostic: (line) => process.stderr.write(`[pancode:acp] ${line}\n`),
				boot: async (_cwd, ready) => {
					const { runPancodeCommand } = await import("./pancode.js");
					return runPancodeCommand({
						...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
						...(options.noContextFiles ? { noContextFiles: true } : {}),
						...(options.noSkills ? { noSkills: true } : {}),
						...(options.noMcp ? { noMcp: true } : {}),
						...(options.skillPaths && options.skillPaths.length > 0 ? { skillPaths: options.skillPaths } : {}),
						...(flags.toolLimits === undefined && !flags.readOnly
							? {}
							: { toolLimits: { ...flags.toolLimits, ...(flags.readOnly ? { readOnly: true as const } : {}) } }),
						...(flags.attach !== undefined ? { attach: flags.attach } : {}),
						acp: {
							transport,
							handshake,
							onReady: ready,
							deferDispatchEngine: true,
							...(flags.permissionTimeoutMs === undefined ? {} : { permissionTimeoutMs: flags.permissionTimeoutMs }),
							...(flags.autonomyCeiling === undefined ? {} : { autonomyCeiling: flags.autonomyCeiling }),
						},
					});
				},
			});
			process.stdin.resume();
			return await serving;
		} catch (error) {
			transport.close();
			throw error;
		} finally {
			process.stdin.resume();
		}
	} finally {
		restoreStdout();
	}
}
