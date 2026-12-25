// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readdir, realpath, unlink } from "node:fs/promises";
import { join, relative } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
	makeDirectory,
	ownerIdentity,
	ownerState,
	processBirthToken,
	redactCommandOutputSecrets,
	relativePathEscapes,
	safeResourceWrite,
} from "../pancode/http-shims.js";
import { AppProblem } from "../services/problem.js";

/** Non-credential GUI state files under `<state>/gui/`. */
export type StateName = "workspaces" | "children";
/** A bakery claim. */
type Owner = {
	id: string;
	pid: number;
	birth: string | null;
	choosing: boolean;
	ticket: number;
	host: string;
	pidNs: string | null;
	bootId: string | null;
};
function owner(value: unknown): value is Owner {
	if (!value || typeof value !== "object") return false;
	const row = value as Record<string, unknown>;
	return (
		typeof row.id === "string" &&
		typeof row.choosing === "boolean" &&
		Number.isSafeInteger(row.ticket) &&
		typeof row.ticket === "number" &&
		row.ticket >= 0 &&
		Number.isInteger(row.pid) &&
		typeof row.pid === "number" &&
		row.pid > 0 &&
		(typeof row.birth === "string" || row.birth === null) &&
		typeof row.host === "string" &&
		(row.pidNs === null || typeof row.pidNs === "string") &&
		(row.bootId === null || typeof row.bootId === "string")
	);
}
/**
 * Whether a recorded owner has provably exited, by the engine's rule: another host or a pid namespace not visible here
 * is never judged by a local pid, so a peer sharing the state root from a container keeps its claim.
 */
export function ownerDead(owner: {
	host: string;
	pid: number;
	birth: string | null;
	pidNs: string | null;
	bootId: string | null;
}) {
	return (
		ownerState({
			host: owner.host,
			pid: owner.pid,
			birthToken: owner.birth,
			pidNs: owner.pidNs,
			bootId: owner.bootId,
		}) === "gone"
	);
}
function sanitizeInline(raw: string, maxLength: number): string | null {
	let out = "";
	for (const ch of raw) {
		const code = ch.charCodeAt(0);
		out += code < 32 || code === 127 ? " " : ch;
	}
	const collapsed = out.replace(/\s+/g, " ").trim();
	if (!collapsed) return null;
	return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength - 3)}...` : collapsed;
}

/**
 * Best-effort summary of a pid from an invalid durable state record, for operator recovery copy.
 * Never signals the pid, and reads `/proc/<pid>/cmdline` only when a recorded non-`pid-*` birth token
 * matches `processBirthToken(pid)` on this host, boot, pid namespace and user; any command text is
 * redacted before returning so an unverified or reused pid never leaks process arguments.
 */
export function describeRecordedPid(
	pid: unknown,
	options: { birthToken?: unknown; host?: unknown; pidNs?: unknown; bootId?: unknown } = {},
): string | null {
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
	const local = ownerIdentity();
	const host = typeof options.host === "string" ? sanitizeInline(options.host, 64) : null;
	if (host !== null && host !== local.host) return `pid ${pid} on ${host}`;
	const pidNs = typeof options.pidNs === "string" && options.pidNs.length > 0 ? options.pidNs : null;
	if (pidNs !== null && local.pidNs !== null && pidNs !== local.pidNs) return `pid ${pid}`;
	const bootId = typeof options.bootId === "string" && options.bootId.length > 0 ? options.bootId : null;
	if (bootId !== null && local.bootId !== null && bootId !== local.bootId) return `pid ${pid}`;
	const birth = typeof options.birthToken === "string" && options.birthToken.length > 0 ? options.birthToken : null;
	if (birth === null || birth.startsWith("pid-") || processBirthToken(pid) !== birth) return `pid ${pid}`;
	let command: string | null = null;
	try {
		if (!process.getuid || statSync(`/proc/${pid}`).uid === process.getuid()) {
			const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
			command = sanitizeInline(redactCommandOutputSecrets(raw), 160);
		}
	} catch {
		// Process exited, /proc is absent on this platform, or the entry is unreadable.
	}
	return command !== null ? `pid ${pid} (${command})` : `pid ${pid}`;
}

function invalidLockMessage(lockPath: string, value: unknown): string {
	const record = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
	const holder = record
		? describeRecordedPid(record.pid, {
				birthToken: record.birth,
				host: record.host,
				pidNs: record.pidNs,
				bootId: record.bootId,
			})
		: null;
	const summary = holder !== null ? ` Recorded owner: ${holder}.` : "";
	return `Web state lock ${lockPath} is invalid.${summary} Stop any running PanCode desktop app, delete ${lockPath}, then start PanCode again.`;
}

export class AppFiles {
	constructor(private readonly state: string) {}
	/** The state directory itself: no project claims it, so user-level reads run here when no workspace is open. */
	async neutral() {
		await makeDirectory(this.state);
		return realpath(this.state);
	}
	/** Canonical absolute path to a GUI state JSON file under `<state>/gui/`. */
	async filePath(name: StateName): Promise<string> {
		return join(await this.directory(), `${name}.json`);
	}
	private async directory() {
		await makeDirectory(this.state);
		const state = await realpath(this.state),
			path = join(state, "gui");
		await makeDirectory(path);
		const root = await realpath(path),
			part = relative(state, root);
		if (relativePathEscapes(part))
			throw new AppProblem("validation", `Application state directory ${path} escapes its configured root ${state}.`);
		return root;
	}
	async read(name: StateName): Promise<unknown> {
		const root = await this.directory();
		const target = join(root, `${name}.json`);
		try {
			const file = await realpath(target),
				part = relative(root, file);
			if (relativePathEscapes(part))
				throw new AppProblem("validation", `Web state file ${target} escapes its directory ${root}.`);
			// Here and for the claims below one synchronous call: Windows refuses to replace a file while it is open, and an
			// asynchronous read keeps it open for several turns of a busy event loop.
			return JSON.parse(readFileSync(file, "utf8")) as unknown;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			if (error instanceof AppProblem) throw error;
			const message =
				name === "children"
					? `ACP ownership file ${target} cannot be read; no process was signalled. Stop any running PanCode desktop app and any pancode acp processes it started, delete ${target}, then start PanCode again.`
					: `Recent workspace state file ${target} cannot be read. Stop any running PanCode desktop app, delete ${target}, then start PanCode again.`;
			throw new AppProblem("unavailable", message);
		}
	}
	async update<T>(
		name: StateName,
		change: (current: unknown, file: string) => { value: unknown; result: T },
	): Promise<T> {
		const root = await this.directory(),
			target = join(root, `${name}.json`),
			lockDirectory = join(root, `${name}.locks`);
		await makeDirectory(lockDirectory);
		if ((await realpath(lockDirectory)) !== lockDirectory)
			throw new AppProblem("validation", `Web lock directory ${lockDirectory} must not be a symlink.`);
		const { host, birthToken, pidNs, bootId } = ownerIdentity();
		const token: Owner = {
			id: randomUUID(),
			pid: process.pid,
			birth: birthToken,
			choosing: true,
			ticket: 0,
			host,
			pidNs,
			bootId,
		};
		const candidate = join(lockDirectory, `${token.id}.json`),
			publish = () => safeResourceWrite(candidate, JSON.stringify(token), { mode: 0o600, durable: false }),
			deadline = Date.now() + 5000;
		const peers = async (): Promise<Owner[]> => {
			const result: Owner[] = [];
			for (const file of await readdir(lockDirectory)) {
				if (!/^[a-f0-9-]+\.json$/.test(file)) continue;
				const lockPath = join(lockDirectory, file);
				let value: unknown;
				try {
					value = JSON.parse(readFileSync(lockPath, "utf8"));
				} catch (error) {
					const { code } = error as NodeJS.ErrnoException;
					if (code === "ENOENT") continue;
					// Windows refuses to open a claim its owner is just removing: look at all of them again.
					if (process.platform === "win32" && code === "EPERM" && Date.now() < deadline) {
						await setTimeout(10);
						return peers();
					}
					throw new AppProblem(
						"unavailable",
						`Web state lock ${lockPath} cannot be read. Stop any running PanCode desktop app, delete ${lockPath}, then start PanCode again.`,
					);
				}
				if (!owner(value)) throw new AppProblem("unavailable", invalidLockMessage(lockPath, value));
				// Each contender has a unique filename, never reused. Dead-owner cleanup
				// cannot unlink a new owner's claim (unlike replacing one shared lock file).
				if (ownerDead(value)) {
					await unlink(lockPath).catch(() => undefined);
					continue;
				}
				result.push(value);
			}
			return result;
		};
		try {
			// Lamport bakery admission: publish choosing before reading tickets, then
			// wait for every earlier (ticket,id). Atomic renames expose whole records.
			publish();
			token.ticket = Math.max(0, ...(await peers()).map((row) => row.ticket)) + 1;
			if (!Number.isSafeInteger(token.ticket)) throw new AppProblem("unavailable", "Web state ticket limit reached.");
			token.choosing = false;
			publish();
			while (
				(await peers()).some(
					(row) =>
						row.id !== token.id &&
						(row.choosing || row.ticket < token.ticket || (row.ticket === token.ticket && row.id < token.id)),
				)
			) {
				if (Date.now() >= deadline) throw new AppProblem("unavailable", "Web state is busy; retry shortly.");
				await setTimeout(10);
			}
			const changed = change(await this.read(name), target);
			safeResourceWrite(target, JSON.stringify(changed.value), { mode: 0o600, durable: false });
			return changed.result;
		} finally {
			await unlink(candidate).catch(() => undefined);
		}
	}
}
