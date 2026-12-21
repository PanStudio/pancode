// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `run --idempotency-key` (#106): one run per key. A start claims its key on disk before any model call, and a later
 * start with that key is answered from the claim, never by a second run.
 *
 * `keyed-runs/` under the state root holds two owner-only files per key. `<id>.json`, named by the key's digest, is the
 * claim, and `<id>.<digest of the handle>.run-end.json` the run_end line as the run wrote it, so a result never answers
 * for another run under the same key. A claim's mtime is when its process last said it was alive. The handle is
 * `<id>.<random>`. A key reads status only, so no status document and no conflict names the handle.
 */
import { createHash, randomBytes } from "node:crypto";
import { linkSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { EXIT_CODES } from "../core/exit-codes.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { type OwnerIdentity, ownerIdentity, ownerState } from "../core/process-identity.js";
import { fsyncDirectory, safeResourceWrite } from "../core/safe-resource-write.js";
import { withStateFileLockSync } from "../core/state-file-lock.js";
import { pancodeStateDir, pancodeStatePath } from "../core/xdg.js";
import type { RunLookup } from "./args.js";
import type { RunResultEnvelopeV2 } from "./modes/run-json-schema-v2.js";

const DEFAULT_TTL_SECONDS = 24 * 3600;
const ALIVE_MARK_MS = 60_000;
/** How long an owner that cannot be probed from here must be silent before a shorter retention may forget its run. */
const SILENT_MS = 5 * ALIVE_MARK_MS;

interface Claim {
	readonly handle: string;
	/** SHA-256 of the request; a repeated start must match it. */
	readonly request: string;
	readonly owner: OwnerIdentity;
	readonly acceptedAt: string;
	readonly ttlMs: number;
}

/** What a run prints on stdout as its last line, and the exit code that goes with it. */
interface RunEnding {
	readonly lines: string;
	readonly exitCode: number;
}

interface KeyedRunRecord {
	readonly claim: Claim;
	readonly status: string;
	/** The stored run_end while the run has one, else its status. */
	readonly ending: RunEnding;
}

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const keyId = (key: string): string => digest(key).slice(0, 32);
const storeDir = (): string => join(pancodeStatePath(), "keyed-runs");
const claimPath = (id: string): string => join(storeDir(), `${id}.json`);
const resultName = (handle: string): string => `${handle.slice(0, 32)}.${digest(handle).slice(0, 32)}.run-end.json`;
const resultPath = (handle: string): string => join(storeDir(), resultName(handle));

function readIfPresent(file: string): string | null {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** The claim on a key, or null when there is no file. A file that holds no claim throws: the key may have been used. */
function readClaim(id: string): Claim | null {
	const text = readIfPresent(claimPath(id));
	if (text === null) return null;
	let claim: Partial<Claim> | null = null;
	try {
		claim = JSON.parse(text) as Partial<Claim> | null;
	} catch {
		// Reported below with the file's name.
	}
	if (
		typeof claim?.handle !== "string" ||
		typeof claim.request !== "string" ||
		typeof claim.owner?.host !== "string" ||
		typeof claim.acceptedAt !== "string" ||
		!Number.isFinite(claim.ttlMs)
	)
		throw new Error(`${claimPath(id)} is damaged; use a new key, or delete that file if its run may start again`);
	return claim as Claim;
}

const statusLine = (fields: object): string =>
	`${JSON.stringify({ type: "run_status", schemaVersion: 1, ...fields })}\n`;

const NOT_FOUND: RunEnding = { lines: statusLine({ state: "not_found" }), exitCode: EXIT_CODES.failed };

/** The run recorded under a key, or null when there is none or its retention has passed. Reads only. */
function readRecord(id: string): KeyedRunRecord | null {
	const claim = readClaim(id);
	if (claim === null) return null;
	// Probed before the result is read: a process that is already gone stored its result first, so none means it died.
	const owner = ownerState(claim.owner);
	const line = readIfPresent(resultPath(claim.handle));
	const end = line === null ? null : (JSON.parse(line) as RunResultEnvelopeV2);
	const state = end !== null ? "finished" : owner === "alive" ? "running" : owner === "gone" ? "died" : "unreachable";
	const lastAliveMs = statSync(claimPath(id), { throwIfNoEntry: false })?.mtimeMs ?? 0;
	const keepMs = state === "unreachable" ? Math.max(claim.ttlMs, SILENT_MS) : claim.ttlMs;
	const forgetAt = (end !== null ? Date.parse(end.endedAt) : lastAliveMs) + keepMs;
	if (state !== "running" && forgetAt <= Date.now()) return null;
	const status = statusLine({
		state,
		acceptedAt: claim.acceptedAt,
		...(end !== null ? { endedAt: end.endedAt, outcome: end.outcome, exitCode: end.exitCode } : {}),
		...(end?.outcomeDetail !== undefined ? { outcomeDetail: end.outcomeDetail } : {}),
		...(state !== "running" ? { keptUntil: new Date(forgetAt).toISOString() } : {}),
	});
	const ending =
		line !== null && end !== null
			? { lines: line, exitCode: end.exitCode }
			: { lines: status, exitCode: state === "died" ? EXIT_CODES.failed : EXIT_CODES.notReady };
	return { claim, status, ending };
}

/** Delete claims past their retention, then the results and unfinished result writes that no claim left names. */
function sweep(dir: string): void {
	const names = readdirSync(dir);
	const kept = new Map<string, string>();
	for (const name of names) {
		const id = /^([0-9a-f]{32})\.json$/u.exec(name)?.[1];
		if (id === undefined) continue;
		try {
			const record = readRecord(id);
			if (record === null) rmSync(claimPath(id), { force: true });
			else kept.set(id, resultName(record.claim.handle));
		} catch {
			// A damaged record must not stop other keys, and all its files stay: nothing says which run they belong to.
			kept.set(id, id);
		}
	}
	for (const name of names) {
		const id = /^\.?([0-9a-f]{32})\.[0-9a-f]{32}\.run-end\.json/u.exec(name)?.[1];
		if (id !== undefined && !name.includes(kept.get(id) ?? "no claim")) rmSync(join(dir, name), { force: true });
	}
}

/** `--status` and `--result`: print what is recorded and create nothing. */
export function answerRunLookup(lookup: RunLookup): number {
	const id = "key" in lookup ? keyId(lookup.key) : lookup.handle.slice(0, 32);
	const found = readRecord(id);
	const record = "handle" in lookup && found?.claim.handle !== lookup.handle ? null : found;
	const answer =
		record !== null && lookup.want === "status"
			? { lines: record.status, exitCode: EXIT_CODES.success }
			: (record?.ending ?? NOT_FOUND);
	process.stdout.write(answer.lines);
	return answer.exitCode;
}

/** One `--idempotency-key` start, from its claim to its stored result. */
export class KeyedRun {
	readonly #id: string;
	readonly #ttlMs: number;
	/** Set while this process owes the result: from acceptance until it is stored. */
	#owed: string | undefined;
	/** This process runs the request, so it finishes even when its caller goes away. */
	accepted = false;
	/** An earlier start holds the key: what this one prints instead of a run of its own. */
	repeated: RunEnding | undefined;

	constructor(key: string, ttlSeconds: number = DEFAULT_TTL_SECONDS) {
		this.#id = keyId(key);
		this.#ttlMs = ttlSeconds * 1000;
	}

	/**
	 * Claim the key for `request` and write its handle to stderr, setting `accepted` or `repeated`. False when the key
	 * belongs to a different request.
	 */
	claim(request: string): boolean {
		const claim: Claim = {
			handle: `${this.#id}.${randomBytes(16).toString("hex")}`,
			request: digest(request),
			owner: ownerIdentity(),
			acceptedAt: new Date().toISOString(),
			ttlMs: this.#ttlMs,
		};
		const earlier = this.#publish(claim);
		if (earlier !== null && earlier.claim.request !== claim.request) return false;
		this.repeated = earlier?.ending;
		if (earlier === null) {
			this.accepted = true;
			this.#owed = claim.handle;
			setInterval(() => {
				const now = new Date();
				try {
					utimesSync(claimPath(this.#id), now, now);
				} catch {
					// The claim is gone, which store() finds for itself.
				}
			}, ALIVE_MARK_MS).unref();
		}
		// The caller may already be gone, and an unheard stderr error would end the run it was promised.
		process.stderr.on("error", () => {});
		const { handle } = earlier?.claim ?? claim;
		process.stderr.write(
			`${JSON.stringify({ type: "run_accepted", schemaVersion: 1, handle, repeated: earlier !== null })}\n`,
		);
		return true;
	}

	/** Write the claim unless an earlier one stands, which is returned. Records past their retention go first. */
	#publish(claim: Claim): KeyedRunRecord | null {
		const dir = join(pancodeStateDir(), "keyed-runs");
		makeDirectorySync(dir, 0o700);
		// Exclusive creation alone cannot reuse a forgotten key: two starts could each remove the other's new claim.
		return withStateFileLockSync(join(dir, "claims"), () => {
			const earlier = readRecord(this.#id);
			if (earlier === null) rmSync(claimPath(this.#id), { force: true });
			sweep(dir);
			if (earlier !== null) return earlier;
			const staged = join(dir, "claim.staged");
			safeResourceWrite(staged, JSON.stringify(claim), { mode: 0o600 });
			// A link refuses to replace a claim. If a stalled holder's lock was taken, that narrows the window for a second run
			// but does not close it.
			linkSync(staged, claimPath(this.#id));
			rmSync(staged);
			fsyncDirectory(dir);
			return null;
		});
	}

	/** Keep the run_end line this run ends with. The first one stands; a refused or repeated start stores nothing. */
	store(line: string): void {
		const handle = this.#owed;
		if (handle === undefined) return;
		this.#owed = undefined;
		try {
			// An uninstall, or another host that saw no sign of life, dropped the claim; the key may be reused by now.
			if (readClaim(this.#id)?.handle === handle) safeResourceWrite(resultPath(handle), line, { mode: 0o600 });
		} catch (error) {
			process.stderr.write(
				`pancode run: the keyed result could not be stored: ${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
	}
}
