// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Whether bare `pancode` opens PanCode's private pane host.
 *
 * The decision is made in the outer process before anything boots, and it is a
 * list of reasons not to: every case where taking over the terminal with a pane
 * host would surprise somebody returns null, and the caller boots PanCode in the
 * plain terminal exactly as it always has. Nothing here prompts.
 *
 * The pane host is part of PanCode, not an option of it. It always runs PanCode's
 * own vendored herdr pin, never a herdr on PATH, so the operator's own herdr,
 * its config and its sessions are left exactly as they are. A home that never
 * had the pane host (an install that skipped it, a fresh `npm install -g`)
 * starts in the plain terminal with one notice and no download, so a first
 * launch never waits on the network. When an upgrade moved the pin of a host
 * that was installed, the new pin is installed here with one line of status,
 * and when that fails PanCode says so in one line and carries on.
 *
 * Inside another terminal multiplexer (tmux, Zellij, GNU Screen, or the
 * operator's own herdr), bare `pancode` stays in that pane instead of nesting
 * a second multiplexer; inside an operator's herdr, PanCode reports its state
 * and session directly to that host. Inside PanCode's own host it never opens
 * another: that PanCode is the one the host was started for.
 */

import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PancodeSettings } from "../core/config.js";
import { detectEditorTerminal, type EditorTerminal } from "../core/editor-terminal.js";
import { LAUNCHER_NOTICE_ENV } from "../core/launcher-notice.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { isPancodeHostSocket } from "../core/pane-host-socket.js";
import { relaunchScript } from "../core/relaunch-script.js";
import type { BootOptions } from "../entry/boot-options.js";

/** Multiplexers PanCode will not nest a pane host inside. */
const HOST_MULTIPLEXER_ENV = ["TMUX", "ZELLIJ", "STY"] as const;

interface WorkspaceEligibilityInput {
	options: Pick<BootOptions, "headless" | "acp">;
	env: Readonly<Record<string, string | undefined>>;
	stdinIsTTY: boolean;
	stdoutIsTTY: boolean;
	/** Whether `env.HERDR_SOCKET_PATH` names a host PanCode started. */
	insidePancodeHost: boolean;
	/** Whether `interface.panes.inEditorTerminal` overrides editor-terminal suppression. */
	allowEditorTerminal?: boolean;
}

type WorkspaceEligibility = { kind: "plain"; reason: string; editor?: EditorTerminal } | { kind: "open" };

/** Whether this boot opens the private host. */
export function workspaceEligibility(input: WorkspaceEligibilityInput): WorkspaceEligibility {
	const plain = (reason: string, editor?: EditorTerminal): WorkspaceEligibility => ({
		kind: "plain",
		reason,
		...(editor !== undefined ? { editor } : {}),
	});
	if (input.options.headless || input.options.acp) return plain("not an interactive session");
	if (!input.stdinIsTTY || !input.stdoutIsTTY) return plain("not a terminal");
	if (input.env.TERM === "dumb") return plain("TERM is dumb");
	for (const name of HOST_MULTIPLEXER_ENV) {
		if (input.env[name]) return plain(`already inside a terminal multiplexer (${name})`);
	}
	if (input.env.HERDR_ENV === "1") {
		return plain(
			input.insidePancodeHost ? "already inside PanCode's pane host" : "already inside a terminal multiplexer",
		);
	}
	if (!input.allowEditorTerminal) {
		const editor = detectEditorTerminal(input.env);
		if (editor !== null) return plain(`${editor.name} integrated terminal`, editor);
	}
	return { kind: "open" };
}

/** Global CLI flags that consume the next argv token as their value (src/cli/argv.ts). */
const GLOBAL_VALUE_FLAGS = new Set([
	"--autonomy",
	"--allow-tools",
	"--delegate-tools",
	"--deny-tools",
	"--max-context-tokens",
	"--connection",
	"--model",
	"--preset",
	"--api-key",
]);

/** Global CLI flags whose value is a filesystem path resolved relative to the original launch directory. */
const GLOBAL_PATH_FLAGS = new Set(["--session-file", "--skill"]);

/**
 * The command line that starts this same PanCode inside the pane.
 *
 * Resolves path-taking flags (`--session-file`, `--skill`) against `launchCwd` so a folder pick on the home screen
 * never redirects relative paths to the new directory, and inserts `--resume <id>` before any `--` separator so
 * `argv.ts` parses it as a global option rather than a subcommand.
 */
export function pancodeArgv(
	options: Pick<BootOptions, "resume">,
	existing: ReadonlyArray<string> = process.argv.slice(2),
	launchCwd: string = process.cwd(),
	execPath: string = process.execPath,
	script: string | null = process.argv[1] ?? null,
): string[] {
	const beforeSep: string[] = [];
	let afterSep: string[] = [];
	let hasResumeFlag = false;
	for (let i = 0; i < existing.length; i += 1) {
		const arg = existing[i];
		if (arg === undefined) continue;
		if (arg === "--") {
			afterSep = existing.slice(i);
			break;
		}
		if (arg === "--resume" || arg === "-r" || arg.startsWith("--resume=") || arg === "--continue" || arg === "-c") {
			hasResumeFlag = true;
			beforeSep.push(arg);
			if (arg === "--resume" || arg === "-r") {
				const next = existing[i + 1];
				if (next !== undefined && !next.startsWith("-")) {
					beforeSep.push(next);
					i += 1;
				}
			}
			continue;
		}
		if (GLOBAL_PATH_FLAGS.has(arg)) {
			beforeSep.push(arg);
			const next = existing[i + 1];
			if (next !== undefined) {
				beforeSep.push(resolve(launchCwd, next));
				i += 1;
			}
			continue;
		}
		if (GLOBAL_VALUE_FLAGS.has(arg)) {
			beforeSep.push(arg);
			const next = existing[i + 1];
			if (next !== undefined) {
				beforeSep.push(next);
				i += 1;
			}
			continue;
		}
		beforeSep.push(arg);
	}
	const extra = options.resume?.kind === "id" && !hasResumeFlag ? ["--resume", options.resume.id] : [];
	const args = [...beforeSep, ...extra, ...afterSep];
	return script === null ? [execPath, ...args] : [execPath, relaunchScript(script), ...args];
}

/** A launch waits this long for the download; the installers and `programs install` keep the full timeout. */
const LAUNCH_INSTALL_TIMEOUT_MS = 30_000;
/** After a failed launch-time install, launches skip the retry this long for the same pin. */
const INSTALL_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

function installFailureStamp(stateDir: string): string {
	return join(stateDir, "mux", "herdr-install-failed.json");
}

function recentInstallFailure(stamp: string, version: string, now: number): boolean {
	try {
		const record = JSON.parse(readFileSync(stamp, "utf8")) as { version?: unknown; at?: unknown };
		return record.version === version && typeof record.at === "number" && now - record.at < INSTALL_RETRY_AFTER_MS;
	} catch {
		return false;
	}
}

function writeStamp(stamp: string, version: string): void {
	try {
		makeDirectorySync(dirname(stamp), 0o700);
		writeFileSync(stamp, `${JSON.stringify({ version, at: Date.now() })}\n`, { mode: 0o600 });
	} catch {
		// Without the stamp the next launch says it again.
	}
}

/** Whether any herdr pin was ever installed here, so a missing one is an upgrade's new pin rather than none at all. */
function hadPaneHost(versionDir: string): boolean {
	try {
		return readdirSync(dirname(versionDir)).length > 0;
	} catch {
		return false;
	}
}

/**
 * PanCode's own pinned herdr. On a platform with no pinned herdr build, panes are
 * silently unavailable. A home that never had it starts plain, with no notice
 * and no download: a pane feature's refusal names `pancode panes install`,
 * and /doctor warns (bt-11 #4). A pin an upgrade moved is installed on the spot; a failed install
 * warns once and is not retried at launch for a day, or until the pin moves.
 * The installers, `panes install` and doctor always try.
 */
async function vendoredHerdr(): Promise<{ binaryPath: string; version: string } | null> {
	const {
		currentProgramPlatform,
		describePaneHostInstallFailure,
		findPinnedProgram,
		installProgram,
		resolveVendoredBinary,
		programVersionDir,
	} = await import("../lib/programs/index.js");
	const present = resolveVendoredBinary("herdr");
	if (present !== null) return present;
	const entry = findPinnedProgram("herdr");
	const platform = currentProgramPlatform();
	if (entry === null || platform === null || entry.downloads[platform] === undefined) return null;
	if (!hadPaneHost(programVersionDir(entry.id, entry.version))) return null;
	const { pancodeStateDir } = await import("../core/xdg.js");
	const stamp = installFailureStamp(pancodeStateDir());
	if (recentInstallFailure(stamp, entry.version, Date.now())) return null;
	process.stderr.write("PanCode: setting up terminal panes (one time)...\n");
	const installed = await installProgram("herdr", { timeoutMs: LAUNCH_INSTALL_TIMEOUT_MS });
	const resolved = installed.ok ? resolveVendoredBinary("herdr") : null;
	if (resolved === null) {
		const cause = describePaneHostInstallFailure(installed.failureKind);
		process.stderr.write(
			`PanCode: terminal panes unavailable (${cause}). Continuing in this terminal; run \`pancode panes install\` to retry.\n`,
		);
		writeStamp(stamp, entry.version);
	} else {
		rmSync(stamp, { force: true });
	}
	return resolved;
}

/**
 * The line a failed workspace leaves in the operator's terminal. The pane that printed the cause is gone, so its
 * last stderr lines are repeated here; without them, the way to see the output names the plain boot.
 */
export function workspaceExitNotice(exitCode: number, failure: string | undefined): string {
	const head = `PanCode workspace ended with exit code ${exitCode}`;
	if (failure !== undefined) return `${head}:\n${failure.replace(/^/gmu, "  ")}\n`;
	// A signal exit is the launcher's own hangup or a kill, not a boot failure with output to find.
	if (exitCode >= 128) return `${head}.\n`;
	return `${head}. Its output closed with the pane.\n`;
}

interface WorkspaceHandoverOptions {
	/** Original directory the outer CLI started in, used to resolve relative path flags before chdir. */
	launchCwd?: string;
	/** Canonical broad workspace path explicitly approved in the outer launcher; handed via one-shot token. */
	approvedWorkspace?: string;
	/** Override pane reattachment policy (false for explicit Home screen actions so a new session never reattaches). */
	reattach?: boolean;
	/** One-shot startup notice handed from the outer launcher to the inner PanCode pane. */
	launcherNotice?: string;
}

let activeHandover: WorkspaceHandoverOptions = {};

/** Scope per-launch handover context (`launchCwd`, one-shot broad-workspace approval) around `maybeLaunchWorkspace`. */
export async function withWorkspaceHandover<T>(handover: WorkspaceHandoverOptions, run: () => Promise<T>): Promise<T> {
	const previous = activeHandover;
	activeHandover = handover;
	try {
		return await run();
	} finally {
		activeHandover = previous;
	}
}

/**
 * Open the private pane host when this boot is eligible. Returns the process
 * exit code when the terminal was handed over and has come back, or null when
 * the caller should boot PanCode here.
 */
export async function maybeLaunchWorkspace(
	options: Pick<BootOptions, "headless" | "acp" | "resume">,
	settings: PancodeSettings,
): Promise<number | null> {
	const handover = activeHandover;
	const eligibility = workspaceEligibility({
		options,
		env: process.env,
		stdinIsTTY: Boolean(process.stdin.isTTY),
		stdoutIsTTY: Boolean(process.stdout.isTTY),
		insidePancodeHost: isPancodeHostSocket(process.env.HERDR_SOCKET_PATH),
		allowEditorTerminal: settings.interface.panes.inEditorTerminal,
	});
	if (eligibility.kind === "plain") return null;

	const herdr = await vendoredHerdr();
	if (herdr === null) return null;

	const [
		{ launchWorkspace },
		{ pancodePaneEnv },
		{ probeTerminalBackground, terminalHandover },
		{ outerTerminalHandover },
	] = await Promise.all([
		import("../domains/panes/workspace/launch.js"),
		import("../domains/panes/child-env.js"),
		import("../core/terminal-background.js"),
		import("../core/terminal-host.js"),
	]);
	// The pane starts PanCode before the host's client is attached, and until then the host cannot say what the
	// terminal paints behind it or how large it is. This process still owns the real terminal, so it asks and hands
	// both on; the probe starts now so its round trip overlaps the host probe.
	const terminalProbe = probeTerminalBackground();
	// Nothing awaits the probe until the host answers; the awaits below still see a failure.
	void terminalProbe.catch(() => undefined);
	let terminalEnvReady: Promise<{ outerEnv: Record<string, string>; paneEnv: Record<string, string> }> | null = null;
	const prepareTerminalEnv = (): Promise<{ outerEnv: Record<string, string>; paneEnv: Record<string, string> }> => {
		terminalEnvReady ??= terminalProbe.then(() => {
			// herdr overwrites TERM_PROGRAM and answers XTVERSION in its panes, so the host's server, and with it every
			// pane and the session, learns from this process whether the window around them is PanTerm.
			const outerEnv = outerTerminalHandover();
			Object.assign(process.env, outerEnv);
			return {
				outerEnv,
				paneEnv: {
					...outerEnv,
					...terminalHandover(),
				},
			};
		});
		return terminalEnvReady;
	};
	const terminalSize =
		process.stdout.columns > 0 && process.stdout.rows > 0
			? { columns: process.stdout.columns, rows: process.stdout.rows }
			: undefined;
	const launchCwd = handover.launchCwd ?? process.cwd();
	const result = await launchWorkspace({
		herdrPath: herdr.binaryPath,
		herdrVersion: herdr.version,
		// OpenSSH exports these; note SSH_CONNECTION can linger inside tmux started over SSH.
		ssh: Boolean(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY),
		outputStyle: settings.interface.outputDetail,
		cwd: process.cwd(),
		pancodeArgv: pancodeArgv(options, process.argv.slice(2), launchCwd),
		pancodeEnv: {
			...pancodePaneEnv(process.env, settings.connections),
			...(handover.launcherNotice !== undefined ? { [LAUNCHER_NOTICE_ENV]: handover.launcherNotice } : {}),
		},
		...(handover.approvedWorkspace !== undefined ? { approvedWorkspace: handover.approvedWorkspace } : {}),
		// Explicit resume/continue launches and explicit Home actions must not reattach to an unrelated detached pane
		// in the same folder; plain launches keep reattach.
		reattach: handover.reattach ?? options.resume === undefined,
		...(terminalSize !== undefined ? { terminalSize } : {}),
		prepareTerminalEnv,
		notice: (line) => process.stderr.write(`PanCode: ${line}.\n`),
	});
	// A launch that ended before it needed the probe still waits for it, so the terminal leaves raw mode before
	// anything below prints. A probe that failed must not stop the fallback below; a launch that needed it saw the
	// failure itself.
	await terminalProbe.catch(() => undefined);
	if (result.status === "refused") {
		process.stderr.write(`PanCode: ${result.reason}.\n`);
		return 1;
	}
	if (result.status === "fallback") {
		process.stderr.write(`PanCode: terminal panes unavailable (${result.reason}). Continuing in this terminal.\n`);
		return null;
	}
	if (result.takenOver === true) {
		process.stdout.write(
			"PanCode: an SSH terminal took over this session, which keeps running there. This terminal is detached.\n",
		);
		return 0;
	}
	// The pane that printed the exit summary is gone; this is the terminal the operator reads.
	if (result.exitSummary !== null) process.stdout.write(result.exitSummary);
	if (result.exitCode !== 0) process.stderr.write(workspaceExitNotice(result.exitCode, result.failure));
	if (result.workspaceLeftRunning) {
		process.stdout.write("PanCode workspaces are still open. Run `pancode` to return to them.\n");
	}
	return result.exitCode;
}
