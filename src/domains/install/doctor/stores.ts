// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, constants, type Dirent, existsSync, readdirSync, type Stats, statSync } from "node:fs";
import { join } from "node:path";
import type { readSettings } from "../../../core/config.js";
import { readLayeredSettings } from "../../../core/settings-layers.js";
import { shellQuote } from "../../../core/shell-quote.js";
import type { CacheReportV1 } from "../../../core/telemetry/dto.js";
import { telemetryJournalFiles, telemetrySessionsDirectory } from "../../../core/telemetry/paths.js";
import { renderUpperBound, unreportedCacheReadWords } from "../../../core/telemetry/render.js";
import { readSessionFileEntries, type SessionJsonlWarning } from "../../../engine/session.js";
import { inspectMemoryStoreRepair, type MemoryStoreRepair } from "../../memory/index.js";
import { readPackagedChangelog, reportsDoctorDetail } from "../../report/index.js";
import { workspaceTelemetryCapture } from "../../telemetry/consent.js";
import { loadSessionTelemetrySource } from "../../telemetry/index.js";
import { cacheReport } from "../../telemetry/read-model-cache.js";
import type { DoctorFinding } from "../doctor.js";

function describeNodeType(stats: Stats): string {
	if (stats.isFile()) return "a regular file";
	if (stats.isSymbolicLink()) return "a symlink";
	if (stats.isFIFO()) return "a FIFO";
	if (stats.isSocket()) return "a socket";
	if (stats.isBlockDevice() || stats.isCharacterDevice()) return "a device node";
	return "not a directory";
}

/**
 * One of PanCode's four roots. `existsSync` alone was reporting OK for anything at
 * the path, so `touch $PANCODE_CACHE_DIR` produced a green report and exit 0 while
 * `pancode doctor --fix` one command later died on "Expected directory". A root
 * has to be a directory PanCode can actually traverse and write, and the remedy
 * differs by failure: `--fix` creates a missing root but cannot move a file out
 * of the way or widen a mode, so the row says which one is needed.
 */
// Roots holding transcripts, tool output and memory; config and cache are covered elsewhere or hold nothing private.
export const PRIVATE_ROOT_ROLES = ["state", "data"] as const;
const PRIVATE_ROOT_CONTENTS: Record<string, string> = {
	"state dir": "session transcripts",
	"data dir": "memory, project store data and vendored tools",
};

export function privateRootFinding(
	name: string,
	path: string,
	tightened: ReadonlyArray<string>,
	notOwned: string | null,
): DoctorFinding | null {
	if (process.platform === "win32") return null;
	if (tightened.includes(name)) return { ok: true, name: `${name} mode`, detail: "tightened to 700", repaired: true };
	let mode: number;
	try {
		const stat = statSync(path);
		if (!stat.isDirectory()) return null;
		mode = stat.mode & 0o777;
	} catch {
		return null;
	}
	if ((mode & 0o077) === 0) return null;
	const exposure = `${path} is ${mode.toString(8)}: group or other users can enter it and read ${PRIVATE_ROOT_CONTENTS[name] ?? "its files"}`;
	// `--fix` tightens only a root it can prove is PanCode's, so it is advised only for one (CLI audit 6).
	const remedy =
		notOwned === null
			? "(run `pancode doctor --fix`, or `chmod 700` it when the directory is not PanCode's alone)"
			: `(\`pancode doctor --fix\` changes only a directory it can prove is PanCode's, and this one has ${notOwned}; run \`chmod 700 ${shellQuote(path)}\` if it holds only PanCode's files)`;
	return { ok: true, level: "warn", name: `${name} mode`, detail: `${exposure} ${remedy}` };
}

export function directoryFinding(name: string, path: string): DoctorFinding {
	let stats: Stats;
	try {
		stats = statSync(path);
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
		if (code === "ENOENT") return { ok: false, name, detail: `${path} missing (run \`pancode doctor --fix\`)` };
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, name, detail: `${path} cannot be inspected: ${message}` };
	}
	if (!stats.isDirectory()) {
		return {
			ok: false,
			name,
			detail: `${path} is ${describeNodeType(stats)}, not a directory (move it aside, then run \`pancode doctor --fix\`)`,
		};
	}
	// Named one bit at a time. A single combined access() check reported the same
	// string for a mode-555 root as for a mode-000 one, which told the operator
	// the row was unhappy without telling them what to change.
	const missing = (
		[
			["readable", constants.R_OK],
			["writable", constants.W_OK],
			["traversable", constants.X_OK],
		] as const
	)
		.filter(([, bit]) => {
			try {
				accessSync(path, bit);
				return false;
			} catch {
				return true;
			}
		})
		.map(([label]) => label);
	if (missing.length > 0) {
		return {
			ok: false,
			name,
			detail: `${path} is not ${missing.join(" or ")} (run \`chmod u+rwx ${shellQuote(path)}\`; \`pancode doctor --fix\` repairs owned directory modes)`,
		};
	}
	return { ok: true, name, detail: path };
}

/** How many distinct damage messages a single row names before it summarizes the rest. */
const SESSION_STORE_DAMAGE_DETAIL_LIMIT = 3;

/** How many files a single repeated message names before it counts the rest. */
const SESSION_STORE_DAMAGE_LOCATION_LIMIT = 2;

/**
 * One clause per distinct damage message, with the files that carry it.
 *
 * The row used to hold one clause per damaged file, and the damage that
 * produces several at once produces the same damage in each: an interrupted
 * rewrite truncates every ledger it touched the same way. Three files, one
 * sentence, printed three times, 607 characters wide on a row that gets one
 * line. Grouping by the message says the same thing once and spends the width
 * on which files it happened to.
 */
function summarizeSessionDamage(warnings: ReadonlyArray<SessionJsonlWarning>): string[] {
	const byMessage = new Map<string, string[]>();
	for (const warning of warnings) {
		const locations = byMessage.get(warning.message) ?? [];
		locations.push(`${warning.path}:${warning.line}`);
		byMessage.set(warning.message, locations);
	}
	return Array.from(byMessage, ([message, locations]) => {
		const shown = locations.slice(0, SESSION_STORE_DAMAGE_LOCATION_LIMIT);
		const rest = locations.length - shown.length;
		return `${shown.join(", ")}${rest > 0 ? `, +${rest} more` : ""}: ${message}`;
	});
}

/**
 * Collect every `current.jsonl` under the session store. The layout is
 * `sessions/<cwdHash>/<sessionId>/current.jsonl`, but the walk does not assume
 * a depth. Only that name is a session ledger: its siblings are diagnostics
 * with their own formats. Symlinks are not followed
 * (`Dirent.isDirectory()` is false for them), so the walk cannot loop or
 * wander outside the state root. A directory that cannot be listed is a
 * reported problem, not a silent zero.
 */
function collectSessionLedgers(dir: string, ledgers: string[], unlistable: string[]): void {
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		unlistable.push(`${dir} could not be listed: ${message}`);
		return;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			collectSessionLedgers(full, ledgers, unlistable);
			continue;
		}
		if (entry.isFile() && entry.name === "current.jsonl") ledgers.push(full);
	}
}

/**
 * The store holding every recorded session, checked the way the resume path
 * reads it. Without this row `pancode doctor` called a deleted store healthy: the
 * state metadata row said the install was on record, nothing looked at
 * `state/sessions`, and `pancode resume` then reported no sessions on a machine
 * that had run hundreds. Damage inside a ledger is the same silence one level
 * down, so each file is parsed by the reader that resume uses and the lines it
 * would skip are named here instead of being dropped into a warning stream
 * nobody is watching.
 *
 * Returns null on an install that was never initialized: the state metadata row
 * above already reports that, and a second failing row about a directory
 * `initializePancodeHome` creates would name no remedy of its own.
 */
export function sessionStoreFinding(stateDir: string, stateMetadataPresent: boolean): DoctorFinding | null {
	const store = join(stateDir, "sessions");
	const usable = directoryFinding("session store", store);
	if (!usable.ok) {
		if (!stateMetadataPresent && !existsSync(store)) return null;
		return usable;
	}

	const ledgers: string[] = [];
	const unlistable: string[] = [];
	collectSessionLedgers(store, ledgers, unlistable);

	// One entry per damaged file, not per damaged line: a ledger truncated mid
	// rewrite can warn on every line it holds, and the row is one line wide.
	const damaged: SessionJsonlWarning[] = [];
	for (const ledger of ledgers) {
		const first: SessionJsonlWarning[] = [];
		readSessionFileEntries(ledger, {
			onWarning: (warning) => {
				if (first.length === 0) first.push(warning);
			},
		});
		const warning = first[0];
		if (warning) damaged.push(warning);
	}

	if (damaged.length === 0 && unlistable.length === 0) {
		return {
			ok: true,
			name: "session store",
			detail: ledgers.length === 0 ? `${store} (no sessions recorded)` : `${store} (${ledgers.length} readable)`,
		};
	}

	const clauses = summarizeSessionDamage(damaged);
	const shown = clauses.slice(0, SESSION_STORE_DAMAGE_DETAIL_LIMIT);
	const remainder = clauses.length - shown.length;
	const parts: string[] = [];
	if (damaged.length > 0) {
		parts.push(
			`${damaged.length} of ${ledgers.length} ledgers hold lines that cannot be read: ${shown.join("; ")}${
				remainder > 0 ? `; +${remainder} more` : ""
			}`,
		);
	}
	parts.push(...unlistable);
	return { ok: false, name: "session store", detail: parts.join("; ") };
}

/**
 * The newest session's prompt cache as the read model folds it from the session's journal, every number the read
 * model's display (#434 §11.3). Newest is the session whose journal was written last.
 */
export function latestSessionCacheFinding(stateDir: string): DoctorFinding | null {
	const root = telemetrySessionsDirectory(stateDir);
	let latest: { sessionId: string; at: number } | null = null;
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		// No session has journaled yet, so there is no cache evidence to report.
		return null;
	}
	for (const sessionId of names) {
		try {
			const directory = join(root, sessionId);
			for (const segment of telemetryJournalFiles(readdirSync(directory))) {
				const at = statSync(join(directory, segment)).mtimeMs;
				if (latest === null || at > latest.at) latest = { sessionId, at };
			}
		} catch {
			// An unlistable scope has its own row in `pancode telemetry doctor`; it holds no evidence here.
		}
	}
	if (latest === null) return null;
	let report: CacheReportV1;
	try {
		const source = loadSessionTelemetrySource(stateDir, latest.sessionId);
		if (source === null) return null;
		report = cacheReport(source);
	} catch (error) {
		return {
			ok: true,
			level: "warn",
			name: "cache telemetry",
			detail: `last session ${latest.sessionId}: journal unreadable (${error instanceof Error ? error.message : String(error)})`,
		};
	}
	const counts = report.verdicts;
	if (counts.hot + counts.partial + counts.cold + counts.small + counts.unknown === 0) {
		return {
			// A session that made no cached model call has nothing to judge; no setting changes that, so no advice.
			ok: true,
			level: "info",
			name: "cache telemetry",
			detail: `last session ${latest.sessionId}: no prompt-cache verdict journaled`,
		};
	}
	const top = [...report.byCause].sort((a, b) => b.breaks - a.breaks || a.cause.localeCompare(b.cause))[0];
	const calls = counts.hot + counts.partial + counts.cold + counts.small + counts.unknown;
	const share = report.share?.fact;
	// C-05: a session that read under half its prompts from cache names what cost it the rest.
	const value = share && !("kind" in share) && share.unknownCount === 0 ? share.measured + share.estimated : null;
	const low = value !== null && value < 50 && calls >= 5;
	const unreported = unreportedCacheReadWords(report.cacheRead.fact);
	return {
		ok: true,
		name: "cache telemetry",
		detail: `last session ${latest.sessionId}: cached share ${report.share?.display ?? "unknown"}; hot ${counts.hot} · partial ${counts.partial} · cold ${counts.cold} · small ${counts.small} · unknown ${counts.unknown}; cache read ${report.cacheRead.display} · re-prefilled ${renderUpperBound(report.rePrefilled.fact, report.rePrefilled.display)} in ${report.breaks.length} breaks (${renderUpperBound(report.breakUsd.fact, report.breakUsd.display)}); top cause ${top ? `${top.cause} (${top.breaks}${low ? `, ${renderUpperBound(top.rePrefilled.fact, top.rePrefilled.display)} re-prefilled` : ""})` : "none"}${unreported === null ? "" : `; ${unreported}`}`,
	};
}

/** The memory store row: what `--fix` dropped, or what it would drop. */
export function memoryStoreFindings(
	fixed: boolean,
	dataDir: string,
	memoryRepair: MemoryStoreRepair | null,
): DoctorFinding[] {
	const findings: DoctorFinding[] = [];
	let memory = memoryRepair;
	if (!fixed) {
		try {
			memory = inspectMemoryStoreRepair(dataDir);
		} catch (error) {
			findings.push({
				ok: false,
				name: "memory store",
				detail: `could not be read: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	}
	if (memory !== null) {
		findings.push({
			ok: true,
			...(fixed ? { repaired: true } : { level: "warn" as const }),
			name: "memory store",
			detail: `${fixed ? "rewrote" : "would rewrite"} ${memory.path} keeping ${memory.kept} records and dropping ${memory.dropped} this build cannot read${fixed ? "" : " (run `pancode doctor --fix`)"}`,
		});
	}
	return findings;
}

/** INFO only, never a failure: what this machine reported and which of it a release fixed, read from disk (R-14). */
export function reportsFinding(stateDir: string): DoctorFinding | null {
	try {
		const detail = reportsDoctorDetail(stateDir, readPackagedChangelog());
		return detail === null ? null : { ok: true, level: "info", name: "reports", detail };
	} catch (error) {
		return {
			ok: true,
			level: "info",
			name: "reports",
			detail: `outbox unreadable: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** The mode, the capture it yields here, and this workspace's consent, as a session in this directory sees them (#434). */
export function telemetryModeFinding(stateDir: string, cwd: string): DoctorFinding {
	const name = "telemetry";
	let settings: ReturnType<typeof readSettings>;
	try {
		settings = readLayeredSettings(cwd).settings;
	} catch (err) {
		return {
			ok: true,
			level: "warn",
			name,
			detail: `settings unreadable: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	const telemetry = settings.telemetry;
	const { capture, covering, consent } = workspaceTelemetryCapture(telemetry, stateDir, cwd);
	const consents = `${consent.entries.length} workspace consent${consent.entries.length === 1 ? "" : "s"} recorded`;
	const parts = [`mode ${capture.mode}`];
	if (capture.mode === "standard") parts.push("research capture off", consents);
	else {
		const flags = (Object.keys(capture.capture) as Array<keyof typeof capture.capture>).filter(
			(flag) => flag !== "content" && capture.capture[flag],
		);
		parts.push(flags.length > 0 ? `research flags on: ${flags.join(", ")}` : "every research flag off");
		if (!telemetry.research.content) parts.push("content off (telemetry.research.content)");
		else if (covering)
			parts.push(
				`content on: consent for ${covering.workspace} granted ${covering.grantedAt} by ${covering.grantedBy.user}@${covering.grantedBy.host}`,
			);
		else parts.push("content requested, but this workspace has no consent (pancode telemetry consent)");
	}
	if (consent.error) parts.push(`consent store unreadable, so no workspace has consent: ${consent.error}`);
	return {
		ok: true,
		level: consent.error ? "warn" : "info",
		name,
		detail: parts.join("; "),
	};
}
