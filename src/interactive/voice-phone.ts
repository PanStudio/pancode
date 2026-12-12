// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Local terminal `/voice phone` panel consuming PanVoice's versioned control JSON (`v: 1`).
 * Runs `panvoice` only when the operator opens `/voice phone` or confirms an explicit action;
 * never starts the daemon by default, never exposes approver/pair/voice actions, and keeps
 * PanVoice's saved watches separate from this terminal's live `/attach` state.
 */

import { runCommandVector } from "../core/safe-exec.js";
import { isRecord } from "../core/type-guards.js";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import type { AskUserHandler, AskUserQuestion } from "../tools/ask-user.js";

const CONTROL_SCHEMA_VERSION = 1;
const QUERY_TIMEOUT_MS = 15_000;
const ACTION_TIMEOUT_MS = 30_000;
const MAX_CONTROL_OUTPUT_BYTES = 64 * 1024;
const MAX_DISPLAY_LOGS = 20;
const MAX_TEXT_LEN = 240;
const MAX_WATCHED_SHOWN = 6;

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escapes from untrusted CLI strings.
const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL/C1 control bytes from untrusted CLI strings.
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/gu;
const HOST_PORT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::(\d{1,5}))?$/u;
const DAEMON_STATES = new Set([
	"active",
	"inactive",
	"failed",
	"activating",
	"deactivating",
	"unknown",
	"not-installed",
]);
const ALLOWED_ACTIONS = new Set(["install", "restart", "logs"] as const);
const REDACTED_LOG_LINE =
	/^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z )?\[(?:emerg|alert|crit|err|warn|notice|info|debug|unknown)\] (?:service starting|service started|service stopping|service stopped|service failed|service exited|server process started|server process exited|server starting|server ready|server listening|server shutting down|server stopped|\[redacted\])$/u;

type PanVoiceAction = "install" | "restart" | "logs";

interface PanVoiceWatch {
	readonly session: string;
	readonly host: string | null;
}

interface PanVoiceStatus {
	readonly version: string;
	readonly daemon: string;
	readonly configured: boolean;
	readonly reachable: boolean;
	readonly ready: boolean;
	readonly url: string | null;
	readonly urlRejected: boolean;
	readonly watched: readonly PanVoiceWatch[];
	readonly missing: readonly string[];
	readonly actions: readonly PanVoiceAction[];
	readonly reason: string | null;
	readonly next: string | null;
}

type ControlResult<T> =
	| { readonly ok: true; readonly data: T }
	| { readonly ok: false; readonly aborted?: true; readonly error: string };

type LiveAttachRole = "observer" | "approver" | "pair";

type LiveAttachSnapshot =
	| { readonly state: "off"; readonly label: string }
	| { readonly state: "armed" | "open"; readonly role?: LiveAttachRole; readonly label: string }
	| { readonly state: "unavailable"; readonly label: string };

/** Structural view of `AttachController`; narrows `admit` to `"observer"` only at the type level. */
export interface VoicePhoneAttachHost {
	admit?(role: "observer"): Promise<{ level: "info" | "warn" | "error"; text: string }>;
	status?(): string;
}

export interface VoicePhoneHost {
	readonly ask: AskUserHandler;
	readonly notify: (level: "info" | "warning", text: string) => void;
	readonly isDisposed: () => boolean;
	readonly signal: AbortSignal;
	readonly attach: VoicePhoneAttachHost | undefined;
	readonly currentSessionId: () => string | null;
}

function sanitizeText(raw: string, maxLen = MAX_TEXT_LEN): string {
	const clean = raw.replace(ANSI_ESCAPE, "").replace(CONTROL_CHAR, " ").replace(/\s+/gu, " ").trim();
	return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}...`;
}

function verifyPanVoiceUrl(raw: unknown): { readonly url: string | null; readonly rejected: boolean } {
	if (raw === null || raw === undefined) return { url: null, rejected: false };
	if (typeof raw !== "string") return { url: null, rejected: true };
	const trimmed = raw.trim();
	if (!trimmed.startsWith("https://")) return { url: null, rejected: true };
	const hostPort = trimmed.slice("https://".length);
	const match = HOST_PORT_RE.exec(hostPort);
	if (!match || hostPort.includes("..")) return { url: null, rejected: true };
	if (match[1] !== undefined) {
		const port = Number(match[1]);
		if (!Number.isInteger(port) || port < 1 || port > 65_535) return { url: null, rejected: true };
	}
	return { url: `https://${hostPort}`, rejected: false };
}

function sanitizePanVoiceLogLine(raw: unknown): string {
	if (typeof raw !== "string") return "[redacted]";
	const trimmed = raw.trim();
	return REDACTED_LOG_LINE.test(trimmed) ? trimmed : "[redacted]";
}

interface ControlEnvelope {
	readonly ok: boolean;
	readonly version: string;
	readonly error: string | null;
	readonly raw: Record<string, unknown>;
}

function parseControlEnvelope(stdout: string): { ok: true; envelope: ControlEnvelope } | { ok: false; error: string } {
	const trimmed = stdout.trim();
	if (trimmed.length === 0) return { ok: false, error: "PanVoice returned empty output." };
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return { ok: false, error: "PanVoice returned invalid JSON." };
	}
	if (!isRecord(parsed)) return { ok: false, error: "PanVoice returned a non-object JSON payload." };
	if (parsed.v !== CONTROL_SCHEMA_VERSION) {
		return { ok: false, error: `Unsupported PanVoice control schema version (${String(parsed.v ?? "missing")}).` };
	}
	if (typeof parsed.ok !== "boolean" || typeof parsed.version !== "string") {
		return { ok: false, error: "PanVoice returned a malformed v1 control payload." };
	}
	if (parsed.error !== null && parsed.error !== undefined && typeof parsed.error !== "string") {
		return { ok: false, error: "PanVoice returned a malformed error field." };
	}
	return {
		ok: true,
		envelope: {
			ok: parsed.ok,
			version: sanitizeText(parsed.version, 64) || "unknown",
			error: typeof parsed.error === "string" ? sanitizeText(parsed.error) || null : null,
			raw: parsed,
		},
	};
}

function parsePanVoiceStatus(envelope: ControlEnvelope): ControlResult<PanVoiceStatus> {
	if (!envelope.ok) return { ok: false, error: envelope.error ?? "PanVoice status failed." };
	const record = envelope.raw;
	if (
		typeof record.daemon !== "string" ||
		!DAEMON_STATES.has(record.daemon) ||
		typeof record.configured !== "boolean" ||
		typeof record.reachable !== "boolean" ||
		typeof record.ready !== "boolean" ||
		!Array.isArray(record.watched) ||
		!Array.isArray(record.missing) ||
		!Array.isArray(record.actions)
	) {
		return { ok: false, error: "PanVoice status payload is missing required v1 fields." };
	}
	const verifiedUrl = verifyPanVoiceUrl(record.url);
	const watched: PanVoiceWatch[] = [];
	const seen = new Set<string>();
	for (const item of record.watched) {
		if (!isRecord(item) || typeof item.session !== "string") continue;
		const session = sanitizeText(item.session, 128);
		if (session.length === 0) continue;
		const rawHost = typeof item.host === "string" ? sanitizeText(item.host, 128) : "";
		const host = rawHost.length > 0 && rawHost !== "local" ? rawHost : null;
		const key = `${session}\0${host ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		watched.push({ session, host });
	}
	const missing: string[] = [];
	for (const item of record.missing) {
		if (typeof item !== "string") continue;
		const clean = sanitizeText(item, 64);
		if (clean.length > 0) missing.push(clean);
	}
	const actions: PanVoiceAction[] = [];
	for (const item of record.actions) {
		if (typeof item === "string" && ALLOWED_ACTIONS.has(item as PanVoiceAction)) {
			const action = item as PanVoiceAction;
			if (!actions.includes(action)) actions.push(action);
		}
	}
	const reason = typeof record.reason === "string" ? sanitizeText(record.reason) || null : null;
	const next = typeof record.next === "string" ? sanitizeText(record.next) || null : null;
	// A ready PanVoice control response requires a verified HTTPS Serve URL.
	const ready = record.ready && verifiedUrl.url !== null;
	return {
		ok: true,
		data: {
			version: envelope.version,
			daemon: record.daemon,
			configured: record.configured,
			reachable: record.reachable,
			ready,
			url: verifiedUrl.url,
			urlRejected: verifiedUrl.rejected,
			watched,
			missing,
			actions,
			reason: reason ?? (verifiedUrl.rejected ? "PanVoice reported an unverified URL." : null),
			next,
		},
	};
}

function parsePanVoiceLogs(envelope: ControlEnvelope): ControlResult<readonly string[]> {
	if (!envelope.ok) return { ok: false, error: envelope.error ?? "Could not read PanVoice logs." };
	if (!Array.isArray(envelope.raw.lines)) {
		return { ok: false, error: "PanVoice logs payload is missing its lines array." };
	}
	return { ok: true, data: envelope.raw.lines.map(sanitizePanVoiceLogLine) };
}

function parsePanVoiceInstall(
	envelope: ControlEnvelope,
): ControlResult<{ readonly url: string | null; readonly urlRejected: boolean }> {
	if (!envelope.ok) return { ok: false, error: envelope.error ?? "PanVoice setup failed." };
	const verifiedUrl = verifyPanVoiceUrl(envelope.raw.url);
	return { ok: true, data: { url: verifiedUrl.url, urlRejected: verifiedUrl.rejected } };
}

function parsePanVoiceRestart(envelope: ControlEnvelope): ControlResult<null> {
	if (!envelope.ok) return { ok: false, error: envelope.error ?? "PanVoice restart failed." };
	return { ok: true, data: null };
}

function panvoiceChildEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_DATA_HOME"] as const) {
		const value = process.env[key];
		if (typeof value === "string" && value.length > 0) env[key] = value;
	}
	return env;
}

async function runPanVoiceControl<T>(
	bin: string,
	args: readonly string[],
	timeoutMs: number,
	signal: AbortSignal,
	parse: (envelope: ControlEnvelope) => ControlResult<T>,
): Promise<ControlResult<T>> {
	const result = await runCommandVector(bin, [...args, "--json"], {
		timeoutMs,
		signal,
		maxOutputBytes: MAX_CONTROL_OUTPUT_BYTES,
		env: panvoiceChildEnv(),
	});
	if (result.aborted || signal.aborted) return { ok: false, aborted: true, error: "Cancelled." };
	if (result.timedOut) return { ok: false, error: `panvoice ${args[0] ?? ""} timed out.` };
	if (!result.launched) return { ok: false, error: sanitizeText(result.failure ?? "Could not run panvoice.") };
	const parsed = parseControlEnvelope(result.stdout);
	if (!parsed.ok) return parsed;
	return parse(parsed.envelope);
}

function inspectLiveAttach(attach: VoicePhoneAttachHost | undefined): LiveAttachSnapshot {
	if (!attach || typeof attach.status !== "function") {
		return { state: "unavailable", label: "unavailable in this terminal" };
	}
	const raw = attach.status();
	if (raw.startsWith("attach is off.")) {
		return { state: "off", label: "off (not listening)" };
	}
	const armed = /^attach admits up to (observer|approver|pair)\b/u.exec(raw);
	if (armed?.[1]) {
		const role = armed[1] as LiveAttachRole;
		return { state: "armed", role, label: `armed (${role}, opens after first message); /attach off stops it` };
	}
	const open = /^attach open \(\/attach (observe|approve|pair)\) at [^:]+: (.+?)\. Join with:/u.exec(raw);
	if (open?.[1] && open[2]) {
		const role: LiveAttachRole = open[1] === "observe" ? "observer" : open[1] === "approve" ? "approver" : "pair";
		return { state: "open", role, label: `open (${role}; ${sanitizeText(open[2], 120)}); /attach off closes it` };
	}
	return { state: "open", label: "open (existing line preserved); /attach off closes it" };
}

function formatWatchedSummary(watched: readonly PanVoiceWatch[], currentSessionId: string | null): string[] {
	if (watched.length === 0) return ["Saved PanVoice watches (not live): none"];
	const items = watched.slice(0, MAX_WATCHED_SHOWN).map((w) => (w.host ? `${w.session}@${w.host}` : w.session));
	const more = watched.length > MAX_WATCHED_SHOWN ? `, +${watched.length - MAX_WATCHED_SHOWN} more` : "";
	const lines = [`Saved PanVoice watches (not live): ${watched.length} saved (${items.join(", ")}${more})`];
	if (currentSessionId !== null && watched.some((w) => w.session === currentSessionId && w.host === null)) {
		lines.push(
			"  Current session is in saved watches (PanVoice reconnects saved watches requesting pair; PanCode refuses while off and caps open lines).",
		);
	}
	return lines;
}

async function askOne(
	host: VoicePhoneHost,
	question: AskUserQuestion,
): Promise<{ status: "ok"; option?: string } | { status: "cancelled" | "unavailable" }> {
	const result = await host.ask([{ ...question, operator_only: true }]);
	if (host.isDisposed()) return { status: "cancelled" };
	if (result.unavailable === true) {
		host.notify("info", "Close the active dialog before opening Voice phone.");
		return { status: "unavailable" };
	}
	if (result.cancelled === true || result.answers.length === 0) return { status: "cancelled" };
	const option = result.answers[0]?.options?.[0];
	return { status: "ok", ...(option !== undefined ? { option } : {}) };
}

async function showRedactedLogs(host: VoicePhoneHost, bin: string): Promise<void> {
	const res = await runPanVoiceControl(bin, ["logs"], QUERY_TIMEOUT_MS, host.signal, parsePanVoiceLogs);
	if (host.isDisposed() || (!res.ok && res.aborted)) return;
	if (!res.ok) {
		host.notify("warning", `Could not read PanVoice logs: ${res.error}`);
		return;
	}
	const tail = res.data.slice(-MAX_DISPLAY_LOGS);
	const body =
		tail.length === 0
			? "No redacted PanVoice service logs available."
			: [
					...(res.data.length > tail.length
						? [`Showing last ${tail.length} of ${res.data.length} redacted lifecycle lines:`]
						: [`Redacted lifecycle logs (${tail.length}):`]),
					...tail,
				].join("\n");
	await askOne(host, {
		header: "PanVoice logs (redacted)",
		question: body,
		fixedChoices: true,
		options: [{ label: "Close", description: "Dismiss redacted log view" }],
	});
}

function buildWatchRestoreGuardLines(
	st: PanVoiceStatus,
	liveAttach: LiveAttachSnapshot,
	currentSessionWatched: boolean,
): string[] {
	const lines: string[] = [];
	if (st.watched.length > 0) {
		lines.push(
			`Saved-watch guard: PanVoice has ${st.watched.length} saved watch${st.watched.length === 1 ? "" : "es"}. Starting or restarting PanVoice triggers its saved-watch rewatcher, which requests pair (refused while /attach is off and capped by each open session's live ceiling).`,
		);
	}
	if (currentSessionWatched && liveAttach.state !== "off" && liveAttach.state !== "unavailable") {
		lines.push(
			`This session is in saved watches and its live line is currently ${liveAttach.role ?? "open"}; PanVoice may reconnect up to that live role.`,
		);
	}
	return lines;
}

async function runOptInInstall(
	host: VoicePhoneHost,
	bin: string,
	st: PanVoiceStatus,
	liveAttach: LiveAttachSnapshot,
	currentSessionWatched: boolean,
): Promise<void> {
	const confirm = await askOne(host, {
		header: "Set up PanVoice",
		question: [
			"Run `panvoice install --json` to write PanVoice's user env and systemd unit, start `panvoice.service`, and configure Tailscale Serve HTTPS?",
			"This does not open this PanCode session's attach line.",
			...buildWatchRestoreGuardLines(st, liveAttach, currentSessionWatched),
		].join("\n"),
		fixedChoices: true,
		options: [
			{ label: "Cancel", description: "Leave PanVoice unconfigured" },
			{ label: "Set up PanVoice", description: "Install and start the PanVoice user service" },
		],
	});
	if (confirm.status !== "ok" || confirm.option !== "Set up PanVoice" || host.isDisposed()) return;
	const res = await runPanVoiceControl(bin, ["install"], ACTION_TIMEOUT_MS, host.signal, parsePanVoiceInstall);
	if (host.isDisposed() || (!res.ok && res.aborted)) return;
	if (!res.ok) {
		host.notify("warning", `Could not set up PanVoice: ${res.error}`);
		return;
	}
	if (res.data.url !== null) {
		host.notify("info", `PanVoice set up. Verified URL: ${res.data.url}`);
		return;
	}
	host.notify(
		res.data.urlRejected ? "warning" : "info",
		res.data.urlRejected
			? "PanVoice set up, but its reported URL failed verification; run /voice phone to inspect status."
			: "PanVoice set up. No verified HTTPS URL reported yet; run /voice phone to inspect status.",
	);
}

async function runOptInRestart(
	host: VoicePhoneHost,
	bin: string,
	st: PanVoiceStatus,
	liveAttach: LiveAttachSnapshot,
	currentSessionWatched: boolean,
): Promise<void> {
	const confirm = await askOne(host, {
		header: "Restart PanVoice",
		question: [
			"Run `panvoice restart --json` to restart `panvoice.service`?",
			...(st.watched.length === 0
				? ["Restarting reloads PanVoice's daemon; any saved watches reconnect only to sessions with an open /attach line."]
				: buildWatchRestoreGuardLines(st, liveAttach, currentSessionWatched)),
		].join("\n"),
		fixedChoices: true,
		options: [
			{ label: "Cancel", description: "Leave PanVoice running as it is" },
			{ label: "Restart PanVoice", description: "Restart panvoice.service now" },
		],
	});
	if (confirm.status !== "ok" || confirm.option !== "Restart PanVoice" || host.isDisposed()) return;
	const res = await runPanVoiceControl(bin, ["restart"], ACTION_TIMEOUT_MS, host.signal, parsePanVoiceRestart);
	if (host.isDisposed() || (!res.ok && res.aborted)) return;
	if (!res.ok) {
		host.notify("warning", `Could not restart PanVoice: ${res.error}`);
		return;
	}
	host.notify("info", "Restarted panvoice.service.");
}

async function runOpenObserverLine(
	host: VoicePhoneHost,
	st: PanVoiceStatus,
	currentSessionWatched: boolean,
): Promise<void> {
	if (!host.attach?.admit) return;
	const confirm = await askOne(host, {
		header: "Open read-only phone line",
		question: [
			"Open this terminal's `/attach` line in read-only observer mode?",
			"Observer clients can view transcript, status, and sanitized cards, and request brief summaries.",
			"The phone cannot approve, deny, reply to questions, steer, interrupt, or act by voice.",
			...(st.url ? [`Verified URL: ${st.url}`] : []),
			...(currentSessionWatched
				? [
						"This session is in PanVoice's saved watches: PanVoice's rewatcher asks for pair, which PanCode caps strictly to observer.",
					]
				: []),
			"Run `/attach off` at any time to close the line.",
		].join("\n"),
		fixedChoices: true,
		options: [
			{ label: "Cancel", description: "Keep this terminal's attach line off" },
			{ label: "Open observer line", description: "Open read-only observer attach from off" },
		],
	});
	if (confirm.status !== "ok" || confirm.option !== "Open observer line" || host.isDisposed()) return;
	// Re-check live state right before admitting so any line opened concurrently is preserved unchanged.
	if (inspectLiveAttach(host.attach).state !== "off") {
		host.notify("info", "An attach line is already open for this terminal; left unchanged.");
		return;
	}
	const outcome = await host.attach.admit("observer");
	if (host.isDisposed()) return;
	host.notify(outcome.level === "info" ? "info" : "warning", outcome.text);
}

/** Local transient operator-only panel for `/voice phone` and the Voice menu's `Phone (PanVoice)` action. */
export async function openVoicePhonePanel(host: VoicePhoneHost): Promise<void> {
	if (host.isDisposed()) return;
	const liveAttach = inspectLiveAttach(host.attach);
	const bin = findExecutableOnPath("panvoice");
	if (!bin) {
		await askOne(host, {
			header: "Voice phone (PanVoice)",
			question: [
				"PanVoice CLI: not found on PATH.",
				`Live session line: ${liveAttach.label}`,
				"Install the `panvoice` CLI on PATH, then reopen /voice phone to inspect status or opt in to setup.",
			].join("\n"),
			fixedChoices: true,
			options: [{ label: "Close", description: "Dismiss without changing anything" }],
		});
		return;
	}

	const statusRes = await runPanVoiceControl(bin, ["status"], QUERY_TIMEOUT_MS, host.signal, parsePanVoiceStatus);
	if (host.isDisposed() || (!statusRes.ok && statusRes.aborted)) return;
	if (!statusRes.ok) {
		await askOne(host, {
			header: "Voice phone (PanVoice)",
			question: [
				`PanVoice status error: ${statusRes.error}`,
				`Live session line: ${liveAttach.label}`,
				"No daemon actions were run.",
			].join("\n"),
			fixedChoices: true,
			options: [{ label: "Close", description: "Dismiss without changing anything" }],
		});
		return;
	}

	const st = statusRes.data;
	const sessionId = host.currentSessionId();
	const currentSessionWatched = sessionId !== null && st.watched.some((w) => w.session === sessionId && w.host === null);
	const flags = [
		st.configured ? "configured" : "unconfigured",
		st.reachable ? "reachable" : "unreachable",
		st.ready ? "ready" : "not ready",
	].join(", ");
	const urlLine = st.url !== null ? st.url : st.urlRejected ? "unverified (ignored)" : "none";
	const lines = [
		`PanVoice ${st.version}: ${st.daemon} (${flags})`,
		`Verified URL: ${urlLine}`,
		`Live session line: ${liveAttach.label}`,
		...formatWatchedSummary(st.watched, sessionId),
		...(st.missing.length > 0 ? [`Missing: ${st.missing.join(", ")}`] : []),
		...(st.reason ? [`Note: ${st.reason}`] : []),
		...(st.next ? [`Next: ${st.next}`] : []),
		"Phone access from /voice is read-only (observer only; no approvals or voice actions).",
	];

	const options: Array<{ label: string; description: string }> = [];
	if (st.ready && liveAttach.state === "off" && typeof host.attach?.admit === "function") {
		options.push({
			label: "Open read-only line (observer)",
			description: "Confirm and open observer-only /attach from off (no approvals or voice actions)",
		});
	}
	if (st.actions.includes("install")) {
		options.push({
			label: "Set up PanVoice",
			description: "Confirm and run panvoice install --json (systemd user service + Tailscale Serve)",
		});
	}
	if (st.actions.includes("restart")) {
		options.push({
			label: "Restart PanVoice",
			description: "Confirm and run panvoice restart --json",
		});
	}
	if (st.actions.includes("logs")) {
		options.push({ label: "View redacted logs", description: "Show recent redacted PanVoice lifecycle logs" });
	}
	options.push({ label: "Close", description: "Dismiss without changing PanVoice or attach state" });

	const reply = await askOne(host, {
		header: "Voice phone (PanVoice)",
		question: lines.join("\n"),
		fixedChoices: true,
		options,
	});
	if (reply.status !== "ok" || reply.option === undefined || reply.option === "Close") return;
	if (reply.option === "Open read-only line (observer)") {
		await runOpenObserverLine(host, st, currentSessionWatched);
	} else if (reply.option === "Set up PanVoice") {
		await runOptInInstall(host, bin, st, liveAttach, currentSessionWatched);
	} else if (reply.option === "Restart PanVoice") {
		await runOptInRestart(host, bin, st, liveAttach, currentSessionWatched);
	} else if (reply.option === "View redacted logs") {
		await showRedactedLogs(host, bin);
	}
}
