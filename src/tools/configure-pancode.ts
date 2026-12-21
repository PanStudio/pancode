// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import type { PancodeSettings, SettingsMutator } from "../core/config.js";
import type { SettingsLeafPath } from "../core/settings-schema.js";
import { ToolNames } from "../core/tool-names.js";
import { isRecord } from "../core/type-guards.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import {
	isFleetRoutingPath,
	PANCODE_SETTINGS_RULE_ID,
	PROJECT_SETTINGS_CONFIRM_RULE_ID,
	ROUTING_PIN_HINT,
} from "../domains/safety/routing-settings.js";
import { StringEnum } from "../engine/ai.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { lazyTool, type ToolSurface } from "./lazy-tool.js";
import type { ToolConfirmation } from "./tool-spec.js";

export const CONFIGURE_PANCODE_SCOPES = ["session", "team", "thread", "project", "user"] as const;
export type ConfigurePancodeScope = (typeof CONFIGURE_PANCODE_SCOPES)[number];
/** Scopes whose routes apply live and touch no settings file. */
export type LiveRouteScope = Exclude<ConfigurePancodeScope, "project" | "user">;
export const isLiveRouteScope = (scope: unknown): scope is LiveRouteScope =>
	scope === "session" || scope === "team" || scope === "thread";

export interface ConfigurePancodeDeps {
	/** An operator is attached who can answer the approval card. False for headless runs. */
	interactive: boolean;
	getAutonomy?: () => AutonomyLevel;
	getCwd?: () => string;
	/** Live saved effective settings (config.get()); absent outside a session. */
	getSavedSettings?: () => Readonly<PancodeSettings>;
	/** Persist through the config domain (config.update), checking project-layer precedence and updating the live snapshot. */
	updateSavedSettings?: (mutate: SettingsMutator) => Readonly<PancodeSettings>;
	/** Take routes just saved to a settings file into the running session. */
	reloadSavedRoutes?: () => void;
}

export type ConfigurePancodeChange =
	| { kind: "control"; path: string; value: string }
	| { kind: "connection"; id: string; connection: ConnectionDescriptor; patchedKeys: string[] };

interface ConfigurePancodeProposal {
	id: string;
	scope: ConfigurePancodeScope;
	cwd: string;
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
	scope: "project" | "user";
	cwd?: string;
	path: string;
	paths: string[];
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
const ELIGIBLE_PATHS: ReadonlySet<SettingsLeafPath> = new Set<SettingsLeafPath>([
	"chat.modelPicker.cycleSet",
	"chat.modelPicker.favorites",
	"chat.modelPicker.recentLimit",
	"chat.maxOutputTokens",
	"chat.prewarm",
	"chat.cacheKeepalive",
	"chat.replyLanguage",
	"routes",
	"routeSets",
	"fleet.rosters",
	"fleet.concurrency",
	"interface.exitSummary",
	"interface.terminalProgress",
	"interface.outputDetail",
	"interface.mode",
	"interface.frameRate",
	"interface.fullscreenScrollbar",
	"interface.smoothStreaming",
	"interface.desktopNotifications",
	"interface.home",
]);
const ELIGIBLE_PREFIXES = ["chat.retry.", "fleet.limits.", "fleet.retry.", "context.compaction.", "routes."] as const;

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
	return ELIGIBLE_PATHS.has(path as SettingsLeafPath) || ELIGIBLE_PREFIXES.some((prefix) => path.startsWith(prefix));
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

function nonEmptyStrings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
}

/** Sanitize and bound preview or diff lines shown on approval cards and tool output. */
export function boundPreviewLines(
	lines: ReadonlyArray<string>,
	maxLines: number,
	moreLabel: string,
	keepDiffPrefix = false,
): string {
	const visible = lines.slice(0, maxLines).map((line) => {
		let clean: string;
		if (keepDiffPrefix) {
			const [, prefix = "", body = line] = /^([ +-]*)([\s\S]*)$/u.exec(line) ?? [];
			clean = `${prefix}${body.length > 0 ? sanitizeCallTargetText(body) : ""}`;
		} else {
			clean = sanitizeCallTargetText(line);
		}
		return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
	});
	if (lines.length > visible.length) visible.push(`… ${lines.length - visible.length} ${moreLabel}`);
	return visible.join("\n");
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
	const records: Array<{ index: number; record: Record<string, unknown> }> = [];
	for (const [index, raw] of rawText.split("\n").entries()) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (!isRecord(parsed)) continue;
			records.push({ index, record: parsed });
			if (parsed.action === "rollback" && typeof parsed.rolledBackId === "string" && parsed.rolledBackId) {
				rolledBackIds.add(parsed.rolledBackId);
			}
		} catch {
			// A torn or foreign line is not a change record, so rollback skips it.
		}
	}
	for (let i = records.length - 1; i >= 0; i -= 1) {
		const { index, record } = records[i] as { index: number; record: Record<string, unknown> };
		if (record.source !== "configure_pancode" || record.action === "rollback") continue;
		const before = isRecord(record.before) ? record.before : {};
		const absentBefore = nonEmptyStrings(record.absentBefore);
		if (Object.keys(before).length === 0 && absentBefore.length === 0) continue;
		const id = typeof record.id === "string" && record.id ? record.id : `line-${index + 1}`;
		const rolledBack = rolledBackIds.has(id);
		if (changeId !== undefined ? id !== changeId : rolledBack) continue;
		const path = typeof record.path === "string" ? record.path : (Object.keys(before)[0] ?? absentBefore[0] ?? "");
		const rawPaths = nonEmptyStrings(record.paths);
		const paths = rawPaths.length > 0 ? rawPaths : path ? [path] : [...Object.keys(before), ...absentBefore];
		const scope: "project" | "user" = record.scope === "project" ? "project" : "user";
		const cwd = typeof record.cwd === "string" && record.cwd.length > 0 ? record.cwd : undefined;
		return { id, scope, ...(cwd !== undefined ? { cwd } : {}), path, paths, before, absentBefore, rolledBack };
	}
	return null;
}

function formatRollbackCardPreview(entry: SettingsChangeLogEntry): string {
	const lines = [
		...Object.entries(entry.before).map(
			([key, val]) =>
				`+ ${key}: ${val === null ? "(automatic)" : typeof val === "object" ? JSON.stringify(val) : String(val)}`,
		),
		...entry.absentBefore.map((key) => `- ${key}: (remove)`),
	];
	return boundPreviewLines(lines, 20, "more restored values");
}

/**
 * Why this call may only propose, or null when the operator can approve an
 * apply here. Both default and yolo show the operator the approval card and
 * auto-deny when nobody answers; headless has no operator, and a read-only run
 * writes nothing.
 */
export function configurePancodeApplyRefusal(context: {
	autonomy: AutonomyLevel | undefined;
	interactive: boolean;
	readOnly: boolean;
}): string | null {
	if (context.readOnly) return "this run is read-only";
	if (!context.interactive) return "no operator is attached to approve it (headless run)";
	if (context.autonomy !== "default" && context.autonomy !== "yolo") return "the session autonomy is unknown";
	return null;
}

/**
 * A live route write the operator must approve. A thread route outlives the turn and a team route moves the sessions
 * this one started; at session scope `main`, `side` and
 * `judge` move the model that answers the operator or the one that reviews the agent's own calls, and `use` can carry
 * all three.
 */
export function liveRouteNeedsApproval(scope: LiveRouteScope, path: string): boolean {
	const key = path.startsWith("routes.") ? path.slice("routes.".length).trim() : null;
	return scope !== "session" || (key !== null && ["main", "side", "judge", "use"].includes(key));
}

/** The `{ path, value }` requests a live route call names directly: `path` and `value`, or `changes`. */
function liveRouteRequests(args: Record<string, unknown>): Array<{ path: string; value: string }> {
	const entries = [args, ...(Array.isArray(args.changes) ? args.changes : [])];
	return entries.flatMap((entry) =>
		isRecord(entry) && typeof entry.path === "string" && entry.path.trim() !== ""
			? [{ path: entry.path.trim(), value: typeof entry.value === "string" ? entry.value.trim() : "" }]
			: [],
	);
}

/**
 * PanCode's guided self-configuration. The model previews one change or an
 * atomic batch of changes to the user's saved settings; the operator approves
 * the exact diff on the registry's confirmation card, which journals the
 * approval, and the save goes through the settings writer and is appended to
 * the settings change log with its before snapshot for rollback. Where nobody
 * can approve (headless, read-only) a preview is a proposal: the diff
 * plus the steps the operator runs. One pending proposal per session keeps the
 * card and the stale-value check unambiguous. It never accepts credentials,
 * safety, autonomy, confinement, sandbox or trust settings, or arbitrary paths.
 */
export function createConfigurePancodeTool(deps: ConfigurePancodeDeps): BuiltinToolSurface {
	const state: ConfigurePancodeState = { pending: null, pendingRollback: null };
	const surface: ToolSurface = {
		name: ToolNames.ConfigurePancode,
		description:
			'Edit PanCode routes and settings. scope (default user): session, team or thread applies live for routes.<key> without touching files (clear with value="" or action=rollback); team reaches every session this one started (routes.main moves their chat model, never yours) and your own workers and side roles, and agents(action="list") shows who adopted it; a team or thread route or a session main, side, judge or use route needs an operator approval card; project writes .pancode/settings.local.yaml for routes.<key>, routes, or routeSets with preview, apply approval card and rollback; user writes settings.yaml with preview, apply approval card and rollback. action=preview with path and value (or changes=[{path, value}, ...]) returns the diff; action=apply applies the proposalId (or applies directly for session/team/thread); action=rollback restores a logged change (or clears a session/team/thread route). Paths: routes, routes.*, routeSets, fleet.rosters, fleet.concurrency, fleet.limits.*, fleet.retry.*, context.compaction.*, interface display settings, and connections.<id> (JSON with runtime, url, defaultModel, wireModels, modelRouter, capabilities, auth.apiKeyEnvVar NAME or auth.oauthProfile; never pass secrets). Headless/read-only runs only preview persistent edits and those approved live routes. Never edit routes for a one-off dispatch: pass route on dispatch instead.',
		placement: "gateway",
		parameters: Type.Object({
			action: StringEnum(["preview", "apply", "rollback"]),
			scope: Type.Optional(StringEnum([...CONFIGURE_PANCODE_SCOPES])),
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
		confirmationFor(args): ToolConfirmation | undefined {
			if (
				configurePancodeApplyRefusal({ autonomy: deps.getAutonomy?.(), interactive: deps.interactive, readOnly: false }) !==
				null
			)
				return undefined;
			const proposal =
				args.action === "apply" && state.pending !== null && args.proposalId === state.pending.id ? state.pending : null;
			const liveScope = typeof args.scope === "string" ? args.scope : proposal?.scope;
			const cardFor = (scope: ConfigurePancodeScope, paths: ReadonlyArray<string>, detail: string): ToolConfirmation => {
				const routing = paths.some(isFleetRoutingPath);
				return {
					ruleId: routing
						? "fleet-routing-settings"
						: scope === "project"
							? PROJECT_SETTINGS_CONFIRM_RULE_ID
							: PANCODE_SETTINGS_RULE_ID,
					detail,
					hints: routing ? [ROUTING_PIN_HINT] : [],
				};
			};
			const fileLabel = (scope: ConfigurePancodeScope): string =>
				scope === "project" ? "your project settings (.pancode/settings.local.yaml)" : "your user settings (settings.yaml)";
			if (isLiveRouteScope(liveScope)) {
				if (args.action !== "apply" && args.action !== "rollback") return undefined;
				const requests =
					proposal !== null
						? proposal.changes.flatMap((change) => (change.kind === "control" ? [change] : []))
						: liveRouteRequests(args);
				const paths = requests.map((request) => request.path);
				if (!paths.some((path) => liveRouteNeedsApproval(liveScope, path))) return undefined;
				const lines = requests.map(({ path, value }) =>
					args.action === "rollback" || value === "" ? `${path}: (clear)` : `${path}: ${value}`,
				);
				return cardFor(
					liveScope,
					paths,
					`configure_pancode changes live ${liveScope} routes (settings files untouched):\n${boundPreviewLines(lines, 20, "more route changes")}`,
				);
			}
			if (args.action === "apply") {
				if (!state.pending || args.proposalId !== state.pending.id) return undefined;
				const targetFile = fileLabel(state.pending.scope);
				const heading =
					state.pending.changes.length > 1
						? `configure_pancode saves ${state.pending.changes.length} changes to ${targetFile}:`
						: `configure_pancode saves this change to ${targetFile}:`;
				return cardFor(state.pending.scope, state.pending.paths, `${heading}\n${state.pending.preview}`);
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
				return cardFor(
					entry.scope,
					entry.paths,
					`configure_pancode rolls back ${entry.path} in ${fileLabel(entry.scope)}:\n${formatRollbackCardPreview(entry)}`,
				);
			}
			return undefined;
		},
	};
	// The runner holds the settings controls and validator, which a worker never needs until a call runs.
	return lazyTool(surface, async () =>
		(await import("./configure-pancode-runner.js")).configurePancodeRunner(surface, deps, state),
	);
}
