// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import {
	containsInstructionMarkers,
	INSTRUCTION_SHAPED_NOTE,
	UNTRUSTED_CONTENT_BANNER,
} from "../core/untrusted-content.js";
import {
	getScratchpadEntry,
	listScratchpadEntries,
	retireScratchpadEntry,
	type ScratchpadEntry,
	setScratchpadEntry,
} from "../domains/memory/index.js";
import { StringEnum } from "../engine/ai.js";
import { builtin } from "./builtin-tool-catalog.js";
import type { ToolResult, ToolSpec } from "./tool-spec.js";

const SCRATCHPAD_OPS = ["list", "get", "set", "retire"] as const;
const SCRATCHPAD_KEY_PATTERN = "^[a-z0-9][a-z0-9._:/-]{0,63}$";
const SCRATCHPAD_MAX_TEXT_CHARS = 512;
const SCRATCHPAD_WORKING_NOTE_NOTICE =
	"Scratchpad entries are Panos's working notes for this repository, separate from operator memory, and are never evidence for memory_note.";

export interface ScratchpadToolDeps {
	cwd: string | (() => string);
	enabled: () => boolean;
}

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function formatEntry(entry: ScratchpadEntry): string {
	return [
		`- [${entry.id}] key=${entry.key} updatedAt=${entry.updatedAt} expiresAt=${entry.expiresAt}`,
		`  ${entry.text}`,
	].join("\n");
}

function wrapUntrusted(entries: ReadonlyArray<ScratchpadEntry>, body: string): string {
	const hasMarkers = entries.some(
		(entry) => containsInstructionMarkers(entry.key) || containsInstructionMarkers(entry.text),
	);
	const lines = [
		...(hasMarkers ? [INSTRUCTION_SHAPED_NOTE] : []),
		UNTRUSTED_CONTENT_BANNER,
		SCRATCHPAD_WORKING_NOTE_NOTICE,
		body,
	];
	return lines.join("\n");
}

/**
 * Orchestrator-only working scratchpad for confirmed non-shallow Git repositories,
 * separate from operator memory. `set` and `retire` require a writable turn.
 */
export function createScratchpadTool(deps: ScratchpadToolDeps): ToolSpec {
	return builtin(
		{
			name: ToolNames.Scratchpad,
			description:
				"Manage Panos's per-repository working scratchpad (confirmed non-shallow Git repos only, separate from operator memory, revisable and retireable across sessions). Entries are agent working notes; never use them as evidence for memory_note. Ops: list, get, set, retire (set and retire require a writable turn).",
			available: () => deps.enabled(),
			parameters: Type.Object({
				op: StringEnum(SCRATCHPAD_OPS, {
					description: "Scratchpad operation: list, get, set, or retire.",
				}),
				id: Type.Optional(
					Type.String({
						minLength: 1,
						description: "Entry id (for get or retire).",
					}),
				),
				key: Type.Optional(
					Type.String({
						minLength: 1,
						maxLength: 64,
						pattern: SCRATCHPAD_KEY_PATTERN,
						description: "Entry key slug matching /^[a-z0-9][a-z0-9._:/-]{0,63}$/ (for get, set, or retire).",
					}),
				),
				text: Type.Optional(
					Type.String({
						minLength: 1,
						maxLength: SCRATCHPAD_MAX_TEXT_CHARS,
						description: "Working note text for set (max 512 chars; must not contain secrets).",
					}),
				),
				expiresAt: Type.Optional(
					Type.String({
						minLength: 1,
						description: "Optional ISO-8601 UTC expiry timestamp for set (default 30d, clamped to max 90d).",
					}),
				),
			}),
			async run(args): Promise<ToolResult> {
				if (!deps.enabled()) {
					return { kind: "error", message: "scratchpad: memory is disabled (context.memory.enabled is false)." };
				}
				const op = typeof args.op === "string" ? args.op.trim() : "";
				const cwd = typeof deps.cwd === "function" ? deps.cwd() : deps.cwd;
				try {
					switch (op) {
						case "list": {
							const result = listScratchpadEntries(cwd);
							if (result.entries.length === 0) {
								return {
									kind: "ok",
									output: "No active scratchpad entries for this repository.",
									details: { op: "list", count: 0 },
								};
							}
							const body = result.entries.map(formatEntry).join("\n");
							return {
								kind: "ok",
								output: wrapUntrusted(result.entries, body),
								details: { op: "list", count: result.entries.length, entries: result.entries },
							};
						}
						case "get": {
							const id = nonEmptyString(args.id);
							const key = nonEmptyString(args.key);
							if ((id === undefined) === (key === undefined)) {
								return { kind: "error", message: "scratchpad: get requires exactly one of id or key." };
							}
							const selector = id !== undefined ? { id } : { key: key as string };
							const result = getScratchpadEntry(cwd, selector);
							if (result.entry === null) {
								return {
									kind: "ok",
									output: "Scratchpad entry not found.",
									details: { op: "get", found: false },
								};
							}
							return {
								kind: "ok",
								output: wrapUntrusted([result.entry], formatEntry(result.entry)),
								details: { op: "get", found: true, entry: result.entry },
							};
						}
						case "set": {
							const key = nonEmptyString(args.key);
							const text = nonEmptyString(args.text);
							if (key === undefined || text === undefined) {
								return { kind: "error", message: "scratchpad: set requires both key and text." };
							}
							const expiresAt = nonEmptyString(args.expiresAt);
							const result = await setScratchpadEntry(cwd, {
								key,
								text,
								...(expiresAt !== undefined ? { expiresAt } : {}),
							});
							const verb = result.revised ? "Revised" : "Created";
							const clampNote = result.clamped ? ", clamped: true" : "";
							const lines = [
								`${verb} scratchpad entry [${result.entry.id}] key=${result.entry.key} (revised=${String(result.revised)}, expiresAt=${result.entry.expiresAt}${clampNote}).`,
							];
							if (result.evicted !== undefined) {
								lines.push(
									`Evicted oldest entry [${result.evicted.id}] key=${result.evicted.key} (updatedAt=${result.evicted.updatedAt}) due to capacity limit.`,
								);
							}
							return {
								kind: "ok",
								output: lines.join("\n"),
								details: { op: "set", ...result },
							};
						}
						case "retire": {
							const id = nonEmptyString(args.id);
							const key = nonEmptyString(args.key);
							if ((id === undefined) === (key === undefined)) {
								return { kind: "error", message: "scratchpad: retire requires exactly one of id or key." };
							}
							const selector = id !== undefined ? { id } : { key: key as string };
							const result = await retireScratchpadEntry(cwd, selector);
							if (!result.retired) {
								return {
									kind: "ok",
									output: "Scratchpad entry not found.",
									details: { op: "retire", retired: false },
								};
							}
							const label =
								result.entry !== undefined
									? `[${result.entry.id}] key=${result.entry.key}`
									: id !== undefined
										? `[${id}]`
										: `key=${key as string}`;
							return {
								kind: "ok",
								output: `Retired scratchpad entry ${label}.`,
								details: { op: "retire", ...result },
							};
						}
						default:
							return {
								kind: "error",
								message: `scratchpad: unknown op "${op}". Expected one of: list, get, set, retire.`,
							};
					}
				} catch (err) {
					return { kind: "error", message: err instanceof Error ? err.message : String(err) };
				}
			},
		},
		{ path: "src/tools/scratchpad.ts", scope: "core" },
	);
}
