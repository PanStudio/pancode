// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { type PancodeSettings, readSettings, updateSettings } from "../core/config.js";
import { findBuiltinRuntimeBootMetadata } from "../core/runtimes/boot-manifest.js";
import { getAtPath, isRoutingPath } from "../core/session-routing.js";
import { settingsChangeKind } from "../core/settings-change-kind.js";
import { applyControlValue, formatControlValue, settingControl } from "../core/settings-controls.js";
import { validateSettings } from "../core/settings-validate.js";
import { pancodeStateDir } from "../core/xdg.js";
import { guidanceForSettings, renderGuidance } from "../domains/prompts/runtime-guidance.js";
import { settingsRuntimeFacts } from "../domains/providers/settings-facts.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import { isFleetRoutingPath, ROUTING_PIN_HINT } from "../domains/safety/routing-settings.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import {
	type ConfigurePancodeChange,
	type ConfigurePancodeDeps,
	type ConfigurePancodeProposal,
	type ConfigurePancodeState,
	configurePancodeApplyRefusal,
} from "./configure-pancode.js";
import type { ToolSurface } from "./lazy-tool.js";
import type { ToolSpec } from "./tool-spec.js";

/**
 * Settings the model may propose. Safety, permissions, autonomy, trust,
 * integrations, telemetry, keybindings and auto-update stay with the operator.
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
const ELIGIBLE_PREFIXES = ["chat.retry.", "fleet.default.", "fleet.limits.", "fleet.retry."] as const;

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
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const SECRET_QUERY = /key|token|secret|password|passwd|sig|auth/iu;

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
			const inputValue = typeof args.value === "string" ? args.value.trim() : undefined;
			if (path === "safety.autonomy" || state.pending?.path === "safety.autonomy") {
				return {
					kind: "error",
					message: "autonomy is changed only by the operator through /settings, pancode configure, or --autonomy",
				};
			}
			const blocked = refusal(options?.turnConstraints?.readOnly === true);
			if (args.action === "preview") {
				if (path === undefined || inputValue === undefined) {
					return { kind: "error", message: "preview requires path and value strings" };
				}
				if (Buffer.byteLength(inputValue, "utf8") > 8192) {
					return { kind: "error", message: "settings value exceeds 8192 bytes" };
				}
				try {
					const saved = readSettings();
					const built = buildChange(saved, path, inputValue);
					if ("error" in built) return { kind: "error", message: built.error };
					const { change, candidate } = built;
					const valuePath = changePath(change);
					const before = JSON.stringify(valueAt(saved, change));
					const after = JSON.stringify(valueAt(candidate, change));
					if (before === after) return { kind: "ok", output: `${path} already has the requested value; nothing to apply.` };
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
					const affected = changedSettingLines(valuePath, valueAt(saved, change), valueAt(candidate, change));
					if (path === "chat.connection" && saved.chat.model !== candidate.chat.model) {
						affected.push(
							`chat.model: ${formatControlValue(saved.chat.model)} → ${formatControlValue(candidate.chat.model)}`,
						);
					}
					const preview = boundedSettingPreview(affected);
					const routing = isFleetRoutingPath(valuePath) ? ` ${ROUTING_PIN_HINT}` : "";
					if (blocked !== null) {
						state.pending = null;
						return {
							kind: "ok",
							output: `Proposed saved settings change (not applied: ${blocked}):\n${preview}\n\n${operatorSteps(change)}\nShow the operator this diff and these steps; do not try to apply it another way.${routing}${renderGuidance(guidanceForSettings())}`,
						};
					}
					state.pending = {
						id: randomUUID(),
						path: valuePath,
						change,
						before,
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
			if (Date.now() > proposal.expiresAt)
				return { kind: "error", message: "settings proposal expired; preview it again" };
			try {
				if (JSON.stringify(valueAt(readSettings(), proposal.change)) !== proposal.before) {
					return { kind: "error", message: "saved setting changed since preview; preview it again" };
				}
				updateSettings((current) => {
					if (JSON.stringify(valueAt(current, proposal.change)) !== proposal.before) {
						throw new Error("saved setting changed during approval; preview it again");
					}
					applyChange(current, proposal.change);
					return current;
				});
				await recordSettingsChange(proposal, options?.sessionId);
				return {
					kind: "ok",
					output: `Saved ${proposal.path}. ${savedSettingEffect(proposal.path)}`,
					// The apply call carries only the proposal id; the transcript row names the setting from this.
					details: { path: proposal.path },
				};
			} catch (error) {
				return { kind: "error", message: error instanceof Error ? error.message : String(error) };
			}
		},
	};
}

function changePath(change: ConfigurePancodeChange): string {
	return change.kind === "connection" ? `connections.${change.id}` : change.path;
}

function valueAt(settings: Readonly<PancodeSettings>, change: ConfigurePancodeChange): unknown {
	return change.kind === "connection"
		? settings.connections.find((connection) => connection.id === change.id)
		: getAtPath(settings, change.path);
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
	saved: PancodeSettings,
	path: string,
	value: string,
): { change: ConfigurePancodeChange; candidate: PancodeSettings } | { error: string } {
	const connectionId = connectionIdOf(saved, path);
	if (connectionId !== null && "error" in connectionId) return connectionId;
	if (connectionId !== null) {
		const merged = mergeConnection(
			saved.connections.find((connection) => connection.id === connectionId.id),
			connectionId.id,
			value,
		);
		if ("error" in merged) return merged;
		const change: ConfigurePancodeChange = { kind: "connection", id: connectionId.id, connection: merged.connection };
		const candidate = structuredClone(saved);
		applyChange(candidate, change);
		return { change, candidate };
	}
	if (!eligiblePath(path)) {
		return {
			error:
				"this setting cannot be changed through configure_pancode; safety, permissions, autonomy, trust, credentials and integrations are changed only by the operator through /settings or pancode configure",
		};
	}
	const change: ConfigurePancodeChange = { kind: "control", path, value };
	const candidate = structuredClone(saved);
	applyChange(candidate, change);
	return { change, candidate };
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
): { connection: ConnectionDescriptor } | { error: string } {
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
		const extra = Object.keys(entries).filter((key) => key !== "apiKeyEnvVar" && key !== "oauthProfile");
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
	return { connection };
}

/** What the operator runs when PanCode may only propose. */
function operatorSteps(change: ConfigurePancodeChange): string {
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
		return `Operator steps: run \`pancode configure ${flags.join(" ")}\`, or open /settings in an interactive PanCode session at autonomy default and ask Panos to apply this proposal there. A key is stored by the operator with \`pancode auth login ${connection.id}\`.`;
	}
	return `Operator steps: open /settings in an interactive PanCode session and set ${change.path}, or ask Panos there at autonomy default to apply this proposal, or edit it with \`pancode configure --edit\`.`;
}

async function recordSettingsChange(proposal: ConfigurePancodeProposal, sessionId: string | undefined): Promise<void> {
	try {
		const line = {
			at: new Date().toISOString(),
			source: "configure_pancode",
			...(sessionId !== undefined ? { sessionId } : {}),
			path: proposal.path,
			changes: proposal.preview.split("\n"),
		};
		await appendFile(join(pancodeStateDir(), "settings-changes.jsonl"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
	} catch {
		// The save already landed and the approval is journaled; the log is a convenience.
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
