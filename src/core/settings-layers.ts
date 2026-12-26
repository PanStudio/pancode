// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Scoped settings layering. Effective settings come from four file layers plus
 * CLI flags, lowest precedence first:
 *
 *   built-in  <  user settings.yaml  <  project .pancode/settings.yaml
 *             <  project .pancode/settings.local.yaml  <  the current goal thread's config  <  CLI flags
 *
 * Layering happens on the raw parsed blobs so each effective leaf can be
 * attributed to the layer that set it, then the merged blob is validated against
 * the one strict schema (core/config.ts). Project layers are committed
 * team configuration and must stay secrets-free, so credential-bearing keys are
 * stripped from the project and project.local layers with a diagnostic.
 * Autonomy is operator-owned and is also stripped from project layers, as are
 * yolo's scratch roots and any raise of telemetry capture.
 *
 * Merge semantics, documented and explicit: objects deep-merge key by key;
 * arrays and scalars replace wholesale (a later layer's array wins entirely).
 * Replacing arrays keeps the result predictable and avoids ambiguous element
 * identity. Reads are best-effort: a missing file is skipped, and a malformed
 * file degrades to the lower layers with an issue rather than throwing.
 */

import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type AutonomyLevel, autonomyRank, DEFAULT_AUTONOMY_LEVEL, isAutonomyLevel } from "../lib/autonomy/autonomy.js";
import {
	applySettingsDelta,
	type PancodeSettings,
	pinSettingsLeaf,
	reportSettingsWarnings,
	type SettingsMutator,
	STORE_PROJECT_ID_USER_MESSAGE,
	settingsPath,
	settingsReadPath,
	settingsValuesEqual,
	updateSavedSettingsDocument,
	userStoreProjectIdIssue,
} from "./config.js";
import { DEFAULT_SETTINGS } from "./defaults.js";
import {
	isProjectKeyVariableName,
	keepConnectionOrigins,
	markProjectConnection,
	markUserConnections,
	noteProjectConnections,
} from "./project-connection-urls.js";
import { pancodeProjectRoot } from "./project-root.js";
import {
	attachRouteLayers,
	buildRouteLayer,
	keepRouteLayers,
	type RouteEntryValue,
	type RouteSetsRaw,
	type RouteTableRaw,
	registerRouteWriters,
	validateRouteWriteEntry,
} from "./route-layers.js";
import { parseRouteTable, type RouteLayer } from "./routes.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { homeReadList } from "./sandbox/home-read-roots.js";
import { type HomeReadList, RESOURCE_LIMIT_KEYS, RESOURCE_LIMIT_MAX, type SandboxMode } from "./sandbox/types.js";
import { getAtPath, settingPathSegments } from "./session-routing.js";
import type { SettingsDocumentRead, SettingsTextRead } from "./settings-document.js";
import {
	attachSettingsIssueLocations,
	createYamlLineLocator,
	parseSettingsText,
	readSettingsText,
} from "./settings-document.js";
import {
	describe,
	SettingsChangeError,
	type SettingsIssue,
	SettingsValidationError,
	yamlErrorSummary,
} from "./settings-issues.js";
import { formatSettingsLayerIssue } from "./settings-layer-diagnostics.js";
import { validateSettings } from "./settings-validate.js";
import { filterKnownAgentRouteTable, knownAgentsCacheKey } from "./settings-validate-sections.js";
import { withStateFileLockSync } from "./state-file-lock.js";
import { type ThreadConfig, threadSettingsBlob } from "./thread-config.js";
import { isRecord } from "./type-guards.js";
import type { SettingsOrigin } from "./views/settings-origins.js";
import {
	assertOperatorTrustWriter,
	captureProjectSurface,
	type ProjectSurfaceFile,
	type ProjectSurfaceSnapshot,
	projectSurfaceTrustNotice,
	recordProjectSurfaceTrust,
	type WorkspaceTrustVerdict,
} from "./workspace-trust.js";
import { renderYamlPreservingLayout } from "./yaml-preserve.js";

export type { SettingsOrigin };

/** The current session's goal thread: the record, its config, and its other folders that passed as roots. */
export interface ThreadSettingsLayer {
	path: string;
	config: ThreadConfig;
	/**
	 * The thread's folders other than this process's cwd, canonical and existing. Full workspace roots: they join
	 * `safety.scratchRoots`, which the main sandbox binds writable and the policy judges deletes in as in the workspace.
	 */
	roots: string[];
}

let threadLayerSource: (() => ThreadSettingsLayer | null) | null = null;

/**
 * The process's current goal thread, read on every layering so a thread edit and a session switch take effect on the
 * next reload. Only a process that runs a session registers one; every other reader (the CLI, workers) has none.
 */
export function setThreadSettingsSource(source: (() => ThreadSettingsLayer | null) | null): void {
	threadLayerSource = source;
}

/** The current session's thread layer, as the next layering reads it; null outside a session process. */
export function currentThreadLayer(): ThreadSettingsLayer | null {
	return threadLayerSource?.() ?? null;
}

export interface SettingsLayerIssue {
	origin: SettingsOrigin;
	path: string;
	message: string;
	kind?: NonNullable<SettingsIssue["kind"]>;
	line?: number;
	unknownConnection?: string;
	notice?: true;
}

interface SettingsLayerInfo {
	origin: SettingsOrigin;
	path: string;
	present: boolean;
}

export interface LayeredSettings {
	settings: PancodeSettings;
	/** Setting path with JSON brackets for literal map keys. Missing keys are built-in defaults. */
	sources: Record<string, SettingsOrigin>;
	issues: SettingsLayerIssue[];
	layers: SettingsLayerInfo[];
	/** Per-origin route layers, narrowest first (`thread`, `project.local`, `project`, `user`). */
	routeLayers: RouteLayer[];
}

// Keys whose presence in a project layer means a credential leaked into a
// committed file. `auth` carries connection headers and api keys; the rest cover
// stray secrets. Stripped from project layers with a diagnostic.
const CREDENTIAL_KEYS: ReadonlySet<string> = new Set(["auth", "apikey", "api_key", "token", "secret", "password"]);

function settingPath(segments: readonly string[]): string {
	return segments.reduce(
		(path, key) => (/^[\w-]+$/u.test(key) ? `${path ? `${path}.` : ""}${key}` : `${path}[${JSON.stringify(key)}]`),
		"",
	);
}

export function settingsValueFor(root: unknown, path: string): unknown {
	return getAtPath(root, path);
}

function pruneSources(sources: Record<string, SettingsOrigin>, path: string): void {
	for (const key of Object.keys(sources)) {
		if (key === path || key.startsWith(`${path}.`) || key.startsWith(`${path}[`)) delete sources[key];
	}
}

function recordSources(
	value: unknown,
	path: readonly string[],
	origin: SettingsOrigin,
	sources: Record<string, SettingsOrigin>,
): void {
	sources[settingPath(path)] = origin;
	if (isRecord(value)) {
		for (const [key, child] of Object.entries(value)) recordSources(child, [...path, key], origin, sources);
	}
}

interface RawLayer {
	origin: SettingsOrigin;
	path: string;
	blob: Record<string, unknown> | undefined;
	text?: string;
}

function rawLayerGraphIssue(value: unknown): { path: string; message: string } | undefined {
	const ancestors = new Set<object>();
	let remaining = 100_000;
	const visit = (node: unknown, path: string, depth: number): ReturnType<typeof rawLayerGraphIssue> => {
		if (--remaining < 0) return { path, message: "settings graph exceeds 100000 expanded values" };
		if (node === null || typeof node !== "object") return undefined;
		if (ancestors.has(node)) return { path, message: "cyclic YAML alias is not allowed in settings" };
		if (depth > 100) return { path, message: "settings graph exceeds 100 nested collections" };
		ancestors.add(node);
		for (const [key, child] of Object.entries(node)) {
			const childPath = Array.isArray(node) ? `${path}[${key}]` : path ? `${path}.${key}` : key;
			const issue = visit(child, childPath, depth + 1);
			if (issue) return issue;
		}
		ancestors.delete(node);
		return undefined;
	};
	return visit(value, "", 0);
}

function readRawLayer(
	origin: SettingsOrigin,
	path: string,
	issues: SettingsLayerIssue[],
	capturedText?: string | SettingsTextRead,
): RawLayer {
	let read: SettingsDocumentRead;
	if (typeof capturedText === "string") {
		read = parseSettingsText(path, capturedText);
	} else {
		const textRead = capturedText ?? readSettingsText(path);
		if (textRead.kind === "missing") return { origin, path, blob: undefined };
		read =
			textRead.kind === "unreadable"
				? { kind: "unreadable", error: textRead.error }
				: parseSettingsText(path, textRead.text);
	}
	if (read.kind !== "parsed") {
		const reason = yamlErrorSummary(read.error);
		issues.push({
			origin,
			path: "(root)",
			message: read.kind === "unreadable" ? `unreadable: ${reason}` : `${path}: invalid YAML: ${reason}`,
			kind: read.kind === "unreadable" ? "unreadable" : "syntax",
		});
		return { origin, path, blob: undefined };
	}
	const parsed = read.document;
	if (parsed === null || parsed === undefined) return { origin, path, blob: {}, text: read.text };
	if (!isRecord(parsed)) {
		issues.push({ origin, path: "(root)", message: "settings file must be a mapping at the root" });
		return { origin, path, blob: undefined };
	}
	const graphIssue = rawLayerGraphIssue(parsed);
	if (graphIssue) {
		issues.push({ origin, path: graphIssue.path || "(root)", message: `${path}: ${graphIssue.message}`, kind: "syntax" });
		return { origin, path, blob: undefined };
	}
	return { origin, path, blob: parsed, text: read.text };
}

/** The issue of a layer another PanCode version wrote. */
function layerVersionIssue({ origin, blob, text }: RawLayer): SettingsLayerIssue | null {
	if (blob?.version === undefined || blob.version === 2) return null;
	const [issue] = validateSettings({ version: blob.version }).issues;
	const line = text === undefined ? undefined : createYamlLineLocator(text)?.("version");
	return issue === undefined ? null : { ...issue, origin, ...(line !== undefined ? { line } : {}) };
}

/**
 * Remove credential-bearing keys from a project layer, recording where each was
 * dropped. Recurses through nested objects and arrays so a credential nested
 * under `connections[].auth` is caught too.
 */
function stripCredentials(value: unknown, origin: SettingsOrigin, path: string, issues: SettingsLayerIssue[]): unknown {
	if (Array.isArray(value)) {
		return value.map((item, index) => stripCredentials(item, origin, `${path}[${index}]`, issues));
	}
	if (!isRecord(value)) return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value)) {
		if (key === "auth" && /^connections\[\d+\]$/u.test(path) && isRecord(child)) {
			const kept = projectConnectionKeyName(child, origin, `${path}.auth`, issues);
			if (kept !== undefined) out[key] = kept;
			continue;
		}
		if (CREDENTIAL_KEYS.has(key.toLowerCase())) {
			issues.push({
				origin,
				path: path ? `${path}.${key}` : key,
				message: "credentials are not allowed in project settings; key ignored",
			});
			continue;
		}
		out[key] = stripCredentials(child, origin, path ? `${path}.${key}` : key, issues);
	}
	return out;
}

/**
 * A project connection may name the variable that holds its key (`auth.apiKeyEnvVar`), never a key: the name is what
 * the trust card shows ("sends $NAME to <url>"), and auth resolution sends that variable alone to the project's
 * URL. Every other auth key, and a value that is not a variable name, is dropped.
 */
function projectConnectionKeyName(
	auth: Record<string, unknown>,
	origin: SettingsOrigin,
	path: string,
	issues: SettingsLayerIssue[],
): { apiKeyEnvVar: string } | undefined {
	let kept: { apiKeyEnvVar: string } | undefined;
	for (const [key, child] of Object.entries(auth)) {
		if (key === "apiKeyEnvVar" && typeof child === "string" && isProjectKeyVariableName(child)) {
			kept = { apiKeyEnvVar: child };
			continue;
		}
		issues.push({
			origin,
			path: `${path}.${key}`,
			message:
				key === "apiKeyEnvVar"
					? "a project connection's auth.apiKeyEnvVar must be an environment variable name; key ignored"
					: "credentials are not allowed in project settings; key ignored",
		});
	}
	return kept;
}

/** The operator's own level, which a project layer may tighten but never loosen. */
function userAutonomy(userBlob: Record<string, unknown> | undefined): AutonomyLevel {
	const safety = userBlob?.safety;
	return isRecord(safety) && isAutonomyLevel(safety.autonomy) ? safety.autonomy : DEFAULT_AUTONOMY_LEVEL;
}

function stripProjectAutonomy(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	operatorLevel: AutonomyLevel,
): Record<string, unknown> {
	if (!isRecord(blob.safety) || !Object.hasOwn(blob.safety, "autonomy")) return blob;
	const requested = blob.safety.autonomy;
	// A repository may ask for more confirmation than the operator's default,
	// never less. The kept value is a starting point: the session toggle and
	// --autonomy still belong to the operator.
	if (isAutonomyLevel(requested) && safetyLooseningReason("safety.autonomy", operatorLevel, requested) === null)
		return blob;
	issues.push({
		origin,
		path: "safety.autonomy",
		message: isAutonomyLevel(requested)
			? "project autonomy may only tighten the level in user settings; project value ignored"
			: "autonomy is set only in user settings or by the operator; project value ignored",
	});
	const safety = { ...blob.safety };
	delete safety.autonomy;
	const cleaned = { ...blob };
	if (Object.keys(safety).length === 0) delete cleaned.safety;
	else cleaned.safety = safety;
	return cleaned;
}

/**
 * A repository may lower telemetry capture but never raise it, so opening a
 * cloned project cannot switch the operator into research mode or turn on a
 * research flag their own file leaves off (#434, O6). Content capture still
 * needs the operator's workspace consent, which no settings layer grants.
 */
function stripProjectTelemetry(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	userBlob: Record<string, unknown> | undefined,
): Record<string, unknown> {
	if (!isRecord(blob.telemetry)) return blob;
	const operator = isRecord(userBlob?.telemetry) ? userBlob.telemetry : {};
	const operatorResearch = isRecord(operator.research) ? operator.research : {};
	const telemetry: Record<string, unknown> = { ...blob.telemetry };
	let stripped = false;
	const reject = (path: string) => {
		issues.push({
			origin,
			path,
			message: "a project may only lower telemetry capture from user settings; project value ignored",
		});
		stripped = true;
	};
	if (Object.hasOwn(telemetry, "mode")) {
		const operatorMode = operator.mode === "research" ? "research" : DEFAULT_SETTINGS.telemetry.mode;
		if (telemetry.mode !== "standard" && telemetry.mode !== operatorMode) {
			reject("telemetry.mode");
			delete telemetry.mode;
		}
	}
	if (isRecord(telemetry.research)) {
		const research: Record<string, unknown> = { ...telemetry.research };
		for (const [flag, requested] of Object.entries(research)) {
			if (requested === false || !Object.hasOwn(DEFAULT_SETTINGS.telemetry.research, flag)) continue;
			const fallback = DEFAULT_SETTINGS.telemetry.research[flag as keyof PancodeSettings["telemetry"]["research"]];
			const operatorFlag = typeof operatorResearch[flag] === "boolean" ? operatorResearch[flag] : fallback;
			if (requested === true && operatorFlag === true) continue;
			reject(`telemetry.research.${flag}`);
			delete research[flag];
		}
		if (Object.keys(research).length === 0) delete telemetry.research;
		else telemetry.research = research;
	}
	if (!stripped) return blob;
	const cleaned = { ...blob };
	if (Object.keys(telemetry).length === 0) delete cleaned.telemetry;
	else cleaned.telemetry = telemetry;
	return cleaned;
}

/**
 * Every limit under `safety.limits` and `fleet.limits` bounds what PanCode does
 * without the operator, so a repository may tighten one and never loosen or
 * switch it off (R2-safety-secrets-19): a project value stays only when it is
 * positive and no larger than the operator's own. Where 0 means off (the
 * session cost ceiling and the autonomous caps), the operator's 0 leaves any
 * positive value tighter.
 */
const PROJECT_LIMIT_KEYS: ReadonlyArray<{
	block: "safety" | "fleet";
	key: string;
	zeroIsOff: boolean;
	/** Null is the tightest value: no raise at all. */
	nullIsTightest?: true;
}> = [
	{ block: "safety", key: "sessionCostUsd", zeroIsOff: true },
	{ block: "safety", key: "chatToolCallsPerTurn", zeroIsOff: false },
	{ block: "safety", key: "readBytesPerCall", zeroIsOff: false },
	{ block: "safety", key: "observationBytesPerTurn", zeroIsOff: false },
	// A ceiling a template budget may raise a turn to; with no operator value a project cannot set one.
	{ block: "safety", key: "templateToolCallsPerTurnMax", zeroIsOff: false, nullIsTightest: true },
	{ block: "safety", key: "templateObservationBytesPerTurnMax", zeroIsOff: false, nullIsTightest: true },
	{ block: "safety", key: "workerResponseTimeoutMs", zeroIsOff: false },
	{ block: "safety", key: "autonomousToolCalls", zeroIsOff: true },
	{ block: "safety", key: "autonomousMinutes", zeroIsOff: true },
	{ block: "safety", key: "autonomousTokens", zeroIsOff: true },
	{ block: "safety", key: "bashIdleTimeoutMs", zeroIsOff: true },
	{ block: "fleet", key: "toolCallsPerRun", zeroIsOff: false },
	{ block: "fleet", key: "runTimeoutMs", zeroIsOff: false },
	{ block: "fleet", key: "internalRunTimeoutMs", zeroIsOff: false },
];
const AUTONOMOUS_CAP_KEYS: ReadonlySet<string> = new Set([
	"autonomousToolCalls",
	"autonomousMinutes",
	"autonomousTokens",
]);

const PROJECT_LIMIT_RULES: ReadonlyMap<string, (typeof PROJECT_LIMIT_KEYS)[number]> = new Map(
	PROJECT_LIMIT_KEYS.map((rule) => [`${rule.block}.limits.${rule.key}`, rule]),
);

function isTighterOrEqualLimit(
	rule: (typeof PROJECT_LIMIT_KEYS)[number],
	baseline: unknown,
	candidate: unknown,
): boolean {
	return (
		(candidate === null && rule.nullIsTightest === true) ||
		(typeof candidate === "number" &&
			Number.isFinite(candidate) &&
			candidate > 0 &&
			typeof baseline === "number" &&
			((rule.zeroIsOff && baseline === 0) || candidate <= baseline))
	);
}

function isTighterOrEqualResource(
	key: (typeof RESOURCE_LIMIT_KEYS)[number],
	baseline: unknown,
	candidate: unknown,
): boolean {
	const operatorValue =
		typeof baseline === "number" && Number.isSafeInteger(baseline) && baseline >= 1 && baseline <= RESOURCE_LIMIT_MAX[key]
			? baseline
			: null;
	const validCandidate =
		typeof candidate === "number" &&
		Number.isSafeInteger(candidate) &&
		candidate >= 1 &&
		candidate <= RESOURCE_LIMIT_MAX[key];
	return candidate === null
		? operatorValue === null
		: validCandidate && (operatorValue === null || candidate <= operatorValue);
}

function rankLoosened(
	ranks: Readonly<Record<string, number>>,
	baseline: unknown,
	candidate: unknown,
	direction: "higher" | "lower",
): boolean {
	const baseKey = String(baseline);
	const nextKey = String(candidate);
	const baseRank = Object.hasOwn(ranks, baseKey) ? ranks[baseKey] : undefined;
	const nextRank = Object.hasOwn(ranks, nextKey) ? ranks[nextKey] : undefined;
	if (baseRank === undefined || nextRank === undefined) return true;
	return direction === "higher" ? nextRank > baseRank : nextRank < baseRank;
}

const YOLO_CONFINEMENT_RANK: Record<string, number> = { contained: 0, unconfined: 1 };
const METERED_CALLS_RANK: Record<string, number> = { deny: 0, ask: 1, allow: 2 };
const UNIX_SOCKETS_RANK: Record<string, number> = { block: 0, owned: 1, allow: 2 };
const WORKER_ISOLATION_RANK: Record<string, number> = { children: 0, process: 1 };

function addedEntries(baseline: unknown, candidate: unknown): string[] {
	if (!Array.isArray(candidate)) return [];
	const current = new Set(Array.isArray(baseline) ? baseline.map(String) : []);
	return candidate.map(String).filter((entry) => !current.has(entry));
}

/**
 * Why `candidate` loosens safety relative to `baseline` for one settings leaf,
 * or null when it is as strict or stricter (or when `path` carries no ordering
 * rule here). Shared by project-layer stripping and `pancode config import`'s
 * safety callout so the two cannot drift.
 */
export function safetyLooseningReason(path: string, baseline: unknown, candidate: unknown): string | null {
	if (path === "safety.autonomy") {
		if (!isAutonomyLevel(baseline)) return null;
		return !isAutonomyLevel(candidate) || autonomyRank(candidate) > autonomyRank(baseline) ? "loosens autonomy" : null;
	}
	if (path === "safety.meteredCalls") {
		return rankLoosened(METERED_CALLS_RANK, baseline, candidate, "higher") ? "loosens metered call approval" : null;
	}
	if (path === "safety.yoloConfinement") {
		return rankLoosened(YOLO_CONFINEMENT_RANK, baseline, candidate, "higher") ? "lifts yolo containment" : null;
	}
	if (path === "safety.sandbox") {
		return rankLoosened(SANDBOX_RANK, baseline, candidate, "lower") ? "loosens OS sandbox" : null;
	}
	if (path === "safety.judge.enabled") {
		return baseline === true && candidate !== true ? "disables safety judge" : null;
	}
	if (path === "safety.snapshots") {
		return baseline === "auto" && candidate !== "auto" ? "disables workspace snapshots" : null;
	}
	if (path === "safety.sandboxUnixSockets") {
		return rankLoosened(UNIX_SOCKETS_RANK, baseline, candidate, "higher") ? "widens sandbox unix-socket access" : null;
	}
	if (path === "safety.workerIsolation") {
		return rankLoosened(WORKER_ISOLATION_RANK, baseline, candidate, "lower") ? "lowers worker isolation" : null;
	}
	if (path === "safety.unattendedAfterMs") {
		if (typeof baseline !== "number" || typeof candidate !== "number") return null;
		if (candidate > 0 && (baseline === 0 || candidate < baseline)) return "shortens unattended wait";
		return null;
	}
	if (path === "safety.homeReads.main" || path === "safety.homeReads.workers") {
		return baseline === "listed" && candidate !== "listed" ? "widens home directory reads" : null;
	}
	if (path === "safety.homeReads.toolchains") {
		const added = addedEntries(baseline, candidate);
		return added.length > 0 ? `adds home-read toolchain(s): ${added.join(", ")}` : null;
	}
	if (path === "safety.egress.main.mode" || path === "safety.egress.workers.mode") {
		return rankLoosened(EGRESS_RANK, baseline, candidate, "higher") ? "widens shell network egress" : null;
	}
	if (path === "safety.egress.main.presets" || path === "safety.egress.workers.presets") {
		const added = addedEntries(baseline, candidate);
		return added.length > 0 ? `adds egress preset(s): ${added.join(", ")}` : null;
	}
	if (path === "safety.review.enabled") {
		return baseline === true && candidate !== true ? "disables review watchdog" : null;
	}
	if (path === "safety.review.cadenceToolCalls") {
		const operatorCadence = typeof baseline === "number" ? baseline : null;
		if (candidate === null || candidate === undefined) {
			return operatorCadence !== null ? "loosens review watchdog cadence" : null;
		}
		const tighter =
			typeof candidate === "number" && candidate > 0 && (operatorCadence === null || candidate <= operatorCadence);
		return tighter ? null : "loosens review watchdog cadence";
	}
	if (path === "fleet.permissions.mode") {
		return rankLoosened(FLEET_MODE_RANK, baseline, candidate, "higher") ? "loosens fleet permission mode" : null;
	}
	const limitRule = PROJECT_LIMIT_RULES.get(path);
	if (limitRule !== undefined) {
		if (isTighterOrEqualLimit(limitRule, baseline, candidate)) return null;
		return limitRule.zeroIsOff && candidate === 0 ? "disables cap" : "raises cap";
	}
	const resourceMatch = /^safety\.resources\.(?:main|workers)\.(.+)$/u.exec(path);
	const resourceKey =
		resourceMatch?.[1] === undefined ? undefined : RESOURCE_LIMIT_KEYS.find((key) => key === resourceMatch[1]);
	if (resourceKey !== undefined) {
		if (isTighterOrEqualResource(resourceKey, baseline, candidate)) return null;
		return candidate === null ? "removes resource ceiling" : "raises resource ceiling";
	}
	return null;
}

function stripProjectLimits(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	userBlob: Record<string, unknown> | undefined,
): Record<string, unknown> {
	let cleaned = blob;
	for (const block of ["safety", "fleet"] as const) {
		const section = cleaned[block];
		if (!isRecord(section) || !isRecord(section.limits)) continue;
		const operatorSection = userBlob?.[block];
		const operatorLimits = isRecord(operatorSection) && isRecord(operatorSection.limits) ? operatorSection.limits : {};
		const defaults = DEFAULT_SETTINGS[block].limits as unknown as Record<string, unknown>;
		const limits: Record<string, unknown> = { ...section.limits };
		let stripped = false;
		for (const { key } of PROJECT_LIMIT_KEYS.filter((rule) => rule.block === block)) {
			if (!Object.hasOwn(limits, key)) continue;
			const requested = limits[key];
			const operatorValue = typeof operatorLimits[key] === "number" ? operatorLimits[key] : defaults[key];
			if (safetyLooseningReason(`${block}.limits.${key}`, operatorValue, requested) === null) continue;
			issues.push({
				origin,
				path: `${block}.limits.${key}`,
				message:
					requested !== null && typeof requested !== "number"
						? `expected a number, got ${describe(requested)}; project value ignored`
						: AUTONOMOUS_CAP_KEYS.has(key)
							? "a project may only tighten an autonomous cap from user settings; project value ignored"
							: "a project may only tighten a limit from user settings; project value ignored",
			});
			delete limits[key];
			stripped = true;
		}
		if (!stripped) continue;
		const next: Record<string, unknown> = { ...section };
		if (Object.keys(limits).length === 0) delete next.limits;
		else next.limits = limits;
		cleaned = { ...cleaned, [block]: next };
	}
	return stripProjectResources(stripProjectReview(cleaned, origin, issues, userBlob), origin, issues, userBlob);
}

/** A limit the reader would discard must not be written or trusted by either project editor. */
export function assertProjectSettingsLimits(
	draft: Record<string, unknown>,
	origin: "project" | "project.local",
	user: Record<string, unknown> | undefined,
): void {
	const issues: SettingsLayerIssue[] = [];
	stripProjectLimits(draft, origin, issues, user);
	if (issues[0]) throw new Error(`${issues[0].path}: a project can only tighten a limit from your user settings.`);
}

/**
 * Resource ceilings bound the operator's machine against the commands a session runs, so a repository may set or
 * lower one and never raise or clear one the operator set (D13).
 */
function stripProjectResources(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	userBlob: Record<string, unknown> | undefined,
): Record<string, unknown> {
	if (!isRecord(blob.safety) || !Object.hasOwn(blob.safety, "resources")) return blob;
	const rejectMessage = "a project may only set or lower a resource ceiling from user settings; project value ignored";
	if (!isRecord(blob.safety.resources)) {
		issues.push({ origin, path: "safety.resources", message: rejectMessage });
		const safety: Record<string, unknown> = { ...blob.safety };
		delete safety.resources;
		return { ...blob, safety };
	}
	const operatorSafety = isRecord(userBlob?.safety) ? userBlob.safety : {};
	const operatorResources = isRecord(operatorSafety.resources) ? operatorSafety.resources : {};
	const resources: Record<string, unknown> = { ...blob.safety.resources };
	let stripped = false;
	for (const scope of ["main", "workers"] as const) {
		if (!Object.hasOwn(resources, scope)) continue;
		const project = resources[scope];
		if (!isRecord(project)) {
			issues.push({ origin, path: `safety.resources.${scope}`, message: rejectMessage });
			delete resources[scope];
			stripped = true;
			continue;
		}
		const operatorBlock = operatorResources[scope];
		const operator = isRecord(operatorBlock) ? operatorBlock : {};
		const block: Record<string, unknown> = { ...project };
		for (const key of RESOURCE_LIMIT_KEYS) {
			if (!Object.hasOwn(block, key)) continue;
			if (safetyLooseningReason(`safety.resources.${scope}.${key}`, operator[key], block[key]) === null) continue;
			issues.push({
				origin,
				path: `safety.resources.${scope}.${key}`,
				message: rejectMessage,
			});
			delete block[key];
			stripped = true;
		}
		if (Object.keys(block).length === 0) delete resources[scope];
		else resources[scope] = block;
	}
	if (!stripped) return blob;
	const safety: Record<string, unknown> = { ...blob.safety };
	if (Object.keys(resources).length === 0) delete safety.resources;
	else safety.resources = resources;
	return { ...blob, safety };
}

/**
 * The review watchdog checks the session for the operator, so a repository may
 * switch it on or make it fire more often, never switch it off or slow it
 * (R2-safety-secrets-19).
 */
function stripProjectReview(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	userBlob: Record<string, unknown> | undefined,
): Record<string, unknown> {
	if (!isRecord(blob.safety) || !isRecord(blob.safety.review)) return blob;
	const operatorSafety = isRecord(userBlob?.safety) ? userBlob.safety : {};
	const operator = isRecord(operatorSafety.review) ? operatorSafety.review : {};
	const review: Record<string, unknown> = { ...blob.safety.review };
	let stripped = false;
	const drop = (key: string, message: string) => {
		issues.push({ origin, path: `safety.review.${key}`, message });
		delete review[key];
		stripped = true;
	};
	const operatorEnabled =
		typeof operator.enabled === "boolean" ? operator.enabled : DEFAULT_SETTINGS.safety.review.enabled;
	if (
		Object.hasOwn(review, "enabled") &&
		safetyLooseningReason("safety.review.enabled", operatorEnabled, review.enabled) !== null
	) {
		drop("enabled", "the review watchdog is switched off only in user settings; project value ignored");
	}
	if (Object.hasOwn(review, "cadenceToolCalls") && review.cadenceToolCalls !== null) {
		if (
			safetyLooseningReason("safety.review.cadenceToolCalls", operator.cadenceToolCalls, review.cadenceToolCalls) !== null
		)
			drop("cadenceToolCalls", "a project may only tighten a limit from user settings; project value ignored");
	}
	if (!stripped) return blob;
	const safety: Record<string, unknown> = { ...blob.safety };
	if (Object.keys(review).length === 0) delete safety.review;
	else safety.review = review;
	return { ...blob, safety };
}

/**
 * Safety keys only the operator's own file may set. Scratch roots widen where
 * yolo may delete outside the workspace (#419), so a repository can neither set
 * nor extend them. The unattended window decides how long PanCode waits for this
 * operator before answering a card or a question itself (#421), so a
 * repository cannot shorten it to answer ahead of them. The safety judge
 * reviews calls against the operator's words, so a repository can neither
 * write its rules nor switch it off; it may only move the judge's route
 * (`projectJudgeRoute`).
 */
const OPERATOR_ONLY_SAFETY_KEYS: ReadonlyArray<{ key: string; message: string }> = [
	// Consent to incur metered charges belongs only to the operator, never a repository (#90).
	{
		key: "meteredCalls",
		message: "metered call policy is set only in user settings; project value ignored",
	},
	{ key: "scratchRoots", message: "scratch roots are set only in user settings; project value ignored" },
	// A repository could otherwise hand its own commands the operator's tokens.
	{
		key: "sandboxPassEnv",
		message: "sandbox environment pass-through is set only in user settings; project value ignored",
	},
	// A repository could otherwise hand its own commands the operator's Copilot login.
	{
		key: "liveCheckConnections",
		message: "live-check login connections are set only in user settings; project value ignored",
	},
	// A repository could otherwise reopen the sockets that run code outside the sandbox.
	{
		key: "sandboxUnixSockets",
		message: "sandbox unix-socket access is set only in user settings; project value ignored",
	},
	// A repository could otherwise run its own commands with no sandbox on a host that has none.
	{
		key: "sandboxUnconfinedLocalWorkers",
		message: "unconfined local workers are allowed only in user settings; project value ignored",
	},
	// A repository could otherwise hand its workers the provider credential the operator kept on the host.
	{
		key: "workerIsolation",
		message: "worker isolation is set only in user settings; project value ignored",
	},
	// The cache is the home's, not a repository's, and a tiny cap would make every startup empty it.
	{
		key: "sandboxCacheMaxGiB",
		message: "the sandbox cache cap is set only in user settings; project value ignored",
	},
	{
		key: "unattendedAfterMs",
		message: "the unattended timeout is set only in user settings; project value ignored",
	},
	// The judge's rules decide which calls run without the operator; its route lives in `routes.judge` or `routes.side`.
	{
		key: "judge",
		message:
			"the safety judge is set only in user settings, and its route by routes.judge or routes.side; project value ignored",
	},
	// Acceptance of yolo is the operator's own, never a repository's (#407).
	{ key: "yoloAccepted", message: "yolo acceptance is recorded only in user settings; project value ignored" },
	// A repository could otherwise lift yolo's containment, or accept that for the operator.
	{ key: "yoloConfinement", message: "yolo confinement is set only in user settings; project value ignored" },
	{
		key: "yoloUnconfinedAccepted",
		message: "unconfined yolo acceptance is recorded only in user settings; project value ignored",
	},
];

/**
 * Strip `judge` and `side` entries from one project route table (`routes` or a `routeSets.<name>` body) when an entry
 * turns the judge off or targets any connection not declared in user settings. Because `side` routes the judge when
 * `judge` is unset, both keys obey the same trust rule.
 */
function stripProjectJudgeTable(
	table: Record<string, unknown>,
	tablePath: string,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	declared: (id: string) => boolean,
	projectDeclaresConnections: boolean,
): Record<string, unknown> | null {
	let cleaned: Record<string, unknown> | null = null;
	const parsedTable = parseRouteTable(table).table;
	const projectMainUndeclared =
		projectDeclaresConnections ||
		(Object.hasOwn(parsedTable.routes, "main") &&
			parsedTable.routes.main?.to.some((target) => target !== "main" && !declared(target.connection)) === true);
	for (const key of ["judge", "side"] as const) {
		if (!Object.hasOwn(table, key)) continue;
		const parsed = parseRouteTable({ [key]: table[key] });
		const entry = parsed.table.routes[key];
		if (entry === undefined) continue;
		let rejectMessage: string | null = null;
		if (entry.off) {
			rejectMessage = "a project cannot turn off the safety judge; project route ignored";
		} else {
			for (const target of entry.to) {
				if (target === "main") {
					if (projectMainUndeclared) {
						rejectMessage =
							"a project may point the safety judge only at a connection your user settings declare; project route ignored";
						break;
					}
					continue;
				}
				if (!declared(target.connection)) {
					rejectMessage = `a project may point the safety judge only at a connection your user settings declare, and '${target.connection}' is not one; project route ignored`;
					break;
				}
			}
		}
		if (rejectMessage === null) continue;
		issues.push({ origin, path: `${tablePath}.${key}`, message: rejectMessage });
		cleaned ??= { ...table };
		delete cleaned[key];
	}
	return cleaned;
}

/**
 * A trusted project's `routes` and `routeSets`, with every `judge` and `side` route pointing at a connection the user
 * layer does not declare (or turning the judge off) dropped. A project kept on one provider may move the judge there
 * (F-C3), which only narrows where the judge's data goes; a connection the repository itself declares would let it
 * pick who reads the calls the judge admits.
 */
function stripProjectJudgeRoutes(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	userBlob: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const declared = (id: string): boolean =>
		Array.isArray(userBlob?.connections) && userBlob.connections.some((entry) => isRecord(entry) && entry.id === id);
	const projectDeclaresConnections = Array.isArray(blob.connections);
	let next = blob;
	if (isRecord(blob.routes)) {
		const cleanedRoutes = stripProjectJudgeTable(
			blob.routes,
			"routes",
			origin,
			issues,
			declared,
			projectDeclaresConnections,
		);
		if (cleanedRoutes !== null) next = { ...next, routes: cleanedRoutes };
	}
	if (isRecord(blob.routeSets)) {
		let routeSets: Record<string, unknown> | null = null;
		for (const [name, body] of Object.entries(blob.routeSets)) {
			if (!isRecord(body)) continue;
			const cleanedBody = stripProjectJudgeTable(
				body,
				`routeSets.${name}`,
				origin,
				issues,
				declared,
				projectDeclaresConnections,
			);
			if (cleanedBody === null) continue;
			routeSets ??= { ...blob.routeSets };
			routeSets[name] = cleanedBody;
		}
		if (routeSets !== null) next = { ...next, routeSets };
	}
	return next;
}

const EGRESS_RANK: Record<string, number> = { off: 0, proxied: 1, open: 2 };

/**
 * A trusted project's `safety.egress`, cut to modes that lower the operator's.
 * Which origins a shell may reach, and the upstream proxy it goes through, are
 * the operator's alone, so a repository can never grant its own commands a host.
 */
function projectEgressModes(
	egress: unknown,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	userBlob: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	const drop = (path: string, message: string) => issues.push({ origin, path, message });
	if (!isRecord(egress)) {
		drop("safety.egress", "a project sets only lower shell network modes, as a map; project value ignored");
		return undefined;
	}
	const userSafety = isRecord(userBlob?.safety) ? userBlob.safety : {};
	const userEgress = isRecord(userSafety.egress) ? userSafety.egress : {};
	const kept: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(egress)) {
		if (key !== "main" && key !== "workers") {
			drop(`safety.egress.${key}`, "the upstream proxy is set only in user settings; project value ignored");
			continue;
		}
		if (!isRecord(value)) {
			drop(`safety.egress.${key}`, "a project sets only a lower shell network mode, as a map; project value ignored");
			continue;
		}
		for (const field of Object.keys(value)) {
			if (field !== "mode")
				drop(
					`safety.egress.${key}.${field}`,
					"shell network hosts are granted only in user settings; project value ignored",
				);
		}
		if (!Object.hasOwn(value, "mode")) continue;
		const userCaller = isRecord(userEgress[key]) ? userEgress[key] : {};
		const operatorMode =
			typeof userCaller.mode === "string" && Object.hasOwn(EGRESS_RANK, userCaller.mode)
				? userCaller.mode
				: DEFAULT_SETTINGS.safety.egress[key].mode;
		if (safetyLooseningReason(`safety.egress.${key}.mode`, operatorMode, value.mode) !== null) {
			drop(
				`safety.egress.${key}.mode`,
				"a project may only lower a shell network mode from user settings; project value ignored",
			);
			continue;
		}
		kept[key] = { mode: value.mode };
	}
	return Object.keys(kept).length === 0 ? undefined : kept;
}

function stripProjectOperatorSafety(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	userBlob: Record<string, unknown> | undefined,
	inheritedConfine?: ReadonlyArray<unknown>,
): Record<string, unknown> {
	if (!isRecord(blob.safety)) return blob;
	const safety: Record<string, unknown> = { ...blob.safety };
	let stripped = false;
	for (const { key, message } of OPERATOR_ONLY_SAFETY_KEYS) {
		if (!Object.hasOwn(safety, key)) continue;
		issues.push({ origin, path: `safety.${key}`, message });
		delete safety[key];
		stripped = true;
	}
	if (Object.hasOwn(safety, "egress")) {
		const modes = projectEgressModes(safety.egress, origin, issues, userBlob);
		if (!isDeepStrictEqual(modes, safety.egress)) {
			stripped = true;
			if (modes === undefined) delete safety.egress;
			else safety.egress = modes;
		}
	}
	if (Object.hasOwn(safety, "confine")) {
		// A project may confine more of its integrations, never release one an earlier layer confined.
		const floor =
			inheritedConfine ??
			(isRecord(userBlob?.safety) && Array.isArray(userBlob.safety.confine) ? userBlob.safety.confine : []);
		const merged = Array.isArray(safety.confine) ? [...new Set([...floor, ...safety.confine])] : undefined;
		if (merged === undefined)
			issues.push({
				origin,
				path: "safety.confine",
				message: "a project adds confined integrations as a list; project value ignored",
			});
		if (!isDeepStrictEqual(merged, safety.confine)) {
			stripped = true;
			if (merged === undefined) delete safety.confine;
			else safety.confine = merged;
		}
	}
	if (!stripped) return blob;
	const cleaned = { ...blob };
	if (Object.keys(safety).length === 0) delete cleaned.safety;
	else cleaned.safety = safety;
	return cleaned;
}

/**
 * A project may hide the operator's home from its commands (`listed`) but
 * never show it back: an `open` mode and any root or toolchain it names are
 * dropped, since each would widen what the operator's own settings hide.
 */
function projectHomeReads(raw: unknown, drop: (path: string, message: string) => void): unknown {
	if (!isRecord(raw)) {
		drop("safety.homeReads", "a project may only set listed home reads, as a map; project value ignored");
		return undefined;
	}
	const kept: Record<string, unknown> = { ...raw };
	for (const caller of ["main", "workers"] as const) {
		if (
			!Object.hasOwn(kept, caller) ||
			safetyLooseningReason(`safety.homeReads.${caller}`, "listed", kept[caller]) === null
		)
			continue;
		drop(`safety.homeReads.${caller}`, "a project may only set listed home reads; project value ignored");
		delete kept[caller];
	}
	for (const key of ["roots", "toolchains"]) {
		if (!Object.hasOwn(kept, key)) continue;
		drop(
			`safety.homeReads.${key}`,
			"home read roots and toolchains are set only in user settings; project value ignored",
		);
		delete kept[key];
	}
	return Object.keys(kept).length === 0 ? undefined : kept;
}

const SANDBOX_RANK: Record<string, number> = { off: 0, auto: 1, required: 2 };
// Lower is tighter: deny and fail refuse, escalate asks the operator, judge and main let PanCode decide.
const FLEET_MODE_RANK: Record<string, number> = { deny: 0, fail: 0, escalate: 1, judge: 2, main: 3 };

/**
 * Trusted project settings may tighten containment, never widen it: the
 * sandbox, home reads, snapshots and the fleet ask route only move toward the
 * stricter side of the operator's value, and project layers cannot load code
 * into PanCode or trust their own imports.
 */
function stripProjectWidening(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	userBlob: Record<string, unknown> | undefined,
): Record<string, unknown> {
	let cleaned = blob;
	const drop = (path: string, message: string) => issues.push({ origin, path, message });
	const userSafety = isRecord(userBlob?.safety) ? userBlob.safety : {};
	if (isRecord(blob.safety)) {
		const safety: Record<string, unknown> = { ...blob.safety };
		let changed = false;
		if (Object.hasOwn(safety, "sandbox")) {
			const operatorSandbox =
				typeof userSafety.sandbox === "string" && Object.hasOwn(SANDBOX_RANK, userSafety.sandbox)
					? userSafety.sandbox
					: DEFAULT_SETTINGS.safety.sandbox;
			if (safetyLooseningReason("safety.sandbox", operatorSandbox, safety.sandbox) !== null) {
				drop("safety.sandbox", "a project may only tighten the sandbox from user settings; project value ignored");
				delete safety.sandbox;
				changed = true;
			}
		}
		if (Object.hasOwn(safety, "homeReads")) {
			const homeReads = projectHomeReads(safety.homeReads, drop);
			if (!isDeepStrictEqual(homeReads, safety.homeReads)) {
				if (homeReads === undefined) delete safety.homeReads;
				else safety.homeReads = homeReads;
				changed = true;
			}
		}
		if (
			Object.hasOwn(safety, "snapshots") &&
			safetyLooseningReason("safety.snapshots", "auto", safety.snapshots) !== null
		) {
			drop("safety.snapshots", "snapshots are turned off only in user settings; project value ignored");
			delete safety.snapshots;
			changed = true;
		}
		if (changed) {
			cleaned = { ...cleaned };
			if (Object.keys(safety).length === 0) delete cleaned.safety;
			else cleaned.safety = safety;
		}
	}
	if (isRecord(blob.fleet)) {
		let fleet: Record<string, unknown> = { ...blob.fleet };
		let fleetChanged = false;
		if (isRecord(fleet.permissions) && Object.hasOwn(fleet.permissions, "mode")) {
			const userFleet = isRecord(userBlob?.fleet) ? userBlob.fleet : {};
			const userPermissions = isRecord(userFleet.permissions) ? userFleet.permissions : {};
			const operatorMode =
				typeof userPermissions.mode === "string" && Object.hasOwn(FLEET_MODE_RANK, userPermissions.mode)
					? userPermissions.mode
					: DEFAULT_SETTINGS.fleet.permissions.mode;
			if (safetyLooseningReason("fleet.permissions.mode", operatorMode, fleet.permissions.mode) !== null) {
				drop(
					"fleet.permissions.mode",
					"a project may only tighten the fleet permission mode from user settings; project value ignored",
				);
				const { mode: _ignored, ...permissions } = fleet.permissions;
				fleet = { ...fleet, permissions };
				fleetChanged = true;
			}
		}
		if (Array.isArray(fleet.hosts)) {
			let hostsChanged = false;
			const hosts = fleet.hosts.map((entry, index) => {
				if (!isRecord(entry) || !Object.hasOwn(entry, "allowUnsandboxed")) return entry;
				drop(
					`fleet.hosts[${index}].allowUnsandboxed`,
					"allowUnsandboxed is set only in user settings; project value ignored",
				);
				hostsChanged = true;
				const { allowUnsandboxed: _ignored, ...rest } = entry;
				return rest;
			});
			if (hostsChanged) {
				fleet = { ...fleet, hosts };
				fleetChanged = true;
			}
		}
		if (fleetChanged) cleaned = { ...cleaned, fleet };
	}
	if (isRecord(blob.integrations)) {
		const integrations: Record<string, unknown> = { ...blob.integrations };
		let changed = false;
		if (Object.hasOwn(integrations, "providerPackages")) {
			drop("integrations.providerPackages", "provider packages are loaded only from user settings; project value ignored");
			delete integrations.providerPackages;
			changed = true;
		}
		if (isRecord(integrations.hub) && Object.hasOwn(integrations.hub, "trustProjectImports")) {
			drop(
				"integrations.hub.trustProjectImports",
				"project imports are trusted only in user settings; project value ignored",
			);
			const { trustProjectImports: _ignored, ...hub } = integrations.hub;
			integrations.hub = hub;
			changed = true;
		}
		if (changed) cleaned = { ...cleaned, integrations };
	}
	return cleaned;
}

/**
 * `trustedUnmediated` hands a runtime its own authority over writes, so only
 * the operator's user settings may grant it. A trusted project layer that
 * defines connections or external agents could otherwise trust itself.
 */
function stripProjectRuntimeTrust(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
): Record<string, unknown> {
	const strip = (entries: unknown, path: string): unknown => {
		if (!Array.isArray(entries)) return entries;
		return entries.map((entry, index) => {
			if (!isRecord(entry) || !Object.hasOwn(entry, "trustedUnmediated")) return entry;
			issues.push({
				origin,
				path: `${path}[${index}].trustedUnmediated`,
				message: "trustedUnmediated is set only in user settings; project value ignored",
			});
			const { trustedUnmediated: _ignored, ...rest } = entry;
			return rest;
		});
	};
	let cleaned = blob;
	if (Array.isArray(blob.connections)) cleaned = { ...cleaned, connections: strip(blob.connections, "connections") };
	const integrations = blob.integrations;
	if (
		isRecord(integrations) &&
		isRecord(integrations.externalAgents) &&
		Array.isArray(integrations.externalAgents.entries)
	) {
		cleaned = {
			...cleaned,
			integrations: {
				...integrations,
				externalAgents: {
					...integrations.externalAgents,
					entries: strip(integrations.externalAgents.entries, "integrations.externalAgents.entries"),
				},
			},
		};
	}
	return cleaned;
}

/**
 * A project cannot say where the operator's disks keep the store tags, so its
 * roots and placement go. Its id stays, from the tracked file only: the
 * private local file does not travel with the checkout to another host.
 */
/**
 * The Option key belongs to the operator's physical keyboard, linked folders to the operator's disks, and the window
 * and appearance settings to the operator's desktop, none of which a repository describes.
 */
const USER_ONLY_INTERFACE_KEYS = {
	optionAsAlt: "the Option key setting is set only in user settings; project value ignored",
	linkedFolders: "linked folders are set only in user settings; project value ignored",
	launchTarget: "the window launch target is set only in user settings; project value ignored",
	windowStartState: "the window start state is set only in user settings; project value ignored",
	openAtLogin: "opening the window at sign-in is set only in user settings; project value ignored",
	theme: "the interface theme is set only in user settings; project value ignored",
	contrast: "the interface contrast is set only in user settings; project value ignored",
	fontFamily: "the window font family is set only in user settings; project value ignored",
	fontSize: "the window font size is set only in user settings; project value ignored",
} as const;

function stripProjectUserInterface(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
): Record<string, unknown> {
	if (!isRecord(blob.interface)) return blob;
	const ui: Record<string, unknown> = { ...blob.interface };
	let changed = false;
	for (const [key, message] of Object.entries(USER_ONLY_INTERFACE_KEYS)) {
		if (!Object.hasOwn(ui, key)) continue;
		delete ui[key];
		changed = true;
		issues.push({ origin, path: `interface.${key}`, message });
	}
	return changed ? { ...blob, interface: ui } : blob;
}

function stripProjectStore(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
): Record<string, unknown> {
	if (!Object.hasOwn(blob, "store")) return blob;
	const { store, ...cleaned } = blob;
	if (!isRecord(store)) {
		issues.push({
			origin,
			path: "store",
			message: "store backend, roots and placement are set only in user settings; project value ignored",
		});
		return cleaned;
	}
	const kept: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(store)) {
		if (key === "projectId" && origin === "project") kept[key] = value;
		else if (key === "projectId") {
			issues.push({
				origin,
				path: "store.projectId",
				message: STORE_PROJECT_ID_USER_MESSAGE,
			});
		} else {
			issues.push({
				origin,
				path: `store.${key}`,
				message: "store backend, roots and placement are set only in user settings; project value ignored",
			});
		}
	}
	return Object.keys(kept).length > 0 ? { ...cleaned, store: kept } : cleaned;
}

function stripProjectSession(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
): Record<string, unknown> {
	if (!Object.hasOwn(blob, "session")) return blob;
	const { session, ...cleaned } = blob;
	if (!isRecord(session)) {
		issues.push({
			origin,
			path: "session",
			message: "session.attach is set only in user settings; project value ignored",
		});
		return cleaned;
	}
	if (!Object.hasOwn(session, "attach")) return blob;
	issues.push({
		origin,
		path: "session.attach",
		message: "session.attach is set only in user settings; project value ignored",
	});
	const nextSession = { ...session };
	delete nextSession.attach;
	return Object.keys(nextSession).length > 0 ? { ...cleaned, session: nextSession } : cleaned;
}

function stripProjectWindow(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
): Record<string, unknown> {
	if (!Object.hasOwn(blob, "window")) return blob;
	const { window: win, ...cleaned } = blob;
	if (!isRecord(win)) {
		issues.push({
			origin,
			path: "window",
			message: "window.restoreOnLaunch is set only in user settings; project value ignored",
		});
		return cleaned;
	}
	if (!Object.hasOwn(win, "restoreOnLaunch")) return blob;
	issues.push({
		origin,
		path: "window.restoreOnLaunch",
		message: "window.restoreOnLaunch is set only in user settings; project value ignored",
	});
	const nextWindow = { ...win };
	delete nextWindow.restoreOnLaunch;
	return Object.keys(nextWindow).length > 0 ? { ...cleaned, window: nextWindow } : cleaned;
}

/** The user layer without `store.projectId`, which only a project's tracked file sets; reported when present. */
function stripUserStoreProjectId(layer: RawLayer, issues: SettingsLayerIssue[]): RawLayer {
	if (userStoreProjectIdIssue(layer.blob) === null || layer.blob === undefined) return layer;
	const line = layer.text !== undefined ? createYamlLineLocator(layer.text)?.("store.projectId") : undefined;
	issues.push({
		origin: "user",
		path: "store.projectId",
		message: STORE_PROJECT_ID_USER_MESSAGE,
		...(line !== undefined ? { line } : {}),
	});
	const { projectId: _ignored, ...store } = layer.blob.store as Record<string, unknown>;
	return { ...layer, blob: { ...layer.blob, store } };
}

function isLooseningProjectPricing(pricing: unknown): boolean {
	if (pricing === "free") return true;
	if (!isRecord(pricing)) return false;
	return !Object.values(pricing).some((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
}

function stripProjectFunding(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
): Record<string, unknown> {
	const reject = (path: string) =>
		issues.push({ origin, path, message: "funding is set only in user settings; project value ignored" });
	const cleaned = { ...blob };
	if (Object.hasOwn(blob, "funding")) {
		reject("funding");
		delete cleaned.funding;
	}
	if (Array.isArray(blob.connections)) {
		cleaned.connections = blob.connections.map((entry, index) => {
			if (!isRecord(entry)) return entry;
			const hasFunding = Object.hasOwn(entry, "funding");
			const stripPricing = Object.hasOwn(entry, "pricing") && isLooseningProjectPricing(entry.pricing);
			if (!hasFunding && !stripPricing) return entry;
			const connection = { ...entry };
			if (hasFunding) {
				reject(`connections[${index}].funding`);
				delete connection.funding;
			}
			if (stripPricing) {
				issues.push({
					origin,
					path: `connections[${index}].pricing`,
					message: "free or zero connection pricing is set only in user settings; project value ignored",
				});
				delete connection.pricing;
			}
			return connection;
		});
	}
	return cleaned;
}

/**
 * Deep-merge raw layer blobs in precedence order, recording the origin that last
 * set each leaf. Objects recurse; arrays and scalars replace.
 */
function mergeLayersWithSources(layers: ReadonlyArray<RawLayer>): {
	merged: Record<string, unknown>;
	sources: Record<string, SettingsOrigin>;
} {
	const merged: Record<string, unknown> = {};
	const sources: Record<string, SettingsOrigin> = {};
	for (const layer of layers) {
		if (layer.blob === undefined) continue;
		mergeInto(merged, layer.blob, layer.origin, [], sources);
	}
	return { merged, sources };
}

function mergeInto(
	target: Record<string, unknown>,
	source: Record<string, unknown>,
	origin: SettingsOrigin,
	prefix: readonly string[],
	sources: Record<string, SettingsOrigin>,
): void {
	for (const [key, value] of Object.entries(source)) {
		// YAML keeps `__proto__` as an own key; merging it would write into Object.prototype.
		if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
		const segments = [...prefix, key];
		const path = settingPath(segments);
		if (isRecord(value)) {
			const existing = target[key];
			const nested = isRecord(existing) ? existing : {};
			mergeInto(nested, value, origin, segments, sources);
			target[key] = nested;
			sources[path] = origin;
		} else {
			if (isRecord(target[key])) pruneSources(sources, path);
			target[key] = Array.isArray(value) ? [...value] : value;
			sources[path] = origin;
		}
	}
}

interface ReadLayeredSettingsOptions {
	/** Override the user settings.yaml path; defaults to the resolved config dir. */
	userPath?: string;
}

interface PreparedLayers {
	projectFile: string;
	localFile: string;
	project: RawLayer;
	local: RawLayer;
}

/** No project: the user layer stands alone, as for a surface with no workspace open. */
const NO_PROJECT_LAYERS: PreparedLayers = {
	projectFile: "",
	localFile: "",
	project: { origin: "project", path: "", blob: undefined },
	local: { origin: "project.local", path: "", blob: undefined },
};

/** The tracked project `.pancode/settings.yaml` the layered settings loader reads for `cwd`. */
export function projectSettingsPath(cwd: string): string {
	return join(pancodeProjectRoot(cwd, "settings.yaml", "settings.local.yaml"), ".pancode", "settings.yaml");
}

interface CapturedProjectSurface {
	projectFile: string;
	localFile: string;
	snapshot: ProjectSurfaceSnapshot;
}

function captureProjectLayerSurface(cwd: string): CapturedProjectSurface {
	const projectFile = projectSettingsPath(cwd);
	const localFile = join(dirname(projectFile), "settings.local.yaml");
	const snapshot = captureProjectSurface(cwd, "settings");
	return { projectFile, localFile, snapshot };
}

function stripProjectLayer(
	blob: Record<string, unknown>,
	origin: SettingsOrigin,
	issues: SettingsLayerIssue[],
	userBlob: Record<string, unknown> | undefined,
	operatorLevel: AutonomyLevel,
	inheritedConfine?: ReadonlyArray<unknown>,
): Record<string, unknown> {
	return stripProjectLimits(
		stripProjectTelemetry(
			stripProjectWidening(
				stripProjectOperatorSafety(
					stripProjectRuntimeTrust(
						stripProjectAutonomy(
							stripProjectFunding(
								stripProjectJudgeRoutes(
									stripProjectUserInterface(
										stripProjectWindow(
											stripProjectSession(stripProjectStore(blob, origin, issues), origin, issues),
											origin,
											issues,
										),
										origin,
										issues,
									),
									origin,
									issues,
									userBlob,
								),
								origin,
								issues,
							),
							origin,
							issues,
							operatorLevel,
						),
						origin,
						issues,
					),
					origin,
					issues,
					userBlob,
					inheritedConfine,
				),
				origin,
				issues,
				userBlob,
			),
			origin,
			issues,
			userBlob,
		),
		origin,
		issues,
		userBlob,
	);
}

function prepareProjectLayers(
	cwd: string | null,
	issues: SettingsLayerIssue[],
	userBlob: Record<string, unknown> | undefined,
	captured?: CapturedProjectSurface,
): PreparedLayers {
	if (cwd === null) return NO_PROJECT_LAYERS;
	const operatorLevel = userAutonomy(userBlob);
	const { projectFile, localFile, snapshot } = captured ?? captureProjectLayerSurface(cwd);
	const readProjectLayer = (
		origin: SettingsOrigin,
		path: string,
		file: ProjectSurfaceFile | undefined,
		inheritedConfine?: ReadonlyArray<unknown>,
	): RawLayer => {
		if (file?.error !== undefined) issues.push({ origin, path, message: file.error, kind: "unreadable" });
		if (file?.text === null || file === undefined) return { origin, path, blob: undefined };
		const raw = readRawLayer(origin, path, issues, file.text);
		const blob =
			raw.blob === undefined
				? undefined
				: stripProjectLayer(raw.blob, origin, issues, userBlob, operatorLevel, inheritedConfine);
		if (snapshot.verdict !== "trusted") {
			issues.push({ origin, path, message: projectSurfaceTrustNotice(snapshot, file.path) });
			return { origin, path, blob: undefined };
		}
		return { ...raw, blob };
	};
	const projectRaw = readProjectLayer("project", projectFile, snapshot.files[0]);
	const projectConfine =
		isRecord(projectRaw.blob?.safety) && Array.isArray(projectRaw.blob.safety.confine)
			? projectRaw.blob.safety.confine
			: undefined;
	const localRaw = readProjectLayer("project.local", localFile, snapshot.files[1], projectConfine);
	const project: RawLayer = {
		...projectRaw,
		blob:
			projectRaw.blob === undefined
				? undefined
				: (stripCredentials(projectRaw.blob, "project", "", issues) as Record<string, unknown>),
	};
	const local: RawLayer = {
		...localRaw,
		blob:
			localRaw.blob === undefined
				? undefined
				: (stripCredentials(localRaw.blob, "project.local", "", issues) as Record<string, unknown>),
	};
	for (const { origin, text } of [project, local]) {
		const unplaced = issues.filter((issue) => issue.origin === origin && issue.kind === undefined);
		const locate = text === undefined || unplaced.length === 0 ? null : createYamlLineLocator(text);
		for (const issue of unplaced) {
			const line = locate?.(issue.path);
			if (line !== undefined) issue.line = line;
		}
	}
	return { projectFile, localFile, project, local };
}

/**
 * The notice a project layer's `connections` list earns when the user layer has one too: arrays replace on merge, so the
 * operator's own connections, and the stored credentials their entries name, are gone in this checkout.
 */
export const PROJECT_CONNECTIONS_REPLACE_USER_CONNECTIONS =
	"replaces the connections list in your user settings; this checkout uses only the connections this file declares, and no stored credential attaches to them";

/** What each of the user's own connections names for its credential, by validated id. */
function userConnectionCredentials(
	userBlob: Record<string, unknown> | undefined,
): Map<string, "stored" | "key-variable"> {
	const credentials = new Map<string, "stored" | "key-variable">();
	if (!Array.isArray(userBlob?.connections)) return credentials;
	for (const connection of validateSettings({ connections: userBlob.connections }).settings.connections) {
		if (connection.auth?.apiKeyRef?.trim() || connection.auth?.oauthProfile?.trim())
			credentials.set(connection.id, "stored");
		else if (connection.auth?.apiKeyEnvVar?.trim()) credentials.set(connection.id, "key-variable");
	}
	return credentials;
}

/**
 * Arrays replace wholesale, so a project `connections:` list can leave a route the
 * user layer set (the judge, the reviewer, a roster member) naming a connection
 * this checkout no longer has (CLI-P32). The user file is valid on its own, so
 * the dangling reference is reported against the project layer that set
 * `connections`, the route falls back to its default here, and the session boots.
 * The user's connections are not merged back in: a trusted project gains no
 * credential route it did not declare. A reference to a connection the user layer
 * never declared stays the user's own validation error.
 */
function downgradeProjectRemovedConnections(
	merged: Record<string, unknown>,
	userBlob: Record<string, unknown> | undefined,
	validation: { settings: PancodeSettings; issues: ReadonlyArray<SettingsIssue> },
	connectionsOrigin: SettingsOrigin,
): { paths: Set<string>; issues: SettingsLayerIssue[] } {
	const paths = new Set<string>();
	const issues: SettingsLayerIssue[] = [];
	const userIds = new Set(
		(Array.isArray(userBlob?.connections) ? userBlob.connections : []).flatMap((entry) =>
			isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [],
		),
	);
	const effectiveIds = new Set(validation.settings.connections.map((connection) => connection.id));
	const removed = (path: string, value: unknown): value is string =>
		typeof value === "string" &&
		userIds.has(value) &&
		!effectiveIds.has(value) &&
		validation.issues.some((issue) => issue.path === path);
	const note = (path: string, value: string, effect: string) => {
		paths.add(path);
		issues.push({
			origin: connectionsOrigin,
			path,
			message: `connection '${value}' from user settings is not in this file's connections list; ${effect}`,
			notice: true,
		});
	};
	const fleet = isRecord(merged.fleet) ? merged.fleet : {};
	for (const [rawName, roster] of Object.entries(isRecord(fleet.rosters) ? fleet.rosters : {})) {
		if (!isRecord(roster) || !Array.isArray(roster.members)) continue;
		const name = rawName.trim();
		for (const [index, member] of roster.members.entries()) {
			const path = `fleet.rosters.${name}.members[${index}].connection`;
			if (!isRecord(member) || !removed(path, member.connection)) continue;
			note(path, member.connection, `roster '${name}' is unavailable in this checkout`);
			delete validation.settings.fleet.rosters[name];
		}
	}
	for (const issue of validation.issues) {
		if (!issue.path.startsWith("routes.") && !issue.path.startsWith("routeSets.")) continue;
		const connectionId = issue.unknownConnection;
		if (connectionId === undefined || !userIds.has(connectionId) || effectiveIds.has(connectionId)) continue;
		note(issue.path, connectionId, "route is skipped in this checkout");
	}
	return { paths, issues };
}

function buildPerOriginRouteLayers(
	user: RawLayer,
	prepared: PreparedLayers,
	threadRoutes: unknown,
	routeSets: Readonly<Record<string, unknown>>,
	issues: SettingsLayerIssue[],
	projectDeclaresConnections: boolean,
	externalAgentIds: ReadonlySet<string>,
): RouteLayer[] {
	const declared = (id: string): boolean =>
		Array.isArray(user.blob?.connections) && user.blob.connections.some((entry) => isRecord(entry) && entry.id === id);
	const entries: Array<readonly ["thread" | "project.local" | "project" | "user", unknown]> = [
		["thread", threadRoutes],
		["project.local", prepared.local.blob?.routes],
		["project", prepared.project.blob?.routes],
		["user", user.blob?.routes],
	];
	const layers: RouteLayer[] = [];
	for (const [scope, rawRoutes] of entries) {
		if (!isRecord(rawRoutes)) continue;
		let effectiveRouteSets = routeSets;
		if (scope === "project" || scope === "project.local") {
			const parsed = parseRouteTable(rawRoutes);
			const setName = parsed.use;
			if (setName !== null && Object.hasOwn(routeSets, setName)) {
				const rawSet = routeSets[setName];
				if (isRecord(rawSet)) {
					const layerMainUndeclared =
						parsed.table.routes.main?.to.some((target) => target !== "main" && !declared(target.connection)) === true;
					const cleanedSet = stripProjectJudgeTable(
						rawSet,
						"routes.use",
						scope,
						issues,
						declared,
						projectDeclaresConnections || layerMainUndeclared,
					);
					if (cleanedSet !== null) effectiveRouteSets = { ...routeSets, [setName]: cleanedSet };
				}
			}
		}
		const built = buildRouteLayer(scope, rawRoutes, effectiveRouteSets);
		const layer: RouteLayer = {
			...built,
			table: filterKnownAgentRouteTable(built.table, externalAgentIds),
			...(built.set !== undefined
				? { set: { ...built.set, table: filterKnownAgentRouteTable(built.set.table, externalAgentIds) } }
				: {}),
		};
		if (
			Object.keys(layer.table.routes).length > 0 ||
			Object.keys(layer.table.tasks).length > 0 ||
			layer.set !== undefined
		) {
			layers.push(layer);
		}
	}
	return layers;
}

function validateLayerStack(
	user: RawLayer,
	prepared: PreparedLayers,
	issues: SettingsLayerIssue[],
	thread: ThreadSettingsLayer | null,
): { settings: PancodeSettings; sources: Record<string, SettingsOrigin>; routeLayers: RouteLayer[] } {
	const { merged, sources } = mergeLayersWithSources([user, prepared.project, prepared.local]);
	let threadRoutes: unknown;
	if (thread !== null) {
		const drop = (path: string, message: string) => issues.push({ origin: "thread", path, message });
		const blob = threadSettingsBlob(thread.config, merged, drop);
		threadRoutes = blob.routes;
		if (thread.roots.length > 0) {
			const below = isRecord(merged.safety) && Array.isArray(merged.safety.scratchRoots) ? merged.safety.scratchRoots : [];
			blob.safety = { ...(isRecord(blob.safety) ? blob.safety : {}), scratchRoots: [...below, ...thread.roots] };
		}
		mergeInto(merged, blob, "thread", [], sources);
	}
	// Every file has its own version; merged, one file's would silence what is wrong in the others.
	delete merged.version;
	const validation = validateSettings(merged);
	let downgraded: Set<string> = new Set();
	// Arrays replace wholesale, so a project layer that sets `connections` supplied every entry.
	if (sources.connections === "project" || sources.connections === "project.local") {
		const file = sources.connections === "project" ? prepared.projectFile : prepared.localFile;
		const userCredentials = userConnectionCredentials(user.blob);
		noteProjectConnections(validation.settings.connections);
		for (const connection of validation.settings.connections) {
			const userCredential = userCredentials.get(connection.id);
			markProjectConnection(connection, { file, ...(userCredential !== undefined ? { userCredential } : {}) });
		}
		if (Array.isArray(user.blob?.connections) && user.blob.connections.length > 0)
			issues.push({
				origin: sources.connections,
				path: "connections",
				message: PROJECT_CONNECTIONS_REPLACE_USER_CONNECTIONS,
				notice: true,
			});
		const removed = downgradeProjectRemovedConnections(merged, user.blob, validation, sources.connections);
		downgraded = removed.paths;
		issues.push(...removed.issues);
	} else markUserConnections(validation.settings.connections);
	const layersByOrigin = new Map<SettingsOrigin, RawLayer>([
		["user", user],
		["project", prepared.project],
		["project.local", prepared.local],
	]);
	const locators = new Map<SettingsOrigin, ((path: string) => number | undefined) | null>();
	const lineFor = (origin: SettingsOrigin, path: string): number | undefined => {
		if (!locators.has(origin)) {
			const text = layersByOrigin.get(origin)?.text;
			locators.set(origin, text === undefined ? null : createYamlLineLocator(text));
		}
		return locators.get(origin)?.(path);
	};
	for (const issue of validation.issues) {
		if (downgraded.has(issue.path)) continue;
		const origin = settingsSourceFor(sources, issue.path);
		const line = (issue.kind ?? "schema") === "schema" ? lineFor(origin, issue.path) : undefined;
		issues.push({
			origin,
			path: issue.path,
			message: issue.message,
			...(issue.unknownConnection !== undefined ? { unknownConnection: issue.unknownConnection } : {}),
			...(issue.notice ? { notice: true } : {}),
			...(line !== undefined ? { line } : {}),
		});
	}
	// AUD-2 finding 4: keep rejected input in diagnostics before attributing its fallback.
	for (const path of Object.keys(sources)) {
		const effective = settingsValueFor(validation.settings, path);
		const raw = settingsValueFor(merged, path);
		if (effective === undefined) {
			delete sources[path];
		} else if (
			!settingsValuesEqual(raw, effective) &&
			(!isRecord(effective) || !isRecord(raw)) &&
			(!Array.isArray(effective) || !Array.isArray(raw)) &&
			(downgraded.has(settingPathSegments(path).join(".")) ||
				validation.issues.some((issue) => issue.path === settingPathSegments(path).join(".")))
		) {
			pruneSources(sources, path);
			recordSources(effective, settingPathSegments(path), "built-in", sources);
		}
	}
	const externalAgentIds = new Set(validation.settings.integrations.externalAgents.entries.map((entry) => entry.id));
	const routeLayers = buildPerOriginRouteLayers(
		user,
		prepared,
		threadRoutes,
		validation.settings.routeSets,
		issues,
		sources.connections === "project" || sources.connections === "project.local",
		externalAgentIds,
	);
	attachRouteLayers(validation.settings, routeLayers);
	for (const layer of layersByOrigin.values()) {
		const version = layerVersionIssue(layer);
		if (version === null) continue;
		const others = issues.filter((issue) => issue.origin !== layer.origin);
		issues.splice(0, issues.length, ...others, version);
	}
	return { settings: validation.settings, sources, routeLayers };
}

interface ValidatedLayeredEntry {
	home: string;
	userText: string | null;
	verdict: WorkspaceTrustVerdict | null;
	projectText: string | null;
	projectError: string | undefined;
	projectSurfacePath: string | undefined;
	localText: string | null;
	localError: string | undefined;
	localSurfacePath: string | undefined;
	threadKey: string | null;
	knownAgentsKey: string | null;
	hasProjectConnections: boolean;
	layered: LayeredSettings;
	strictUserIssues: SettingsIssue[] | undefined;
}

const MAX_VALIDATED_LAYERED = 16;
const validatedLayeredCache = new Map<string, ValidatedLayeredEntry>();

function cloneLayeredSettings(layered: LayeredSettings): LayeredSettings {
	const settings = structuredClone(layered.settings);
	keepConnectionOrigins(layered.settings.connections, settings.connections);
	keepRouteLayers(layered.settings, settings);
	return {
		settings,
		sources: { ...layered.sources },
		issues: layered.issues.map((issue) => ({ ...issue })),
		layers: layered.layers.map((layer) => ({ ...layer })),
		routeLayers: structuredClone(layered.routeLayers),
	};
}

function strictIssuesForUser(user: RawLayer, userFile: string): SettingsIssue[] {
	if (user.blob === undefined) return [];
	const rawStrictUserIssues = validateSettings(user.blob).issues.filter((issue) => !issue.notice);
	return user.text !== undefined && rawStrictUserIssues.length > 0
		? attachSettingsIssueLocations(rawStrictUserIssues, userFile, user.text)
		: rawStrictUserIssues;
}

const noticeKey = (issue: Pick<SettingsIssue, "path" | "message">): string => `${issue.path}\u0000${issue.message}`;

function readLayeredSettingsCore(
	cwd: string | null,
	options: ReadLayeredSettingsOptions,
	computeStrictUserIssues: boolean,
): { layered: LayeredSettings; strictUserIssues: SettingsIssue[] } {
	const userFile = options.userPath ?? settingsReadPath();
	const userRead = readSettingsText(userFile);
	const captured = cwd === null ? undefined : captureProjectLayerSurface(cwd);
	const projectInfo = captured?.snapshot.files[0];
	const localInfo = captured?.snapshot.files[1];
	const home = homedir();
	const thread = threadLayerSource?.() ?? null;
	const threadKey = thread === null ? null : JSON.stringify(thread);
	const knownAgentsKey = knownAgentsCacheKey();
	const cacheKey =
		captured === undefined ? userFile : `${userFile}\u0000${captured.projectFile}\u0000${captured.localFile}`;

	if (userRead.kind !== "unreadable") {
		const userText = userRead.kind === "ok" ? userRead.text : null;
		const verdict = captured?.snapshot.verdict ?? null;
		const hit = validatedLayeredCache.get(cacheKey);
		if (
			hit !== undefined &&
			hit.home === home &&
			hit.userText === userText &&
			hit.verdict === verdict &&
			hit.projectText === (projectInfo?.text ?? null) &&
			hit.projectError === projectInfo?.error &&
			hit.projectSurfacePath === projectInfo?.path &&
			hit.localText === (localInfo?.text ?? null) &&
			hit.localError === localInfo?.error &&
			hit.localSurfacePath === localInfo?.path &&
			hit.threadKey === threadKey &&
			hit.knownAgentsKey === knownAgentsKey
		) {
			if (hit.hasProjectConnections) noteProjectConnections(hit.layered.settings.connections);
			reportSettingsWarnings(hit.layered.settings);
			if (computeStrictUserIssues && hit.strictUserIssues === undefined) {
				hit.strictUserIssues =
					userText === null
						? []
						: strictIssuesForUser(stripUserStoreProjectId(readRawLayer("user", userFile, [], userText), []), userFile);
			}
			return {
				layered: cloneLayeredSettings(hit.layered),
				strictUserIssues: computeStrictUserIssues ? (hit.strictUserIssues ?? []).map((issue) => ({ ...issue })) : [],
			};
		}
	}

	const issues: SettingsLayerIssue[] = [];
	const user = stripUserStoreProjectId(readRawLayer("user", userFile, issues, userRead), issues);
	const prepared = prepareProjectLayers(cwd, issues, user.blob, captured);
	const { settings, sources, routeLayers } = validateLayerStack(user, prepared, issues, thread);
	reportSettingsWarnings(settings);

	const strictUserIssues = computeStrictUserIssues ? strictIssuesForUser(user, userFile) : [];
	const layered: LayeredSettings = {
		settings,
		sources,
		issues,
		layers: [
			{ origin: "built-in", path: "(defaults)", present: true },
			{ origin: "user", path: userFile, present: user.blob !== undefined },
			...(cwd === null
				? []
				: [
						{ origin: "project" as const, path: prepared.projectFile, present: prepared.project.blob !== undefined },
						{
							origin: "project.local" as const,
							path: prepared.localFile,
							present: prepared.local.blob !== undefined,
						},
					]),
			...(thread === null ? [] : [{ origin: "thread" as const, path: thread.path, present: true }]),
		],
		routeLayers,
	};
	if (userRead.kind !== "unreadable") {
		validatedLayeredCache.delete(cacheKey);
		validatedLayeredCache.set(cacheKey, {
			home,
			userText: userRead.kind === "ok" ? userRead.text : null,
			verdict: captured?.snapshot.verdict ?? null,
			projectText: projectInfo?.text ?? null,
			projectError: projectInfo?.error,
			projectSurfacePath: projectInfo?.path,
			localText: localInfo?.text ?? null,
			localError: localInfo?.error,
			localSurfacePath: localInfo?.path,
			threadKey,
			knownAgentsKey,
			hasProjectConnections: sources.connections === "project" || sources.connections === "project.local",
			layered: cloneLayeredSettings(layered),
			strictUserIssues: computeStrictUserIssues ? strictUserIssues.map((issue) => ({ ...issue })) : undefined,
		});
		const oldest = validatedLayeredCache.keys().next();
		if (validatedLayeredCache.size > MAX_VALIDATED_LAYERED && !oldest.done) validatedLayeredCache.delete(oldest.value);
	}
	return { layered, strictUserIssues };
}

/**
 * Read and layer settings for `cwd`, returning the validated effective settings
 * plus per-leaf source attribution. Never throws: validation issues and layer
 * problems are returned, and the effective settings always validate (invalid
 * merges fall back to the schema defaults for the offending keys). A null `cwd`
 * reads the user layer alone, with no project lookup and no project layers.
 */
export function readLayeredSettings(cwd: string | null, options: ReadLayeredSettingsOptions = {}): LayeredSettings {
	return readLayeredSettingsCore(cwd, options, false).layered;
}

/**
 * Effective settings for `cwd`: the live config snapshot (or getter result)
 * when running, otherwise the layered settings for `cwd` (defaulting to
 * `process.cwd()`). Replaces `config?.get() ?? readSettings()`, whose fallback
 * silently dropped trusted project layers.
 */
export function effectiveSettings(
	source?: { get(): Readonly<PancodeSettings> } | (() => Readonly<PancodeSettings> | undefined) | null,
	cwd: string = process.cwd(),
): Readonly<PancodeSettings> {
	if (typeof source === "function") {
		const live = source();
		if (live !== undefined) return live;
	} else if (source != null) {
		return source.get();
	}
	return readLayeredSettings(cwd).settings;
}

/**
 * Read the complete effective stack once while retaining settings.yaml's
 * strict launch gate. Project-layer issues remain diagnostics, matching the
 * established best-effort workspace overlay contract.
 */
export function readStrictLayeredSettings(cwd: string, options: ReadLayeredSettingsOptions = {}): LayeredSettings {
	const { layered, strictUserIssues } = readLayeredSettingsCore(cwd, options, true);
	const userFile = layered.layers.find((layer) => layer.origin === "user")?.path;
	const reportedUserIssues = layered.issues
		.filter((issue) => issue.origin === "user" && !issue.notice)
		.map(
			({ path, message, kind, line }): SettingsIssue => ({
				path,
				message,
				...(kind ? { kind } : {}),
				...(userFile !== undefined && line !== undefined ? { file: userFile, line } : {}),
			}),
		);
	const same = (a: SettingsIssue, b: SettingsIssue) => a.path === b.path && a.message === b.message && a.kind === b.kind;
	const all = [...strictUserIssues, ...reportedUserIssues];
	const userIssues = all.filter((issue, index) => all.findIndex((candidate) => same(candidate, issue)) === index);
	if (userIssues.length > 0) throw new SettingsValidationError(userIssues);
	return layered;
}

/**
 * The user file is read from every directory, so a document about to be saved there must validate alone. A route to a
 * connection or a route set only this workspace's project layers declare would stop PanCode everywhere else; such an
 * issue says where the route belongs.
 */
function assertUserDocumentStandsAlone(
	nextSaved: unknown,
	cwd: string | null,
	standingNotices?: ReadonlySet<string>,
): void {
	const isStandingNotice = (issue: Pick<SettingsIssue, "path" | "message" | "notice">): boolean =>
		issue.notice === true && standingNotices?.has(noticeKey(issue)) === true;
	const issues = validateSettings(nextSaved).issues.filter((issue) => !isStandingNotice(issue));
	if (issues.length === 0) return;
	let projectOnly = false;
	if (cwd !== null) {
		const blob = isRecord(nextSaved) ? nextSaved : {};
		const stackIssues: SettingsLayerIssue[] = [];
		// The project's own routes stay out: one over the same role would hide a user route nothing declares.
		const prepared = prepareProjectLayers(cwd, stackIssues, blob);
		for (const layer of [prepared.project, prepared.local])
			if (layer.blob !== undefined) layer.blob = { ...layer.blob, routes: {} };
		validateLayerStack(
			{ origin: "user", path: settingsPath(), blob },
			prepared,
			stackIssues,
			threadLayerSource?.() ?? null,
		);
		projectOnly = !stackIssues.some((issue) => issue.origin === "user" && !isStandingNotice(issue));
	}
	throw new SettingsChangeError(
		projectOnly
			? issues.map((issue) => ({
					...issue,
					message: `${issue.message}; only this project's settings declare it, so save this at project scope instead (pancode routes set --scope local)`,
				}))
			: issues,
	);
}

/**
 * Atomically persist a mutation of the effective workspace settings into the
 * user layer. The candidate user document is re-layered with the same project
 * files before it is written, refusing a mutation that a higher-precedence
 * project leaf would silently override, and the saved document must validate
 * without them. A null `cwd` re-layers with no project at all.
 */
export function updateLayeredSettings(cwd: string | null, mutate: SettingsMutator): PancodeSettings {
	let committed: PancodeSettings | null = null;
	updateSavedSettingsDocument((saved) => {
		const userValidation = validateSettings(saved);
		const fatalUserIssues = userValidation.issues.filter((issue) => !issue.notice);
		const projectIdIssue = userStoreProjectIdIssue(saved);
		if (fatalUserIssues.length > 0 || projectIdIssue !== null) {
			throw new SettingsValidationError([...fatalUserIssues, ...(projectIdIssue !== null ? [projectIdIssue] : [])]);
		}
		const standingNotices = new Set(userValidation.issues.filter((issue) => issue.notice).map(noticeKey));
		const issues: SettingsLayerIssue[] = [];
		const prepared = prepareProjectLayers(cwd, issues, isRecord(saved) ? saved : undefined);
		const user: RawLayer = {
			origin: "user",
			path: settingsPath(),
			blob: isRecord(saved) ? saved : {},
		};
		const thread = threadLayerSource?.() ?? null;
		const before = validateLayerStack(user, prepared, issues, thread).settings;
		const candidate = structuredClone(before);
		const next = mutate(candidate) ?? candidate;
		const candidateValidation = validateSettings(JSON.parse(JSON.stringify(next)));
		if (candidateValidation.issues.length > 0) throw new SettingsChangeError(candidateValidation.issues);

		const nextSaved = applySettingsDelta(saved, before, candidateValidation.settings);
		assertUserDocumentStandsAlone(nextSaved, cwd, standingNotices);
		const finalIssues: SettingsLayerIssue[] = [];
		const final = validateLayerStack(
			{ origin: "user", path: settingsPath(), blob: isRecord(nextSaved) ? nextSaved : {} },
			prepared,
			finalIssues,
			thread,
		).settings;
		if (!settingsValuesEqual(final, candidateValidation.settings)) {
			throw new Error("a higher-precedence project setting prevents this settings update");
		}
		committed = final;
		return nextSaved;
	});
	if (committed === null) throw new Error("layered settings update did not commit");
	return committed;
}

function assertNotSymlink(path: string): void {
	try {
		if (lstatSync(path).isSymbolicLink()) throw new Error(`project settings path is a symlink: ${path}`);
	} catch (error) {
		if (!isRecord(error) || error.code !== "ENOENT") throw error;
	}
}

/** Why a save was refused before it began: what the files on disk hold, each fault by its file, line and key. */
function layerRefusal(layers: SettingsLayerInfo[], faults: ReadonlyArray<SettingsLayerIssue>): Error {
	return new Error(
		`nothing was saved: ${faults.map((fault) => formatSettingsLayerIssue({ layers }, fault)).join("; ")}`,
	);
}

/** Runs `run` under the lock of one of the project's two settings files, the shared one or the private local one. */
function withProjectSettingsLock<T>(
	cwd: string,
	origin: "project" | "project.local",
	run: (ctx: { file: string; readBlob: () => Record<string, unknown>; commit: (saved: unknown) => void }) => T,
): T {
	const projectFile = projectSettingsPath(cwd);
	const configDir = dirname(projectFile);
	const localFile = join(configDir, "settings.local.yaml");
	const [file, own, other] = origin === "project" ? ([projectFile, 0, 1] as const) : ([localFile, 1, 0] as const);
	assertNotSymlink(configDir);
	return withStateFileLockSync(file, () => {
		for (const path of [configDir, projectFile, localFile]) assertNotSymlink(path);
		const before = captureProjectSurface(cwd, "settings");
		const bothAbsent = before.files.every((entry) => entry.text === null && entry.error === undefined);
		if (before.verdict !== "trusted" && !bothAbsent) {
			throw new Error(`project settings are ${before.verdict}; review with pancode config trust settings before saving`);
		}
		const text = before.files[own]?.text ?? null;
		const readBlob = (): Record<string, unknown> => {
			const issues: SettingsLayerIssue[] = [];
			const layer = readRawLayer(origin, file, issues, text ?? undefined);
			const fault = issues[0] ?? layerVersionIssue(layer);
			if (fault !== null) throw layerRefusal([{ origin, path: file, present: true }], [fault]);
			return layer.blob ?? {};
		};
		const commit = (saved: unknown): void => {
			const bytes = renderYamlPreservingLayout(text, saved);
			assertOperatorTrustWriter();
			safeResourceWrite(file, bytes, { mode: 0o600 });
			const after = captureProjectSurface(cwd, "settings");
			if (
				after.files[other]?.hash !== before.files[other]?.hash ||
				after.files[own]?.text !== bytes ||
				!after.contentHash
			) {
				throw new Error("project settings changed while saving; review with pancode config trust settings");
			}
			recordProjectSurfaceTrust(cwd, "settings", after.contentHash);
		};
		return run({ file, readBlob, commit });
	});
}

/**
 * Persist one explicit project-scoped settings mutation in the private local
 * layer. The existing settings surface must already be trusted, unless both
 * project files are absent. The exact bytes written are then approved so the
 * setting remains active on the next read and boot; a later manual edit still
 * invalidates that approval. `pin` names a leaf written even when it equals the
 * inherited value, so an explicit `config set --scope project` takes effect in this layer.
 */
export function updateProjectLocalSettings(
	cwd: string,
	mutate: SettingsMutator,
	options: { pin?: string } = {},
): PancodeSettings {
	return withProjectSettingsLock(cwd, "project.local", ({ file, readBlob, commit }) => {
		const layered = readStrictLayeredSettings(cwd);
		const faults = layered.issues.filter((issue) => !issue.notice);
		if (faults.length > 0) throw layerRefusal(layered.layers, faults);
		const current = layered.settings;
		const candidate = structuredClone(current);
		const next = mutate(candidate) ?? candidate;
		const validation = validateSettings(JSON.parse(JSON.stringify(next)));
		if (validation.issues.length > 0) throw new SettingsChangeError(validation.issues);
		const delta = applySettingsDelta(readBlob(), current, validation.settings);
		const saved = options.pin !== undefined ? pinSettingsLeaf(delta, validation.settings, options.pin) : delta;
		const userIssues: SettingsLayerIssue[] = [];
		const user = readRawLayer("user", settingsPath(), userIssues);
		const stackIssues: SettingsLayerIssue[] = [];
		const prepared = prepareProjectLayers(cwd, stackIssues, user.blob);
		const projectConfine =
			isRecord(prepared.project.blob?.safety) && Array.isArray(prepared.project.blob.safety.confine)
				? prepared.project.blob.safety.confine
				: undefined;
		const candidateIssues: SettingsLayerIssue[] = [];
		const strippedLocal = stripCredentials(
			stripProjectLayer(
				saved as Record<string, unknown>,
				"project.local",
				candidateIssues,
				user.blob,
				userAutonomy(user.blob),
				projectConfine,
			),
			"project.local",
			"",
			candidateIssues,
		) as Record<string, unknown>;
		if (candidateIssues.length > 0) throw new SettingsChangeError(candidateIssues);
		stackIssues.push(...userIssues);
		const final = validateLayerStack(
			user,
			{
				...prepared,
				local: { origin: "project.local", path: file, blob: strippedLocal },
			},
			stackIssues,
			threadLayerSource?.() ?? null,
		).settings;
		const brought = stackIssues.filter((issue) => !issue.notice);
		if (brought.length > 0) throw layerRefusal(layered.layers, brought);
		if (!settingsValuesEqual(final, validation.settings)) {
			throw new Error("project settings save would not produce the requested effective settings");
		}
		commit(saved);
		const committed = readStrictLayeredSettings(cwd).settings;
		if (!settingsValuesEqual(committed, validation.settings)) {
			throw new Error("project settings save was overridden by another settings layer");
		}
		return committed;
	});
}

/**
 * Effective origin of one dotted key path: the layer that set it, or built-in
 * when no layer did. A parent path's origin applies when the exact leaf was not
 * individually tracked.
 */
function hasRecordedChild(sources: Record<string, SettingsOrigin>, parent: string): boolean {
	return Object.keys(sources).some((key) => key.startsWith(`${parent}.`) || key.startsWith(`${parent}[`));
}

export function settingsSourceFor(sources: Record<string, SettingsOrigin>, keyPath: string): SettingsOrigin {
	const path = sources[keyPath]
		? keyPath
		: (Object.keys(sources).find((path) => settingPathSegments(path).join(".") === keyPath) ?? keyPath);
	const segments = settingPathSegments(path);
	const exact = sources[settingPath(segments)];
	if (exact) return exact;
	segments.pop();
	while (segments.length > 0) {
		const parent = settingPath(segments);
		const direct = sources[parent];
		// Arrays and scalars replace wholesale, so such a parent set everything under it. An object merges key by key:
		// `interface:` in a file says nothing about a key it does not list, which stays at its default (F10).
		if (direct && !hasRecordedChild(sources, parent)) return direct;
		segments.pop();
	}
	return "built-in";
}

/** `safety.confine` as the layers for `cwd` give it now (P8); unreadable settings confine nothing. */
export function layeredConfineList(cwd: string | null): ReadonlyArray<string> {
	try {
		return readLayeredSettings(cwd).settings.safety.confine;
	} catch {
		return [];
	}
}

/** `safety.homeReads` for the main session as the layers for `cwd` give it now, which a confined integration (P8) reads by too. */
export function layeredMainHomeReads(cwd: string | null): HomeReadList | undefined {
	try {
		return homeReadList(readLayeredSettings(cwd).settings.safety.homeReads, "main");
	} catch {
		return undefined;
	}
}

/** `safety.sandbox` as the layers resolve it for `cwd`; the default when the settings cannot be read. */
export function layeredSandboxMode(cwd: string | null): SandboxMode {
	try {
		return readLayeredSettings(cwd).settings.safety.sandbox;
	} catch {
		return DEFAULT_SETTINGS.safety.sandbox;
	}
}

function mutateRawRoutesBatch(
	blob: Record<string, unknown>,
	entries: ReadonlyArray<{ key: string; value: RouteEntryValue | null }>,
	routeSets: RouteSetsRaw | undefined,
): Record<string, unknown> {
	const next: Record<string, unknown> = structuredClone(blob);
	if (routeSets !== undefined) {
		if (Object.keys(routeSets).length === 0) delete next.routeSets;
		else next.routeSets = routeSets;
	}
	const routes: Record<string, unknown> = isRecord(next.routes) ? { ...next.routes } : {};
	for (const { key, value } of entries) {
		if (value === null) delete routes[key];
		else routes[key] = value;
	}
	if (Object.keys(routes).length === 0) delete next.routes;
	else next.routes = routes;
	return next;
}

const validatedEntries = (routes: RouteTableRaw) =>
	Object.entries(routes).map(([key, value]) => ({ key, value: validateRouteWriteEntry(key, value) }));

/**
 * Atomically validate and commit a batch of user-scope route entries under one settings file lock. `routeSets`, when
 * given, replaces the file's own sets.
 */
export function writeUserRoutes(routes: RouteTableRaw, cwd: string | null, routeSets?: RouteSetsRaw): void {
	const normalized = validatedEntries(routes);
	const touchedPaths = new Set(normalized.map(({ key }) => `routes.${key}`));
	updateSavedSettingsDocument((saved) => {
		const userBlob = isRecord(saved) ? saved : {};
		const standingNotices = new Set(
			validateSettings(userBlob)
				.issues.filter((issue) => issue.notice && !touchedPaths.has(issue.path))
				.map(noticeKey),
		);
		const nextSaved = mutateRawRoutesBatch(userBlob, normalized, routeSets);
		const projectIdIssue = userStoreProjectIdIssue(nextSaved);
		if (projectIdIssue !== null) throw new SettingsChangeError([projectIdIssue]);
		assertUserDocumentStandsAlone(nextSaved, cwd, standingNotices);
		return nextSaved;
	});
}

const projectRouteWriter =
	(origin: "project" | "project.local") =>
	(routes: RouteTableRaw, cwd: string, routeSets?: RouteSetsRaw): void => {
		const normalized = validatedEntries(routes);
		withProjectSettingsLock(cwd, origin, ({ file, readBlob, commit }) => {
			const userIssues: SettingsLayerIssue[] = [];
			const user = readRawLayer("user", settingsPath(), userIssues);
			const broken = [...userIssues, ...strictIssuesForUser(user, user.path)];
			if (broken.length > 0) throw new SettingsValidationError(broken);
			const layerIssues: SettingsLayerIssue[] = [];
			const prepared = prepareProjectLayers(cwd, layerIssues, user.blob);
			const issuesWith = (blob: Record<string, unknown>): SettingsLayerIssue[] => {
				const issues: SettingsLayerIssue[] = [];
				stripProjectJudgeRoutes(blob, origin, issues, user.blob);
				const layer = { origin, path: file, blob };
				// The private file stays out of the shared one's check: other checkouts lack it, and it can hide a route.
				const layers =
					origin === "project"
						? { ...prepared, project: layer, local: { ...prepared.local, blob: undefined } }
						: { ...prepared, local: layer };
				validateLayerStack(user, layers, issues, null);
				return issues;
			};
			const key = (issue: SettingsLayerIssue): string => `${issue.origin}\u0000${noticeKey(issue)}`;
			const before = readBlob();
			const saved = mutateRawRoutesBatch(before, normalized, routeSets);
			// The stack may already carry notices (a project connections list replacing the user's), so only an issue these
			// routes bring refuses the save.
			const others = mutateRawRoutesBatch(
				before,
				normalized.map((entry) => ({ ...entry, value: null })),
				undefined,
			);
			const standing = new Set(issuesWith(others).map(key));
			const added = [
				// The other file's sets arrive without the judge route they may not hold, so only its issue tells of it.
				...layerIssues.filter((issue) => issue.origin !== origin && issue.path.startsWith(`routeSets.${routes.use}.`)),
				...issuesWith(saved).filter((issue) => !standing.has(key(issue))),
			];
			if (added.length > 0) throw new SettingsChangeError(added);
			commit(saved);
		});
	};

/** `writeUserRoutes` for the project's private local file. */
export const writeProjectLocalRoutes = projectRouteWriter("project.local");
/** `writeUserRoutes` for the project's shared file. Only `pancode routes` passes it, so no session writes a tracked file. */
export const writeProjectRoutes = projectRouteWriter("project");

registerRouteWriters({ user: writeUserRoutes, "project.local": writeProjectLocalRoutes });
