// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A tab on a fleet host: an ordinary window tab whose program is `ssh -t` into a named tmux session on that host.
 *
 * The session `pc-<name>` lives on the host's own `tmux -L pancode` server, apart from the operator's tmux. Closing
 * the tab ends only the ssh client, so the session keeps running, and opening the same host and name again attaches
 * to it (`new-session -A`). Nothing of PanCode runs on the host to make this work.
 *
 * The endpoint comes from the user's own settings file alone. A project layer may replace `fleet.hosts` for
 * dispatch, where the operator's permit still gates each run; a tab is an interactive ssh as the operator, so a
 * checked-out repository never chooses where it connects.
 */
import { validateSettingsFile } from "../../core/config.js";
import type { FleetHostSettings } from "../../core/defaults.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { shellQuote } from "../../core/shell-quote.js";
import type { SshHostEndpoint } from "./transport.js";
import { buildSshArgs, LOCAL_HOST_ID } from "./transport.js";

/** The tmux server (`-L`) every host tab's session lives on. */
const TMUX_SOCKET = "pancode";
const HOST_TAB_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const NAME_RULE = "1-32 lowercase letters, digits or dashes, starting with a letter or digit";
const DEFAULT_PANCODE_ENTRY = "pancode worker";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const LAUNCH_TOKEN = /^[0-9a-f]{32}$/u;
/** Above the transport's 10 s connect timeout, so a host that does not answer is reported by ssh itself. */
const PROBE_TIMEOUT_MS = 15_000;
const STDERR_TAIL_MAX = 200;

type Refused = { readonly ok: false; readonly error: string };

/** One host tab, resolved: what the operator approves and the window then runs. */
export interface HostTab {
	readonly endpoint: SshHostEndpoint;
	/** The tab's name; its tmux session is `pc-<name>`. */
	readonly name: string;
	/** The session's working directory, a path on the host. */
	readonly cwd?: string;
	/** The shell line tmux runs in the session. */
	readonly program: string;
	/** The local argv the tab runs. */
	readonly argv: ReadonlyArray<string>;
	/** Launch token pre-minted at admission for a kind=panos tab and baked into `argv`. */
	readonly launchToken?: string;
}

function sessionName(name: string): string {
	if (!HOST_TAB_NAME.test(name)) throw new Error(`'${name}' is not a host tab name: use ${NAME_RULE}`);
	return `pc-${name}`;
}

/**
 * One tmux argument as tmux reads it from argv: a word that ends in `;` ends the command there, and `\;` at the end
 * is tmux's own spelling of a literal one. So `make;` and `find . -exec ls {} \;` both reach the session unchanged.
 */
function tmuxWord(value: string): string {
	return value.endsWith(";") ? `${value.slice(0, -1)}\\;` : value;
}

/**
 * The local argv of a host tab: ssh with a terminal, into `tmux new-session -A` on the host. Every tmux word is
 * quoted once for the host's login shell; `program` stays one argument, which tmux hands to its default shell. The
 * `;` is its own quoted word so tmux, not the login shell, reads it and turns the session's status line off.
 */
export function hostTabArgv(
	endpoint: SshHostEndpoint,
	tab: {
		readonly name: string;
		readonly cwd?: string;
		readonly program: string;
		readonly env?: Readonly<Record<string, string>>;
	},
): string[] {
	const session = sessionName(tab.name);
	if (tab.program.trim().length === 0) throw new Error("a host tab needs a program to run");
	const env = Object.entries(tab.env ?? {});
	const badKey = env.find(([key]) => !ENV_NAME.test(key));
	if (badKey !== undefined) throw new Error(`'${badKey[0]}' is not an environment variable name`);
	const words = [
		"tmux",
		"-L",
		TMUX_SOCKET,
		"new-session",
		"-A",
		"-s",
		session,
		...(tab.cwd !== undefined ? ["-c", tmuxWord(tab.cwd)] : []),
		...env.flatMap(([key, value]) => ["-e", tmuxWord(`${key}=${value}`)]),
		tmuxWord(tab.program),
		";",
		"set-option",
		"status",
		"off",
	];
	return ["ssh", ...buildSshArgs(endpoint, `exec ${words.map(shellQuote).join(" ")}`, true)];
}

/** The endpoint `id` names in the user's own `fleet.hosts`, or why no tab opens there. */
function hostTabEndpoint(id: string, hosts: ReadonlyArray<FleetHostSettings>): SshHostEndpoint | string {
	if (id === LOCAL_HOST_ID) return `'${LOCAL_HOST_ID}' is this machine; open the tab without host`;
	const host = hosts.find((item) => item.id === id);
	if (host === undefined)
		return `unknown fleet host '${id}': a host tab takes only the hosts in your user settings, never a project's`;
	// Each value is its own ssh argument, so none is parsed as an option; one that looks like one is still a mistake.
	const unsafe = (value: string, spaces: RegExp): boolean => value.startsWith("-") || spaces.test(value);
	const checks: ReadonlyArray<readonly [string, boolean]> = [
		["host", host.host.length === 0 || unsafe(host.host, /[\p{Cc}\s]/u)],
		["user", host.user !== undefined && unsafe(host.user, /[\p{Cc}\s]/u)],
		["port", host.port !== undefined && !(Number.isInteger(host.port) && host.port >= 1 && host.port <= 65535)],
		["identityFile", host.identityFile !== undefined && unsafe(host.identityFile, /\p{Cc}/u)],
	];
	const malformed = checks.find(([, bad]) => bad)?.[0];
	if (malformed !== undefined) return `fleet host '${id}' has a malformed ${malformed} in your user settings`;
	return {
		id: host.id,
		host: host.host,
		...(host.user ? { user: host.user } : {}),
		...(host.port !== undefined ? { port: host.port } : {}),
		...(host.identityFile ? { identityFile: host.identityFile } : {}),
		...(host.pancodeEntry !== undefined ? { pancodeEntry: host.pancodeEntry } : {}),
	};
}

/** The PanCode a host runs for a person: its worker entry without the trailing `worker` word. */
function panosProgram(endpoint: SshHostEndpoint): string | null {
	const entry = endpoint.pancodeEntry?.trim() || DEFAULT_PANCODE_ENTRY;
	const program = entry.replace(/\s+worker$/u, "");
	return program === entry || program.length === 0 ? null : program;
}

/**
 * Resolve one host tab before anything is asked or opened. `command` absent means a Panos, started with the host's
 * own PanCode. The default name is the host id in lowercase with every other character as a dash. `hosts` defaults
 * to the user settings file, never a project layer.
 */
export function planHostTab(
	hostId: string,
	request: {
		readonly name?: string;
		readonly cwd?: string;
		readonly command?: string;
		readonly launchToken?: string;
	},
	hosts: ReadonlyArray<FleetHostSettings> = validateSettingsFile().settings.fleet.hosts,
): { readonly ok: true; readonly tab: HostTab } | Refused {
	const refuse = (error: string): Refused => ({ ok: false, error });
	const endpoint = hostTabEndpoint(hostId, hosts);
	if (typeof endpoint === "string") return refuse(endpoint);
	const name = request.name ?? hostId.toLowerCase().replace(/[^a-z0-9-]/gu, "-");
	if (!HOST_TAB_NAME.test(name))
		return refuse(
			request.name !== undefined
				? `name with host is ${NAME_RULE}; the tmux session is pc-<name>`
				: `host id '${hostId}' gives no session name; pass name, ${NAME_RULE}`,
		);
	const { cwd, launchToken } = request;
	if (cwd !== undefined && (!cwd.startsWith("/") || /\p{Cc}/u.test(cwd)))
		return refuse("cwd with host is an absolute path on that host");
	if (launchToken !== undefined) {
		if (request.command !== undefined) return refuse("launchToken applies only to a Panos host tab");
		if (!LAUNCH_TOKEN.test(launchToken)) return refuse("launchToken must be 32 lowercase hex characters");
	}
	const program = request.command ?? panosProgram(endpoint);
	if (program === null)
		return refuse(
			`fleet host '${hostId}' has a pancodeEntry that does not end in ' worker', so its PanCode command is unknown`,
		);
	if (program.includes("\0")) return refuse("command cannot contain a NUL byte");
	// tmux would read a leading dash as one of its own options.
	if (program.trim().length === 0 || program.startsWith("-")) return refuse("command with host is a shell line");
	try {
		const argv = hostTabArgv(endpoint, {
			name,
			program,
			...(cwd !== undefined ? { cwd } : {}),
			...(launchToken !== undefined ? { env: { PANCODE_MAIL_LAUNCH: launchToken } } : {}),
		});
		return {
			ok: true,
			tab: {
				endpoint,
				name,
				program,
				argv,
				...(cwd !== undefined ? { cwd } : {}),
				...(launchToken !== undefined ? { launchToken } : {}),
			},
		};
	} catch (error) {
		return refuse(error instanceof Error ? error.message : String(error));
	}
}

function stderrTail(stderr: string): string {
	const clean = stderr.replace(/\p{Cc}+/gu, " ").trim();
	return clean.length <= STDERR_TAIL_MAX ? clean : `…${clean.slice(-STDERR_TAIL_MAX)}`;
}

/**
 * Whether the host already holds the session a tab would attach to, asked before the tab opens so a host that is
 * down or has no tmux refuses the open instead of leaving a tab with a dead ssh in it.
 */
export async function probeHostTab(
	endpoint: SshHostEndpoint,
	name: string,
	run: typeof runCommandVector = runCommandVector,
): Promise<{ readonly ok: true; readonly state: "exists" | "absent" } | Refused> {
	const sshFailed = (detail: string): Refused => ({
		ok: false,
		error: `ssh to ${endpoint.id} failed: ${detail.length > 0 ? detail : "no output"}`,
	});
	let args: string[];
	try {
		const words = ["tmux", "-L", TMUX_SOCKET, "has-session", "-t", `=${sessionName(name)}`];
		args = buildSshArgs(endpoint, words.map(shellQuote).join(" "));
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	let result: Awaited<ReturnType<typeof runCommandVector>>;
	try {
		result = await run("ssh", args, {
			timeoutMs: PROBE_TIMEOUT_MS,
			maxOutputBytes: 4096,
			killGraceMs: 200,
			baseEnv: process.env,
		});
	} catch (error) {
		return sshFailed(error instanceof Error ? error.message : String(error));
	}
	const tail = stderrTail(result.stderr);
	if (result.timedOut) return sshFailed(tail.length > 0 ? tail : `no answer in ${PROBE_TIMEOUT_MS / 1000} s`);
	if (result.launched === false || result.exitCode === null || result.exitCode === 255) return sshFailed(tail);
	if (result.exitCode === 0) return { ok: true, state: "exists" };
	if (result.exitCode === 1) return { ok: true, state: "absent" };
	if (result.exitCode === 127) return { ok: false, error: `tmux is not installed on ${endpoint.id}` };
	return {
		ok: false,
		error: `the tmux check on ${endpoint.id} exited ${result.exitCode}${tail.length > 0 ? `: ${tail}` : ""}`,
	};
}
