// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode session history|show|export|prompts|artifacts|rename|fork|remove|compact`: persisted sessions from the shell (SPEC L3, L3c).
 * `session list` and `terminate` stay in session.ts and are untouched; session.ts answers `--help` for these leaves
 * before this module loads (C1).
 *
 * | Leaf                                                      | Writes                  | Live owner (6.7)   | Exits                                  |
 * |-----------------------------------------------------------|-------------------------|--------------------|----------------------------------------|
 * | history [--all-projects] [--limit N] [--json]             | the listing cache only  | reported as `live` | 0; 2 usage                             |
 * | show <s> [--all-projects] [--transcript] [--json]         | the listing cache only  | allowed            | 0; 1 not_found/ambiguous; 2 usage      |
 * | export <s> [--format md|html|jsonl] [--out p] [--json]    | the export file only    | allowed            | 0; 1 not_found/ambiguous/io; 2 usage   |
 * | prompts [<s>] [--out p] [--all-projects] [--json]         | the prompts file only   | allowed            | 0; 1 not_found/ambiguous/io; 2 usage   |
 * | artifacts <s> [read <id>] [--all-projects] [--json]       | the listing cache only  | allowed            | 0; 1 not_found/ambiguous; 2 usage      |
 * | rename <s> <name> [--json]                                | name entry and meta.json| 1 session_live     | 0; 1 not_found/ambiguous; 2 usage      |
 * | fork <s> [--at <turnId>] [--name <n>] [--json]            | a new session           | allowed            | 0; 1 not_found/ambiguous/io; 2 usage   |
 * | remove <s> [--yes] [--json]                               | removes the session     | 1 session_live     | 0; 1 not_found/ambiguous/session_has_children/declined; 2 usage/confirmation_required |
 * | compact <s> [--instructions <text>] [--json]              | one compactionSummary   | 1 session_live     | 0; 1 not_found/ambiguous/io; 2 usage   |
 *
 * `<s>` is an id, unique id prefix or name (C13), resolved among this directory's sessions; prompts without `<s>` takes
 * every session of this directory, oldest first, so a project worked over several sessions has one prompt list. `--all-projects`
 * widens reads only and is refused with exit 2 on rename, fork, remove and compact. `--yes` skips remove's question and never
 * overrides `session_live` or `session_has_children`.
 *
 * A session open in another process that has saved no turn yet is only in the live registry `session list` reads: show
 * prints it with no entries, and every other leaf that names it exits 1 with `session_live`.
 *
 * The listing cache is the disposable per-project file `session-listings/<cwdHash>.json` under the cache root. Every leaf
 * that lists sessions or resolves `<s>` refreshes it, so a later listing parses only the ledgers that changed; `remove`
 * drops the removed session's row from it.
 *
 * compact (SPEC L3c) boots a headless session on `<s>` that sends no turn and runs the `/context compact` summarizer
 * once (`runHeadlessCompaction`). `before` and `after` count the entries the next resumed request replays; an exit 0
 * with `compacted: false` means the summarizer found nothing to cut (the ledger is left as it was) or a paid cut that
 * would not have been smaller (no history is cut; the ledger gains only the record of that attempt), and `reason`
 * says why.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildStampText } from "../core/build-info.js";
import { cwdHash } from "../core/cwd-hash.js";
import type { OutputStyle } from "../core/defaults.js";
import { EXIT_CODES } from "../core/exit-codes.js";
import { stampLocal } from "../core/format-time.js";
import { sha256Hex } from "../core/hash.js";
import { ensureProjectIgnore } from "../core/project-ignore.js";
import { pancodeProjectRoot } from "../core/project-root.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import { removeSessionAtRest, renameSessionAtRest, sessionRemovalRefusal } from "../domains/session/at-rest.js";
import type { SessionListing, SessionMeta, UnreadableSession } from "../domains/session/contract.js";
import type { SessionEntry } from "../domains/session/entries.js";
import { type HeadlessCompactionOutcome, replayedContextSize } from "../domains/session/headless-compact.js";
import {
	listSessionListing,
	listSessionsForCwd,
	listSessionTargetsForCwd,
	listSessionWorkspaces,
} from "../domains/session/history.js";
import { sessionActivityAt } from "../domains/session/index.js";
import { resolveSessionTarget } from "../domains/session/names.js";
import { foldSessionArtifacts, resolveSessionArtifactPath } from "../domains/session/session-artifacts.js";
import {
	renderTranscriptMarkdown,
	writePromptExport,
	writeTranscriptExport,
} from "../domains/session/transcript-export.js";
import { filterEntriesToActivePath } from "../domains/session/tree/active-path.js";
import { forkSessionAtRest } from "../domains/session/tree/fork.js";
import { readTreeBundle } from "../domains/session/tree/manager.js";
import { formatUnreadableSessionMessage, type PancodeSessionOwner } from "../engine/session.js";
import { type LiveSessionRecord, listLiveSessions, ownerOnThisHost } from "../lib/heartbeat/heartbeat.js";
import { liveSessionRefusal, sessionLiveOwner } from "../lib/heartbeat/live-owner.js";
import { formatColumns } from "./argv.js";
import { confirmAction } from "./lib/confirm.js";
import { type FlagDeclarations, parseCommandFlags } from "./lib/flags.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";
import { terminalColumns, truncate } from "./text-layout.js";

export type SessionHistoryVerb =
	| "history"
	| "show"
	| "export"
	| "prompts"
	| "artifacts"
	| "rename"
	| "fork"
	| "remove"
	| "compact";
type Verb = SessionHistoryVerb;

const FLAGS = {
	history: { "all-projects": { kind: "boolean" }, limit: { kind: "value" }, json: { kind: "boolean" } },
	show: { "all-projects": { kind: "boolean" }, transcript: { kind: "boolean" }, json: { kind: "boolean" } },
	export: {
		"all-projects": { kind: "boolean" },
		format: { kind: "value" },
		out: { kind: "value" },
		json: { kind: "boolean" },
	},
	prompts: { "all-projects": { kind: "boolean" }, out: { kind: "value" }, json: { kind: "boolean" } },
	artifacts: { "all-projects": { kind: "boolean" }, json: { kind: "boolean" } },
	rename: { "all-projects": { kind: "boolean" }, json: { kind: "boolean" } },
	fork: {
		"all-projects": { kind: "boolean" },
		at: { kind: "value" },
		name: { kind: "value" },
		json: { kind: "boolean" },
	},
	remove: { "all-projects": { kind: "boolean" }, yes: { kind: "boolean", short: "y" }, json: { kind: "boolean" } },
	compact: { "all-projects": { kind: "boolean" }, instructions: { kind: "value" }, json: { kind: "boolean" } },
} as const satisfies Record<Verb, FlagDeclarations>;

const ARITY: Record<Verb, { min: number; max: number; usage: string }> = {
	history: { min: 0, max: 0, usage: "history takes no positional argument" },
	show: { min: 1, max: 1, usage: "show takes one session" },
	export: { min: 1, max: 1, usage: "export takes one session" },
	prompts: { min: 0, max: 1, usage: "prompts takes at most one session" },
	artifacts: { min: 1, max: 3, usage: "artifacts takes a session and optionally read <id>" },
	rename: { min: 2, max: 2, usage: "rename takes a session and a name" },
	fork: { min: 1, max: 1, usage: "fork takes one session" },
	remove: { min: 1, max: 1, usage: "remove takes one session" },
	compact: { min: 1, max: 1, usage: "compact takes one session" },
};

class Failure {
	constructor(
		readonly slug: ErrorSlug,
		readonly message: string,
		readonly exitCode: number,
	) {}
}

const usage = (message: string): Failure => new Failure("usage", message, EXIT_CODES.notStarted);

function ownerText(owner: PancodeSessionOwner): string {
	return `pid ${owner.pid} on ${owner.host}`;
}

function allListing(): SessionListing {
	const sessions: SessionMeta[] = [];
	const unreadable: UnreadableSession[] = [];
	for (const workspace of listSessionWorkspaces()) {
		const listed = listSessionListing(workspace.cwd);
		sessions.push(...listed.sessions);
		unreadable.push(...listed.unreadable);
	}
	return { sessions, unreadable };
}

/** The open sessions `saved` does not hold: their process has saved no turn yet, so only the live registry names them. */
function unsavedSessions(saved: ReadonlyArray<{ id: string }>, allProjects: boolean): LiveSessionRecord[] {
	const here = cwdHash(process.cwd());
	return listLiveSessions()
		.sessions.filter((view) => ownerOnThisHost(view) !== "gone")
		.map((view) => view.record)
		.filter((record) => (allProjects || record.cwdHash === here) && !saved.some(({ id }) => id === record.id));
}

function failUnsaved(open: LiveSessionRecord): never {
	return fail(
		"session_live",
		`session ${open.id} is open in another process (${ownerText(open)}) and has saved nothing yet; use it there, or end it with \`pancode session terminate ${open.id}\``,
		EXIT_CODES.failed,
	);
}

type FoundSession = { readonly saved: SessionMeta } | { readonly open: LiveSessionRecord };

function findSession(target: string, allProjects: boolean): FoundSession {
	const listing = allProjects ? allListing() : listSessionListing(process.cwd());
	const unsaved = unsavedSessions([...listing.sessions, ...listing.unreadable], allProjects);
	const known = [...listing.sessions, ...unsaved];
	const match = resolveSessionTarget(known, target);
	if ("id" in match) {
		const open = unsaved.find((record) => record.id === match.id);
		return open ? { open } : { saved: listing.sessions.find((meta) => meta.id === match.id) as SessionMeta };
	}
	const none = known.every((session) => !session.id.startsWith(target) && session.name !== target);
	if (none) {
		const bad =
			listing.unreadable.find((entry) => entry.id === target) ??
			(() => {
				const prefixes = listing.unreadable.filter((entry) => entry.id.startsWith(target));
				return prefixes.length === 1 ? prefixes[0] : undefined;
			})();
		if (bad) fail("io", formatUnreadableSessionMessage(bad), EXIT_CODES.failed);
	}
	return fail(none ? "not_found" : "ambiguous", match.miss, EXIT_CODES.failed);
}

function resolveSession(target: string, allProjects: boolean): SessionMeta {
	const found = findSession(target, allProjects);
	return "open" in found ? failUnsaved(found.open) : found.saved;
}

/** Resolve a session id for `remove` from metadata and directory names without opening any ledger. */
function resolveSessionIdForRemove(target: string): string {
	const saved = listSessionTargetsForCwd(process.cwd());
	const unsaved = unsavedSessions(saved, false);
	const targets = [...saved, ...unsaved];
	const match = resolveSessionTarget(targets, target);
	if ("id" in match) {
		const open = unsaved.find((record) => record.id === match.id);
		return open ? failUnsaved(open) : match.id;
	}
	const none = targets.every((entry) => !entry.id.startsWith(target) && entry.name !== target);
	if (none) {
		const fromLedgers = resolveSessionTarget(listSessionsForCwd(process.cwd()), target);
		if ("id" in fromLedgers) return fromLedgers.id;
	}
	return fail(none ? "not_found" : "ambiguous", match.miss, EXIT_CODES.failed);
}

function fail(slug: ErrorSlug, message: string, exitCode: number): never {
	throw new Failure(slug, message, exitCode);
}

function artifactId(path: string, workspace: string): string {
	return sha256Hex(resolveSessionArtifactPath(path, workspace) ?? path).slice(0, 8);
}

function localDate(at: Date): string {
	return [at.getFullYear(), String(at.getMonth() + 1).padStart(2, "0"), String(at.getDate()).padStart(2, "0")].join("-");
}

function configuredOutputDetail(): OutputStyle {
	try {
		return readLayeredSettings(process.cwd()).settings.interface.outputDetail;
	} catch {
		return "standard";
	}
}

export async function runSessionHistoryCommand(verb: Verb, args: ReadonlyArray<string>): Promise<number> {
	const parsed = parseCommandFlags(args, FLAGS[verb]);
	const json = args.includes("--json");
	const path = ["session", verb];
	try {
		if (!parsed.ok) throw new Failure(parsed.slug, parsed.message, EXIT_CODES.notStarted);
		const flags = parsed.flags as Record<string, string | boolean | undefined>;
		const positional = parsed.positional;
		const arity = ARITY[verb];
		if (positional.length < arity.min || positional.length > arity.max) throw usage(arity.usage);
		if (positional.length > 0 && (positional[0] ?? "").trim().length === 0)
			throw usage(`${verb} takes a session id, prefix or name; got an empty one`);
		const allProjects = flags["all-projects"] === true;
		if (allProjects && (verb === "rename" || verb === "fork" || verb === "remove" || verb === "compact"))
			throw usage(`--all-projects is read-only; ${verb} resolves only among this directory's sessions`);
		const out = (document: object, text: string): number => {
			if (flags.json === true) writeJson(process.stdout, jsonDocument(document));
			else process.stdout.write(text.endsWith("\n") || text === "" ? text : `${text}\n`);
			return EXIT_CODES.success;
		};
		switch (verb) {
			case "history":
				return history(flags, allProjects, out);
			case "show":
				return show(findSession(positional[0] as string, allProjects), flags, out);
			case "export":
				return exportSession(resolveSession(positional[0] as string, allProjects), flags, out);
			case "prompts":
				return exportPrompts(
					positional[0] === undefined
						? (allProjects ? allListing() : listSessionListing(process.cwd())).sessions
						: [resolveSession(positional[0], allProjects)],
					flags,
					out,
				);
			case "artifacts":
				return artifacts(resolveSession(positional[0] as string, allProjects), positional.slice(1), out);
			case "rename":
				return rename(resolveSession(positional[0] as string, false), positional[1] as string, out);
			case "fork":
				return await fork(resolveSession(positional[0] as string, false), flags, out);
			case "remove":
				return await remove(resolveSessionIdForRemove(positional[0] as string), flags.yes === true, out);
			case "compact":
				return await compact(resolveSession(positional[0] as string, false), flags, out);
		}
	} catch (error) {
		const failure =
			error instanceof Failure
				? error
				: new Failure("io", error instanceof Error ? error.message : String(error), EXIT_CODES.failed);
		writeCliFailure({ path, slug: failure.slug, message: failure.message, json });
		return failure.exitCode;
	}
}

type Out = (document: object, text: string) => number;

function history(flags: Record<string, string | boolean | undefined>, allProjects: boolean, out: Out): number {
	let limit: number | undefined;
	if (typeof flags.limit === "string") {
		limit = Number(flags.limit);
		if (!Number.isSafeInteger(limit) || limit < 1) throw usage(`--limit takes a positive integer, not ${flags.limit}`);
	}
	const listing = allProjects ? allListing() : listSessionListing(process.cwd());
	const readableItems = listing.sessions.map((meta) => {
		const owner = sessionLiveOwner(meta);
		const updatedAt = sessionActivityAt(meta);
		return {
			kind: "session" as const,
			updatedAt,
			row: {
				id: meta.id,
				name: meta.name ?? null,
				cwd: meta.cwd,
				createdAt: meta.createdAt,
				updatedAt,
				endedAt: meta.endedAt,
				parentSessionId: meta.parentSessionId ?? null,
				preview: meta.firstMessagePreview ?? null,
				live: owner !== null,
				owner: owner === null ? null : { host: owner.host, pid: owner.pid },
			},
		};
	});
	const unreadableItems = listing.unreadable.map((entry) => ({
		kind: "unreadable" as const,
		updatedAt: entry.lastActivityAt,
		row: {
			id: entry.id,
			cwd: entry.cwd,
			path: entry.path,
			reason: entry.reason,
			updatedAt: entry.lastActivityAt,
		},
	}));
	const combined = [...readableItems, ...unreadableItems]
		.sort((a, b) => (a.updatedAt === b.updatedAt ? a.row.id.localeCompare(b.row.id) : a.updatedAt > b.updatedAt ? -1 : 1))
		.slice(0, limit);
	const rows = combined.flatMap((item) => (item.kind === "session" ? [item.row] : []));
	const unreadable = combined.flatMap((item) => (item.kind === "unreadable" ? [item.row] : []));
	const document = {
		cwd: allProjects ? null : process.cwd(),
		sessions: rows,
		...(unreadable.length > 0 ? { unreadable } : {}),
	};
	if (combined.length === 0) {
		const elsewhere = allProjects ? 0 : listSessionWorkspaces().length;
		return out(
			document,
			elsewhere > 0 ? "no sessions in this directory; `--all-projects` lists every directory's\n" : "no sessions\n",
		);
	}
	// The title is the session's name, else its first prompt, so a row says what the session was.
	const table = combined.map((item) =>
		item.kind === "session"
			? [
					item.row.id,
					stampLocal(item.row.updatedAt),
					item.row.live ? "live" : "ended",
					...(allProjects ? [item.row.cwd] : []),
					(item.row.name ?? item.row.preview ?? "").replace(/\s+/gu, " ").trim() || "(no prompt)",
				]
			: [
					item.row.id,
					stampLocal(item.row.updatedAt),
					"unreadable",
					...(allProjects ? [item.row.cwd] : []),
					item.row.reason,
				],
	);
	const header = ["session", "last active", "state", ...(allProjects ? ["directory"] : []), "title"];
	const fixed = header
		.slice(0, -1)
		.reduce((sum, _, index) => sum + Math.max(...[header, ...table].map((row) => (row[index] ?? "").length)) + 2, 0);
	const room = Math.max(20, terminalColumns() - fixed);
	const tableText = formatColumns([
		header,
		...table.map((row) => [...row.slice(0, -1), truncate(row.at(-1) ?? "", room)]),
	]);
	const unreadableLines = unreadable.map((row) => {
		const remedy = /newer PanCode/u.test(row.reason)
			? "upgrade PanCode to resume"
			: `remove with \`pancode session remove ${row.id}\``;
		return `unreadable ${row.id}: ${row.reason} (${row.path}); ${remedy}`;
	});
	const text = unreadableLines.length > 0 ? `${tableText.trimEnd()}\n${unreadableLines.join("\n")}\n` : tableText;
	return out(document, text);
}

/** An unsaved session's facts, as far as its live record states them. */
function unsavedBundle(open: LiveSessionRecord): {
	meta: Partial<SessionMeta> & Pick<SessionMeta, "id" | "cwd" | "createdAt" | "endedAt">;
	entries: SessionEntry[];
} {
	const { id, cwd, startedAt, version, host, pid, birth } = open;
	const owner = { host, pid, birth };
	return { meta: { id, cwd, createdAt: startedAt, endedAt: null, pancodeVersion: version, owner }, entries: [] };
}

function show(found: FoundSession, flags: Record<string, string | boolean | undefined>, out: Out): number {
	const { id, name } = "open" in found ? found.open : found.saved;
	const bundle = "open" in found ? unsavedBundle(found.open) : readTreeBundle(id);
	const owner = sessionLiveOwner(bundle.meta);
	const leaf = bundle.meta.pinnedLeafTurnId ?? null;
	if (flags.transcript === true && flags.json !== true) {
		const rendered = renderTranscriptMarkdown(
			{
				sessionId: id,
				exportedAt: new Date().toISOString(),
				entries: bundle.entries,
				leafTurnId: leaf,
			},
			{
				outputDetail: configuredOutputDetail(),
				diffWidth: Math.max(40, terminalColumns()),
			},
		);
		process.stdout.write(rendered.text.endsWith("\n") ? rendered.text : `${rendered.text}\n`);
		return EXIT_CODES.success;
	}
	const messages = bundle.entries.filter((entry) => entry.kind === "message").length;
	const text = [
		`session ${bundle.meta.id}${name ? ` (${name})` : ""}`,
		`cwd: ${bundle.meta.cwd}`,
		`created: ${bundle.meta.createdAt}${bundle.meta.endedAt ? `, ended: ${bundle.meta.endedAt}` : ""}`,
		...(bundle.meta.build ? [`build: ${bundle.meta.pancodeVersion} ${buildStampText(bundle.meta.build)}`] : []),
		...(bundle.meta.parentSessionId ? [`forked from: ${bundle.meta.parentSessionId}`] : []),
		`entries: ${bundle.entries.length}, messages: ${messages}`,
		`live: ${owner ? ownerText(owner) : "no"}`,
	].join("\n");
	return out(
		{
			meta: { ...bundle.meta, ...(name ? { name } : {}) },
			live: owner !== null,
			owner: owner === null ? null : { host: owner.host, pid: owner.pid },
			entries: bundle.entries,
		},
		text,
	);
}

function exportSession(meta: SessionMeta, flags: Record<string, string | boolean | undefined>, out: Out): number {
	const requestedOut = typeof flags.out === "string" ? flags.out : undefined;
	const inferred = requestedOut?.toLowerCase().endsWith(".md")
		? "md"
		: requestedOut?.toLowerCase().endsWith(".jsonl")
			? "jsonl"
			: "html";
	const format = typeof flags.format === "string" ? flags.format : inferred;
	if (format !== "md" && format !== "html" && format !== "jsonl")
		throw usage(`--format takes md, html or jsonl, not ${format}`);
	const bundle = readTreeBundle(meta.id);
	if (format === "jsonl") {
		const projectRoot = requestedOut === undefined ? pancodeProjectRoot(process.cwd(), "exports") : null;
		const target =
			projectRoot !== null
				? join(projectRoot, ".pancode", "exports", `${meta.id}-${localDate(new Date())}.jsonl`)
				: resolve(process.cwd(), requestedOut as string);
		// As the html and md exports: a default path stays out of Git, and the file is as private as the session (row 362).
		if (projectRoot !== null) ensureProjectIgnore(projectRoot);
		safeResourceWrite(target, bundle.entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""), {
			encoding: "utf8",
			mode: 0o600,
		});
		return out(
			{ sessionId: meta.id, format, path: target, entries: bundle.entries.length },
			`wrote ${bundle.entries.length} entries to ${target}`,
		);
	}
	const result = writeTranscriptExport({
		sessionId: meta.id,
		leafTurnId: () => bundle.meta.pinnedLeafTurnId ?? null,
		readEntries: () => bundle.entries,
		cwd: process.cwd(),
		format,
		outputDetail: configuredOutputDetail(),
		...(requestedOut !== undefined ? { path: requestedOut } : {}),
	});
	if (result.level === "error") fail("io", result.text, EXIT_CODES.failed);
	return out({ sessionId: meta.id, format, message: result.text }, result.text);
}

function exportPrompts(
	metas: ReadonlyArray<SessionMeta>,
	flags: Record<string, string | boolean | undefined>,
	out: Out,
): number {
	if (metas.length === 0) fail("not_found", "no sessions in this directory", EXIT_CODES.failed);
	const sessions = [...metas]
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
		.map((meta) => {
			const bundle = readTreeBundle(meta.id);
			return {
				sessionId: meta.id,
				name: meta.name ?? null,
				entries: bundle.entries,
				leafTurnId: bundle.meta.pinnedLeafTurnId ?? null,
			};
		});
	const result = writePromptExport({
		sessions,
		cwd: process.cwd(),
		...(typeof flags.out === "string" ? { path: flags.out } : {}),
	});
	if (result.level === "error") fail("io", result.text, EXIT_CODES.failed);
	return out(
		{ path: result.path, prompts: result.prompts, sessions: sessions.length, message: result.text },
		result.text,
	);
}

function artifacts(meta: SessionMeta, rest: ReadonlyArray<string>, out: Out): number {
	if (rest.length > 0 && (rest[0] !== "read" || rest.length !== 2)) throw usage(ARITY.artifacts.usage);
	const bundle = readTreeBundle(meta.id);
	const workspace = bundle.meta.cwd;
	const entries = filterEntriesToActivePath(bundle.entries, bundle.meta.pinnedLeafTurnId ?? undefined);
	const rows = foldSessionArtifacts(entries, { workspace }).map((artifact) => ({
		id: artifactId(artifact.path, workspace),
		...artifact,
	}));
	if (rest.length === 2) {
		const wanted = rest[1] as string;
		const row = rows.find((candidate) => candidate.id === wanted || candidate.path === wanted);
		if (!row) return fail("not_found", `session ${meta.id} has no artifact ${wanted}`, EXIT_CODES.failed);
		const file = resolveSessionArtifactPath(row.path, workspace);
		let content: string;
		try {
			content = readFileSync(file ?? row.path, "utf8");
		} catch {
			return fail("not_found", `artifact ${row.id} is no longer at ${row.path}`, EXIT_CODES.failed);
		}
		return out({ sessionId: meta.id, artifact: row, content }, content);
	}
	const text = rows.map((row) => `${row.id}  ${row.artifactKind ?? row.tool}  ${row.timestamp}  ${row.path}`).join("\n");
	return out({ sessionId: meta.id, artifacts: rows }, rows.length === 0 ? "no artifacts\n" : text);
}

function rename(meta: SessionMeta, name: string, out: Out): number {
	if (name.trim().length === 0) throw usage("rename takes a non-empty name");
	const owner = renameSessionAtRest(meta.id, name);
	if (owner) fail("session_live", liveSessionRefusal(meta.id, owner), EXIT_CODES.failed);
	return out({ sessionId: meta.id, name: name.trim() }, `renamed ${meta.id} to ${name.trim()}`);
}

function fork(
	meta: SessionMeta,
	flags: Record<string, string | boolean | undefined>,
	out: Out,
): Promise<number> | number {
	const atTurnId = typeof flags.at === "string" ? flags.at : undefined;
	const name = typeof flags.name === "string" ? flags.name : undefined;
	if (name !== undefined && name.trim().length === 0) throw usage("--name takes a non-empty name");
	let result: ReturnType<typeof forkSessionAtRest>;
	try {
		result = forkSessionAtRest(meta.id, {
			...(atTurnId !== undefined ? { atTurnId } : {}),
			...(name !== undefined ? { name } : {}),
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return fail(atTurnId !== undefined ? "not_found" : "io", message, EXIT_CODES.failed);
	}
	const child = result.next.meta;
	return result.next.writer.close().then(() =>
		out(
			{
				sessionId: child.id,
				parentSessionId: meta.id,
				parentTurnId: result.parentTurnId,
				name: child.name ?? null,
			},
			`forked ${meta.id} at ${result.parentTurnId} into ${child.id}`,
		),
	);
}

async function remove(sessionId: string, yes: boolean, out: Out): Promise<number> {
	const refusal = sessionRemovalRefusal(sessionId);
	if (refusal?.kind === "live") fail("session_live", liveSessionRefusal(sessionId, refusal.owner), 1);
	if (refusal?.kind === "unended")
		fail("session_live", `session ${sessionId} has no recorded end or owner and may still be open`, 1);
	if (refusal?.kind === "children")
		fail(
			"session_has_children",
			`session ${sessionId} has forks: ${refusal.children.join(", ")}; remove them first or keep the parent`,
			EXIT_CODES.failed,
		);
	const confirmed = await confirmAction({ question: `Remove session ${sessionId}?`, yes });
	if (!confirmed.proceed)
		fail(
			confirmed.slug,
			confirmed.slug === "declined" ? "declined" : "removing a session needs --yes without a terminal",
			confirmed.exitCode,
		);
	removeSessionAtRest(sessionId);
	return out(
		{ sessionId, removed: true },
		`removed ${sessionId} (including its memory bank; sealed telemetry under state/telemetry/sessions/${sessionId}/ is kept and removed later by retention)`,
	);
}

function replayed(sessionId: string): ReturnType<typeof replayedContextSize> {
	const bundle = readTreeBundle(sessionId);
	return replayedContextSize(bundle.entries, bundle.meta.pinnedLeafTurnId ?? undefined);
}

async function compact(
	meta: SessionMeta,
	flags: Record<string, string | boolean | undefined>,
	out: Out,
): Promise<number> {
	const instructions = typeof flags.instructions === "string" ? flags.instructions : undefined;
	if (instructions !== undefined && instructions.trim().length === 0) throw usage("--instructions takes non-empty text");
	const owner = sessionLiveOwner(meta);
	if (owner) fail("session_live", liveSessionRefusal(meta.id, owner), EXIT_CODES.failed);
	const before = replayed(meta.id);
	const [{ runPancodeCommand }, { restoreStdout, takeOverStdout }] = await Promise.all([
		import("./pancode.js"),
		import("./output-guard.js"),
	]);
	// The boot's shutdown ends in process.exit, so the document is written from inside the boot, once, with stdout
	// handed back for that write only; everything else the boot prints goes to stderr.
	let reported = false;
	const report = (document: () => number): number => {
		if (reported) return EXIT_CODES.failed;
		reported = true;
		restoreStdout();
		try {
			return document();
		} catch (error) {
			const failure =
				error instanceof Failure
					? error
					: new Failure("io", error instanceof Error ? error.message : String(error), EXIT_CODES.failed);
			writeCliFailure({
				path: ["session", "compact"],
				slug: failure.slug,
				message: failure.message,
				json: flags.json === true,
			});
			return failure.exitCode;
		} finally {
			takeOverStdout();
		}
	};
	const notCompacted = (why: string): never => fail("io", `session ${meta.id} was not compacted: ${why}`, 1);
	// A boot that refuses the session (unreadable ledger, no route) exits from inside; this still says so.
	const onExit = (code: number): void => {
		report(() => notCompacted(`its headless session ended with exit ${code}`));
	};
	process.once("exit", onExit);
	takeOverStdout();
	try {
		const code = await runPancodeCommand({
			headless: {
				prompt: "",
				mode: "text",
				resumeSession: { kind: "id", id: meta.id },
				compact: {
					...(instructions !== undefined ? { instructions } : {}),
					onSettled: (outcome) => report(() => compactReport(meta.id, before, outcome, out)),
				},
			},
		});
		return reported ? code : report(() => notCompacted(`its headless session ended with exit ${code}`));
	} finally {
		process.off("exit", onExit);
		restoreStdout();
	}
}

/** The document `session compact` prints once the summarizer settled, read back from the ledger on disk. */
function compactReport(
	sessionId: string,
	before: ReturnType<typeof replayedContextSize>,
	outcome: HeadlessCompactionOutcome,
	out: Out,
): number {
	if (outcome.failed)
		return fail("io", outcome.errors.join("\n") || `compacting session ${sessionId} failed`, EXIT_CODES.failed);
	const after = replayed(sessionId);
	const compacted = after.checkpointTurnId !== null && after.checkpointTurnId !== before.checkpointTurnId;
	// A notice explains an empty cut; beside a real one it is only boot chatter (an unknown window, a route note).
	const notice = compacted ? "" : outcome.notices.join("\n");
	// Why nothing was cut, such as a summary that would not have been smaller than the history it replaces (CLI-P4):
	// the compaction's own notice, which comes after any boot chatter.
	const reason = compacted ? "" : (outcome.notices.at(-1) ?? "nothing to compact");
	return out(
		{
			sessionId,
			compacted,
			before: { entries: before.entries, tokens: compacted ? after.tokensBefore : null },
			after: { entries: after.entries, tokens: compacted ? after.tokensAfter : null },
			...(notice !== "" ? { notice } : {}),
			...(reason !== "" ? { reason } : {}),
		},
		compacted
			? `compacted ${sessionId}: ${before.entries} -> ${after.entries} replayed entries`
			: `nothing compacted in ${sessionId}${notice !== "" ? `: ${notice}` : ""}`,
	);
}
