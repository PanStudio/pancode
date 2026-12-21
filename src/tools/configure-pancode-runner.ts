// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { createTwoFilesPatch } from "diff";
import type { PancodeSettings, SettingsMutator } from "../core/config.js";
import { settingsValuesEqual } from "../core/config.js";
import { plainHttpWarning } from "../core/plaintext-transport-warning.js";
import { pancodeProjectRoot } from "../core/project-root.js";
import { type RouteEntryValue, setRoute } from "../core/route-layers.js";
import { parseRouteTable } from "../core/routes.js";
import { findBuiltinRuntimeBootMetadata } from "../core/runtimes/boot-manifest.js";
import { getAtPath, isRoutingPath, setAtPath, settingPathKeys } from "../core/session-routing.js";
import { applyControlValue, formatControlValue, routeKeyOf, settingControl } from "../core/settings-controls.js";
import { parseSettingsText, readSettingsText } from "../core/settings-document.js";
import {
	readStrictLayeredSettings,
	updateLayeredSettings,
	updateProjectLocalSettings,
	writeProjectLocalRoutes,
	writeUserRoutes,
} from "../core/settings-layers.js";
import { settingsChangeKind } from "../core/settings-schema.js";
import { validateSettings } from "../core/settings-validate.js";
import { isRecord } from "../core/type-guards.js";
import type { DiffDocument } from "../core/views/diff-model.js";
import { pancodeStateDir } from "../core/xdg.js";
import { renderYamlPreservingLayout } from "../core/yaml-preserve.js";
import { guidanceForSettings, renderGuidance } from "../domains/prompts/runtime-guidance.js";
import { settingsRuntimeFacts } from "../domains/providers/settings-facts.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import { isFleetRoutingPath, ROUTING_PIN_HINT } from "../domains/safety/routing-settings.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import type {
	ConfigurePancodeChange,
	ConfigurePancodeDeps,
	ConfigurePancodeScope,
	ConfigurePancodeState,
	SettingsChangeLogEntry,
} from "./configure-pancode.js";
import {
	boundPreviewLines,
	CONFIGURE_PANCODE_SCOPES,
	CONNECTION_AUTH_FIELDS,
	CONNECTION_FIELDS,
	CONNECTION_PATH,
	configurePancodeApplyRefusal,
	findRestorableSettingsChange,
	isEligibleSettingPath,
	liveRouteNeedsApproval,
	validateConnectionPatchFields,
	validateRollbackEntry,
} from "./configure-pancode.js";
import { generateDiffDocument } from "./diff-engine.js";
import type { ToolSurface } from "./lazy-tool.js";
import type { ToolResult } from "./tool-spec.js";

const MAX_BATCH_CHANGES = 25;
const MAX_VALUE_BYTES = 8192;
const AUTONOMY_REFUSAL = "autonomy is changed only by the operator through /settings, pancode configure, or --autonomy";

type PendingProposal = NonNullable<ConfigurePancodeState["pending"]>;
const pendingDiffDocs = new WeakMap<PendingProposal, DiffDocument>();

function eligiblePath(path: string): boolean {
	return isEligibleSettingPath(path) && settingControl(path) !== undefined;
}

interface RawChangeRequest {
	path: string;
	value: string;
}

function parseScope(args: Record<string, unknown>): ConfigurePancodeScope | { error: string } {
	if (args.scope === undefined) return "user";
	if (typeof args.scope !== "string" || !(CONFIGURE_PANCODE_SCOPES as readonly string[]).includes(args.scope)) {
		return { error: `scope must be one of ${CONFIGURE_PANCODE_SCOPES.join(", ")}` };
	}
	return args.scope as ConfigurePancodeScope;
}

function validatePathsForScope(scope: ConfigurePancodeScope, paths: ReadonlyArray<string>): string | null {
	if (scope === "session" || scope === "thread") {
		const bad = paths.find((p) => routeKeyOf(p) === null);
		return bad !== undefined
			? `scope "${scope}" only accepts routes.<key> paths (for example routes.reviewer or routes.use); use scope "project" or "user" for ${bad}`
			: null;
	}
	if (scope === "project") {
		const bad = paths.find((p) => routeKeyOf(p) === null && p !== "routes" && p !== "routeSets");
		return bad !== undefined
			? `scope "project" only accepts routes, routes.<key>, or routeSets; use scope "user" for ${bad}`
			: null;
	}
	return null;
}

function parseRouteWriteValue(key: string, raw: string): { value: RouteEntryValue | null } | { error: string } {
	const trimmed = raw.trim();
	if (trimmed === "") return { value: null };
	let value: unknown = trimmed;
	if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
		try {
			value = JSON.parse(trimmed);
		} catch (error) {
			return { error: `invalid JSON for routes.${key}: ${error instanceof Error ? error.message : String(error)}` };
		}
	}
	const issue = parseRouteTable({ [key]: value }).issues[0];
	return issue ? { error: issue.message } : { value: value as RouteEntryValue };
}

function readScopeBase(
	scope: "project" | "user",
	cwd: string,
	readSaved: () => Readonly<PancodeSettings>,
): Readonly<PancodeSettings> {
	const saved = readSaved();
	if (scope === "user") return saved;
	const base = structuredClone(saved) as PancodeSettings;
	base.routes = {};
	base.routeSets = {};
	const localFile = join(
		pancodeProjectRoot(cwd, "settings.yaml", "settings.local.yaml"),
		".pancode",
		"settings.local.yaml",
	);
	const read = readSettingsText(localFile);
	if (read.kind === "ok") {
		const parsed = parseSettingsText(localFile, read.text);
		if (parsed.kind === "parsed" && isRecord(parsed.document)) {
			if (isRecord(parsed.document.routes))
				base.routes = structuredClone(parsed.document.routes) as PancodeSettings["routes"];
			if (isRecord(parsed.document.routeSets))
				base.routeSets = structuredClone(parsed.document.routeSets) as PancodeSettings["routeSets"];
		}
	}
	return base;
}

function clearShadowingSessionRoutes(paths: ReadonlyArray<string>, cwd: string): void {
	for (const path of paths) {
		const key = routeKeyOf(path);
		if (key === null) continue;
		try {
			setRoute("session", key, null, { cwd });
		} catch {
			// Outside a running session there is no session route layer to clear.
		}
	}
}

function formatRouteVal(value: RouteEntryValue): string {
	return typeof value === "string" ? value : JSON.stringify(value);
}

/** Why the effective settings cannot take these live routes: an unknown connection, route set or agent. */
function liveRouteProblem(
	settings: Readonly<PancodeSettings>,
	entries: ReadonlyArray<{ key: string; value: RouteEntryValue | null }>,
): string | null {
	const routes = Object.fromEntries(entries.flatMap(({ key, value }) => (value === null ? [] : [[key, value]])));
	if (Object.keys(routes).length === 0) return null;
	const issue = validateSettings({ ...JSON.parse(JSON.stringify(settings)), routes }).issues.find(
		(candidate) => candidate.path === "routes" || candidate.path.startsWith("routes."),
	);
	return issue === undefined ? null : `${issue.path}: ${issue.message}`;
}

function runLiveRoute(
	action: unknown,
	scope: "session" | "thread",
	cwd: string,
	args: Record<string, unknown>,
	state: ConfigurePancodeState,
	readOnly: boolean,
	blocked: string | null,
	readSaved: () => Readonly<PancodeSettings>,
): ToolResult {
	if (readOnly && action !== "preview") {
		return { kind: "error", message: `configure_pancode cannot modify ${scope} routes: this run is read-only.` };
	}
	let requests: RawChangeRequest[];
	if (action === "rollback") {
		const rawPaths = [
			...(typeof args.path === "string" && args.path.trim() ? [args.path.trim()] : []),
			...(Array.isArray(args.changes)
				? args.changes.flatMap((c) => (isRecord(c) && typeof c.path === "string" && c.path.trim() ? [c.path.trim()] : []))
				: []),
		];
		if (rawPaths.length === 0)
			return { kind: "error", message: `clearing a ${scope} route requires path="routes.<key>"` };
		requests = rawPaths.map((path) => ({ path, value: "" }));
	} else if (action === "apply" && typeof args.proposalId === "string" && state.pending?.id === args.proposalId) {
		if (state.pending.scope !== scope) {
			return {
				kind: "error",
				message: `proposal ${args.proposalId} was previewed for scope "${state.pending.scope}", not "${scope}"`,
			};
		}
		const proposal = state.pending;
		state.pending = null;
		if (Date.now() > proposal.expiresAt)
			return { kind: "error", message: "route proposal expired; preview or apply again" };
		requests = proposal.changes
			.filter((c): c is Extract<ConfigurePancodeChange, { kind: "control" }> => c.kind === "control")
			.map(({ path, value }) => ({ path, value }));
	} else {
		const parsed = parsePreviewRequests(args);
		if ("error" in parsed) return { kind: "error", message: parsed.error };
		requests = parsed.requests;
	}

	const paths = requests.map((r) => r.path);
	const scopeErr = validatePathsForScope(scope, paths);
	if (scopeErr !== null) return { kind: "error", message: scopeErr };
	const entries: Array<{ path: string; key: string; value: RouteEntryValue | null }> = [];
	for (const req of requests) {
		const key = routeKeyOf(req.path) as string;
		const parsedVal = parseRouteWriteValue(key, req.value);
		if ("error" in parsedVal) return { kind: "error", message: parsedVal.error };
		entries.push({ path: req.path, key, value: parsedVal.value });
	}
	const label = paths.length === 1 ? (paths[0] as string) : `${paths.length} routes`;
	try {
		const problem = liveRouteProblem(readSaved(), entries);
		if (problem !== null) return { kind: "error", message: problem };
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}
	// Nobody can answer the approval card here, so the routes it guards are only proposed.
	const guarded = blocked === null ? [] : paths.filter((path) => liveRouteNeedsApproval(scope, path));

	if (action === "preview") {
		const summaryLines = entries.map(({ path, value }) =>
			value === null ? `${path}: (clear at ${scope} scope)` : `${path}: ${formatRouteVal(value)} (${scope} scope)`,
		);
		const preview = boundPreviewLines(summaryLines, 20, "more route changes");
		if (blocked !== null && (readOnly || guarded.length > 0)) {
			state.pending = null;
			return { kind: "ok", output: `Proposed ${scope} route change (not applied: ${blocked}):\n${preview}` };
		}
		state.pending = {
			id: randomUUID(),
			scope,
			cwd,
			path: label,
			paths,
			changes: requests.map(({ path, value }) => ({ kind: "control", path, value })),
			beforeKey: "",
			beforeSnapshot: {},
			absentBefore: [],
			summaryLines,
			preview,
			expiresAt: Date.now() + 10 * 60_000,
		};
		return {
			kind: "ok",
			output: `Live ${scope} route change (settings files untouched):\n${preview}\n\nCall configure_pancode(action="apply", scope="${scope}", proposalId="${state.pending.id}") or apply directly with scope="${scope}", path and value.`,
		};
	}

	if (guarded.length > 0) {
		return {
			kind: "error",
			message: `configure_pancode cannot change ${guarded.join(", ")} at ${scope} scope: ${blocked}. The operator sets these with --route <role>=<target> when starting the run, or in the settings files.`,
		};
	}
	try {
		for (const { key, value } of entries) setRoute(scope, key, value, { cwd });
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}
	const output =
		action === "rollback"
			? `Cleared ${paths.join(", ")} at ${scope} scope (live; settings files untouched).`
			: `Applied at ${scope} scope (live; settings files untouched): ${entries
					.map(({ path, value }) => (value === null ? `${path} cleared` : `${path} = ${formatRouteVal(value)}`))
					.join(", ")}. Clear by setting value="" or calling action="rollback" with scope="${scope}" and the same path.`;
	return { kind: "ok", output, details: { scope, path: label, paths } };
}

export function configurePancodeRunner(
	surface: ToolSurface,
	deps: ConfigurePancodeDeps,
	state: ConfigurePancodeState,
): BuiltinToolSurface {
	const refusal = (readOnly: boolean): string | null =>
		configurePancodeApplyRefusal({ autonomy: deps.getAutonomy?.(), interactive: deps.interactive, readOnly });
	const getCwd = (): string => deps.getCwd?.() ?? process.cwd();
	const readSaved = (): Readonly<PancodeSettings> =>
		deps.getSavedSettings?.() ?? readStrictLayeredSettings(getCwd()).settings;
	const writeSaved = (mutate: SettingsMutator): Readonly<PancodeSettings> =>
		deps.updateSavedSettings ? deps.updateSavedSettings(mutate) : updateLayeredSettings(getCwd(), mutate);
	const writeProject = (cwd: string, mutate: SettingsMutator): Readonly<PancodeSettings> =>
		deps.updateProjectSettings ? deps.updateProjectSettings(mutate) : updateProjectLocalSettings(cwd, mutate);
	return {
		...surface,
		async run(args, options) {
			const path = typeof args.path === "string" ? args.path.trim() : undefined;
			if (path === "safety.autonomy" || state.pending?.paths.includes("safety.autonomy") === true) {
				return { kind: "error", message: AUTONOMY_REFUSAL };
			}
			const parsedScope = parseScope(args);
			if (typeof parsedScope !== "string") return { kind: "error", message: parsedScope.error };
			const cwd = getCwd();
			const readOnly = options?.turnConstraints?.readOnly === true;
			const effectiveScope: ConfigurePancodeScope =
				args.action === "apply" &&
				args.scope === undefined &&
				state.pending !== null &&
				state.pending.id === args.proposalId
					? state.pending.scope
					: parsedScope;
			if (effectiveScope === "session" || effectiveScope === "thread") {
				return runLiveRoute(args.action, effectiveScope, cwd, args, state, readOnly, refusal(readOnly), readSaved);
			}
			const blocked = refusal(readOnly);
			if (args.action === "preview") return runPreview(effectiveScope, cwd, args, state, blocked, readSaved);
			if (args.action === "rollback") {
				return runRollback(args, state, blocked, options?.sessionId, cwd, readSaved, writeSaved, writeProject);
			}
			return runApply(args, state, blocked, options?.sessionId, readSaved, writeSaved, writeProject);
		},
	};
}

function parsePreviewRequests(
	args: Record<string, unknown>,
): { requests: RawChangeRequest[]; batch: boolean } | { error: string } {
	const hasChanges = args.changes !== undefined;
	if (hasChanges && (args.path !== undefined || args.value !== undefined)) {
		return { error: "preview accepts either path and value or changes, not both" };
	}
	if (!hasChanges) {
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
	if (!Array.isArray(args.changes) || args.changes.length === 0) {
		return { error: "preview changes must be a non-empty list of { path, value } objects" };
	}
	if (args.changes.length > MAX_BATCH_CHANGES) {
		return { error: `preview changes exceeds maximum batch size of ${MAX_BATCH_CHANGES}` };
	}
	const requests: RawChangeRequest[] = [];
	const seen = new Set<string>();
	for (const [i, entry] of args.changes.entries()) {
		if (!isRecord(entry) || typeof entry.path !== "string" || typeof entry.value !== "string") {
			return { error: `changes[${i}] requires path and value strings` };
		}
		const path = entry.path.trim();
		const value = entry.value.trim();
		if (!path) return { error: `changes[${i}].path cannot be empty` };
		if (path === "safety.autonomy") return { error: AUTONOMY_REFUSAL };
		if (Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) {
			return { error: `settings value for ${path} exceeds ${MAX_VALUE_BYTES} bytes` };
		}
		if (seen.has(path)) return { error: `duplicate path in batch: ${path}` };
		seen.add(path);
		requests.push({ path, value });
	}
	return { requests, batch: true };
}

/**
 * A project file adds to the inherited routes and cannot remove one, so a whole `routes` table is saved key by key and
 * clears only the keys this file set itself (#99).
 */
function projectRouteRequests(request: RawChangeRequest, own: Readonly<PancodeSettings>["routes"]): RawChangeRequest[] {
	const table: unknown = request.path === "routes" ? JSON.parse(request.value) : null;
	if (!isRecord(table)) return [request];
	const cleared = Object.keys(own).filter((key) => !Object.hasOwn(table, key));
	return [
		...cleared.map((key) => ({ path: `routes.${key}`, value: "" })),
		...Object.entries(table).map(([key, value]) => ({
			path: `routes.${key}`,
			value: typeof value === "string" ? value : JSON.stringify(value),
		})),
	];
}

function runPreview(
	scope: "project" | "user",
	cwd: string,
	args: Record<string, unknown>,
	state: ConfigurePancodeState,
	blocked: string | null,
	readSaved: () => Readonly<PancodeSettings>,
): ToolResult {
	const parsed = parsePreviewRequests(args);
	if ("error" in parsed) return { kind: "error", message: parsed.error };
	const scopeErr = validatePathsForScope(
		scope,
		parsed.requests.map((r) => r.path),
	);
	if (scopeErr !== null) return { kind: "error", message: scopeErr };
	try {
		const saved = readScopeBase(scope, cwd, readSaved);
		const candidate = structuredClone(saved) as PancodeSettings;
		const builtChanges: ConfigurePancodeChange[] = [];
		const requests =
			scope === "project"
				? parsed.requests.flatMap((request) => projectRouteRequests(request, saved.routes))
				: parsed.requests;
		// A batch can name a key twice, in the table and on its own; the later one wins.
		for (const request of new Map(requests.map((entry) => [entry.path, entry])).values()) {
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
		const effectiveChanges = builtChanges.filter(
			(change) => !settingsValuesEqual(valueAt(saved, change), valueAt(candidate, change)),
		);
		if (effectiveChanges.length === 0) {
			const paths = builtChanges.map(changePath);
			const label = paths.length === 1 ? (paths[0] ?? "setting") : "the requested settings";
			return {
				kind: "ok",
				output: `${label} already ${paths.length === 1 ? "has" : "have"} the requested value${paths.length === 1 ? "" : "s"} at ${scope} scope; nothing to apply.`,
			};
		}
		const beforeKey = snapshotKey(saved, effectiveChanges);
		const paths = effectiveChanges.map(changePath);
		const diffEntries = effectiveChanges.map((c) =>
			c.kind === "connection" ? ({ kind: "connection", id: c.id } as const) : ({ kind: "control", path: c.path } as const),
		);
		const fileName = scope === "project" ? ".pancode/settings.local.yaml" : "settings.yaml";
		const {
			lines: summaryLines,
			unifiedDiff,
			beforeYaml,
			afterYaml,
		} = diffSettingsChanges(saved, candidate, diffEntries, "before", "after", fileName);
		const diffDoc = generateDiffDocument({
			filePath: fileName,
			before: beforeYaml,
			after: afterYaml,
			language: "yaml",
		});
		const transportWarnings = effectiveChanges.flatMap((change) => {
			if (change.kind !== "connection") return [];
			const warning = plainHttpWarning(change.connection.url, change.id);
			return warning === null ? [] : [`warning: ${warning}`];
		});
		const basePreview = parsed.batch ? unifiedDiff : boundPreviewLines(summaryLines, 20, "more changed values");
		const warningBlock =
			transportWarnings.length > 0 ? boundPreviewLines(transportWarnings, 10, "more transport warnings") : "";
		const inheritedNote =
			scope === "project" && parsed.requests.some(({ path }) => path === "routes")
				? "A route left out of the table keeps its user or team value; a project file cannot remove it."
				: "";
		const preview = [basePreview, warningBlock, inheritedNote].filter(Boolean).join("\n");
		const routing = paths.some(isFleetRoutingPath) ? ` ${ROUTING_PIN_HINT}` : "";
		if (blocked !== null) {
			state.pending = null;
			return {
				kind: "ok",
				output: `Proposed ${scope} settings change (${fileName}, not applied: ${blocked}):\n${preview}\n\n${operatorSteps(effectiveChanges)}\nShow the operator this diff and these steps; do not try to apply it another way.${routing}${renderGuidance(guidanceForSettings())}`,
				details: { diffDoc },
			};
		}
		const { beforeSnapshot, absentBefore } = captureBeforeSnapshot(saved, candidate, effectiveChanges);
		const label =
			paths.length === 1
				? (paths[0] as string)
				: `${paths.length} settings (${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", ..." : ""})`;
		state.pending = {
			id: randomUUID(),
			scope,
			cwd,
			path: label,
			paths,
			changes: effectiveChanges,
			beforeKey,
			beforeSnapshot,
			absentBefore,
			summaryLines,
			preview,
			expiresAt: Date.now() + 10 * 60_000,
		};
		pendingDiffDocs.set(state.pending, diffDoc);
		return {
			kind: "ok",
			output: `Proposed ${scope} settings change (${fileName}):\n${preview}\n\nCall configure_pancode(action="apply", scope="${scope}", proposalId="${state.pending.id}") to show the operator the approval card. This proposal expires in 10 minutes.${routing}${renderGuidance(guidanceForSettings())}`,
			details: { diffDoc },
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
	readSaved: () => Readonly<PancodeSettings>,
	writeSaved: (mutate: SettingsMutator) => Readonly<PancodeSettings>,
	writeProject: (cwd: string, mutate: SettingsMutator) => Readonly<PancodeSettings>,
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
	const targetScope: "project" | "user" = proposal.scope === "project" ? "project" : "user";
	try {
		if (snapshotKey(readScopeBase(targetScope, proposal.cwd, readSaved), proposal.changes) !== proposal.beforeKey) {
			return { kind: "error", message: "saved setting changed since preview; preview it again" };
		}
		const allRouteKeys = proposal.changes.every((c) => c.kind === "control" && routeKeyOf(c.path) !== null);
		if (allRouteKeys) {
			const entries: Array<{ key: string; value: RouteEntryValue | null }> = [];
			for (const change of proposal.changes) {
				if (change.kind !== "control") continue;
				const key = routeKeyOf(change.path) as string;
				const parsedVal = parseRouteWriteValue(key, change.value);
				if ("error" in parsedVal) throw new Error(parsedVal.error);
				entries.push({ key, value: parsedVal.value });
			}
			if (targetScope === "project") writeProjectLocalRoutes(entries, proposal.cwd);
			else writeUserRoutes(entries, proposal.cwd);
		} else if (targetScope === "project") {
			writeProject(proposal.cwd, (current) => {
				for (const change of proposal.changes) applyChange(current, change);
				return current;
			});
		} else {
			writeSaved((current) => {
				if (snapshotKey(current, proposal.changes) !== proposal.beforeKey) {
					throw new Error("saved setting changed during approval; preview it again");
				}
				for (const change of proposal.changes) applyChange(current, change);
				return current;
			});
		}
		clearShadowingSessionRoutes(proposal.paths, proposal.cwd);
		await appendSettingsChangeLog(proposal.id, {
			...(sessionId !== undefined ? { sessionId } : {}),
			scope: targetScope,
			...(targetScope === "project" ? { cwd: proposal.cwd } : {}),
			path: proposal.path,
			paths: proposal.paths,
			changes: proposal.summaryLines,
			before: proposal.beforeSnapshot,
			...(proposal.absentBefore.length > 0 ? { absentBefore: proposal.absentBefore } : {}),
		});
		const syncNotice = await syncUserWindowPaths(targetScope, proposal.paths);
		const effect = settingEffectMessage(proposal.paths);
		const fileLabel = targetScope === "project" ? " in .pancode/settings.local.yaml" : "";
		const summary =
			proposal.paths.length === 1
				? `Saved ${proposal.path}${fileLabel}. ${effect}`
				: `Saved ${proposal.paths.length} settings (${proposal.paths.join(", ")})${fileLabel}. ${effect}`;
		const diffDoc = pendingDiffDocs.get(proposal);
		return {
			kind: "ok",
			output: syncNotice !== null ? `${summary}\n${syncNotice}` : summary,
			// The apply call carries only the proposal id; the transcript row names the setting from this.
			details: {
				scope: targetScope,
				path: proposal.path,
				paths: proposal.paths,
				changeId: proposal.id,
				...(diffDoc !== undefined ? { diffDoc } : {}),
			},
		};
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}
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

function applyRollbackSnapshot(
	current: PancodeSettings,
	entry: SettingsChangeLogEntry,
	touchedControls: ReadonlySet<string>,
	touchedConnectionIds: ReadonlySet<string>,
): void {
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
}

async function runRollback(
	args: Record<string, unknown>,
	state: ConfigurePancodeState,
	blocked: string | null,
	sessionId: string | undefined,
	defaultCwd: string,
	readSaved: () => Readonly<PancodeSettings>,
	writeSaved: (mutate: SettingsMutator) => Readonly<PancodeSettings>,
	writeProject: (cwd: string, mutate: SettingsMutator) => Readonly<PancodeSettings>,
): Promise<ToolResult> {
	const pinnedId = state.pendingRollback?.args === args ? state.pendingRollback.id : undefined;
	state.pendingRollback = null;
	if (blocked !== null) {
		return { kind: "error", message: `configure_pancode cannot rollback here: ${blocked}.` };
	}
	const explicitId =
		typeof args.changeId === "string" && args.changeId.trim().length > 0 ? args.changeId.trim() : undefined;
	const changeId = explicitId ?? pinnedId;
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
	const eligibilityError = validateRollbackEntry(
		entry,
		eligiblePath,
		(runtime) => findBuiltinRuntimeBootMetadata(runtime) !== null,
	);
	if (eligibilityError !== null) return { kind: "error", message: eligibilityError };
	try {
		const targetScope: "project" | "user" = entry.scope === "project" ? "project" : "user";
		const entryCwd = entry.cwd ?? defaultCwd;
		const details = { scope: targetScope, path: entry.path, paths: entry.paths, changeId: entry.id };
		const noop = (): ToolResult => ({
			kind: "ok",
			output: `Saved settings already match the before snapshot of ${entry.id}; nothing to restore.`,
			details,
		});
		const beforeRollback = readScopeBase(targetScope, entryCwd, readSaved);
		const touchedConnectionIds = new Set<string>();
		const touchedControls = new Set<string>();
		for (const key of [...Object.keys(entry.before), ...entry.absentBefore]) {
			if (key.startsWith("connections.")) {
				const id = key.split(".")[1];
				if (id) touchedConnectionIds.add(id);
			} else touchedControls.add(key);
		}
		const previewCandidate = structuredClone(beforeRollback) as PancodeSettings;
		applyRollbackSnapshot(previewCandidate, entry, touchedControls, touchedConnectionIds);
		if (settingsValuesEqual(beforeRollback, previewCandidate)) return noop();
		let afterRollback: Readonly<PancodeSettings>;
		if (targetScope === "project") {
			const allRouteKeys = touchedConnectionIds.size === 0 && [...touchedControls].every((p) => routeKeyOf(p) !== null);
			if (allRouteKeys) {
				const entries = [...touchedControls].map((path) => ({
					key: routeKeyOf(path) as string,
					value: entry.absentBefore.includes(path) ? null : (structuredClone(entry.before[path]) as RouteEntryValue),
				}));
				writeProjectLocalRoutes(entries, entryCwd);
			} else {
				writeProject(entryCwd, (current) => {
					applyRollbackSnapshot(current, entry, touchedControls, touchedConnectionIds);
					return current;
				});
			}
			afterRollback = readScopeBase("project", entryCwd, readSaved);
		} else {
			afterRollback = writeSaved((current) => {
				applyRollbackSnapshot(current, entry, touchedControls, touchedConnectionIds);
				return current;
			});
		}
		const restoredEntries = [
			...[...touchedControls].map((path) => ({ kind: "control", path }) as const),
			...[...touchedConnectionIds].map((id) => ({ kind: "connection", id }) as const),
		];
		const restoredPaths = [...touchedControls, ...[...touchedConnectionIds].map((id) => `connections.${id}`)];
		const fileName = targetScope === "project" ? ".pancode/settings.local.yaml" : "settings.yaml";
		const {
			lines: restoredLines,
			beforeYaml,
			afterYaml,
		} = diffSettingsChanges(beforeRollback, afterRollback, restoredEntries, "before-rollback", "restored", fileName);
		if (restoredLines.length === 0) return noop();
		const diffDoc = generateDiffDocument({
			filePath: fileName,
			before: beforeYaml,
			after: afterYaml,
			language: "yaml",
		});
		await appendSettingsChangeLog(randomUUID(), {
			action: "rollback",
			rolledBackId: entry.id,
			scope: targetScope,
			...(targetScope === "project" ? { cwd: entryCwd } : {}),
			...(sessionId !== undefined ? { sessionId } : {}),
			path: entry.path,
			paths: entry.paths,
			changes: restoredLines,
		});
		const syncNotice = await syncUserWindowPaths(targetScope, restoredPaths);
		const fileLabel = targetScope === "project" ? " in .pancode/settings.local.yaml" : "";
		const summary = `Rolled back ${entry.path} (${entry.id})${fileLabel}. ${settingEffectMessage(restoredPaths)}`;
		return {
			kind: "ok",
			output: syncNotice !== null ? `${summary}\n${syncNotice}` : summary,
			details: { ...details, diffDoc },
		};
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}
}

async function syncUserWindowPaths(scope: ConfigurePancodeScope, paths: readonly string[]): Promise<string | null> {
	if (scope !== "user") return null;
	const { syncWindowSettings, windowSyncKey } = await import("../lib/panterm/window-launch.js");
	const keys = [...new Set(paths.map(windowSyncKey).filter((k) => k !== null))];
	if (keys.length === 0) return null;
	return syncWindowSettings(keys.length === 1 ? keys[0] : undefined);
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
	if (!isRecord(patch)) {
		return { error: "a connections.<id> value is a JSON object" };
	}
	const invalid = validateConnectionPatchFields(
		id,
		patch,
		(runtime) => findBuiltinRuntimeBootMetadata(runtime) !== null,
	);
	if (invalid !== null) return { error: invalid };
	const connection: ConnectionDescriptor = existing ? structuredClone(existing) : { id, runtime: "" };
	if ("runtime" in patch) connection.runtime = patch.runtime as string;
	if (connection.runtime === "") return { error: `a new connection needs a runtime, for example {"runtime":"litellm"}` };
	if ("url" in patch) connection.url = patch.url as string;
	if ("defaultModel" in patch) connection.defaultModel = patch.defaultModel as string;
	if ("wireModels" in patch) connection.wireModels = [...(patch.wireModels as string[])];
	if ("modelRouter" in patch) connection.modelRouter = patch.modelRouter as boolean;
	if ("capabilities" in patch) {
		connection.capabilities = {
			...(connection.capabilities ?? {}),
			...(patch.capabilities as ConnectionDescriptor["capabilities"]),
		};
	}
	if ("auth" in patch) {
		connection.auth = {
			...(connection.auth ?? {}),
			...(patch.auth as NonNullable<ConnectionDescriptor["auth"]>),
		};
	}
	return { connection, patchedKeys: Object.keys(patch) };
}

function captureBeforeSnapshot(
	saved: Readonly<PancodeSettings>,
	candidate: Readonly<PancodeSettings>,
	changes: ReadonlyArray<ConfigurePancodeChange>,
): { beforeSnapshot: Record<string, unknown>; absentBefore: string[] } {
	const beforeSnapshot: Record<string, unknown> = {};
	const absentBefore: string[] = [];
	for (const change of changes) {
		if (change.kind === "control") {
			const before = getAtPath(saved, change.path);
			const after = getAtPath(candidate, change.path);
			if (!settingsValuesEqual(before, after)) {
				if (before === undefined) absentBefore.push(change.path);
				else beforeSnapshot[change.path] = structuredClone(before);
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
					if (change.connection.auth !== undefined) absentBefore.push(`${connKey}.auth`);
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
			const nextVal = (change.connection as unknown as Record<string, unknown>)[key];
			if (settingsValuesEqual(prevVal, nextVal)) continue;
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

async function appendSettingsChangeLog(id: string, fields: Record<string, unknown>): Promise<void> {
	try {
		const line = { id, at: new Date().toISOString(), source: "configure_pancode", ...fields };
		await appendFile(join(pancodeStateDir(), "settings-changes.jsonl"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
	} catch {
		// The save/rollback already landed and the approval is journaled; the log is a convenience.
	}
}

function settingEffectMessage(paths: ReadonlyArray<string>): string {
	const single = paths.length === 1;
	if (
		paths.some((p) => !p.startsWith("connections.") && !isRoutingPath(p) && settingsChangeKind(p) === "restartRequired")
	) {
		return single
			? "Exit and start a new PanCode session to apply this setting."
			: "Exit and start a new PanCode session to apply all saved settings.";
	}
	if (paths.some(isRoutingPath)) {
		return "Applies live in this session (for any role not overridden at a narrower scope) and persists for future sessions.";
	}
	if (paths.some((p) => p.startsWith("connections."))) {
		return single
			? "New sessions and dispatches see the connection; switch a running chat with /model or /settings models."
			: "New sessions and dispatches see the updated connections; switch a running chat with /model or /settings models.";
	}
	if (paths.some((p) => settingsChangeKind(p) === "nextTurn")) {
		return single
			? "After the settings watcher reads the save, this applies to the next request or dispatch; running workers keep their current settings."
			: "After the settings watcher reads the save, these changes apply to the next request or dispatch; running workers keep their current settings.";
	}
	return single
		? "The running session picks this up automatically after the settings watcher reads the save."
		: "The running session picks these changes up automatically after the settings watcher reads the save.";
}

function setNestedValue(target: Record<string, unknown>, keys: ReadonlyArray<string>, value: unknown): void {
	let cursor = target;
	for (const key of keys.slice(0, -1)) {
		if (!isRecord(cursor[key])) cursor[key] = {};
		cursor = cursor[key] as Record<string, unknown>;
	}
	cursor[keys.at(-1) as string] = structuredClone(value);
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
			const authOut = Object.fromEntries(Object.entries(a).filter(([k]) => CONNECTION_AUTH_FIELDS.has(k)));
			if (Object.keys(authOut).length > 0) out.auth = authOut;
		} else {
			out[key] = a;
		}
	}
	return out;
}

function addChangedLeavesToDiffDocs(
	keys: ReadonlyArray<string>,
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
			addChangedLeavesToDiffDocs([...keys, key], oldMap[key], newMap[key], beforeDoc, afterDoc);
		}
		return;
	}
	if (before !== undefined) setNestedValue(beforeDoc, keys, before);
	if (after !== undefined) setNestedValue(afterDoc, keys, after);
}

function diffSettingsChanges(
	before: Readonly<PancodeSettings>,
	after: Readonly<PancodeSettings>,
	entries: ReadonlyArray<{ kind: "control"; path: string } | { kind: "connection"; id: string }>,
	oldHeader: string,
	newHeader: string,
	fileName = "settings.yaml",
): { lines: string[]; unifiedDiff: string; beforeYaml: string; afterYaml: string } {
	const lines: string[] = [];
	const beforeDoc: Record<string, unknown> = {};
	const afterDoc: Record<string, unknown> = {};
	for (const entry of entries) {
		if (entry.kind === "connection") {
			const prev = before.connections.find((c) => c.id === entry.id);
			const next = after.connections.find((c) => c.id === entry.id);
			if (settingsValuesEqual(prev, next)) continue;
			lines.push(...changedSettingLines(`connections.${entry.id}`, prev, next));
			if (prev !== undefined)
				setNestedValue(beforeDoc, ["connections", entry.id], sanitizedConnectionDiffView(prev, next));
			if (next !== undefined) setNestedValue(afterDoc, ["connections", entry.id], sanitizedConnectionDiffView(next, prev));
		} else {
			const prev = getAtPath(before, entry.path);
			const next = getAtPath(after, entry.path);
			if (settingsValuesEqual(prev, next)) continue;
			lines.push(...changedSettingLines(entry.path, prev, next));
			addChangedLeavesToDiffDocs(settingPathKeys(entry.path), prev, next, beforeDoc, afterDoc);
		}
	}
	const render = (doc: Record<string, unknown>) =>
		Object.keys(doc).length > 0 ? renderYamlPreservingLayout(null, doc) : "";
	const beforeYaml = render(beforeDoc);
	const afterYaml = render(afterDoc);
	const patch = createTwoFilesPatch(fileName, fileName, beforeYaml, afterYaml, oldHeader, newHeader, {
		context: 3,
	});
	return {
		lines,
		unifiedDiff: boundPreviewLines(patch.trimEnd().split("\n"), 40, "more diff lines", true),
		beforeYaml,
		afterYaml,
	};
}

function changedSettingLines(path: string, before: unknown, after: unknown): string[] {
	if (JSON.stringify(before) === JSON.stringify(after)) return [];
	const oldMap = isRecord(before) ? before : null;
	const newMap = isRecord(after) ? after : null;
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
