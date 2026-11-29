// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { readLayeredSettings } from "../core/settings-layers.js";
import type { SessionTelemetryV1 } from "../core/telemetry/dto.js";
import {
	TELEMETRY_BUNDLE_FILE,
	TELEMETRY_SEAL_MARKER_FILE,
	telemetryJournalFiles,
	telemetryProcessesDirectory,
	telemetryRunsDirectory,
	telemetrySessionsDirectory,
} from "../core/telemetry/paths.js";
import { pancodeStateDir } from "../core/xdg.js";
import { workspaceTelemetryCapture } from "../domains/telemetry/consent.js";
import { sessionTelemetry } from "../domains/telemetry/read-model-reports.js";
import { describeSealMismatch, readTelemetryScopeFiles, verifyTelemetryScope } from "../domains/telemetry/seal.js";
import { loadSessionTelemetrySourceAsync } from "../domains/telemetry/telemetry-source.js";
import { printError } from "./argv.js";

type ScopeKind = "session" | "run" | "process";

interface ScopeSeal {
	kind: ScopeKind;
	id: string;
	path: string;
	status: "verified" | "unsealed" | "failed";
	detail: string | null;
}

export interface TelemetryDoctorReport {
	mode: { requested: string; effective: string; capture: Record<string, boolean> };
	consent: { workspace: string; covering: { workspace: string; grantedAt: string } | null; error: string | null };
	latestSession: { sessionId: string; journal: SessionTelemetryV1["journal"] } | null;
	seals: { verified: number; unsealed: number; failed: number; scopes: Record<ScopeKind, number> };
	failures: ScopeSeal[];
}

async function scopeDirectories(root: string): Promise<string[]> {
	try {
		const entries = await readdir(root, { withFileTypes: true });
		return entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** The newest journal write among a scope's listed files, or null for a scope with no journal. */
async function newestJournalMs(directory: string, names: readonly string[]): Promise<number | null> {
	let newest: number | null = null;
	for (const name of telemetryJournalFiles([...names])) {
		const mtime = (await stat(join(directory, name))).mtimeMs;
		if (newest === null || mtime > newest) newest = mtime;
	}
	return newest;
}

/**
 * Only a scope holding a bundle or a seal marker is verified; one with neither is live or was never sealed, which
 * `seal` reports without hashing its segments, so the doctor stays cheap on a large telemetry root (#434, RL-7).
 */
async function scopeSeal(kind: ScopeKind, id: string, path: string, names: readonly string[]): Promise<ScopeSeal> {
	try {
		if (!names.includes(TELEMETRY_BUNDLE_FILE) && !names.includes(TELEMETRY_SEAL_MARKER_FILE)) {
			const reason = telemetryJournalFiles([...names]).length === 0 ? "no journal" : "live or never sealed";
			return { kind, id, path, status: "unsealed", detail: reason };
		}
		const verdict = verifyTelemetryScope(await readTelemetryScopeFiles(path));
		if (verdict.status === "failed")
			return { kind, id, path, status: "failed", detail: describeSealMismatch(verdict.mismatch) };
		return { kind, id, path, status: verdict.status, detail: verdict.status === "unsealed" ? "live after a seal" : null };
	} catch (error) {
		return { kind, id, path, status: "failed", detail: error instanceof Error ? error.message : String(error) };
	}
}

/** One scope's seal and, for a session, its newest journal write; the scope directory is listed once for both. */
async function inspectScope(
	kind: ScopeKind,
	id: string,
	path: string,
): Promise<{ seal: ScopeSeal; newest: number | null }> {
	let names: string[];
	try {
		names = await readdir(path);
	} catch (error) {
		return {
			seal: { kind, id, path, status: "failed", detail: error instanceof Error ? error.message : String(error) },
			newest: null,
		};
	}
	const seal = await scopeSeal(kind, id, path, names);
	return { seal, newest: kind === "session" ? await newestJournalMs(path, names).catch(() => null) : null };
}

/**
 * Scopes inspected at once. Each holds its scope's bytes while it verifies, so the bound keeps memory at a few scopes
 * while one scope's file reads overlap another's verification.
 */
const SCOPES_IN_FLIGHT = 8;

async function telemetryDoctorReport(stateDir: string, cwd: string): Promise<TelemetryDoctorReport> {
	const settings = readLayeredSettings(cwd).settings.telemetry;
	const { capture, covering, consent } = workspaceTelemetryCapture(settings, stateDir, cwd);
	const roots: Array<[ScopeKind, string]> = [
		["session", telemetrySessionsDirectory(stateDir)],
		["run", telemetryRunsDirectory(stateDir)],
		["process", telemetryProcessesDirectory(stateDir)],
	];
	const listed: Array<{ kind: ScopeKind; id: string; path: string }> = [];
	for (const [kind, root] of roots)
		for (const id of await scopeDirectories(root)) listed.push({ kind, id, path: join(root, id) });
	const inspected: Array<{ seal: ScopeSeal; newest: number | null }> = new Array(listed.length);
	let cursor = 0;
	const next = async (): Promise<void> => {
		for (let index = cursor++; index < listed.length; index = cursor++) {
			const { kind, id, path } = listed[index] as (typeof listed)[number];
			inspected[index] = await inspectScope(kind, id, path);
		}
	};
	await Promise.all(Array.from({ length: Math.min(SCOPES_IN_FLIGHT, listed.length) }, next));
	// Folded in listing order, so the failures' order and which session is latest on a tie are as a serial walk's.
	const seals: ScopeSeal[] = [];
	const scopes: Record<ScopeKind, number> = { session: 0, run: 0, process: 0 };
	let latest: { id: string; at: number } | null = null;
	for (const [index, { kind, id }] of listed.entries()) {
		const { seal, newest } = inspected[index] as (typeof inspected)[number];
		scopes[kind] += 1;
		seals.push(seal);
		if (kind === "session" && newest !== null && (latest === null || newest > latest.at)) latest = { id, at: newest };
	}
	const source = latest ? await loadSessionTelemetrySourceAsync(stateDir, latest.id) : null;
	return {
		mode: { requested: settings.mode, effective: capture.mode, capture: { ...capture.capture } },
		consent: {
			workspace: cwd,
			covering: covering ? { workspace: covering.workspace, grantedAt: covering.grantedAt } : null,
			error: consent.error,
		},
		latestSession: source ? { sessionId: source.sessionId, journal: sessionTelemetry(source).journal } : null,
		seals: {
			verified: seals.filter((entry) => entry.status === "verified").length,
			unsealed: seals.filter((entry) => entry.status === "unsealed").length,
			failed: seals.filter((entry) => entry.status === "failed").length,
			scopes,
		},
		failures: seals.filter((entry) => entry.status === "failed"),
	};
}

function renderReport(report: TelemetryDoctorReport): string {
	const flags = Object.entries(report.mode.capture)
		.filter(([, on]) => on)
		.map(([flag]) => flag);
	const consent = report.consent.error
		? `store unreadable: ${report.consent.error}`
		: report.consent.covering
			? `granted for ${report.consent.covering.workspace} at ${report.consent.covering.grantedAt}`
			: `none covers ${report.consent.workspace}`;
	const journal = report.latestSession?.journal;
	const health = report.latestSession
		? journal?.present
			? `latest session ${report.latestSession.sessionId}: ${journal.records} records · ${journal.skipped} skipped · ${journal.damaged} damaged · ${journal.gapRecords} gaps (${journal.droppedRecords} dropped) · ${journal.duplicateRecords} duplicates · ${journal.conflictingAttempts} conflicting attempts`
			: `latest session ${report.latestSession.sessionId}: no journal`
		: "no session journal";
	const { scopes } = report.seals;
	const lines = [
		`mode      ${report.mode.effective}${report.mode.requested !== report.mode.effective ? ` (settings request ${report.mode.requested})` : ""} · capture ${flags.length > 0 ? flags.join(", ") : "none beyond standard"}`,
		`consent   ${consent}`,
		`journals  ${scopes.session} sessions · ${scopes.run} runs · ${scopes.process} processes`,
		`health    ${health}`,
		`seals     ${report.seals.verified} verified · ${report.seals.unsealed} unsealed (live, never sealed or no journal) · ${report.seals.failed} failed`,
		...report.failures.map((entry) => `          failed ${entry.kind} ${entry.id}: ${entry.detail ?? "unknown"}`),
	];
	return `${lines.join("\n")}\n`;
}

/** `telemetry doctor [--json]`: exit 0 when healthy, 1 when a seal fails, the consent store is unreadable or a journal is damaged. */
export async function runTelemetryDoctor(argv: ReadonlyArray<string>): Promise<number> {
	const json = argv.includes("--json");
	if (argv.some((arg) => arg !== "--json")) {
		printError("usage: pancode telemetry doctor [--json]");
		return 2;
	}
	let report: TelemetryDoctorReport;
	try {
		report = await telemetryDoctorReport(pancodeStateDir(), process.cwd());
	} catch (error) {
		printError(`cannot read telemetry: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report));
	const damaged = (report.latestSession?.journal.damaged ?? 0) > 0;
	return report.seals.failed > 0 || report.consent.error !== null || damaged ? 1 : 0;
}
