// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Operator profile: a small, structured, budgeted set of cross-repo preferences
 * an operator authors explicitly, rendered as one capped prompt section. It is
 * deliberately not a freeform always-on global file and not auto-memory; durable
 * learned preferences belong in approved memory instead.
 *
 * Storage bundles with scoped settings: a user profile at
 * `<configDir>/profile.yaml` is overridden field by field by a project
 * `.pancode/profile.yaml`. Every field is a closed enum or a bounded path list, and
 * the rendered section is capped so the profile can never crowd out the task.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { sha256Hex } from "../../core/hash.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { isRecord } from "../../core/type-guards.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import { ceilChars } from "../session/context-accounting.js";

const RESPONSE_POSTURES = ["concise", "balanced", "thorough"] as const;
const VALIDATION_PREFERENCES = ["tests-first", "manual", "trust"] as const;
const COMMIT_MESSAGE_STYLES = ["conventional", "descriptive", "terse"] as const;

type ResponsePosture = (typeof RESPONSE_POSTURES)[number];
type ValidationPreference = (typeof VALIDATION_PREFERENCES)[number];
type CommitMessageStyle = (typeof COMMIT_MESSAGE_STYLES)[number];

/** Cap on rendered profile section, in characters. Keeps it a small section. */
const OPERATOR_PROFILE_MAX_CHARS = 700;
/** Cap on local-only path entries surfaced in the prompt. */
const OPERATOR_PROFILE_MAX_LOCAL_PATHS = 8;

export interface OperatorProfile {
	responsePosture?: ResponsePosture;
	validationPreference?: ValidationPreference;
	commitMessageStyle?: CommitMessageStyle;
	/** Advisory prompt reminder of paths to treat as private; enforced boundaries use informationFlow source rules (#50). */
	localOnlyPaths?: string[];
}

type OperatorProfileOrigin = "user" | "project" | "none";

export interface LoadedOperatorProfile {
	profile: OperatorProfile;
	origin: OperatorProfileOrigin;
	sourcePath?: string;
	hash?: string;
	issues: string[];
}

function readEnum<T extends string>(
	value: unknown,
	allowed: ReadonlyArray<T>,
	field: string,
	issues: string[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string" && (allowed as ReadonlyArray<string>).includes(value)) return value as T;
	issues.push(`${field} must be one of ${allowed.join(", ")}`);
	return undefined;
}

function readProfileBlob(value: unknown, issues: string[]): OperatorProfile {
	if (!isRecord(value)) {
		if (value !== null && value !== undefined) issues.push("profile must be a mapping at the root");
		return {};
	}
	const profile: OperatorProfile = {};
	const posture = readEnum(value.responsePosture, RESPONSE_POSTURES, "responsePosture", issues);
	if (posture) profile.responsePosture = posture;
	const validation = readEnum(value.validationPreference, VALIDATION_PREFERENCES, "validationPreference", issues);
	if (validation) profile.validationPreference = validation;
	const commit = readEnum(value.commitMessageStyle, COMMIT_MESSAGE_STYLES, "commitMessageStyle", issues);
	if (commit) profile.commitMessageStyle = commit;
	if (value.localOnlyPaths !== undefined) {
		if (Array.isArray(value.localOnlyPaths)) {
			const paths = value.localOnlyPaths.filter((item): item is string => typeof item === "string" && item.length > 0);
			if (paths.length > 0) profile.localOnlyPaths = paths.slice(0, OPERATOR_PROFILE_MAX_LOCAL_PATHS);
		} else {
			issues.push("localOnlyPaths must be an array of strings");
		}
	}
	return profile;
}

function readProfileFile(path: string, issues: string[]): { profile: OperatorProfile; present: boolean } {
	if (!existsSync(path)) return { profile: {}, present: false };
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		issues.push(`${path}: unreadable${typeof code === "string" && code.length > 0 ? ` (${code})` : ""}`);
		return { profile: {}, present: false };
	}
	let parsed: unknown;
	try {
		parsed = parseYaml(raw);
	} catch (err) {
		// Never echo raw YAML parser text, which may quote user file lines into diagnostics.
		const yamlErr = err as { code?: unknown; linePos?: ReadonlyArray<{ line?: unknown; col?: unknown }> };
		const pos = yamlErr.linePos?.[0];
		const where =
			typeof pos?.line === "number" && typeof pos?.col === "number" ? ` at line ${pos.line}, column ${pos.col}` : "";
		const category =
			typeof yamlErr.code === "string" && yamlErr.code.length > 0 ? `${yamlErr.code}${where}` : `syntax error${where}`;
		issues.push(`${path}: invalid YAML (${category})`);
		return { profile: {}, present: false };
	}
	const fileIssues: string[] = [];
	const profile = readProfileBlob(parsed, fileIssues);
	for (const issue of fileIssues) issues.push(`${path}: ${issue}`);
	return { profile, present: true };
}

interface LoadOperatorProfileOptions {
	/** Override the user profile path; defaults to `<configDir>/profile.yaml`. */
	userPath?: string;
	/** Ignore the project's `.pancode/profile.yaml`: the user profile is about the person, not the project. */
	userOnly?: boolean;
}

/**
 * Load the effective operator profile for `cwd`: the user profile with each
 * field overridden by the project profile when set. Never throws.
 */
export function loadOperatorProfile(cwd: string, options: LoadOperatorProfileOptions = {}): LoadedOperatorProfile {
	const issues: string[] = [];
	const userPath = options.userPath ?? join(resolvePancodeDirs().config, "profile.yaml");
	const projectPath = join(pancodeProjectRoot(cwd, "profile.yaml"), ".pancode", "profile.yaml");
	const user = readProfileFile(userPath, issues);
	const project = options.userOnly === true ? { profile: {}, present: false } : readProfileFile(projectPath, issues);
	const profile: OperatorProfile = { ...user.profile, ...project.profile };

	let origin: OperatorProfileOrigin = "none";
	let sourcePath: string | undefined;
	if (project.present) {
		origin = "project";
		sourcePath = projectPath;
	} else if (user.present) {
		origin = "user";
		sourcePath = userPath;
	}

	const result: LoadedOperatorProfile = { profile, origin, issues };
	if (sourcePath !== undefined) {
		result.sourcePath = sourcePath;
		result.hash = sha256Hex(JSON.stringify(profile)).slice(0, 16);
	}
	return result;
}

interface RenderedOperatorProfile {
	text: string;
	tokenEstimate: number;
}

/**
 * Render the profile as one small capped prompt section, or an empty string when
 * the profile sets nothing. The text is truncated to
 * {@link OPERATOR_PROFILE_MAX_CHARS} so it stays a budgeted section.
 */
export function renderOperatorProfile(profile: OperatorProfile): RenderedOperatorProfile {
	const lines: string[] = [];
	if (profile.responsePosture) lines.push(`- Response posture: ${profile.responsePosture}.`);
	if (profile.validationPreference) lines.push(`- Validation preference: ${profile.validationPreference}.`);
	if (profile.commitMessageStyle) lines.push(`- Commit-message style: ${profile.commitMessageStyle}.`);
	if (profile.localOnlyPaths && profile.localOnlyPaths.length > 0) {
		lines.push(`- Treat as private: do not commit, push or paste these paths: ${profile.localOnlyPaths.join(", ")}.`);
	}
	if (lines.length === 0) return { text: "", tokenEstimate: 0 };
	const full = `## Operator profile\n${lines.join("\n")}`;
	const text = full.length > OPERATOR_PROFILE_MAX_CHARS ? `${full.slice(0, OPERATOR_PROFILE_MAX_CHARS - 1)}…` : full;
	return { text, tokenEstimate: ceilChars(text.length) };
}
