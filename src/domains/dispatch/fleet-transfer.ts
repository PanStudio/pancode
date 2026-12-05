// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import type { FleetHostSettings } from "../../core/defaults.js";
import { runCommandVector, type SafeCommandResult } from "../../core/safe-exec.js";
import { shellJoin, shellQuote } from "../../core/shell-quote.js";
import { fleetHost } from "./fleet-hosts.js";
import { buildSshArgs, LOCAL_HOST_ID } from "./transport.js";

/** One side of a transfer: `local` is this machine, any other id a registered fleet host. */
export interface FleetTransferEndpoint {
	host: string;
	/** Empty on the destination means the source path. On a host, a relative path is relative to the SSH user's home. */
	path: string;
}

export interface FleetTransferResult {
	from: FleetTransferEndpoint;
	/** The destination as verified: the path the copy has now. */
	to: FleetTransferEndpoint;
	kind: "file" | "directory";
	/** Where rsync ran; bytes never pass through this machine unless one side is local. */
	ranOn: string;
	/** Total size of the regular files at the destination, from rsync's own count. */
	bytes: number;
	transferredBytes: number;
	files: number;
	durationMs: number;
}

/** The transfer was not attempted; the message says why and what to do instead. */
export class FleetTransferRefused extends Error {}

const HOST_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

/**
 * `<host>:<path>` names a path on a registered host (`local:` is this machine); anything else is a path here.
 * A destination of `<host>:` keeps the source path.
 */
export function parseFleetTransferEndpoint(value: string): FleetTransferEndpoint {
	const colon = value.indexOf(":");
	const prefix = colon > 0 ? value.slice(0, colon) : "";
	if (HOST_ID.test(prefix)) return { host: prefix, path: value.slice(colon + 1) };
	return { host: LOCAL_HOST_ID, path: value };
}

export function formatFleetTransferEndpoint(endpoint: FleetTransferEndpoint): string {
	return `${endpoint.host}:${endpoint.path}`;
}

interface Side {
	id: string;
	host: FleetHostSettings | null;
	path: string;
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

async function remoteKind(host: FleetHostSettings, path: string, signal?: AbortSignal): Promise<Kind> {
	const result = await ssh(host, KIND_PROBE(path), 30_000, signal);
	const answer = result.stdout.trim();
	if (result.exitCode !== 0 || (answer !== "file" && answer !== "directory" && answer !== "missing"))
		throw new FleetTransferRefused(
			`this machine cannot reach ${host.id} over SSH (${host.host}): ${lastLine(result.stderr || result.stdout)}`,
		);
	return answer;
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
): Promise<{ source: Kind; destination: Kind }> {
	const inner = `${rsyncShell(to.host, false)} -T ${shellQuote(to.host.host)} -- ${shellQuote(KIND_PROBE(destPath))}`;
	const script = [
		KIND_PROBE(from.path),
		`out=$(${inner} 2>&1); code=$?`,
		`echo "reach=$code"`,
		`printf '%s\\n' "$out"`,
	].join("\n");
	const result = await ssh(from.host, script, 60_000, signal);
	const lines = result.stdout.split("\n").map((line) => line.trim());
	const source = lines[0];
	const reach = lines[1]?.match(/^reach=(\d+)$/u)?.[1];
	if (
		result.exitCode !== 0 ||
		(source !== "file" && source !== "directory" && source !== "missing") ||
		reach === undefined
	)
		throw new FleetTransferRefused(
			`this machine cannot reach ${from.id} over SSH (${from.host.host}): ${lastLine(result.stderr || result.stdout)}`,
		);
	const answer = lines.slice(2).filter(Boolean);
	const destination = answer.at(-1);
	if (reach !== "0" || (destination !== "directory" && destination !== "file" && destination !== "missing"))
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

function parseStats(stdout: string): { bytes: number; transferredBytes: number; files: number } | null {
	const number = (label: RegExp): number | null => {
		const match = stdout.match(label);
		return match?.[1] !== undefined ? Number(match[1].replace(/[,.]/gu, "")) : null;
	};
	const bytes = number(/^Total file size: ([\d,.]+) bytes/mu);
	const transferredBytes = number(/^Total transferred file size: ([\d,.]+) bytes/mu);
	const files = number(/^Number of files: [\d,.]+ \(reg: ([\d,.]+)/mu) ?? number(/^Number of files: ([\d,.]+)/mu);
	if (bytes === null || transferredBytes === null || files === null) return null;
	return { bytes, transferredBytes, files };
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
	if (!fromEndpoint.path.trim()) throw new FleetTransferRefused("give the source path");
	const from = side(fromEndpoint);
	const to = side({ host: toEndpoint.host, path: toEndpoint.path.trim() ? toEndpoint.path : fromEndpoint.path });
	if (from.id === to.id)
		throw new FleetTransferRefused(
			`source and destination are both ${from.id === LOCAL_HOST_ID ? "this machine" : from.id}; fleet transfer copies between machines`,
		);
	const sourcePath = sidePath(from.host, from.path);
	const destPath = sidePath(to.host, to.path);
	const { signal } = options;

	let source: Kind;
	let destination: Kind;
	if (from.host !== null && to.host !== null) {
		({ source, destination } = await hostToHostProbe(
			{ ...from, host: from.host, path: sourcePath },
			{ ...to, host: to.host },
			destPath,
			signal,
		));
	} else {
		source = from.host === null ? localKind(sourcePath) : await remoteKind(from.host, sourcePath, signal);
		destination = to.host === null ? localKind(destPath) : await remoteKind(to.host, destPath, signal);
	}
	if (source === "missing") throw new FleetTransferRefused(`${from.id} has nothing at ${from.path}`);
	const finalPath =
		destination === "directory" || /\/$/u.test(to.path)
			? `${destPath.replace(/\/+$/u, "")}/${basename(sourcePath.replace(/\/+$/u, ""))}`
			: destPath;
	if (source === "directory" && destination === "file" && finalPath === destPath)
		throw new FleetTransferRefused(`${to.id} has a file at ${finalPath}; a directory cannot replace it`);
	// A trailing slash copies a directory's contents onto the exact final path rather than nesting it once more.
	const src = source === "directory" ? `${sourcePath.replace(/\/+$/u, "")}/` : sourcePath;
	const dst = source === "directory" ? `${finalPath}/` : finalPath;
	const rsyncArgs = ["-a", "--mkpath", "--stats", "--no-human-readable"];

	let ranOn: string;
	let result: SafeCommandResult;
	const started = performance.now();
	if (from.host !== null && to.host !== null) {
		ranOn = from.id;
		const command = shellJoin(["rsync", ...rsyncArgs, "-e", rsyncShell(to.host, false), src, `${to.host.host}:${dst}`]);
		result = await ssh(from.host, command, 0, signal);
	} else {
		ranOn = LOCAL_HOST_ID;
		const remote = (from.host ?? to.host) as FleetHostSettings;
		const args = [
			...rsyncArgs,
			"-e",
			rsyncShell(remote, true),
			from.host !== null ? `${remote.host}:${src}` : src,
			to.host !== null ? `${remote.host}:${dst}` : dst,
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
	const stats = parseStats(result.stdout);
	if (stats === null)
		throw new Error(`rsync on ${ranOn} finished without its transfer statistics; the copy is unverified`);

	const landed =
		to.host === null
			? localKind(finalPath)
			: await remoteKind(to.host, finalPath, signal).catch((error: unknown) => {
					throw new Error(
						`rsync reported success, but the destination check failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
	if (landed !== source)
		throw new Error(
			`rsync reported success but ${to.id} has ${landed === "missing" ? "nothing" : `a ${landed}`} at ${finalPath}`,
		);
	return {
		from: { host: from.id, path: from.path },
		// A relative host path is the SSH user's home, so it reads back as `~/...`.
		to: {
			host: to.id,
			path: to.host === null || finalPath.startsWith("/") ? finalPath : `~/${finalPath.replace(/^\.\//u, "")}`,
		},
		kind: source,
		ranOn,
		...stats,
		durationMs,
	};
}

export function describeFleetTransfer(result: FleetTransferResult): string {
	const seconds = result.durationMs / 1000;
	const mib = result.bytes / 1024 / 1024;
	const rate =
		seconds > 0 && result.transferredBytes >= 1024 * 1024
			? ` (${(result.transferredBytes / 1024 / 1024 / seconds).toFixed(1)} MiB/s)`
			: "";
	return [
		`Copied ${result.kind} ${formatFleetTransferEndpoint(result.from)} to ${formatFleetTransferEndpoint(result.to)}: ${result.bytes} bytes (${mib.toFixed(1)} MiB) in ${result.files} file${result.files === 1 ? "" : "s"}, ${seconds.toFixed(1)} s${rate}.`,
		`${result.transferredBytes} bytes sent; rsync ran on ${result.ranOn === LOCAL_HOST_ID ? "this machine" : result.ranOn}; ${result.to.host === LOCAL_HOST_ID ? "this machine" : result.to.host} has ${result.to.path}.`,
	].join("\n");
}
