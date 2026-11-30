// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import { isRecord } from "../core/type-guards.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import { isFleetRoutingPath, PANCODE_SETTINGS_RULE_ID, ROUTING_PIN_HINT } from "../domains/safety/routing-settings.js";
import { StringEnum } from "../engine/ai.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { lazyTool, type ToolSurface } from "./lazy-tool.js";
import type { ToolConfirmation, ToolSpec } from "./tool-spec.js";

export interface ConfigurePancodeDeps {
	/** An operator is attached who can answer the approval card. False for headless runs. */
	interactive: boolean;
	getAutonomy?: () => AutonomyLevel;
}

export type ConfigurePancodeChange =
	| { kind: "control"; path: string; value: string }
	| { kind: "connection"; id: string; connection: ConnectionDescriptor; patchedKeys: string[] };

export interface ConfigurePancodeProposal {
	id: string;
	path: string;
	paths: string[];
	changes: ConfigurePancodeChange[];
	beforeKey: string;
	beforeSnapshot: Record<string, unknown>;
	absentBefore: string[];
	summaryLines: string[];
	preview: string;
	expiresAt: number;
}

/** One restorable entry read from `settings-changes.jsonl`. */
export interface SettingsChangeLogEntry {
	id: string;
	at: string;
	path: string;
	paths: string[];
	changes: string[];
	before: Record<string, unknown>;
	absentBefore: string[];
	rolledBack: boolean;
}

/** The one pending proposal per tool instance, shared by the eager approval card and the lazily loaded runner. */
export interface ConfigurePancodeState {
	pending: ConfigurePancodeProposal | null;
	pendingRollback: { args: Record<string, unknown>; id: string } | null;
}

/**
 * Settings the model may propose. Autonomy, confinement, sandbox, permissions,
 * trust, integrations, telemetry, keybindings, credentials and auto-update stay
 * with the operator.
 */
const ELIGIBLE_PATHS: ReadonlySet<string> = new Set([
	"chat.connection",
	"chat.model",
	"chat.thinkingLevel",
	"chat.modelPicker.cycleSet",
	"chat.modelPicker.favorites",
	"chat.modelPicker.recentLimit",
	"chat.maxOutputTokens",
	"chat.prewarm",
	"chat.cacheKeepalive",
	"chat.replyLanguage",
	"fleet.defaultNode",
	"fleet.profiles",
	"fleet.rosters",
	"fleet.agentProfiles",
	"fleet.concurrency",
	"context.memory.connection",
	"context.memory.model",
	"safety.judge.connection",
	"safety.judge.model",
	"interface.exitSummary",
	"interface.demo",
	"interface.terminalProgress",
	"interface.outputDetail",
	"interface.mode",
	"interface.fullscreenScrollbar",
	"interface.smoothStreaming",
	"interface.desktopNotifications",
	"interface.panes.notifications",
	"interface.panes.layout",
	"interface.panes.inEditorTerminal",
	"interface.panes.workers.ratio",
	"interface.panes.board.ratio",
	"interface.panes.files.enabled",
	"interface.panes.files.mode",
	"interface.panes.files.profile",
	"interface.panes.files.followCwd",
	"interface.panes.files.ratio",
]);
const ELIGIBLE_PREFIXES = [
	"chat.retry.",
	"fleet.default.",
	"fleet.limits.",
	"fleet.retry.",
	"context.compaction.",
] as const;

export const CONNECTION_PATH = /^connections\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
export const CONNECTION_FIELDS = new Set([
	"runtime",
	"url",
	"defaultModel",
	"wireModels",
	"modelRouter",
	"capabilities",
	"auth",
]);
export const CONNECTION_AUTH_FIELDS = new Set(["apiKeyEnvVar", "oauthProfile"]);
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const SECRET_QUERY = /key|token|secret|password|passwd|sig|auth/iu;

export function isEligibleSettingPath(path: string): boolean {
	return ELIGIBLE_PATHS.has(path) || ELIGIBLE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function validateConnectionPatchFields(
	id: string,
	fields: Record<string, unknown>,
	isKnownRuntime?: (runtime: string) => boolean,
): string | null {
	const refused = Object.keys(fields).filter((key) => !CONNECTION_FIELDS.has(key));
	if (refused.length > 0) {
		return `configure_pancode cannot set ${refused.map((key) => `connections.${id}.${key}`).join(", ")}; it may set runtime, url, defaultModel, wireModels, modelRouter, capabilities, auth.apiKeyEnvVar and auth.oauthProfile. Pricing, lifecycle, concurrency, trust and runtime sub-settings are the operator's.`;
	}
	if ("runtime" in fields) {
		if (typeof fields.runtime !== "string" || (isKnownRuntime !== undefined && !isKnownRuntime(fields.runtime))) {
			return `unknown runtime ${JSON.stringify(fields.runtime)}; pancode configure --list names the runtimes`;
		}
	}
	if ("url" in fields) {
		const url = fields.url;
		if (typeof url !== "string") return "url is a string";
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return `url ${JSON.stringify(url)} is not a URL`;
		}
		if (parsed.username !== "" || parsed.password !== "") {
			return "the url must not carry credentials; name the key's environment variable in auth.apiKeyEnvVar";
		}
		if ([...parsed.searchParams.keys()].some((key) => SECRET_QUERY.test(key))) {
			return "the url must not carry a key or token in its query";
		}
	}
	if ("defaultModel" in fields && (typeof fields.defaultModel !== "string" || fields.defaultModel === "")) {
		return "defaultModel is a non-empty string";
	}
	if ("wireModels" in fields) {
		const models = fields.wireModels;
		if (!Array.isArray(models) || !models.every((model) => typeof model === "string")) {
			return "wireModels is an array of model id strings";
		}
	}
	if ("modelRouter" in fields && typeof fields.modelRouter !== "boolean") {
		return "modelRouter is true or false";
	}
	if ("capabilities" in fields && !isRecord(fields.capabilities)) {
		return "capabilities is a JSON object";
	}
	if ("auth" in fields) {
		if (!isRecord(fields.auth)) return "auth is a JSON object";
		const extra = Object.keys(fields.auth).filter((key) => !CONNECTION_AUTH_FIELDS.has(key));
		if (extra.length > 0) {
			return `configure_pancode never stores credentials; auth may name only apiKeyEnvVar (an environment variable NAME) or oauthProfile. The operator stores a key with pancode auth login ${id}.`;
		}
		if (
			"apiKeyEnvVar" in fields.auth &&
			(typeof fields.auth.apiKeyEnvVar !== "string" || !ENV_NAME.test(fields.auth.apiKeyEnvVar))
		) {
			return "auth.apiKeyEnvVar is the NAME of an environment variable, such as LITELLM_API_KEY, never the key";
		}
		if (
			"oauthProfile" in fields.auth &&
			(typeof fields.auth.oauthProfile !== "string" || !/^[\w.@-]{1,128}$/u.test(fields.auth.oauthProfile))
		) {
			return "auth.oauthProfile is a profile name";
		}
	}
	return null;
}

function isAllowedRollbackKey(path: string, checkPath: (path: string) => boolean): boolean {
	if (path === "safety.autonomy") return false;
	if (checkPath(path)) return true;
	if (CONNECTION_PATH.test(path)) return true;
	if (!path.startsWith("connections.")) return false;
	const parts = path.split(".");
	if (parts.length === 3 && CONNECTION_PATH.test(`${parts[0]}.${parts[1]}`)) {
		return CONNECTION_FIELDS.has(parts[2] ?? "");
	}
	if (parts.length === 4 && CONNECTION_PATH.test(`${parts[0]}.${parts[1]}`) && parts[2] === "auth") {
		return CONNECTION_AUTH_FIELDS.has(parts[3] ?? "");
	}
	return false;
}

export function validateRollbackEntry(
	entry: SettingsChangeLogEntry,
	checkPath: (path: string) => boolean = isEligibleSettingPath,
	isKnownRuntime?: (runtime: string) => boolean,
): string | null {
	for (const [key, value] of Object.entries(entry.before)) {
		if (key.startsWith("connections.")) {
			if (!CONNECTION_PATH.test(key)) return `cannot roll back operator-only setting ${key} through configure_pancode`;
			if (!isRecord(value)) return `invalid connection before snapshot for ${key}`;
			const id = key.slice("connections.".length);
			const problem = validateConnectionPatchFields(id, value, isKnownRuntime);
			if (problem !== null) return problem;
			continue;
		}
		if (key === "safety.autonomy" || !checkPath(key)) {
			return `cannot roll back operator-only setting ${key} through configure_pancode`;
		}
	}
	for (const key of entry.absentBefore) {
		if (!isAllowedRollbackKey(key, checkPath)) {
			return `cannot roll back operator-only setting ${key} through configure_pancode`;
		}
	}
	return null;
}

/**
 * Read `settings-changes.jsonl` and locate either a specific `changeId` or the
 * most recent non-rolled-back `configure_pancode` entry carrying a `before` snapshot.
 */
export function findRestorableSettingsChange(changeId?: string): SettingsChangeLogEntry | null {
	let rawText: string;
	try {
		rawText = readFileSync(join(resolvePancodeDirs().state, "settings-changes.jsonl"), "utf8");
	} catch {
		return null;
	}
	const rolledBackIds = new Set<string>();
	const parsedLines: Array<{ index: number; record: Record<string, unknown> }> = [];
	const lines = rawText.split("\n");
	for (let index = 0; index < lines.length; index += 1) {
		const trimmed = (lines[index] ?? "").trim();
		if (trimmed.length === 0) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) continue;
		parsedLines.push({ index, record: parsed });
		if (parsed.action === "rollback" && typeof parsed.rolledBackId === "string" && parsed.rolledBackId.length > 0) {
			rolledBackIds.add(parsed.rolledBackId);
		}
	}
	const restorable: SettingsChangeLogEntry[] = [];
	for (const { index, record } of parsedLines) {
		if (record.source !== "configure_pancode" || record.action === "rollback") continue;
		const before = isRecord(record.before) ? record.before : null;
		const absentBefore = Array.isArray(record.absentBefore)
			? record.absentBefore.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
			: [];
		if (before === null && absentBefore.length === 0) continue;
		const beforeMap = before ?? {};
		if (Object.keys(beforeMap).length === 0 && absentBefore.length === 0) continue;
		const id = typeof record.id === "string" && record.id.length > 0 ? record.id : `line-${index + 1}`;
		const path = typeof record.path === "string" ? record.path : (Object.keys(beforeMap)[0] ?? absentBefore[0] ?? "");
		const paths = Array.isArray(record.paths)
			? record.paths.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
			: path.length > 0
				? [path]
				: [...Object.keys(beforeMap), ...absentBefore];
		const changes = Array.isArray(record.changes)
			? record.changes.filter((entry): entry is string => typeof entry === "string")
			: [];
		restorable.push({
			id,
			at: typeof record.at === "string" ? record.at : "",
			path,
			paths,
			changes,
			before: beforeMap,
			absentBefore,
			rolledBack: rolledBackIds.has(id),
		});
	}
	if (changeId !== undefined) {
		for (let i = restorable.length - 1; i >= 0; i -= 1) {
			const entry = restorable[i];
			if (entry !== undefined && entry.id === changeId) return entry;
		}
		return null;
	}
	for (let i = restorable.length - 1; i >= 0; i -= 1) {
		const entry = restorable[i];
		if (entry !== undefined && !entry.rolledBack) return entry;
	}
	return null;
}

function formatRollbackCardPreview(entry: SettingsChangeLogEntry): string {
	const lines: string[] = [];
	for (const [key, value] of Object.entries(entry.before)) {
		const rendered = value === null ? "(automatic)" : typeof value === "object" ? JSON.stringify(value) : String(value);
		lines.push(`+ ${key}: ${rendered}`);
	}
	for (const key of entry.absentBefore) {
		lines.push(`- ${key}: (remove)`);
	}
	const visible = lines.slice(0, 20).map((line) => {
		const clean = sanitizeCallTargetText(line);
		return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
	});
	if (lines.length > visible.length) visible.push(`… ${lines.length - visible.length} more restored values`);
	return visible.join("\n");
}

/**
 * Why this call may only propose, or null when the operator can approve an
 * apply here. The one place that decides it, so a later autonomy design can
 * change it without touching the tool. At yolo nobody answers the card (#407),
 * headless has no operator, and a read-only run writes nothing.
 */
export function configurePancodeApplyRefusal(context: {
	autonomy: AutonomyLevel | undefined;
	interactive: boolean;
	readOnly: boolean;
}): string | null {
	if (context.readOnly) return "this run is read-only";
	if (!context.interactive) return "no operator is attached to approve it (headless run)";
	if (context.autonomy === "yolo") return "at autonomy yolo nobody reviews the approval card";
	if (context.autonomy !== "default") return "the session autonomy is unknown";
	return null;
}

/**
 * PanCode's guided self-configuration. The model previews one change or an
 * atomic batch of changes to the user's saved settings; the operator approves
 * the exact diff on the registry's confirmation card, which journals the
 * approval, and the save goes through the settings writer and is appended to
 * the settings change log with its before snapshot for rollback. Where nobody
 * can approve (headless, read-only, yolo) a preview is a proposal: the diff
 * plus the steps the operator runs. One pending proposal per session keeps the
 * card and the stale-value check unambiguous. It never accepts credentials,
 * safety, autonomy, confinement, sandbox or trust settings, or arbitrary paths.
 */
export function createConfigurePancodeTool(deps: ConfigurePancodeDeps): ToolSpec {
	const state: ConfigurePancodeState = { pending: null, pendingRollback: null };
	const surface: ToolSurface = {
		name: ToolNames.ConfigurePancode,
		description:
			"Propose one change or an atomic batch of changes to PanCode's saved user settings, apply the exact proposal after the operator approves its diff, or roll back a logged change to its recorded before snapshot. action=preview with path and value (or changes=[{path, value}, ...]) returns the diff; action=apply with that proposalId shows one operator approval card; action=rollback (with optional changeId, defaulting to the latest logged change) shows an approval card and restores the before snapshot from settings-changes.jsonl. Paths: chat routing and model picker, fleet.default.*, fleet.profiles, fleet.agentProfiles, fleet.rosters, fleet.concurrency, fleet.limits.*, fleet.retry.*, context.compaction.*, context.memory.connection/model, safety.judge.connection/model, interface display settings, and connections.<id> whose value is a JSON object with runtime, url, defaultModel, wireModels, modelRouter, capabilities and auth.apiKeyEnvVar (the NAME of an environment variable) or auth.oauthProfile. Never pass API keys or secrets; credentials are stored by the operator with pancode auth login. Headless, read-only and yolo runs can only preview: hand the operator the diff and steps it returns. Autonomy, confinement, sandbox, trust and credentials are changed only by the operator. For a one-off run, pin dispatch's connection and model instead of saving routing.",
		placement: "gateway",
		parameters: Type.Object({
			action: StringEnum(["preview", "apply", "rollback"]),
			path: Type.Optional(Type.String()),
			value: Type.Optional(Type.String()),
			changes: Type.Optional(
				Type.Array(
					Type.Object({
						path: Type.String(),
						value: Type.String(),
					}),
				),
			),
			proposalId: Type.Optional(Type.String()),
			changeId: Type.Optional(Type.String()),
		}),
		baseActionClass: "write",
		executionMode: "sequential",
		confirmationFor(args): ToolConfirmation | undefined {
			if (
				configurePancodeApplyRefusal({ autonomy: deps.getAutonomy?.(), interactive: deps.interactive, readOnly: false }) !==
				null
			)
				return undefined;
			if (args.action === "apply") {
				if (!state.pending || args.proposalId !== state.pending.id) return undefined;
				const routing = state.pending.paths.some(isFleetRoutingPath);
				const heading =
					state.pending.changes.length > 1
						? `configure_pancode saves ${state.pending.changes.length} changes to your user settings (settings.yaml):`
						: "configure_pancode saves this change to your user settings (settings.yaml):";
				return {
					ruleId: routing ? "fleet-routing-settings" : PANCODE_SETTINGS_RULE_ID,
					detail: `${heading}\n${state.pending.preview}`,
					hints: routing ? [ROUTING_PIN_HINT] : [],
				};
			}
			if (args.action === "rollback") {
				const explicitId =
					typeof args.changeId === "string" && args.changeId.trim().length > 0 ? args.changeId.trim() : undefined;
				const pinnedId =
					explicitId === undefined && state.pendingRollback?.args === args ? state.pendingRollback.id : undefined;
				const entry = findRestorableSettingsChange(explicitId ?? pinnedId);
				if (entry === null || entry.rolledBack || validateRollbackEntry(entry) !== null) {
					state.pendingRollback = null;
					return undefined;
				}
				state.pendingRollback = explicitId === undefined ? { args, id: entry.id } : null;
				const routing = entry.paths.some(isFleetRoutingPath);
				return {
					ruleId: routing ? "fleet-routing-settings" : PANCODE_SETTINGS_RULE_ID,
					detail: `configure_pancode rolls back ${entry.path} in your user settings (settings.yaml):\n${formatRollbackCardPreview(entry)}`,
					hints: routing ? [ROUTING_PIN_HINT] : [],
				};
			}
			return undefined;
		},
	};
	// The runner holds the settings controls and validator, which a worker never needs until a call runs.
	return lazyTool(surface, async () =>
		(await import("./configure-pancode-runner.js")).configurePancodeRunner(surface, deps, state),
	);
}
