// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { createTwoFilesPatch } from "diff";
import type { PancodeSettings } from "../core/config.js";
import { readSettings, settingsValuesEqual, updateSettings } from "../core/config.js";
import { findBuiltinRuntimeBootMetadata } from "../core/runtimes/boot-manifest.js";
import { getAtPath, isRoutingPath, setAtPath } from "../core/session-routing.js";
import { settingsChangeKind } from "../core/settings-change-kind.js";
import { applyControlValue, formatControlValue, settingControl } from "../core/settings-controls.js";
import { validateSettings } from "../core/settings-validate.js";
import { isRecord } from "../core/type-guards.js";
import { pancodeStateDir } from "../core/xdg.js";
import { renderYamlPreservingLayout } from "../core/yaml-preserve.js";
import { guidanceForSettings, renderGuidance } from "../domains/prompts/runtime-guidance.js";
import { settingsRuntimeFacts } from "../domains/providers/settings-facts.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import { isFleetRoutingPath, ROUTING_PIN_HINT } from "../domains/safety/routing-settings.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import type {
	ConfigurePancodeChange,
	ConfigurePancodeDeps,
	ConfigurePancodeProposal,
	ConfigurePancodeState,
	SettingsChangeLogEntry,
} from "./configure-pancode.js";
import { configurePancodeApplyRefusal, findRestorableSettingsChange } from "./configure-pancode.js";
import type { ToolSurface } from "./lazy-tool.js";
import type { ToolResult, ToolSpec } from "./tool-spec.js";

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

const MAX_BATCH_CHANGES = 25;
const MAX_VALUE_BYTES = 8192;
const AUTONOMY_REFUSAL = "autonomy is changed only by the operator through /settings, pancode configure, or --autonomy";

function eligiblePath(path: string): boolean {
	return (
		(ELIGIBLE_PATHS.has(path) || ELIGIBLE_PREFIXES.some((prefix) => path.startsWith(prefix))) &&
		settingControl(path) !== undefined
	);
}

const CONNECTION_PATH = /^connections\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const CONNECTION_FIELDS = new Set([
	"runtime",
	"url",
	"defaultModel",
	"wireModels",
	"modelRouter",
	"capabilities",
	"auth",
]);
const CONNECTION_AUTH_FIELDS = new Set(["apiKeyEnvVar", "oauthProfile"]);
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const SECRET_QUERY = /key|token|secret|password|passwd|sig|auth/iu;

interface RawChangeRequest {
	path: string;
	value: string;
}

export function configurePancodeRunner(
	surface: ToolSurface,
	deps: ConfigurePancodeDeps,
	state: ConfigurePancodeState,
): ToolSpec {
	const refusal = (readOnly: boolean): string | null =>
		configurePancodeApplyRefusal({ autonomy: deps.getAutonomy?.(), interactive: deps.interactive, readOnly });
	return {
		...surface,
		async run(args, options) {
			const path = typeof args.path === "string" ? args.path.trim() : undefined;
			if (path === "safety.autonomy" || state.pending?.paths.includes("safety.autonomy") === true) {
				return { kind: "error", message: AUTONOMY_REFUSAL };
			}
			const blocked = refusal(options?.turnConstraints?.readOnly === true);
			if (args.action === "preview") {
				return runPreview(args, state, blocked);
			}
			if (args.action === "rollback") {
				return runRollback(args, blocked, options?.sessionId);
			}
			return runApply(args, state, blocked, options?.sessionId);
		},
	};
}

function parsePreviewRequests(
	args: Record<string, unknown>,
): { requests: RawChangeRequest[]; batch: boolean } | { error: string } {
	const hasPath = args.path !== undefined;
	const hasValue = args.value !== undefined;
	const hasChanges = args.changes !== undefined;
	if (hasChanges && (hasPath || hasValue)) {
		return { error: "preview accepts either path and value or changes, not both" };
	}
	if (hasChanges) {
		if (!Array.isArray(args.changes) || args.changes.length === 0) {
			return { error: "preview changes must be a non-empty list of { path, value } objects" };
		}
		if (args.changes.length > MAX_BATCH_CHANGES) {
			return { error: `preview changes exceeds maximum batch size of ${MAX_BATCH_CHANGES}` };
		}
		const requests: RawChangeRequest[] = [];
		const seen = new Set<string>();
		for (let i = 0; i < args.changes.length; i += 1) {
			const entry = args.changes[i];
			if (!isRecord(entry) || typeof entry.path !== "string" || typeof entry.value !== "string") {
				return { error: `changes[${i}] requires path and value strings` };
			}
			const trimmedPath = entry.path.trim();
			const trimmedValue = entry.value.trim();
			if (trimmedPath.length === 0) return { error: `changes[${i}].path cannot be empty` };
			if (trimmedPath === "safety.autonomy") return { error: AUTONOMY_REFUSAL };
			if (Buffer.byteLength(trimmedValue, "utf8") > MAX_VALUE_BYTES) {
				return { error: `settings value for ${trimmedPath} exceeds ${MAX_VALUE_BYTES} bytes` };
			}
			if (seen.has(trimmedPath)) return { error: `duplicate path in batch: ${trimmedPath}` };
			seen.add(trimmedPath);
			requests.push({ path: trimmedPath, value: trimmedValue });
		}
		return { requests, batch: true };
	}
	const path = typeof args.path === "string" ? args.path.trim() : undefined;
	const value = typeof args.value === "string" ? args.value.trim() : undefined;
	if (path === undefined || value === undefined) {
		return { error: "preview requires path and value strings, or a changes array" };
	}
	if (Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) {
		return { error: `settings value exceeds ${MAX_VALUE_BYTES} bytes` };
	}
	return { requests: [{ path, value }], batch: false };
}

function runPreview(args: Record<string, unknown>, state: ConfigurePancodeState, blocked: string | null): ToolResult {
	const parsed = parsePreviewRequests(args);
	if ("error" in parsed) return { kind: "error", message: parsed.error };
	try {
		const saved = readSettings();
		const candidate = structuredClone(saved);
		const builtChanges: ConfigurePancodeChange[] = [];
		for (const request of parsed.requests) {
			const built = buildChange(candidate, request.path, request.value);
			if ("error" in built) return { kind: "error", message: built.error };
			builtChanges.push(built.change);
		}
		const issues = validateSettings(JSON.parse(JSON.stringify(candidate))).issues;
		if (issues.length > 0) {
			return {
				kind: "error",
				message: `the change would make the settings invalid: ${issues
					.slice(0, 5)
					.map((issue) => `${issue.path}: ${issue.message}`)
					.join("; ")}`,
			};
		}
		const beforeKey = snapshotKey(saved, builtChanges);
		const afterKey = snapshotKey(candidate, builtChanges);
		const paths = builtChanges.map(changePath);
		if (beforeKey === afterKey) {
			const label = paths.length === 1 ? (paths[0] ?? "setting") : "the requested settings";
			return {
				kind: "ok",
				output: `${label} already ${paths.length === 1 ? "has" : "have"} the requested value${paths.length === 1 ? "" : "s"}; nothing to apply.`,
			};
		}
		const summaryLines = buildSummaryLines(saved, candidate, builtChanges);
		const preview = parsed.batch
			? buildBatchUnifiedDiff(saved, candidate, builtChanges)
			: boundedSettingPreview(summaryLines);
		const routing = paths.some(isFleetRoutingPath) ? ` ${ROUTING_PIN_HINT}` : "";
		if (blocked !== null) {
			state.pending = null;
			return {
				kind: "ok",
				output: `Proposed saved settings change (not applied: ${blocked}):\n${preview}\n\n${operatorSteps(builtChanges)}\nShow the operator this diff and these steps; do not try to apply it another way.${routing}${renderGuidance(guidanceForSettings())}`,
			};
		}
		const { beforeSnapshot, absentBefore } = captureBeforeSnapshot(saved, candidate, builtChanges);
		const label =
			paths.length === 1
				? (paths[0] as string)
				: `${paths.length} settings (${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", ..." : ""})`;
		state.pending = {
			id: randomUUID(),
			path: label,
			paths,
			changes: builtChanges,
			beforeKey,
			beforeSnapshot,
			absentBefore,
			summaryLines,
			preview,
			expiresAt: Date.now() + 10 * 60_000,
		};
		return {
			kind: "ok",
			output: `Proposed saved settings change:\n${preview}\n\nCall configure_pancode(action="apply", proposalId="${state.pending.id}") to show the operator the approval card. This proposal expires in 10 minutes.${routing}${renderGuidance(guidanceForSettings())}`,
		};
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}
}

async function runApply(
	args: Record<string, unknown>,
	state: ConfigurePancodeState,
	blocked: string | null,
	sessionId: string | undefined,
): Promise<ToolResult> {
	if (blocked !== null) {
		state.pending = null;
		return {
			kind: "error",
			message: `configure_pancode cannot apply here: ${blocked}. Preview the change and hand the operator the diff and steps it returns.`,
		};
	}
	if (
		args.action !== "apply" ||
		typeof args.proposalId !== "string" ||
		!state.pending ||
		args.proposalId !== state.pending.id
	) {
		return { kind: "error", message: "no matching settings proposal; preview the change again" };
	}
	const proposal = state.pending;
	state.pending = null;
	if (Date.now() > proposal.expiresAt) {
		return { kind: "error", message: "settings proposal expired; preview it again" };
	}
	try {
		if (snapshotKey(readSettings(), proposal.changes) !== proposal.beforeKey) {
			return { kind: "error", message: "saved setting changed since preview; preview it again" };
		}
		updateSettings((current) => {
			if (snapshotKey(current, proposal.changes) !== proposal.beforeKey) {
				throw new Error("saved setting changed during approval; preview it again");
			}
			for (const change of proposal.changes) applyChange(current, change);
			return current;
		});
		await recordSettingsChange(proposal, sessionId);
		const effect = batchSettingEffect(proposal.paths);
		const summary =
			proposal.paths.length === 1
				? `Saved ${proposal.path}. ${effect}`
				: `Saved ${proposal.paths.length} settings (${proposal.paths.join(", ")}). ${effect}`;
		return {
			kind: "ok",
			output: summary,
			// The apply call carries only the proposal id; the transcript row names the setting from this.
			details: { path: proposal.path, paths: proposal.paths, changeId: proposal.id },
		};
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}
}

function isRollbackPathAllowed(path: string): boolean {
	if (path === "safety.autonomy") return false;
	if (eligiblePath(path) || path === "chat.model") return true;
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

function validateRollbackEntry(entry: SettingsChangeLogEntry): string | null {
	for (const key of Object.keys(entry.before)) {
		if (!isRollbackPathAllowed(key)) {
			return `cannot roll back operator-only setting ${key} through configure_pancode`;
		}
		if (key.startsWith("connections.")) {
			const value = entry.before[key];
			if (!isRecord(value)) return `invalid connection before snapshot for ${key}`;
			for (const field of Object.keys(value)) {
				if (!CONNECTION_FIELDS.has(field)) {
					return `cannot roll back disallowed connection field ${key}.${field}`;
				}
				if (field === "auth" && value.auth !== undefined) {
					if (!isRecord(value.auth)) return `invalid connection auth snapshot for ${key}`;
					for (const authKey of Object.keys(value.auth)) {
						if (!CONNECTION_AUTH_FIELDS.has(authKey)) {
							return `cannot roll back credential field ${key}.auth.${authKey}`;
						}
					}
				}
			}
		}
	}
	for (const key of entry.absentBefore) {
		if (!isRollbackPathAllowed(key)) {
			return `cannot roll back operator-only setting ${key} through configure_pancode`;
		}
	}
	return null;
}

function restoreConnectionEntry(
	current: PancodeSettings,
	id: string,
	beforeFields: Record<string, unknown> | undefined,
	absentBefore: ReadonlyArray<string>,
): void {
	const connKey = `connections.${id}`;
	if (absentBefore.includes(connKey)) {
		current.connections = current.connections.filter((connection) => connection.id !== id);
		return;
	}
	const connection = current.connections.find((item) => item.id === id);
	if (connection === undefined) {
		throw new Error(`connection ${id} no longer exists; cannot restore patched fields`);
	}
	if (beforeFields !== undefined) {
		for (const [field, value] of Object.entries(beforeFields)) {
			if (field === "auth" && isRecord(value)) {
				connection.auth = {
					...(connection.auth ?? {}),
					...(structuredClone(value) as NonNullable<ConnectionDescriptor["auth"]>),
				};
			} else {
				(connection as unknown as Record<string, unknown>)[field] = structuredClone(value);
			}
		}
	}
	for (const absent of absentBefore) {
		if (!absent.startsWith(`${connKey}.`)) continue;
		const rest = absent.slice(`${connKey}.`.length).split(".");
		if (rest.length === 1 && rest[0] !== undefined) {
			delete (connection as unknown as Record<string, unknown>)[rest[0]];
		} else if (rest.length === 2 && rest[0] === "auth" && rest[1] !== undefined && connection.auth) {
			delete (connection.auth as Record<string, unknown>)[rest[1]];
			if (Object.keys(connection.auth).length === 0) delete connection.auth;
		}
	}
}

async function runRollback(
	args: Record<string, unknown>,
	blocked: string | null,
	sessionId: string | undefined,
): Promise<ToolResult> {
	if (blocked !== null) {
		return { kind: "error", message: `configure_pancode cannot rollback here: ${blocked}.` };
	}
	const changeId =
		typeof args.changeId === "string" && args.changeId.trim().length > 0 ? args.changeId.trim() : undefined;
	const entry = findRestorableSettingsChange(changeId);
	if (entry === null) {
		return {
			kind: "error",
			message:
				changeId !== undefined
					? `no restorable settings change with id ${changeId} in settings-changes.jsonl`
					: "no restorable settings change found in settings-changes.jsonl",
		};
	}
	if (entry.rolledBack) {
		return { kind: "error", message: `settings change ${entry.id} was already rolled back` };
	}
	const eligibilityError = validateRollbackEntry(entry);
	if (eligibilityError !== null) return { kind: "error", message: eligibilityError };
	try {
		const beforeRollback = readSettings();
		const touchedConnectionIds = new Set<string>();
		const touchedControls = new Set<string>();
		for (const key of [...Object.keys(entry.before), ...entry.absentBefore]) {
			if (key.startsWith("connections.")) {
				const id = key.split(".")[1];
				if (id) touchedConnectionIds.add(id);
			} else {
				touchedControls.add(key);
			}
		}
		const afterRollback = updateSettings((current) => {
			// Restore controls before dropping connections so references to removed connections clear first.
			for (const path of touchedControls) {
				if (entry.absentBefore.includes(path)) setAtPath(current, path, undefined);
				else if (Object.hasOwn(entry.before, path)) setAtPath(current, path, structuredClone(entry.before[path]));
			}
			for (const id of touchedConnectionIds) {
				const key = `connections.${id}`;
				const fields = Object.hasOwn(entry.before, key) ? (entry.before[key] as Record<string, unknown>) : undefined;
				restoreConnectionEntry(current, id, fields, entry.absentBefore);
			}
			return current;
		});
		const restoredPaths = [...[...touchedControls], ...[...touchedConnectionIds].map((id) => `connections.${id}`)];
		const restoredLines: string[] = [];
		const beforeDoc: Record<string, unknown> = {};
		const afterDoc: Record<string, unknown> = {};
		for (const path of touchedControls) {
			const prev = getAtPath(beforeRollback, path);
			const next = getAtPath(afterRollback, path);
			if (settingsValuesEqual(prev, next)) continue;
			restoredLines.push(...changedSettingLines(path, prev, next));
			if (prev !== undefined) setNestedValue(beforeDoc, path, prev);
			if (next !== undefined) setNestedValue(afterDoc, path, next);
		}
		for (const id of touchedConnectionIds) {
			const prev = beforeRollback.connections.find((c) => c.id === id);
			const next = afterRollback.connections.find((c) => c.id === id);
			if (settingsValuesEqual(prev, next)) continue;
			restoredLines.push(...changedSettingLines(`connections.${id}`, prev, next));
			if (prev !== undefined) setNestedValue(beforeDoc, `connections.${id}`, sanitizedConnectionDiffView(prev, next));
			if (next !== undefined) setNestedValue(afterDoc, `connections.${id}`, sanitizedConnectionDiffView(next, prev));
		}
		if (restoredLines.length === 0) {
			return {
				kind: "ok",
				output: `Saved settings already match the before snapshot of ${entry.id}; nothing to restore.`,
				details: { path: entry.path, paths: entry.paths, changeId: entry.id },
			};
		}
		const beforeYaml = Object.keys(beforeDoc).length > 0 ? renderYamlPreservingLayout(null, beforeDoc) : "";
		const afterYaml = Object.keys(afterDoc).length > 0 ? renderYamlPreservingLayout(null, afterDoc) : "";
		const diff = boundDiffText(
			createTwoFilesPatch("settings.yaml", "settings.yaml", beforeYaml, afterYaml, "before-rollback", "restored", {
				context: 3,
			}),
		);
		await recordRollbackEntry(entry, restoredLines, sessionId);
		return {
			kind: "ok",
			output: `Rolled back ${entry.path} (${entry.id}).\n${diff}\n${batchSettingEffect(restoredPaths)}`,
			details: { path: entry.path, paths: entry.paths, changeId: entry.id },
		};
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}
}

function changePath(change: ConfigurePancodeChange): string {
	return change.kind === "connection" ? `connections.${change.id}` : change.path;
}

function valueAt(settings: Readonly<PancodeSettings>, change: ConfigurePancodeChange): unknown {
	return change.kind === "connection"
		? settings.connections.find((connection) => connection.id === change.id)
		: getAtPath(settings, change.path);
}

function snapshotKey(settings: Readonly<PancodeSettings>, changes: ReadonlyArray<ConfigurePancodeChange>): string {
	const values: Array<[string, unknown]> = changes.map((change) => [changePath(change), valueAt(settings, change)]);
	if (changes.some((change) => change.kind === "control" && change.path === "chat.connection")) {
		values.push(["chat.model", settings.chat.model]);
	}
	return JSON.stringify(values);
}

function applyChange(settings: PancodeSettings, change: ConfigurePancodeChange): void {
	if (change.kind === "control") {
		applyControlValue(settings, change.path, change.value, settingsRuntimeFacts());
		return;
	}
	const index = settings.connections.findIndex((connection) => connection.id === change.id);
	if (index < 0) settings.connections.push(structuredClone(change.connection));
	else settings.connections[index] = structuredClone(change.connection);
}

/** The connection a `connections.<id>` path names: a saved id as written, or a new id without dots. */
function connectionIdOf(saved: PancodeSettings, path: string): { id: string } | { error: string } | null {
	if (!path.startsWith("connections.")) return null;
	const id = path.slice("connections.".length);
	if (saved.connections.some((connection) => connection.id === id)) return { id };
	if (CONNECTION_PATH.test(path)) return { id };
	return {
		error: `path ${JSON.stringify(path)} names no connection; use connections.<id> with a JSON object value, for example connections.gw with {"url":"http://host:4000/v1"}`,
	};
}

function buildChange(
	candidate: PancodeSettings,
	path: string,
	value: string,
): { change: ConfigurePancodeChange } | { error: string } {
	const connectionId = connectionIdOf(candidate, path);
	if (connectionId !== null && "error" in connectionId) return connectionId;
	if (connectionId !== null) {
		const merged = mergeConnection(
			candidate.connections.find((connection) => connection.id === connectionId.id),
			connectionId.id,
			value,
		);
		if ("error" in merged) return merged;
		const change: ConfigurePancodeChange = {
			kind: "connection",
			id: connectionId.id,
			connection: merged.connection,
			patchedKeys: merged.patchedKeys,
		};
		applyChange(candidate, change);
		return { change };
	}
	if (!eligiblePath(path)) {
		return {
			error:
				"this setting cannot be changed through configure_pancode; autonomy, confinement, sandbox, permissions, trust, credentials and integrations are changed only by the operator through /settings or pancode configure",
		};
	}
	const change: ConfigurePancodeChange = { kind: "control", path, value };
	applyChange(candidate, change);
	return { change };
}

/**
 * The connection a `connections.<id>` proposal saves: the model's fields over the
 * saved connection, so fields it may not touch (pricing, cache, lifecycle,
 * concurrency, trust, runtime sub-config) survive unchanged.
 */
function mergeConnection(
	existing: ConnectionDescriptor | undefined,
	id: string,
	value: string,
): { connection: ConnectionDescriptor; patchedKeys: string[] } | { error: string } {
	let patch: unknown;
	try {
		patch = JSON.parse(value);
	} catch {
		return {
			error: 'a connections.<id> value is a JSON object, for example {"runtime":"litellm","url":"http://host:4000"}',
		};
	}
	if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
		return { error: "a connections.<id> value is a JSON object" };
	}
	const fields = patch as Record<string, unknown>;
	const refused = Object.keys(fields).filter((key) => !CONNECTION_FIELDS.has(key));
	if (refused.length > 0) {
		return {
			error: `configure_pancode cannot set ${refused.map((key) => `connections.${id}.${key}`).join(", ")}; it may set runtime, url, defaultModel, wireModels, modelRouter, capabilities, auth.apiKeyEnvVar and auth.oauthProfile. Pricing, lifecycle, concurrency, trust and runtime sub-settings are the operator's.`,
		};
	}
	const connection: ConnectionDescriptor = existing ? structuredClone(existing) : { id, runtime: "" };
	if ("runtime" in fields) {
		if (typeof fields.runtime !== "string" || findBuiltinRuntimeBootMetadata(fields.runtime) === null) {
			return {
				error: `unknown runtime ${JSON.stringify(fields.runtime)}; pancode configure --list names the runtimes`,
			};
		}
		connection.runtime = fields.runtime;
	}
	if (connection.runtime === "") return { error: `a new connection needs a runtime, for example {"runtime":"litellm"}` };
	if ("url" in fields) {
		const url = fields.url;
		if (typeof url !== "string") return { error: "url is a string" };
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return { error: `url ${JSON.stringify(url)} is not a URL` };
		}
		if (parsed.username !== "" || parsed.password !== "") {
			return { error: "the url must not carry credentials; name the key's environment variable in auth.apiKeyEnvVar" };
		}
		if ([...parsed.searchParams.keys()].some((key) => SECRET_QUERY.test(key))) {
			return { error: "the url must not carry a key or token in its query" };
		}
		connection.url = url;
	}
	for (const key of ["defaultModel"] as const) {
		if (key in fields) {
			if (typeof fields[key] !== "string" || fields[key] === "") return { error: `${key} is a non-empty string` };
			connection[key] = fields[key] as string;
		}
	}
	if ("wireModels" in fields) {
		const models = fields.wireModels;
		if (!Array.isArray(models) || !models.every((model) => typeof model === "string")) {
			return { error: "wireModels is an array of model id strings" };
		}
		connection.wireModels = [...(models as string[])];
	}
	if ("modelRouter" in fields) {
		if (typeof fields.modelRouter !== "boolean") return { error: "modelRouter is true or false" };
		connection.modelRouter = fields.modelRouter;
	}
	if ("capabilities" in fields) {
		const capabilities = fields.capabilities;
		if (capabilities === null || typeof capabilities !== "object" || Array.isArray(capabilities)) {
			return { error: "capabilities is a JSON object" };
		}
		connection.capabilities = {
			...(connection.capabilities ?? {}),
			...(capabilities as ConnectionDescriptor["capabilities"]),
		};
	}
	if ("auth" in fields) {
		const auth = fields.auth;
		if (auth === null || typeof auth !== "object" || Array.isArray(auth)) return { error: "auth is a JSON object" };
		const entries = auth as Record<string, unknown>;
		const extra = Object.keys(entries).filter((key) => !CONNECTION_AUTH_FIELDS.has(key));
		if (extra.length > 0) {
			return {
				error: `configure_pancode never stores credentials; auth may name only apiKeyEnvVar (an environment variable NAME) or oauthProfile. The operator stores a key with pancode auth login ${id}.`,
			};
		}
		const next = { ...(connection.auth ?? {}) };
		if ("apiKeyEnvVar" in entries) {
			if (typeof entries.apiKeyEnvVar !== "string" || !ENV_NAME.test(entries.apiKeyEnvVar)) {
				return {
					error: "auth.apiKeyEnvVar is the NAME of an environment variable, such as LITELLM_API_KEY, never the key",
				};
			}
			next.apiKeyEnvVar = entries.apiKeyEnvVar;
		}
		if ("oauthProfile" in entries) {
			if (typeof entries.oauthProfile !== "string" || !/^[\w.@-]{1,128}$/u.test(entries.oauthProfile)) {
				return { error: "auth.oauthProfile is a profile name" };
			}
			next.oauthProfile = entries.oauthProfile;
		}
		connection.auth = next;
	}
	return { connection, patchedKeys: Object.keys(fields) };
}

function captureBeforeSnapshot(
	saved: Readonly<PancodeSettings>,
	candidate: Readonly<PancodeSettings>,
	changes: ReadonlyArray<ConfigurePancodeChange>,
): { beforeSnapshot: Record<string, unknown>; absentBefore: string[] } {
	const beforeSnapshot: Record<string, unknown> = {};
	const absentBefore: string[] = [];
	const explicitPaths = new Set(changes.map(changePath));
	for (const change of changes) {
		if (change.kind === "control") {
			const before = getAtPath(saved, change.path);
			if (before === undefined) absentBefore.push(change.path);
			else beforeSnapshot[change.path] = structuredClone(before);
			if (
				change.path === "chat.connection" &&
				saved.chat.model !== candidate.chat.model &&
				!explicitPaths.has("chat.model")
			) {
				beforeSnapshot["chat.model"] = saved.chat.model;
			}
			continue;
		}
		const connKey = `connections.${change.id}`;
		const existing = saved.connections.find((connection) => connection.id === change.id);
		if (existing === undefined) {
			absentBefore.push(connKey);
			continue;
		}
		const savedFields: Record<string, unknown> = {};
		for (const key of change.patchedKeys) {
			if (!CONNECTION_FIELDS.has(key)) continue;
			if (key === "auth") {
				if (existing.auth === undefined) {
					absentBefore.push(`${connKey}.auth`);
				} else {
					const authBefore: Record<string, unknown> = {};
					for (const authKey of CONNECTION_AUTH_FIELDS) {
						const prevAuthVal = (existing.auth as Record<string, unknown>)[authKey];
						const nextAuthVal = (change.connection.auth as Record<string, unknown> | undefined)?.[authKey];
						if (settingsValuesEqual(prevAuthVal, nextAuthVal)) continue;
						if (prevAuthVal === undefined) absentBefore.push(`${connKey}.auth.${authKey}`);
						else authBefore[authKey] = structuredClone(prevAuthVal);
					}
					if (Object.keys(authBefore).length > 0) savedFields.auth = authBefore;
				}
				continue;
			}
			const prevVal = (existing as unknown as Record<string, unknown>)[key];
			if (prevVal === undefined) absentBefore.push(`${connKey}.${key}`);
			else savedFields[key] = structuredClone(prevVal);
		}
		if (Object.keys(savedFields).length > 0) beforeSnapshot[connKey] = savedFields;
	}
	return { beforeSnapshot, absentBefore };
}

/** What the operator runs when PanCode may only propose. */
function operatorSteps(changes: ReadonlyArray<ConfigurePancodeChange>): string {
	const steps: string[] = [];
	for (const change of changes) {
		if (change.kind === "connection") {
			const connection = change.connection;
			const flags = [
				`--id ${connection.id}`,
				`--runtime ${connection.runtime}`,
				...(connection.url ? [`--url ${connection.url}`] : []),
				...(connection.defaultModel ? [`--model ${connection.defaultModel}`] : []),
				...(connection.auth?.apiKeyEnvVar ? [`--api-key-env ${connection.auth.apiKeyEnvVar}`] : []),
				...(connection.modelRouter ? ["--model-router"] : []),
			];
			steps.push(
				`run \`pancode configure ${flags.join(" ")}\`, or open /settings in an interactive PanCode session at autonomy default and ask Panos to apply this proposal there. A key is stored by the operator with \`pancode auth login ${connection.id}\`.`,
			);
		} else {
			steps.push(
				`open /settings in an interactive PanCode session and set ${change.path}, or ask Panos there at autonomy default to apply this proposal, or edit it with \`pancode configure --edit\`.`,
			);
		}
	}
	return `Operator steps: ${steps.join(" ")}`;
}

async function recordSettingsChange(proposal: ConfigurePancodeProposal, sessionId: string | undefined): Promise<void> {
	try {
		const line = {
			id: proposal.id,
			at: new Date().toISOString(),
			source: "configure_pancode",
			...(sessionId !== undefined ? { sessionId } : {}),
			path: proposal.path,
			paths: proposal.paths,
			changes: proposal.summaryLines,
			before: proposal.beforeSnapshot,
			...(proposal.absentBefore.length > 0 ? { absentBefore: proposal.absentBefore } : {}),
		};
		await appendFile(join(pancodeStateDir(), "settings-changes.jsonl"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
	} catch {
		// The save already landed and the approval is journaled; the log is a convenience.
	}
}

async function recordRollbackEntry(
	target: SettingsChangeLogEntry,
	restoredLines: ReadonlyArray<string>,
	sessionId: string | undefined,
): Promise<void> {
	try {
		const line = {
			id: randomUUID(),
			at: new Date().toISOString(),
			source: "configure_pancode",
			action: "rollback",
			rolledBackId: target.id,
			...(sessionId !== undefined ? { sessionId } : {}),
			path: target.path,
			paths: target.paths,
			changes: restoredLines,
		};
		await appendFile(join(pancodeStateDir(), "settings-changes.jsonl"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
	} catch {
		// The rollback already landed; the log is a convenience.
	}
}

function savedSettingEffect(path: string): string {
	if (path.startsWith("connections."))
		return "New sessions and dispatches see the connection; switch a running chat with /model or /settings models.";
	if (isRoutingPath(path))
		return "This session keeps its current routing. Exit and start a new PanCode session to use the saved routing.";
	switch (settingsChangeKind(path)) {
		case "hotReload":
			return "The running session picks this up automatically after the settings watcher reads the save.";
		case "nextTurn":
			return "After the settings watcher reads the save, this applies to the next request or dispatch; running workers keep their current settings.";
		case "restartRequired":
			return "Exit and start a new PanCode session to apply this setting.";
	}
}

function batchSettingEffect(paths: ReadonlyArray<string>): string {
	if (paths.length === 1 && paths[0] !== undefined) return savedSettingEffect(paths[0]);
	if (paths.some((path) => !path.startsWith("connections.") && settingsChangeKind(path) === "restartRequired")) {
		return "Exit and start a new PanCode session to apply all saved settings.";
	}
	if (paths.some(isRoutingPath)) {
		return "This session keeps its current routing. Exit and start a new PanCode session to use the saved routing.";
	}
	if (paths.some((path) => path.startsWith("connections."))) {
		return "New sessions and dispatches see the updated connections; switch a running chat with /model or /settings models.";
	}
	if (paths.some((path) => settingsChangeKind(path) === "nextTurn")) {
		return "After the settings watcher reads the save, these changes apply to the next request or dispatch; running workers keep their current settings.";
	}
	return "The running session picks these changes up automatically after the settings watcher reads the save.";
}

function buildSummaryLines(
	saved: Readonly<PancodeSettings>,
	candidate: Readonly<PancodeSettings>,
	changes: ReadonlyArray<ConfigurePancodeChange>,
): string[] {
	const lines: string[] = [];
	const explicitPaths = new Set(changes.map(changePath));
	for (const change of changes) {
		const path = changePath(change);
		lines.push(...changedSettingLines(path, valueAt(saved, change), valueAt(candidate, change)));
		if (
			change.kind === "control" &&
			change.path === "chat.connection" &&
			saved.chat.model !== candidate.chat.model &&
			!explicitPaths.has("chat.model")
		) {
			lines.push(`chat.model: ${formatControlValue(saved.chat.model)} → ${formatControlValue(candidate.chat.model)}`);
		}
	}
	return lines;
}

function setNestedValue(target: Record<string, unknown>, path: string, value: unknown): void {
	const parts = path.split(".");
	let cursor: Record<string, unknown> = target;
	for (let i = 0; i < parts.length - 1; i += 1) {
		const key = parts[i] as string;
		const existing = cursor[key];
		if (!isRecord(existing)) {
			const next: Record<string, unknown> = {};
			cursor[key] = next;
			cursor = next;
		} else {
			cursor = existing;
		}
	}
	cursor[parts[parts.length - 1] as string] = structuredClone(value);
}

function sanitizedConnectionDiffView(
	primary: ConnectionDescriptor,
	other: ConnectionDescriptor | undefined,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of CONNECTION_FIELDS) {
		const a = (primary as unknown as Record<string, unknown>)[key];
		const b = other ? (other as unknown as Record<string, unknown>)[key] : undefined;
		if (settingsValuesEqual(a, b) || a === undefined) continue;
		if (key === "auth" && isRecord(a)) {
			const authOut: Record<string, unknown> = {};
			for (const authKey of CONNECTION_AUTH_FIELDS) {
				if (authKey in a) authOut[authKey] = a[authKey];
			}
			if (Object.keys(authOut).length > 0) out.auth = authOut;
		} else {
			out[key] = a;
		}
	}
	return out;
}

function addChangedLeavesToDiffDocs(
	path: string,
	before: unknown,
	after: unknown,
	beforeDoc: Record<string, unknown>,
	afterDoc: Record<string, unknown>,
): void {
	if (settingsValuesEqual(before, after)) return;
	if (isRecord(before) || isRecord(after)) {
		const oldMap = isRecord(before) ? before : {};
		const newMap = isRecord(after) ? after : {};
		for (const key of new Set([...Object.keys(oldMap), ...Object.keys(newMap)])) {
			addChangedLeavesToDiffDocs(`${path}.${key}`, oldMap[key], newMap[key], beforeDoc, afterDoc);
		}
		return;
	}
	if (before !== undefined) setNestedValue(beforeDoc, path, before);
	if (after !== undefined) setNestedValue(afterDoc, path, after);
}

function buildBatchUnifiedDiff(
	saved: Readonly<PancodeSettings>,
	candidate: Readonly<PancodeSettings>,
	changes: ReadonlyArray<ConfigurePancodeChange>,
): string {
	const beforeDoc: Record<string, unknown> = {};
	const afterDoc: Record<string, unknown> = {};
	const explicitPaths = new Set(changes.map(changePath));
	for (const change of changes) {
		if (change.kind === "connection") {
			const prev = saved.connections.find((c) => c.id === change.id);
			const next = candidate.connections.find((c) => c.id === change.id);
			if (settingsValuesEqual(prev, next)) continue;
			if (prev !== undefined)
				setNestedValue(beforeDoc, `connections.${change.id}`, sanitizedConnectionDiffView(prev, next));
			if (next !== undefined)
				setNestedValue(afterDoc, `connections.${change.id}`, sanitizedConnectionDiffView(next, prev));
			continue;
		}
		addChangedLeavesToDiffDocs(
			change.path,
			getAtPath(saved, change.path),
			getAtPath(candidate, change.path),
			beforeDoc,
			afterDoc,
		);
		if (
			change.path === "chat.connection" &&
			saved.chat.model !== candidate.chat.model &&
			!explicitPaths.has("chat.model")
		) {
			addChangedLeavesToDiffDocs("chat.model", saved.chat.model, candidate.chat.model, beforeDoc, afterDoc);
		}
	}
	const beforeYaml = Object.keys(beforeDoc).length > 0 ? renderYamlPreservingLayout(null, beforeDoc) : "";
	const afterYaml = Object.keys(afterDoc).length > 0 ? renderYamlPreservingLayout(null, afterDoc) : "";
	return boundDiffText(
		createTwoFilesPatch("settings.yaml", "settings.yaml", beforeYaml, afterYaml, "before", "after", { context: 3 }),
	);
}

function boundDiffText(diff: string): string {
	const rawLines = diff.trimEnd().split("\n");
	const visible = rawLines.slice(0, 40).map((line) => {
		const match = /^([ +-]*)([\s\S]*)$/u.exec(line);
		const prefix = match?.[1] ?? "";
		const body = match?.[2] ?? line;
		const clean = `${prefix}${body.length > 0 ? sanitizeCallTargetText(body) : ""}`;
		return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
	});
	if (rawLines.length > visible.length) visible.push(`… ${rawLines.length - visible.length} more diff lines`);
	return visible.join("\n");
}

function changedSettingLines(path: string, before: unknown, after: unknown): string[] {
	if (JSON.stringify(before) === JSON.stringify(after)) return [];
	const objectMap = (value: unknown): Record<string, unknown> | null =>
		value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
	const oldMap = objectMap(before);
	const newMap = objectMap(after);
	if (oldMap || newMap) {
		const keys = new Set([...Object.keys(oldMap ?? {}), ...Object.keys(newMap ?? {})]);
		return [...keys].flatMap((key) => changedSettingLines(`${path}.${key}`, oldMap?.[key], newMap?.[key]));
	}
	return [
		after === undefined
			? `${path}: (removed)`
			: before === undefined
				? `${path}: ${formatControlValue(after, path)}`
				: `${path}: ${formatControlValue(before, path)} → ${formatControlValue(after, path)}`,
	];
}

function boundedSettingPreview(lines: string[]): string {
	const visible = lines.slice(0, 20).map((line) => {
		const clean = sanitizeCallTargetText(line);
		return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
	});
	if (lines.length > visible.length) visible.push(`… ${lines.length - visible.length} more changed values`);
	return visible.join("\n");
}
