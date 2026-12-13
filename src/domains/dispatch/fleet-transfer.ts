// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { FleetHostSettings } from "../../core/defaults.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { runCommandVector, type SafeCommandResult } from "../../core/safe-exec.js";
import { shellJoin, shellQuote } from "../../core/shell-quote.js";
import { findExecutableOnPath } from "../../lib/programs/resolve.js";
import { fleetHost } from "./fleet-hosts.js";
import { type FleetTransferEndpoint, formatFleetTransferEndpoint } from "./fleet-transfer-endpoint.js";
import { buildSshArgs, LOCAL_HOST_ID } from "./transport.js";

export interface FleetTransferResult {
	from: FleetTransferEndpoint;
	/** The destination as verified: the path the copy has now. */
	to: FleetTransferEndpoint;
	kind: "file" | "directory";
	/** Where rsync ran; bytes never pass through this machine unless one side is local. */
	ranOn: string;
	/** Total size of the regular files at the destination, measured there after the copy. */
	bytes: number;
	/** Bytes rsync sent, from its statistics; null when this rsync's output did not report them. */
	transferredBytes: number | null;
	/** Regular files at the destination, measured there after the copy. */
	files: number;
	durationMs: number;
}

/** The transfer was not attempted; the message says why and what to do instead. */
export class FleetTransferRefused extends Error {}

interface Side {
	id: string;
	host: FleetHostSettings | null;
	path: string;
}

const CONTROL_CHARS = /\p{Cc}/u;
const RSYNC_PROTECT_VERSION = /version [3-9]\./u;
const REMOTE_SHELL_UNSAFE = /[\s'"`$\\;&|<>(){}[\]*?!#~]/u;

function sideLabel(id: string): string {
	return id === LOCAL_HOST_ID ? "this machine" : id;
}

function validatePath(
	label: "source" | "destination",
	host: FleetHostSettings | null,
	rawPath: string,
	resolvedPath: string,
): void {
	if (CONTROL_CHARS.test(rawPath) || CONTROL_CHARS.test(resolvedPath))
		throw new FleetTransferRefused(`${label} path cannot contain control characters`);
	if (host !== null && resolvedPath.startsWith("-"))
		throw new FleetTransferRefused(`${label} path on ${host.id} cannot start with '-' (use './${resolvedPath}')`);
}

/** Prefix a non-remote relative rsync operand with `./` so a `:` inside it is never read as a host prefix. */
function localRsyncOperand(path: string): string {
	return path.startsWith("/") || path.startsWith("./") ? path : `./${path}`;
}

/** Prefix a remote path beginning with `:` with `./` so `host::path` is never read as rsync daemon syntax. */
function remoteRsyncOperand(host: string, path: string): string {
	return `${host}:${path.startsWith(":") ? `./${path}` : path}`;
}

/** Host paths travel relative to the SSH user's home, so `~/x` becomes `x` and needs no remote tilde expansion. */
function sidePath(host: FleetHostSettings | null, path: string): string {
	if (host === null)
		return resolve(path === "~" ? homedir() : path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path);
	if (path === "~" || path === "~/") return ".";
	return path.startsWith("~/") ? path.slice(2) : path;
}

function side(endpoint: FleetTransferEndpoint): Side {
	const host = endpoint.host === LOCAL_HOST_ID ? null : fleetHost(endpoint.host);
	return { id: endpoint.host, host, path: endpoint.path };
}

/** The ssh command rsync runs as its transport; a destination's identity file is a path on this machine, so a host-run rsync omits it. */
function rsyncShell(host: FleetHostSettings, withIdentity: boolean): string {
	const words = [
		"ssh",
		"-o",
		"BatchMode=yes",
		"-o",
		"ConnectTimeout=10",
		"-o",
		"ServerAliveInterval=15",
		"-o",
		"ServerAliveCountMax=3",
	];
	if (host.port !== undefined) words.push("-p", String(host.port));
	if (withIdentity && host.identityFile) words.push("-i", host.identityFile);
	if (host.user) words.push("-l", host.user);
	return shellJoin(words);
}

const KIND_PROBE = (path: string) =>
	`if [ -d ${shellQuote(path)} ]; then echo directory; elif [ -e ${shellQuote(path)} ]; then echo file; else echo missing; fi`;

/** What is at `path`, then whether this host has rsync (and rsync 3+ `--protect-args`): two lines. */
const PROBE = (path: string) =>
	`${KIND_PROBE(path)}; if command -v rsync >/dev/null 2>&1; then if rsync --version 2>/dev/null | head -n 1 | grep -Eq 'version [3-9]\\.'; then echo rsync=protect; else echo rsync=yes; fi; else echo rsync=no; fi`;

/**
 * Regular files under `path` and their total bytes as `<files> <bytes>`, with only POSIX find, sh, wc and awk so GNU
 * and BSD hosts answer alike. Each size is `wc -c < file`, so no file name is ever parsed.
 */
const SIZE_PROBE = (path: string) =>
	`find ${shellQuote(path)} -type f -exec sh -c 'for f do wc -c < "$f"; done' sh {} + | awk '{ n += 1; s += $1 } END { printf "%.0f %.0f\\n", n, s }'`;

function lastLine(text: string): string {
	return (
		text
			.trim()
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.at(-1) ?? "no output"
	);
}

function ssh(
	host: FleetHostSettings,
	command: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<SafeCommandResult> {
	return runCommandVector("ssh", buildSshArgs(host, command), {
		timeoutMs,
		maxOutputBytes: 64_000,
		baseEnv: process.env,
		...(signal !== undefined ? { signal } : {}),
	});
}

type Kind = "file" | "directory" | "missing";

function localKind(path: string): Kind {
	const stat = statSync(path, { throwIfNoEntry: false });
	return stat === undefined ? "missing" : stat.isDirectory() ? "directory" : "file";
}

function isKind(value: string | undefined): value is Kind {
	return value === "file" || value === "directory" || value === "missing";
}

interface Probe {
	kind: Kind;
	rsync: boolean;
	protectArgs: boolean;
}

/** A PROBE answer's two lines, or null when the output is not one. */
function readProbe(kindLine: string | undefined, rsyncLine: string | undefined): Probe | null {
	if (!isKind(kindLine)) return null;
	if (rsyncLine === "rsync=protect") return { kind: kindLine, rsync: true, protectArgs: true };
	if (rsyncLine === "rsync=yes") return { kind: kindLine, rsync: true, protectArgs: false };
	if (rsyncLine === "rsync=no") return { kind: kindLine, rsync: false, protectArgs: false };
	return null;
}

function unreachable(host: FleetHostSettings, result: SafeCommandResult): FleetTransferRefused {
	return new FleetTransferRefused(
		`this machine cannot reach ${host.id} over SSH (${host.host}): ${lastLine(result.stderr || result.stdout)}`,
	);
}

async function remoteProbe(host: FleetHostSettings, path: string, signal?: AbortSignal): Promise<Probe> {
	const result = await ssh(host, PROBE(path), 30_000, signal);
	const lines = result.stdout
		.trim()
		.split("\n")
		.map((line) => line.trim());
	const probe = result.exitCode === 0 ? readProbe(lines.at(-2), lines.at(-1)) : null;
	if (probe === null) throw unreachable(host, result);
	return probe;
}

async function localProbe(path: string, signal?: AbortSignal): Promise<Probe> {
	const kind = localKind(path);
	if (findExecutableOnPath("rsync") === null) return { kind, rsync: false, protectArgs: false };
	const version = await runCommandVector("rsync", ["--version"], {
		timeoutMs: 10_000,
		maxOutputBytes: 4096,
		baseEnv: process.env,
		...(signal !== undefined ? { signal } : {}),
	});
	const firstLine = version.stdout.split("\n", 1)[0] ?? "";
	return { kind, rsync: true, protectArgs: version.exitCode === 0 && RSYNC_PROTECT_VERSION.test(firstLine) };
}

/** What landed at `path` and its regular files' count and bytes. */
async function measureRemote(
	host: FleetHostSettings,
	path: string,
	signal?: AbortSignal,
): Promise<{ kind: Kind; files: number; bytes: number }> {
	const result = await ssh(host, `${KIND_PROBE(path)}; ${SIZE_PROBE(path)}`, 0, signal);
	const lines = result.stdout
		.trim()
		.split("\n")
		.map((line) => line.trim());
	const kind = lines.at(-2);
	const size = lines.at(-1)?.match(/^(\d+) (\d+)$/u);
	if (result.exitCode !== 0 || !isKind(kind) || size?.[1] === undefined || size[2] === undefined)
		throw unreachable(host, result);
	return { kind, files: Number(size[1]), bytes: Number(size[2]) };
}

function measureLocal(path: string): { kind: Kind; files: number; bytes: number } {
	const kind = localKind(path);
	let files = 0;
	let bytes = 0;
	const walk = (current: string): void => {
		const stat = lstatSync(current);
		if (stat.isFile()) {
			files += 1;
			bytes += stat.size;
		} else if (stat.isDirectory()) for (const name of readdirSync(current)) walk(join(current, name));
	};
	if (kind !== "missing") walk(path);
	return { kind, files, bytes };
}

function noRsync(id: string): FleetTransferRefused {
	return new FleetTransferRefused(
		`rsync is not installed on ${id === LOCAL_HOST_ID ? "this machine" : id}; install rsync there and try again`,
	);
}

/**
 * Ask the source host to reach the destination over SSH and report what is at the destination path. The probe's
 * own exit status separates "this machine cannot reach the source" from "the source cannot reach the destination".
 */
async function hostToHostProbe(
	from: Side & { host: FleetHostSettings },
	to: Side & { host: FleetHostSettings },
	destPath: string,
	signal?: AbortSignal,
): Promise<{ source: Probe; destination: Probe }> {
	const inner = `${rsyncShell(to.host, false)} -T ${shellQuote(to.host.host)} -- ${shellQuote(PROBE(destPath))}`;
	const script = [PROBE(from.path), `out=$(${inner} 2>&1); code=$?`, `echo "reach=$code"`, `printf '%s\\n' "$out"`].join(
		"\n",
	);
	const result = await ssh(from.host, script, 60_000, signal);
	const lines = result.stdout.split("\n").map((line) => line.trim());
	const source = readProbe(lines[0], lines[1]);
	const reach = lines[2]?.match(/^reach=(\d+)$/u)?.[1];
	if (result.exitCode !== 0 || source === null || reach === undefined) throw unreachable(from.host, result);
	const answer = lines.slice(3).filter(Boolean);
	const destination = readProbe(answer.at(-2), answer.at(-1));
	if (reach !== "0" || destination === null)
		throw new FleetTransferRefused(
			[
				`${from.id} cannot reach ${to.id} over SSH (ssh to ${to.host.host} from ${from.id}: ${answer.at(-1) ?? `exit ${reach}`}).`,
				`PanCode copies host to host directly and does not relay the bytes through this machine.`,
				`Give ${from.id} SSH access to ${to.id} (key and known_hosts for ${to.host.host}), or relay through this machine in two steps:`,
				`pancode fleet transfer ${from.id}:${from.path} <local path>, then pancode fleet transfer <local path> ${to.id}:${destPath}`,
			].join(" "),
		);
	return { source, destination };
}

/** rsync's own count of bytes sent, when its --stats output has the line in a form this reads. */
function parseStats(stdout: string): { transferredBytes: number } | null {
	const match = stdout.match(/^Total transferred file size: ([\d,.]+) bytes$/mu);
	if (match?.[1] === undefined) return null;
	const transferredBytes = Number(match[1].replace(/[,.]/gu, ""));
	return Number.isSafeInteger(transferredBytes) ? { transferredBytes } : null;
}

/**
 * Copy a file or directory between this machine and a fleet host, or straight from one host to another: for a
 * host-to-host copy this machine runs `ssh <source> rsync ... <destination>:<path>`, so the bytes go source to
 * destination. A destination that is an existing directory, or ends in `/`, receives the source under its own name;
 * otherwise the destination path becomes the copy. Missing parent directories are created.
 */
export async function transferFleetPath(
	fromEndpoint: FleetTransferEndpoint,
	toEndpoint: FleetTransferEndpoint,
	options: { signal?: AbortSignal } = {},
): Promise<FleetTransferResult> {
	if (CONTROL_CHARS.test(fromEndpoint.path))
		throw new FleetTransferRefused("source path cannot contain control characters");
	if (CONTROL_CHARS.test(toEndpoint.path))
		throw new FleetTransferRefused("destination path cannot contain control characters");
	if (!fromEndpoint.path.trim()) throw new FleetTransferRefused("give the source path");
	const from = side(fromEndpoint);
	const to = side({ host: toEndpoint.host, path: toEndpoint.path.trim() ? toEndpoint.path : fromEndpoint.path });
	if (from.id === to.id)
		throw new FleetTransferRefused(
			`source and destination are both ${from.id === LOCAL_HOST_ID ? "this machine" : from.id}; fleet transfer copies between machines`,
		);
	const sourcePath = sidePath(from.host, from.path);
	const destPath = sidePath(to.host, to.path);
	validatePath("source", from.host, from.path, sourcePath);
	validatePath("destination", to.host, to.path, destPath);
	const { signal } = options;

	let source: Probe;
	let destination: Probe;
	if (from.host !== null && to.host !== null) {
		({ source, destination } = await hostToHostProbe(
			{ ...from, host: from.host, path: sourcePath },
			{ ...to, host: to.host },
			destPath,
			signal,
		));
	} else {
		source = from.host === null ? await localProbe(sourcePath, signal) : await remoteProbe(from.host, sourcePath, signal);
		destination = to.host === null ? await localProbe(destPath, signal) : await remoteProbe(to.host, destPath, signal);
	}
	if (source.kind === "missing") throw new FleetTransferRefused(`${from.id} has nothing at ${from.path}`);
	// Both ends need rsync: one side runs it and the other runs it as its server over SSH.
	if (!source.rsync) throw noRsync(from.id);
	if (!destination.rsync) throw noRsync(to.id);
	const finalPath =
		destination.kind === "directory" || /\/$/u.test(to.path)
			? `${destPath.replace(/\/+$/u, "")}/${basename(sourcePath.replace(/\/+$/u, ""))}`
			: destPath;
	if (source.kind === "directory" && destination.kind === "file" && finalPath === destPath)
		throw new FleetTransferRefused(`${to.id} has a file at ${finalPath}; a directory cannot replace it`);
	// A trailing slash copies a directory's contents onto the exact final path rather than nesting it once more.
	const src = source.kind === "directory" ? `${sourcePath.replace(/\/+$/u, "")}/` : sourcePath;
	const dst = source.kind === "directory" ? `${finalPath}/` : finalPath;
	// Base options every rsync takes, including the 2.6.9 and openrsync macOS ships: no --mkpath, so the parent is made
	// here. Add --protect-args when both sides run rsync 3+ so the remote side receives paths without shell expansion.
	const protectArgs = source.protectArgs && destination.protectArgs;
	if (!protectArgs) {
		const remoteOperand = from.host !== null && to.host === null ? src : to.host !== null ? dst : null;
		if (remoteOperand !== null && REMOTE_SHELL_UNSAFE.test(remoteOperand)) {
			const lacking = [
				...(!source.protectArgs ? [sideLabel(from.id)] : []),
				...(!destination.protectArgs ? [sideLabel(to.id)] : []),
			].join(" and ");
			throw new FleetTransferRefused(
				`rsync on ${lacking} does not support --protect-args, so remote paths with spaces or shell characters cannot be transferred (${remoteOperand}); upgrade rsync to 3.x or use a path without spaces or shell characters`,
			);
		}
	}
	const rsyncArgs = protectArgs ? ["-a", "--stats", "--protect-args"] : ["-a", "--stats"];
	const parent = dirname(finalPath);
	const makeParent = `mkdir -p -- ${shellQuote(parent)}`;

	let ranOn: string;
	let result: SafeCommandResult;
	const started = performance.now();
	if (from.host !== null && to.host !== null) {
		ranOn = from.id;
		const destShell = rsyncShell(to.host, false);
		const command = [
			`${destShell} -T ${shellQuote(to.host.host)} -- ${shellQuote(makeParent)}`,
			shellJoin([
				"rsync",
				...rsyncArgs,
				"-e",
				destShell,
				"--",
				localRsyncOperand(src),
				remoteRsyncOperand(to.host.host, dst),
			]),
		].join(" && ");
		result = await ssh(from.host, command, 0, signal);
	} else {
		ranOn = LOCAL_HOST_ID;
		const remote = (from.host ?? to.host) as FleetHostSettings;
		if (to.host === null) makeDirectorySync(parent);
		else {
			const made = await ssh(to.host, makeParent, 30_000, signal);
			if (made.exitCode !== 0)
				throw new Error(`could not create ${parent} on ${to.id}: ${lastLine(made.stderr || made.stdout)}`);
		}
		const args = [
			...rsyncArgs,
			"-e",
			rsyncShell(remote, true),
			"--",
			from.host !== null ? remoteRsyncOperand(remote.host, src) : localRsyncOperand(src),
			to.host !== null ? remoteRsyncOperand(remote.host, dst) : localRsyncOperand(dst),
		];
		result = await runCommandVector("rsync", args, {
			timeoutMs: 0,
			maxOutputBytes: 64_000,
			baseEnv: process.env,
			...(signal !== undefined ? { signal } : {}),
		});
	}
	const durationMs = Math.round(performance.now() - started);
	if (result.exitCode !== 0)
		throw new Error(
			`rsync on ${ranOn === LOCAL_HOST_ID ? "this machine" : ranOn} failed copying ${from.id}:${from.path} to ${to.id}:${finalPath}${result.aborted ? " (canceled)" : ""}: ${lastLine(result.stderr || result.stdout)}`,
		);
	// The copy is verified by what the destination holds; rsync's statistics, whose format varies by version, only add
	// the bytes sent when they parse.
	const landed =
		to.host === null
			? measureLocal(finalPath)
			: await measureRemote(to.host, finalPath, signal).catch((error: unknown) => {
					throw new Error(
						`rsync reported success, but the destination check failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
	if (landed.kind !== source.kind)
		throw new Error(
			`rsync reported success but ${to.id} has ${landed.kind === "missing" ? "nothing" : `a ${landed.kind}`} at ${finalPath}`,
		);
	return {
		from: { host: from.id, path: from.path },
		// A relative host path is the SSH user's home, so it reads back as `~/...`.
		to: {
			host: to.id,
			path: to.host === null || finalPath.startsWith("/") ? finalPath : `~/${finalPath.replace(/^\.\//u, "")}`,
		},
		kind: source.kind,
		ranOn,
		bytes: landed.bytes,
		transferredBytes: parseStats(result.stdout)?.transferredBytes ?? null,
		files: landed.files,
		durationMs,
	};
}

export function describeFleetTransfer(result: FleetTransferResult): string {
	const seconds = result.durationMs / 1000;
	const mib = result.bytes / 1024 / 1024;
	const sent = result.transferredBytes ?? result.bytes;
	const rate = seconds > 0 && sent >= 1024 * 1024 ? ` (${(sent / 1024 / 1024 / seconds).toFixed(1)} MiB/s)` : "";
	return [
		`Copied ${result.kind} ${formatFleetTransferEndpoint(result.from)} to ${formatFleetTransferEndpoint(result.to)}: ${result.bytes} bytes (${mib.toFixed(1)} MiB) in ${result.files} file${result.files === 1 ? "" : "s"}, ${seconds.toFixed(1)} s${rate}.`,
		`${result.transferredBytes === null ? "rsync did not report the bytes it sent" : `${result.transferredBytes} bytes sent`}; rsync ran on ${result.ranOn === LOCAL_HOST_ID ? "this machine" : result.ranOn}; ${result.to.host === LOCAL_HOST_ID ? "this machine" : result.to.host} has ${result.to.path}.`,
	].join("\n");
}
