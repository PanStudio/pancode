// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Portable settings allowlist, export serialization, import validation and
 * unified diff generation for `pancode config export` and `pancode config import`.
 *
 * Security rests on an explicit leaf allowlist rather than a denylist: only
 * portable behavioral toggles and numeric/enum profile values may enter an
 * exported document or be accepted on import. Connections, credentials, funding,
 * node hosts, identity files, absolute paths, egress allowlists, proxies, trust
 * grants, yolo acceptance records, hub remotes, embedding fingerprints and
 * schema version cannot cross the boundary by construction.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createTwoFilesPatch } from "diff";
import { parse as parseYaml } from "yaml";
import type { PancodeSettings } from "../core/config.js";
import { settingsValuesEqual } from "../core/config.js";
import { readPancodeVersion, resolvePackageRoot } from "../core/package-root.js";
import { AUTHORIZATION_SHAPE, holdsCredentialShape } from "../core/secret-shapes.js";
import { getAtPath, setAtPath } from "../core/session-routing.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { validateSettings } from "../core/settings-validate.js";
import { isRecord } from "../core/type-guards.js";
import { renderYamlPreservingLayout } from "../core/yaml-preserve.js";
import { URL_USERINFO_PATTERNS, URL_USERNAME_TOKEN_RE } from "../lib/secrets/redaction.js";

const PORTABLE_WORKTREE_ROOT_MODES: ReadonlySet<string> = new Set(["disk", "tmpfs", "auto"]);

/** Bundled maintainer presets shipped under `hub/settings/`. */
export const BUNDLED_SETTINGS_PRESETS = ["minimal", "everyday", "fleet"] as const;

const PRESET_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/u;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EXPORT_TOP_LEVEL_KEYS = new Set(["name", "description", "pancodeVersion", "settings"]);
const FILESYSTEM_PATH_RE = /^(?:\/(?:\S|$)|~(?:[/\\]|$)|[A-Za-z]:[/\\]|\\\\)/u;

/** Global credential regexes whose `lastIndex` must reset before each test. */
const GLOBAL_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
	AUTHORIZATION_SHAPE.re,
	URL_USERNAME_TOKEN_RE,
	...URL_USERINFO_PATTERNS,
];

/** Extra credential patterns beyond `CREDENTIAL_SHAPES` for defense in depth. */
const EXTRA_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
	/\bsk-(?:proj-|ant-[a-z0-9-]+-)?[A-Za-z0-9_-]{16,}\b/u,
	/\bAIza[0-9A-Za-z_-]{35}\b/u,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u,
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u,
	/[?&](?:api_?key|access_?token|auth|token|secret|password|passwd|sig)=/iu,
];

/**
 * Every leaf permitted in a portable settings export or import, grouped by section
 * in canonical export order. Every leaf is a boolean, finite number, null, closed enum,
 * closed enum array, BCP 47 language tag, or symbolic worktree mode (`disk`, `tmpfs`, `auto`).
 */
const PORTABLE_LEAF_SPEC = `
turnControl: hooks
chat: thinkingLevel modelPicker.recentLimit maxOutputTokens prewarm cacheKeepalive loopsUntilStopped replyLanguage
chat.retry: enabled maxRetries baseDelayMs maxDelayMs streamStallMs firstTokenStallMs
chat.steering.triage: enabled thinkingLevel minQueued timeoutMs autoInterrupt
fleet: default.thinkingLevel adaptiveRouting.roles adaptiveRouting.postures permissions.mode permissions.escalation.timeoutMs permissions.escalation.fallback concurrency staggerSharedPrefix worktrees.root
fleet.retry: maxRetries routeCooldownMs breakerThreshold
fleet.limits: toolCallsPerRun runTimeoutMs internalRunTimeoutMs
fleet.history: maxRuns journal
context: toolResultMaxBytes
context.workingSet: enabled policy profile target protectLastTurns protectLastSteps minEvictableTokens rearmFraction
context.compaction: auto threshold maxTokens provider
context.memory: enabled sideShare surfaces.observe surfaces.delivery surfaces.lessons surfaces.correct surfaces.bank surfaces.history thinkingLevel cadenceToolCalls trajectorySteps maxOutputTokens timeoutMs
context.semantic: enabled modalities background
safety: autonomy
safety.limits: sessionCostUsd chatToolCallsPerTurn readBytesPerCall observationBytesPerTurn templateToolCallsPerTurnMax templateObservationBytesPerTurnMax workerResponseTimeoutMs autonomousToolCalls autonomousMinutes autonomousTokens bashIdleTimeoutMs
safety: review.enabled review.cadenceToolCalls sandbox egress.main.mode egress.main.presets egress.workers.mode egress.workers.presets
safety.resources.main: memoryMiB tasks cpuPercent
safety.resources.workers: memoryMiB tasks cpuPercent
safety: sandboxUnixSockets workerIsolation sandboxCacheMaxGiB homeReads.main homeReads.workers homeReads.toolchains snapshots unattendedAfterMs yoloConfinement judge.enabled
interface: exitSummary demo terminalProgress outputDetail mode fullscreenScrollbar smoothStreaming desktopNotifications autoUpdate guiTurnCapacity
interface.panes: notifications layout inEditorTerminal workers.ratio board.ratio files.enabled files.mode files.profile files.followCwd files.ratio
integrations.externalAgents.defaults: connectTimeoutMs turnTimeoutMs permissionTimeoutMs toolGovernance
integrations: hub.sync git.commitAttribution git.commitAuthor
telemetry: mode research.content research.deltas research.providerHeaders research.busTrace
report: offers
prompts: profile
`;

export const PORTABLE_SETTING_LEAVES: ReadonlySet<string> = new Set(
	PORTABLE_LEAF_SPEC.trim()
		.split("\n")
		.flatMap((line) => {
			const [prefix = "", leaves = ""] = line.split(": ");
			return leaves.split(" ").map((leaf) => `${prefix}.${leaf}`);
		}),
);

/** Strict ancestor prefixes of `PORTABLE_SETTING_LEAVES`, used to validate nested YAML maps. */
const PORTABLE_SETTING_PREFIXES: ReadonlySet<string> = new Set(
	[...PORTABLE_SETTING_LEAVES].flatMap((leaf) => {
		const parts = leaf.split(".");
		return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("."));
	}),
);

export interface PortableSettingsExport {
	readonly name: string;
	readonly description: string;
	readonly pancodeVersion: string;
	readonly settings: Record<string, unknown>;
}

export type PortableSettingsParseResult =
	| { readonly ok: true; readonly document: PortableSettingsExport; readonly leafPaths: string[] }
	| { readonly ok: false; readonly errors: string[] };

export interface SafetyLoosening {
	readonly path: string;
	readonly from: unknown;
	readonly to: unknown;
	readonly summary: string;
}

export interface PortableImportDiff {
	readonly candidate: PancodeSettings;
	readonly changedPaths: string[];
	readonly safetyLoosenings: ReadonlyArray<SafetyLoosening>;
	readonly unifiedDiff: string;
}

function hasControlChars(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || (code >= 0x7f && code <= 0x9f)) return true;
	}
	return false;
}

function stringHasSecretShape(text: string): boolean {
	if (holdsCredentialShape(text)) return true;
	if (EXTRA_SECRET_PATTERNS.some((re) => re.test(text))) return true;
	return GLOBAL_SECRET_PATTERNS.some((re) => {
		re.lastIndex = 0;
		return re.test(text);
	});
}

function someString(value: unknown, predicate: (text: string) => boolean): boolean {
	if (typeof value === "string") return predicate(value);
	if (Array.isArray(value)) return value.some((item) => someString(item, predicate));
	return isRecord(value) && Object.values(value).some((item) => someString(item, predicate));
}

/** True when any string inside `value` matches a credential, token, private key, or secret URL shape. */
export function hasSecretShapedValue(value: unknown): boolean {
	return someString(value, stringHasSecretShape);
}

function setNestedValue(target: Record<string, unknown>, path: string, value: unknown): void {
	const parts = path.split(".");
	let cursor = target;
	for (const key of parts.slice(0, -1)) {
		if (!isRecord(cursor[key])) cursor[key] = {};
		cursor = cursor[key] as Record<string, unknown>;
	}
	cursor[parts.at(-1) as string] = structuredClone(value);
}

function readNestedValue(source: Record<string, unknown>, path: string): unknown {
	let cursor: unknown = source;
	for (const part of path.split(".")) {
		if (!isRecord(cursor) || !Object.hasOwn(cursor, part)) return undefined;
		cursor = cursor[part];
	}
	return cursor;
}

function portableLeafProblem(path: string, value: unknown): string | null {
	if (path === "fleet.worktrees.root" && (typeof value !== "string" || !PORTABLE_WORKTREE_ROOT_MODES.has(value))) {
		return "fleet.worktrees.root must be disk, tmpfs or auto; filesystem paths are excluded from portable settings";
	}
	if (hasSecretShapedValue(value)) return `${path}: value contains a secret-shaped token`;
	if (someString(value, (text) => FILESYSTEM_PATH_RE.test(text.trim()))) {
		return `${path}: filesystem paths are not allowed in portable settings`;
	}
	return null;
}

/** Build the portable settings subset strictly from `PORTABLE_SETTING_LEAVES`. */
export function extractPortableSettings(settings: Readonly<PancodeSettings>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const path of PORTABLE_SETTING_LEAVES) {
		const value = getAtPath(settings, path);
		if (value !== undefined && portableLeafProblem(path, value) === null) setNestedValue(out, path, value);
	}
	return out;
}

function validateMetadata(name: unknown, description: unknown, pancodeVersion: unknown): string[] {
	const checks: ReadonlyArray<readonly ["name" | "description" | "pancodeVersion", unknown, boolean, number]> = [
		["name", name, true, 64],
		["description", description, false, 500],
		["pancodeVersion", pancodeVersion, true, 64],
	];
	const errors: string[] = [];
	for (const [field, value, required, maxLength] of checks) {
		if (typeof value !== "string") errors.push(`${field} must be a string`);
		else if (required && value.trim().length === 0) errors.push(`${field} must be a non-empty string`);
		else if (value.trim().length > maxLength) errors.push(`${field} exceeds ${maxLength} characters`);
		else if (hasControlChars(value)) errors.push(`${field} contains control characters`);
		else if (stringHasSecretShape(value)) errors.push(`${field} contains a secret-shaped token`);
	}
	return errors;
}

export function buildPortableSettingsExport(
	settings: Readonly<PancodeSettings>,
	options: { name: string; description: string; pancodeVersion?: string },
): PortableSettingsExport {
	const name = options.name.trim();
	const description = options.description.trim();
	const pancodeVersion = (options.pancodeVersion ?? readPancodeVersion()).trim();
	const problem = validateMetadata(name, description, pancodeVersion)[0];
	if (problem !== undefined) throw new Error(problem);
	return { name, description, pancodeVersion, settings: extractPortableSettings(settings) };
}

/** Parse a portable settings YAML document, rejecting unknown keys, disallowed leaves, secrets and schema issues. */
export function parsePortableSettingsExport(yamlText: string): PortableSettingsParseResult {
	let raw: unknown;
	try {
		raw = parseYaml(yamlText, { maxAliasCount: 100 });
	} catch (error) {
		return { ok: false, errors: [`invalid YAML: ${error instanceof Error ? error.message : String(error)}`] };
	}
	if (!isRecord(raw)) return { ok: false, errors: ["portable settings export must be a YAML map"] };
	const errors = [
		...Object.keys(raw)
			.filter((key) => !EXPORT_TOP_LEVEL_KEYS.has(key))
			.map((key) => `unknown top-level key: ${key}`),
		...validateMetadata(raw.name, raw.description ?? "", raw.pancodeVersion),
	];
	if (!isRecord(raw.settings)) {
		errors.push("settings must be a YAML map");
		return { ok: false, errors };
	}

	const leafPaths: string[] = [];
	const walk = (node: Record<string, unknown>, prefix: string): void => {
		for (const [key, value] of Object.entries(node)) {
			const path = prefix ? `${prefix}.${key}` : key;
			if (RESERVED_KEYS.has(key)) errors.push(`disallowed setting key: ${path}`);
			else if (PORTABLE_SETTING_LEAVES.has(path)) {
				const problem = portableLeafProblem(path, value);
				if (problem !== null) errors.push(problem);
				else leafPaths.push(path);
			} else if (PORTABLE_SETTING_PREFIXES.has(path)) {
				if (!isRecord(value)) errors.push(`${path}: expected a YAML map`);
				else walk(value, path);
			} else errors.push(`disallowed setting key: ${path}`);
		}
	};
	walk(raw.settings, "");
	if (errors.length > 0) return { ok: false, errors };

	const validation = validateSettings(raw.settings);
	if (validation.issues.length > 0) {
		return { ok: false, errors: validation.issues.map((issue) => `${issue.path}: ${issue.message}`) };
	}

	const normalizedSettings: Record<string, unknown> = {};
	for (const path of leafPaths) {
		const resolved = getAtPath(validation.settings, path);
		// Keep optional leaves explicitly set to null (such as safety.review.cadenceToolCalls) as undefined on apply.
		setNestedValue(
			normalizedSettings,
			path,
			readNestedValue(raw.settings, path) === null && resolved === undefined ? null : resolved,
		);
	}
	return {
		ok: true,
		document: {
			name: (raw.name as string).trim(),
			description: typeof raw.description === "string" ? raw.description.trim() : "",
			pancodeVersion: (raw.pancodeVersion as string).trim(),
			settings: normalizedSettings,
		},
		leafPaths,
	};
}

const AUTONOMY_RANK: Record<string, number> = { default: 0, yolo: 1 };
const YOLO_CONFINEMENT_RANK: Record<string, number> = { contained: 0, unconfined: 1 };
const SANDBOX_RANK: Record<string, number> = { off: 0, auto: 1, required: 2 };
const UNIX_SOCKETS_RANK: Record<string, number> = { block: 0, owned: 1, allow: 2 };
const WORKER_ISOLATION_RANK: Record<string, number> = { children: 0, process: 1 };
const EGRESS_RANK: Record<string, number> = { off: 0, proxied: 1, open: 2 };
const HOME_READS_RANK: Record<string, number> = { listed: 0, open: 1 };
const SNAPSHOTS_RANK: Record<string, number> = { off: 0, auto: 1 };
const FLEET_PERMISSION_RANK: Record<string, number> = { deny: 0, fail: 0, escalate: 1, judge: 2, main: 3 };

const ZERO_IS_OFF_LIMIT_PATHS: ReadonlySet<string> = new Set([
	"safety.limits.sessionCostUsd",
	"safety.limits.autonomousToolCalls",
	"safety.limits.autonomousMinutes",
	"safety.limits.autonomousTokens",
	"safety.limits.bashIdleTimeoutMs",
]);

const NULL_IS_TIGHTEST_LIMIT_PATHS: ReadonlySet<string> = new Set([
	"safety.limits.templateToolCallsPerTurnMax",
	"safety.limits.templateObservationBytesPerTurnMax",
]);

const POSITIVE_CAP_LIMIT_PATHS: ReadonlySet<string> = new Set([
	"safety.limits.chatToolCallsPerTurn",
	"safety.limits.readBytesPerCall",
	"safety.limits.observationBytesPerTurn",
	"safety.limits.workerResponseTimeoutMs",
	"fleet.limits.toolCallsPerRun",
	"fleet.limits.runTimeoutMs",
	"fleet.limits.internalRunTimeoutMs",
]);

function formatValue(value: unknown): string {
	return value === undefined ? "unset" : JSON.stringify(value);
}

function addedStrings(before: unknown, after: unknown): string[] {
	if (!Array.isArray(after)) return [];
	const current = new Set(Array.isArray(before) ? before.map(String) : []);
	return after.map(String).filter((entry) => !current.has(entry));
}

function checkSafetyLoosening(path: string, before: unknown, after: unknown): SafetyLoosening | null {
	const loosening = (reason: string): SafetyLoosening => ({
		path,
		from: before,
		to: after,
		summary: `${path}: ${formatValue(before)} -> ${formatValue(after)} (${reason})`,
	});
	const rankMoved = (ranks: Record<string, number>, direction: "higher" | "lower"): boolean => {
		const b = ranks[String(before)];
		const a = ranks[String(after)];
		if (b === undefined || a === undefined) return false;
		return direction === "higher" ? a > b : a < b;
	};
	if (path === "safety.autonomy") return rankMoved(AUTONOMY_RANK, "higher") ? loosening("loosens autonomy") : null;
	if (path === "safety.yoloConfinement")
		return rankMoved(YOLO_CONFINEMENT_RANK, "higher") ? loosening("lifts yolo containment") : null;
	if (path === "safety.sandbox") return rankMoved(SANDBOX_RANK, "lower") ? loosening("loosens OS sandbox") : null;
	if (path === "safety.judge.enabled")
		return before === true && after === false ? loosening("disables safety judge") : null;
	if (path === "safety.review.enabled")
		return before === true && after === false ? loosening("disables review watchdog") : null;
	if (path === "safety.review.cadenceToolCalls") {
		if (
			before !== undefined &&
			(after === undefined || (typeof before === "number" && typeof after === "number" && after > before))
		)
			return loosening("loosens review watchdog cadence");
		return null;
	}
	if (path === "safety.snapshots")
		return rankMoved(SNAPSHOTS_RANK, "lower") ? loosening("disables workspace snapshots") : null;
	if (path === "safety.sandboxUnixSockets")
		return rankMoved(UNIX_SOCKETS_RANK, "higher") ? loosening("widens sandbox unix-socket access") : null;
	if (path === "safety.workerIsolation")
		return rankMoved(WORKER_ISOLATION_RANK, "lower") ? loosening("lowers worker isolation") : null;
	if (path === "safety.egress.main.mode" || path === "safety.egress.workers.mode")
		return rankMoved(EGRESS_RANK, "higher") ? loosening("widens shell network egress") : null;
	if (path === "safety.egress.main.presets" || path === "safety.egress.workers.presets") {
		const added = addedStrings(before, after);
		return added.length > 0
			? { path, from: before, to: after, summary: `${path}: adds egress preset(s) ${added.join(", ")}` }
			: null;
	}
	if (path === "safety.homeReads.main" || path === "safety.homeReads.workers")
		return rankMoved(HOME_READS_RANK, "higher") ? loosening("widens home directory reads") : null;
	if (path === "safety.homeReads.toolchains") {
		const added = addedStrings(before, after);
		return added.length > 0
			? { path, from: before, to: after, summary: `${path}: adds home-read toolchain(s) ${added.join(", ")}` }
			: null;
	}
	if (path === "safety.unattendedAfterMs") {
		return typeof before === "number" && typeof after === "number" && after < before
			? loosening("shortens unattended wait")
			: null;
	}
	if (path === "fleet.permissions.mode")
		return rankMoved(FLEET_PERMISSION_RANK, "higher") ? loosening("loosens fleet permission mode") : null;
	if (ZERO_IS_OFF_LIMIT_PATHS.has(path)) {
		if (typeof before === "number" && typeof after === "number" && before > 0 && (after === 0 || after > before))
			return loosening(after === 0 ? "disables cap" : "raises cap");
		return null;
	}
	if (NULL_IS_TIGHTEST_LIMIT_PATHS.has(path)) {
		if (typeof after === "number" && (before === null || (typeof before === "number" && after > before)))
			return loosening("raises cap");
		return null;
	}
	if (POSITIVE_CAP_LIMIT_PATHS.has(path)) {
		return typeof before === "number" && typeof after === "number" && after > before ? loosening("raises cap") : null;
	}
	if (path.startsWith("safety.resources.main.") || path.startsWith("safety.resources.workers.")) {
		if (typeof before === "number" && (after === null || (typeof after === "number" && after > before)))
			return loosening(after === null ? "removes resource ceiling" : "raises resource ceiling");
		return null;
	}
	return null;
}

/**
 * Overlay the imported portable leaves onto `current`, validate the resulting
 * settings and produce one unified diff over only the leaves that changed.
 */
export function diffPortableImport(
	current: Readonly<PancodeSettings>,
	imported: PortableSettingsExport,
	leafPaths: ReadonlyArray<string>,
): PortableImportDiff {
	const candidate = structuredClone(current) as PancodeSettings;
	for (const path of leafPaths) {
		const incoming = readNestedValue(imported.settings, path);
		// A null on an optional-undefined schema leaf clears it rather than writing null.
		setAtPath(
			candidate,
			path,
			incoming === null && path === "safety.review.cadenceToolCalls" ? undefined : structuredClone(incoming),
		);
	}
	const revalidated = validateSettings(JSON.parse(JSON.stringify(candidate)));
	if (revalidated.issues.length > 0) {
		throw new Error(revalidated.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
	}
	const changedPaths: string[] = [];
	const safetyLoosenings: SafetyLoosening[] = [];
	const beforeSubset: Record<string, unknown> = {};
	const afterSubset: Record<string, unknown> = {};
	for (const path of leafPaths) {
		const before = getAtPath(current, path);
		const after = getAtPath(revalidated.settings, path);
		if (settingsValuesEqual(before, after)) continue;
		changedPaths.push(path);
		const loosened = checkSafetyLoosening(path, before, after);
		if (loosened !== null) safetyLoosenings.push(loosened);
		if (before !== undefined) setNestedValue(beforeSubset, path, before);
		if (after !== undefined) setNestedValue(afterSubset, path, after);
	}
	if (changedPaths.length === 0) {
		return { candidate: revalidated.settings, changedPaths: [], safetyLoosenings: [], unifiedDiff: "" };
	}
	const render = (doc: Record<string, unknown>) =>
		Object.keys(doc).length > 0 ? renderYamlPreservingLayout(null, doc) : "";
	const unifiedDiff = createTwoFilesPatch(
		"settings.yaml",
		"settings.yaml",
		render(beforeSubset),
		render(afterSubset),
		"current",
		`import:${imported.name}`,
		{ context: 3 },
	).trimEnd();
	return { candidate: revalidated.settings, changedPaths, safetyLoosenings, unifiedDiff };
}

export interface TextSink {
	write(chunk: string): unknown;
}

export function describeSettingsError(error: unknown): string {
	if (error instanceof SettingsValidationError) {
		return error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
	}
	return error instanceof Error ? error.message : String(error);
}

/** Resolve a bundled preset slug (`minimal`, `everyday`, `fleet`) to its packaged YAML path, or null. */
export function resolveBundledPresetPath(name: string): string | null {
	if (!PRESET_SLUG_RE.test(name)) return null;
	const candidate = join(resolvePackageRoot(), "hub", "settings", `${name}.yaml`);
	return existsSync(candidate) ? candidate : null;
}
