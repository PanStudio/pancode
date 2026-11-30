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
import { validateSettings } from "../core/settings-validate.js";
import { isRecord } from "../core/type-guards.js";
import { renderYamlPreservingLayout } from "../core/yaml-preserve.js";
import { URL_USERINFO_PATTERNS, URL_USERNAME_TOKEN_RE } from "../lib/secrets/redaction.js";

/** Symbolic worktree root modes that carry no machine-local filesystem path. */
const PORTABLE_WORKTREE_ROOT_MODES: ReadonlySet<string> = new Set(["disk", "tmpfs", "auto"]);

/** Bundled maintainer presets shipped under `hub/settings/`. */
export const BUNDLED_SETTINGS_PRESETS = ["minimal", "everyday", "fleet"] as const;

const PRESET_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/u;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EXPORT_TOP_LEVEL_KEYS = new Set(["name", "description", "pancodeVersion", "settings"]);

function hasControlChars(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true;
		if (code >= 0x7f && code <= 0x9f) return true;
	}
	return false;
}

/** Extra credential patterns beyond `CREDENTIAL_SHAPES` for defense in depth. */
const EXTRA_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
	/\bsk-(?:proj-|ant-[a-z0-9-]+-)?[A-Za-z0-9_-]{16,}\b/u,
	/\bAIza[0-9A-Za-z_-]{35}\b/u,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u,
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u,
	/[?&](?:api_?key|access_?token|auth|token|secret|password|passwd|sig)=/iu,
];

/**
 * Every leaf permitted in a portable settings export or import.
 * Every leaf here is a boolean, finite number, null, closed enum, closed enum
 * array, BCP 47 language tag, or symbolic worktree mode (`disk`, `tmpfs`, `auto`).
 */
export const PORTABLE_SETTING_LEAVES: ReadonlySet<string> = new Set([
	"turnControl.hooks",
	"chat.thinkingLevel",
	"chat.modelPicker.recentLimit",
	"chat.maxOutputTokens",
	"chat.prewarm",
	"chat.cacheKeepalive",
	"chat.loopsUntilStopped",
	"chat.replyLanguage",
	"chat.retry.enabled",
	"chat.retry.maxRetries",
	"chat.retry.baseDelayMs",
	"chat.retry.maxDelayMs",
	"chat.retry.streamStallMs",
	"chat.retry.firstTokenStallMs",
	"chat.steering.triage.enabled",
	"chat.steering.triage.thinkingLevel",
	"chat.steering.triage.minQueued",
	"chat.steering.triage.timeoutMs",
	"chat.steering.triage.autoInterrupt",
	"fleet.default.thinkingLevel",
	"fleet.adaptiveRouting.roles",
	"fleet.adaptiveRouting.postures",
	"fleet.permissions.mode",
	"fleet.permissions.escalation.timeoutMs",
	"fleet.permissions.escalation.fallback",
	"fleet.concurrency",
	"fleet.staggerSharedPrefix",
	"fleet.worktrees.root",
	"fleet.retry.maxRetries",
	"fleet.retry.routeCooldownMs",
	"fleet.retry.breakerThreshold",
	"fleet.limits.toolCallsPerRun",
	"fleet.limits.runTimeoutMs",
	"fleet.limits.internalRunTimeoutMs",
	"fleet.history.maxRuns",
	"fleet.history.journal",
	"context.toolResultMaxBytes",
	"context.workingSet.enabled",
	"context.workingSet.policy",
	"context.workingSet.profile",
	"context.workingSet.target",
	"context.workingSet.protectLastTurns",
	"context.workingSet.protectLastSteps",
	"context.workingSet.minEvictableTokens",
	"context.workingSet.rearmFraction",
	"context.compaction.auto",
	"context.compaction.threshold",
	"context.compaction.maxTokens",
	"context.compaction.provider",
	"context.memory.enabled",
	"context.memory.sideShare",
	"context.memory.surfaces.observe",
	"context.memory.surfaces.delivery",
	"context.memory.surfaces.lessons",
	"context.memory.surfaces.correct",
	"context.memory.surfaces.bank",
	"context.memory.surfaces.history",
	"context.memory.thinkingLevel",
	"context.memory.cadenceToolCalls",
	"context.memory.trajectorySteps",
	"context.memory.maxOutputTokens",
	"context.memory.timeoutMs",
	"context.semantic.enabled",
	"context.semantic.modalities",
	"context.semantic.background",
	"safety.autonomy",
	"safety.limits.sessionCostUsd",
	"safety.limits.chatToolCallsPerTurn",
	"safety.limits.readBytesPerCall",
	"safety.limits.observationBytesPerTurn",
	"safety.limits.templateToolCallsPerTurnMax",
	"safety.limits.templateObservationBytesPerTurnMax",
	"safety.limits.workerResponseTimeoutMs",
	"safety.limits.autonomousToolCalls",
	"safety.limits.autonomousMinutes",
	"safety.limits.autonomousTokens",
	"safety.limits.bashIdleTimeoutMs",
	"safety.review.enabled",
	"safety.review.cadenceToolCalls",
	"safety.sandbox",
	"safety.egress.main.mode",
	"safety.egress.main.presets",
	"safety.egress.workers.mode",
	"safety.egress.workers.presets",
	"safety.resources.main.memoryMiB",
	"safety.resources.main.tasks",
	"safety.resources.main.cpuPercent",
	"safety.resources.workers.memoryMiB",
	"safety.resources.workers.tasks",
	"safety.resources.workers.cpuPercent",
	"safety.sandboxUnixSockets",
	"safety.workerIsolation",
	"safety.sandboxCacheMaxGiB",
	"safety.homeReads.main",
	"safety.homeReads.workers",
	"safety.homeReads.toolchains",
	"safety.snapshots",
	"safety.unattendedAfterMs",
	"safety.yoloConfinement",
	"safety.judge.enabled",
	"interface.exitSummary",
	"interface.demo",
	"interface.terminalProgress",
	"interface.outputDetail",
	"interface.mode",
	"interface.fullscreenScrollbar",
	"interface.smoothStreaming",
	"interface.desktopNotifications",
	"interface.autoUpdate",
	"interface.guiTurnCapacity",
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
	"integrations.externalAgents.defaults.connectTimeoutMs",
	"integrations.externalAgents.defaults.turnTimeoutMs",
	"integrations.externalAgents.defaults.permissionTimeoutMs",
	"integrations.externalAgents.defaults.toolGovernance",
	"integrations.hub.sync",
	"integrations.git.commitAttribution",
	"integrations.git.commitAuthor",
	"telemetry.mode",
	"telemetry.research.content",
	"telemetry.research.deltas",
	"telemetry.research.providerHeaders",
	"telemetry.research.busTrace",
	"report.offers",
	"prompts.profile",
]);

/** Strict ancestor prefixes of `PORTABLE_SETTING_LEAVES`, used to validate nested YAML maps. */
const PORTABLE_SETTING_PREFIXES: ReadonlySet<string> = (() => {
	const prefixes = new Set<string>();
	for (const leaf of PORTABLE_SETTING_LEAVES) {
		const parts = leaf.split(".");
		for (let i = 1; i < parts.length; i += 1) {
			prefixes.add(parts.slice(0, i).join("."));
		}
	}
	return prefixes;
})();

export interface PortableSettingsExport {
	readonly name: string;
	readonly description: string;
	readonly pancodeVersion: string;
	readonly settings: Record<string, unknown>;
}

export type PortableSettingsParseResult =
	| { readonly ok: true; readonly document: PortableSettingsExport; readonly leafPaths: string[] }
	| { readonly ok: false; readonly errors: string[] };

export interface PortableImportDiff {
	readonly candidate: PancodeSettings;
	readonly changedPaths: string[];
	readonly unifiedDiff: string;
}

function testGlobalRegex(re: RegExp, text: string): boolean {
	re.lastIndex = 0;
	return re.test(text);
}

function stringHasSecretShape(text: string): boolean {
	if (holdsCredentialShape(text)) return true;
	if (testGlobalRegex(AUTHORIZATION_SHAPE.re, text)) return true;
	if (testGlobalRegex(URL_USERNAME_TOKEN_RE, text)) return true;
	for (const pattern of URL_USERINFO_PATTERNS) {
		if (testGlobalRegex(pattern, text)) return true;
	}
	for (const pattern of EXTRA_SECRET_PATTERNS) {
		if (pattern.test(text)) return true;
	}
	return false;
}

/** True when any string inside `value` matches a credential, token, private key, or secret URL shape. */
export function hasSecretShapedValue(value: unknown): boolean {
	if (typeof value === "string") return stringHasSecretShape(value);
	if (Array.isArray(value)) return value.some(hasSecretShapedValue);
	if (isRecord(value)) return Object.values(value).some(hasSecretShapedValue);
	return false;
}

function stringLooksLikeFilesystemPath(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed === "/" || /^\/[^\s]/u.test(trimmed)) return true;
	if (/^~(?:[/\\]|$)/u.test(trimmed)) return true;
	if (/^[A-Za-z]:[/\\]/u.test(trimmed)) return true;
	if (trimmed.startsWith("\\\\")) return true;
	return false;
}

function containsFilesystemPath(value: unknown): boolean {
	if (typeof value === "string") return stringLooksLikeFilesystemPath(value);
	if (Array.isArray(value)) return value.some(containsFilesystemPath);
	if (isRecord(value)) return Object.values(value).some(containsFilesystemPath);
	return false;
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
	const leaf = parts[parts.length - 1] as string;
	cursor[leaf] = structuredClone(value);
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
	if (path === "fleet.worktrees.root") {
		if (typeof value !== "string" || !PORTABLE_WORKTREE_ROOT_MODES.has(value)) {
			return "fleet.worktrees.root must be disk, tmpfs or auto; filesystem paths are excluded from portable settings";
		}
	}
	if (hasSecretShapedValue(value)) return `${path}: value contains a secret-shaped token`;
	if (containsFilesystemPath(value)) return `${path}: filesystem paths are not allowed in portable settings`;
	return null;
}

/** Build the portable settings subset strictly from `PORTABLE_SETTING_LEAVES`. */
export function extractPortableSettings(settings: Readonly<PancodeSettings>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const path of PORTABLE_SETTING_LEAVES) {
		const value = getAtPath(settings, path);
		if (value === undefined) continue;
		if (portableLeafProblem(path, value) !== null) continue;
		setNestedValue(out, path, value);
	}
	return out;
}

function validateMetadataField(
	field: "name" | "description" | "pancodeVersion",
	value: unknown,
	options: { required: boolean; maxLength: number },
): string | null {
	if (typeof value !== "string") return `${field} must be a string`;
	const trimmed = value.trim();
	if (options.required && trimmed.length === 0) return `${field} must be a non-empty string`;
	if (trimmed.length > options.maxLength) return `${field} exceeds ${options.maxLength} characters`;
	if (hasControlChars(value)) return `${field} contains control characters`;
	if (field !== "pancodeVersion" && stringHasSecretShape(value)) return `${field} contains a secret-shaped token`;
	return null;
}

export function buildPortableSettingsExport(
	settings: Readonly<PancodeSettings>,
	options: { name: string; description: string; pancodeVersion?: string },
): PortableSettingsExport {
	const name = options.name.trim();
	const description = options.description.trim();
	const pancodeVersion = (options.pancodeVersion ?? readPancodeVersion()).trim();
	for (const problem of [
		validateMetadataField("name", name, { required: true, maxLength: 64 }),
		validateMetadataField("description", description, { required: false, maxLength: 500 }),
		validateMetadataField("pancodeVersion", pancodeVersion, { required: true, maxLength: 64 }),
	]) {
		if (problem !== null) throw new Error(problem);
	}
	return {
		name,
		description,
		pancodeVersion,
		settings: extractPortableSettings(settings),
	};
}

export function renderPortableSettingsYaml(doc: PortableSettingsExport): string {
	return renderYamlPreservingLayout(null, doc);
}

/** Parse a portable settings YAML document, rejecting unknown keys, disallowed leaves, secrets and schema issues. */
export function parsePortableSettingsExport(yamlText: string): PortableSettingsParseResult {
	let raw: unknown;
	try {
		raw = parseYaml(yamlText, { maxAliasCount: 100 });
	} catch (error) {
		return { ok: false, errors: [`invalid YAML: ${error instanceof Error ? error.message : String(error)}`] };
	}
	if (!isRecord(raw)) {
		return { ok: false, errors: ["portable settings export must be a YAML map"] };
	}
	const errors: string[] = [];
	for (const key of Object.keys(raw)) {
		if (!EXPORT_TOP_LEVEL_KEYS.has(key)) errors.push(`unknown top-level key: ${key}`);
	}
	for (const problem of [
		validateMetadataField("name", raw.name, { required: true, maxLength: 64 }),
		validateMetadataField("description", raw.description ?? "", { required: false, maxLength: 500 }),
		validateMetadataField("pancodeVersion", raw.pancodeVersion, { required: true, maxLength: 64 }),
	]) {
		if (problem !== null) errors.push(problem);
	}
	if (!isRecord(raw.settings)) {
		errors.push("settings must be a YAML map");
		return { ok: false, errors };
	}

	const leafPaths: string[] = [];
	const walk = (node: Record<string, unknown>, prefix: string): void => {
		for (const [key, value] of Object.entries(node)) {
			if (RESERVED_KEYS.has(key)) {
				errors.push(`disallowed setting key: ${prefix ? `${prefix}.${key}` : key}`);
				continue;
			}
			const path = prefix ? `${prefix}.${key}` : key;
			if (PORTABLE_SETTING_LEAVES.has(path)) {
				const problem = portableLeafProblem(path, value);
				if (problem !== null) errors.push(problem);
				else leafPaths.push(path);
				continue;
			}
			if (PORTABLE_SETTING_PREFIXES.has(path)) {
				if (!isRecord(value)) {
					errors.push(`${path}: expected a YAML map`);
					continue;
				}
				walk(value, path);
				continue;
			}
			errors.push(`disallowed setting key: ${path}`);
		}
	};
	walk(raw.settings, "");

	if (errors.length > 0) return { ok: false, errors };

	const validation = validateSettings(raw.settings);
	if (validation.issues.length > 0) {
		return {
			ok: false,
			errors: validation.issues.map((issue) => `${issue.path}: ${issue.message}`),
		};
	}

	const normalizedSettings: Record<string, unknown> = {};
	for (const path of leafPaths) {
		const rawLeaf = readNestedValue(raw.settings, path);
		// Keep optional leaves explicitly set to null (such as safety.review.cadenceToolCalls) as undefined on apply.
		const resolved = getAtPath(validation.settings, path);
		setNestedValue(normalizedSettings, path, rawLeaf === null && resolved === undefined ? null : resolved);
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
		if (incoming === null && path === "safety.review.cadenceToolCalls") setAtPath(candidate, path, undefined);
		else setAtPath(candidate, path, structuredClone(incoming));
	}
	const revalidated = validateSettings(JSON.parse(JSON.stringify(candidate)));
	if (revalidated.issues.length > 0) {
		throw new Error(revalidated.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
	}
	const changedPaths: string[] = [];
	const beforeSubset: Record<string, unknown> = {};
	const afterSubset: Record<string, unknown> = {};
	for (const path of leafPaths) {
		const before = getAtPath(current, path);
		const after = getAtPath(revalidated.settings, path);
		if (settingsValuesEqual(before, after)) continue;
		changedPaths.push(path);
		if (before !== undefined) setNestedValue(beforeSubset, path, before);
		if (after !== undefined) setNestedValue(afterSubset, path, after);
	}
	if (changedPaths.length === 0) {
		return { candidate: revalidated.settings, changedPaths: [], unifiedDiff: "" };
	}
	const beforeYaml = Object.keys(beforeSubset).length > 0 ? renderYamlPreservingLayout(null, beforeSubset) : "";
	const afterYaml = Object.keys(afterSubset).length > 0 ? renderYamlPreservingLayout(null, afterSubset) : "";
	const unifiedDiff = createTwoFilesPatch(
		"settings.yaml",
		"settings.yaml",
		beforeYaml,
		afterYaml,
		"current",
		`import:${imported.name}`,
		{ context: 3 },
	).trimEnd();
	return { candidate: revalidated.settings, changedPaths, unifiedDiff };
}

/** Resolve a bundled preset slug (`minimal`, `everyday`, `fleet`) to its packaged YAML path, or null. */
export function resolveBundledPresetPath(name: string): string | null {
	if (!PRESET_SLUG_RE.test(name)) return null;
	const candidate = join(resolvePackageRoot(), "hub", "settings", `${name}.yaml`);
	return existsSync(candidate) ? candidate : null;
}
