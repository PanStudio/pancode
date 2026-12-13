// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { sha256Hex } from "../../core/hash.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { asRecord } from "../../core/type-guards.js";

export const QUALITY_POLICY_PATH = ".pancode/quality.yaml";
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_PATH_COMPONENTS = 50_000;

export interface QualityRule {
	id: string;
	paths: string[];
	inputs: string[];
	checks: string[];
	allowLimitations: boolean;
}

export interface QualityPolicy {
	root: string;
	digest: string;
	rules: QualityRule[];
}

export type PolicyLoad = { ok: true; policy: QualityPolicy | null } | { ok: false; reason: string };

function fields(value: Record<string, unknown>, allowed: string[]): void {
	const unexpected = Object.keys(value).filter((key) => !allowed.includes(key));
	if (unexpected.length) throw new Error(`unknown fields: ${unexpected.join(", ")}`);
}

function strings(value: unknown, label: string): string[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > 32)
		throw new Error(`${label} must contain 1–32 strings`);
	if (!value.every((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 512))
		throw new Error(`${label} must contain nonempty strings of at most 512 characters`);
	if (new Set(value).size !== value.length) throw new Error(`${label} contains duplicates`);
	return value;
}

function patterns(value: unknown, label: string): string[] {
	return strings(value, label).map((pattern) => {
		if (
			path.posix.isAbsolute(pattern) ||
			path.win32.isAbsolute(pattern) ||
			pattern.includes("\\") ||
			pattern.split("/").some((part) => part === ".." || part === ".") ||
			[...pattern].some((character) => character.charCodeAt(0) < 32)
		)
			throw new Error(`${label}: '${pattern}' must be a workspace-relative glob using forward slashes`);
		return pattern;
	});
}

/** Check components even for dangling links: absence must not hide a symbolic link. */
export function qualityFileExists(
	root: string,
	relative: string,
	components?: Map<string, boolean | Error>,
): boolean {
	const parts = relative.split("/");
	let current = root;
	for (const part of parts) {
		current = path.join(current, part);
		const cached = components?.get(current);
		if (cached instanceof Error) throw cached;
		if (cached === false) return false;
		if (cached === true) continue;
		if (components && components.size >= MAX_PATH_COMPONENTS)
			throw new Error(`quality assessment exceeds ${MAX_PATH_COMPONENTS} path components`);
		try {
			if (lstatSync(current).isSymbolicLink()) throw new Error(`symbolic link in quality input '${relative}'`);
			components?.set(current, true);
		} catch (error) {
			if (asRecord(error)?.code === "ENOENT") {
				components?.set(current, false);
				return false;
			}
			const failure = error instanceof Error ? error : new Error(String(error));
			components?.set(current, failure);
			throw failure;
		}
	}
	return true;
}

/** Reject links at any component: quality evidence never reads outside the workspace. */
export function boundedFile(
	root: string,
	relative: string,
	remainingBytes = MAX_INPUT_BYTES,
	components?: Map<string, boolean | Error>,
): Buffer {
	if (!qualityFileExists(root, relative, components)) throw new Error(`quality input '${relative}' is missing`);
	const current = path.join(root, relative);
	const stat = lstatSync(current);
	if (!stat.isFile() || stat.size > MAX_FILE_BYTES)
		throw new Error(`quality input '${relative}' must be a regular file of at most ${MAX_FILE_BYTES} bytes`);
	if (stat.size > remainingBytes) throw new Error(`quality assessment exceeds ${MAX_INPUT_BYTES} input bytes`);
	return readFileSync(current);
}

export function loadQualityPolicy(root: string): PolicyLoad {
	try {
		const policyRoot = pancodeProjectRoot(root, "quality.yaml");
		try {
			lstatSync(path.join(policyRoot, QUALITY_POLICY_PATH));
		} catch (error) {
			if (asRecord(error)?.code === "ENOENT") return { ok: true, policy: null };
			throw error;
		}
		const bytes = boundedFile(policyRoot, QUALITY_POLICY_PATH);
		if (bytes.length > 64 * 1024) throw new Error("policy exceeds 65536 bytes");
		const document = parseDocument(bytes.toString("utf8"), { uniqueKeys: true });
		if (document.errors.length) throw new Error(document.errors.map((error) => error.message).join("; "));
		const raw = asRecord(document.toJS({ maxAliasCount: 0 }));
		if (!raw) throw new Error("policy must be an object");
		fields(raw, ["version", "rules"]);
		if (raw.version !== 1) throw new Error("version must be 1");
		if (!Array.isArray(raw.rules) || raw.rules.length === 0 || raw.rules.length > 32)
			throw new Error("rules must contain 1–32 entries");
		const ids = new Set<string>();
		const rules = raw.rules.map((value): QualityRule => {
			const rule = asRecord(value);
			if (!rule) throw new Error("each rule must be an object");
			fields(rule, ["id", "paths", "inputs", "checks", "allowLimitations"]);
			if (typeof rule.id !== "string" || !/^[a-z][a-z0-9._-]{0,63}$/u.test(rule.id) || ids.has(rule.id))
				throw new Error("rule ids must be unique lowercase identifiers of at most 64 characters");
			ids.add(rule.id);
			const paths = patterns(rule.paths, `${rule.id}.paths`);
			const checks = strings(rule.checks, `${rule.id}.checks`);
			if (checks.some((check) => !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/u.test(check) || check === "frontend"))
				throw new Error(`${rule.id}.checks must name declared command check ids`);
			if (rule.allowLimitations !== undefined && typeof rule.allowLimitations !== "boolean")
				throw new Error(`${rule.id}.allowLimitations must be a boolean`);
			return {
				id: rule.id,
				paths,
				inputs: rule.inputs === undefined ? paths : patterns(rule.inputs, `${rule.id}.inputs`),
				checks,
				allowLimitations: rule.allowLimitations === true,
			};
		});
		return { ok: true, policy: { root: policyRoot, digest: sha256Hex(bytes), rules } };
	} catch (error) {
		return { ok: false, reason: `${QUALITY_POLICY_PATH}: ${error instanceof Error ? error.message : String(error)}` };
	}
}
