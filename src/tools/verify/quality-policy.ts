// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { gitExecFileSync } from "../../core/internal-git-run.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { asRecord } from "../../core/type-guards.js";
import {
	boundedFile,
	loadQualityPolicy,
	MAX_INPUT_BYTES,
	QUALITY_POLICY_PATH,
	type QualityPolicy,
	type QualityRule,
	qualityFileExists,
} from "./quality-policy-load.js";
import { createRootVerifyResolver, declaredCheckRoot, type VerifyResolution } from "./resolve.js";

export { loadQualityPolicy, QUALITY_POLICY_PATH };

const MAX_FILES = 10_000;
const MAX_GLOB_COMPARISONS = 1_000_000;

export interface QualitySnapshot {
	version: 1;
	policyDigest: string;
	check: string;
	definitionDigest: string;
	inputs: { rule: string; digest: string }[];
}

export interface QualityFinding {
	rule: string;
	check: string;
	allowLimitation: boolean;
	state: "passed" | "failed" | "stale" | "missing" | "limited" | "unavailable";
	message: string;
}

function qualityRelativePath(root: string, policyRoot: string, filename: string): string {
	return path.relative(policyRoot, path.resolve(root, filename)).split(path.sep).join("/");
}

function qualityPathMatches(root: string, policyRoot: string, filename: string, patterns: string[]): boolean {
	const relative = qualityRelativePath(root, policyRoot, filename);
	return (
		relative !== ".." &&
		!relative.startsWith("../") &&
		!path.isAbsolute(relative) &&
		patterns.some((pattern) => path.posix.matchesGlob(relative, pattern))
	);
}

/** Git provides ignored-file semantics and includes untracked inputs, additions and deletions. */
function qualityFiles(root: string): string[] {
	const gitRoot = gitExecFileSync(["rev-parse", "--show-toplevel"], {
		cwd: root,
		encoding: "utf8",
		timeout: 5000,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	if (realpathSync(gitRoot) !== realpathSync(root))
		throw new Error("quality snapshots require the workspace to be a Git repository root");
	const enumerate = (args: string[]): string[] =>
		gitExecFileSync(args, {
			cwd: root,
			encoding: "utf8",
			timeout: 5000,
			maxBuffer: 4 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		})
			.split("\0")
			.filter((file) => file.length > 0);
	const files = enumerate(["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
	// A staged deletion leaves the index. Retain its path so fresh snapshots
	// fingerprint absence instead of mistaking a tracked deletion for an ignored input.
	const deleted = enumerate([
		"diff",
		"--cached",
		"--name-only",
		"--diff-filter=D",
		"--no-ext-diff",
		"--no-textconv",
		"--no-renames",
		"-z",
	]);
	return [...new Set([...files, ...deleted])].sort();
}

interface SnapshotContext {
	root: string;
	files: string[];
	enumerated: Set<string>;
	digests: Map<string, string>;
	components: Map<string, boolean | Error>;
	ruleDigests: Map<string, string | Error>;
	bytes: number;
	globComparisons: number;
	resolve: (check: string) => VerifyResolution;
}

function snapshotContext(root: string): SnapshotContext {
	const files = qualityFiles(root);
	return {
		root,
		files,
		enumerated: new Set(files),
		digests: new Map(),
		components: new Map(),
		ruleDigests: new Map(),
		bytes: 0,
		globComparisons: 0,
		resolve: createRootVerifyResolver(root),
	};
}

function fileDigest(context: SnapshotContext, file: string): string {
	const cached = context.digests.get(file);
	if (cached !== undefined) return cached;
	if (context.digests.size >= MAX_FILES) throw new Error(`quality assessment exceeds ${MAX_FILES} input files`);
	let fingerprint = "deleted";
	if (qualityFileExists(context.root, file, context.components)) {
		const bytes = boundedFile(context.root, file, MAX_INPUT_BYTES - context.bytes, context.components);
		context.bytes += bytes.length;
		fingerprint = sha256Hex(bytes);
	}
	context.digests.set(file, fingerprint);
	return fingerprint;
}

function scopeRoot(pattern: string): string {
	const parts = pattern.split("/");
	const firstGlob = parts.findIndex((part) => [...part].some((character) => "*?[]{}()!+@".includes(character)));
	return (firstGlob < 0 ? parts : parts.slice(0, firstGlob)).join("/");
}

function globMatches(context: SnapshotContext, file: string, pattern: string): boolean {
	if (++context.globComparisons > MAX_GLOB_COMPARISONS)
		throw new Error(`quality assessment exceeds ${MAX_GLOB_COMPARISONS} glob comparisons`);
	return path.posix.matchesGlob(file, pattern);
}

/** Validate literal roots even when Git lists no descendants; also inspect possible wildcard ancestors. */
function inputDigest(rule: QualityRule, context: SnapshotContext): string {
	const cached = context.ruleDigests.get(rule.id);
	if (cached instanceof Error) throw cached;
	if (cached !== undefined) return cached;
	try {
		const patterns = [...new Set([...rule.paths, ...rule.inputs])];
		const scopes = patterns.map((pattern) => ({
			pattern,
			root: scopeRoot(pattern),
			prefixes: pattern
				.split("/")
				.slice(0, -1)
				.map((_, index) =>
					pattern
						.split("/")
						.slice(0, index + 1)
						.join("/"),
				),
			complex: pattern.includes("{") || pattern.includes("("),
		}));
		for (const scope of scopes) qualityFileExists(context.root, scope.root, context.components);
		const digest = createHash("sha256");
		for (const file of context.files) {
			const included = scopes.some((scope) => globMatches(context, file, scope.pattern));
			const ancestor =
				!included &&
				scopes.some((scope) =>
					scope.complex
						? scope.root.length === 0 || file === scope.root || file.startsWith(`${scope.root}/`)
						: scope.prefixes.some((prefix) => globMatches(context, file, prefix)),
				);
			if (included || ancestor) qualityFileExists(context.root, file, context.components);
			if (!included) continue;
			digest.update(JSON.stringify(file));
			digest.update(fileDigest(context, file));
		}
		const fingerprint = digest.digest("hex");
		context.ruleDigests.set(rule.id, fingerprint);
		return fingerprint;
	} catch (error) {
		const failure = error instanceof Error ? error : new Error(String(error));
		context.ruleDigests.set(rule.id, failure);
		throw failure;
	}
}

type QualifyingResolution = Extract<VerifyResolution, { kind: "catalog" | "package" | "toolchain" }>;

function resolutionExecutionCwd(resolution: QualifyingResolution, policyRoot: string): string {
	switch (resolution.kind) {
		case "package":
			return path.resolve(resolution.packageRoot);
		case "catalog":
			return path.resolve(declaredCheckRoot(policyRoot, resolution.check), resolution.check.cwd);
		case "toolchain":
			return path.resolve(resolution.root ?? policyRoot, resolution.check.cwd);
	}
}

function resolutionSourcePath(resolution: QualifyingResolution, policyRoot: string): string {
	const base =
		resolution.kind === "package"
			? resolution.packageRoot
			: resolution.kind === "toolchain"
				? (resolution.root ?? policyRoot)
				: policyRoot;
	return path.resolve(base, resolution.check.source.path);
}

function receiptMatchesResolution(
	details: Record<string, unknown>,
	expected: QualifyingResolution,
	policyRoot: string,
): boolean {
	const receiptSource = asRecord(details.source);
	if (receiptSource !== null) {
		if (
			receiptSource.kind !== expected.check.source.kind ||
			typeof receiptSource.path !== "string" ||
			path.resolve(policyRoot, receiptSource.path) !== resolutionSourcePath(expected, policyRoot)
		)
			return false;
	}
	if (typeof details.cwd === "string" && path.resolve(details.cwd) !== resolutionExecutionCwd(expected, policyRoot))
		return false;
	return true;
}

/** Capture policy, check declaration and all scoped source inputs before and after execution. */
export function captureQualitySnapshot(
	root: string,
	policy: QualityPolicy,
	check: string,
	executedResolution?: VerifyResolution,
): QualitySnapshot {
	const policyRoot = policy.root || pancodeProjectRoot(root, "quality.yaml");
	return captureSnapshot(snapshotContext(policyRoot), policy, check, executedResolution);
}

function captureSnapshot(
	context: SnapshotContext,
	policy: QualityPolicy,
	check: string,
	executedResolution?: VerifyResolution,
): QualitySnapshot {
	const { root } = context;
	const resolution = executedResolution ?? context.resolve(check);
	if (resolution.kind !== "catalog" && resolution.kind !== "package" && resolution.kind !== "toolchain")
		throw new Error(
			`quality check '${check}' is not declared: ${resolution.kind === "unresolved" ? resolution.message : resolution.kind}`,
		);
	const source = path.relative(root, resolutionSourcePath(resolution, root)).split(path.sep).join("/");
	if (source === ".." || source.startsWith("../") || path.isAbsolute(source))
		throw new Error("quality check source lies outside workspace");
	const executionCwd = resolutionExecutionCwd(resolution, root);
	const normalized =
		resolution.kind === "toolchain"
			? { kind: resolution.kind, check: resolution.check, argv: resolution.argv, executionCwd }
			: { ...resolution, executionCwd };
	return {
		version: 1,
		policyDigest: policy.digest,
		check,
		definitionDigest: sha256Hex(JSON.stringify(normalized) + fileDigest(context, source)),
		inputs: policy.rules
			.filter((rule) => rule.checks.includes(check))
			.map((rule) => ({ rule: rule.id, digest: inputDigest(rule, context) })),
	};
}

/**
 * Whether a verify receipt is a pass. A declared check carries its judgement, and the judgement is the evidence:
 * a judged kind (reproduce, numeric-compare, perf-budget) passes on its verdict, which a reproduce run reports
 * without a top-level exit code, and a command check passes on a clean exit. A receipt with no judgement falls
 * back to its exit code.
 */
function verifyReceiptPassed(receipt: Record<string, unknown>, details: Record<string, unknown>): boolean {
	if (
		receipt.kind === "error" ||
		details.kind === "error" ||
		receipt.isError === true ||
		details.aborted === true ||
		details.timedOut === true ||
		details.outputCapped === true
	)
		return false;
	const judgement = asRecord(details.judgement);
	if (judgement === null) return details.exitCode === 0;
	if (judgement.execution !== "succeeded") return false;
	if (judgement.validation === "passed") return true;
	return judgement.validation === "exit-code" && details.exitCode === 0;
}

/** Only paired native verify receipts count; shell prose and unrelated checks cannot satisfy policy. */
export function assessQualityPolicy(
	root: string,
	policy: QualityPolicy,
	paths: readonly string[],
	entries: readonly unknown[],
): QualityFinding[] {
	const policyRoot = policy.root || pancodeProjectRoot(root, "quality.yaml");
	const rules = policy.rules.filter(
		(rule) =>
			paths.some((filename) => qualityPathMatches(root, policyRoot, filename, rule.paths)) ||
			paths.some((filename) => path.resolve(root, filename) === path.resolve(policyRoot, QUALITY_POLICY_PATH)),
	);
	const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
	const latest = new Map<string, Record<string, unknown>>();
	const limited = new Set<string>();
	for (const entry of entries) {
		const row = asRecord(entry);
		const payload = asRecord(row?.payload);
		if (row?.kind !== "message" || !payload || typeof payload.toolCallId !== "string") continue;
		if (row.role === "tool_call") {
			const args = asRecord(payload.args);
			if (typeof payload.name === "string" && args) calls.set(payload.toolCallId, { name: payload.name, args });
		} else if (row.role === "tool_result") {
			const call = calls.get(payload.toolCallId);
			if (!call) continue;
			const result = asRecord(payload.result);
			if (call.name === "verify" && typeof call.args.check === "string") {
				latest.set(call.args.check.trim(), {
					...result,
					isError: payload.isError === true || payload.error === true,
					args: call.args,
				});
			} else if (
				call.name === "limitation" &&
				(result?.kind === "ok" || asRecord(result?.details)?.kind === "ok") &&
				payload.isError !== true &&
				payload.error !== true &&
				Array.isArray(call.args.paths)
			) {
				for (const check of call.args.paths) if (typeof check === "string") limited.add(check);
			}
		}
	}
	const snapshots = new Map<string, { snapshot: QualitySnapshot; resolution: QualifyingResolution } | Error>();
	let context: SnapshotContext | Error | undefined;
	return rules.flatMap((rule) =>
		rule.checks.map((check): QualityFinding => {
			const finding = (state: QualityFinding["state"], message: string): QualityFinding => ({
				rule: rule.id,
				check,
				allowLimitation: rule.allowLimitations,
				state,
				message,
			});
			const receipt = latest.get(check);
			if (rule.allowLimitations && limited.has(check) && !receipt)
				return finding("limited", "Explicit limitation recorded; check remains unverified.");
			if (!receipt) return finding("missing", `Run verify(check=${JSON.stringify(check)}) without args or cwd overrides.`);
			const details = asRecord(receipt.details);
			if (details === null || !verifyReceiptPassed(receipt, details))
				return rule.allowLimitations && limited.has(check)
					? finding("limited", "Explicit limitation recorded; latest check did not pass.")
					: finding("failed", "Latest check did not complete successfully.");
			const provenance = asRecord(details.quality);
			const args = asRecord(receipt.args);
			if (typeof provenance?.error === "string")
				return rule.allowLimitations && limited.has(check)
					? finding("limited", "Explicit limitation recorded; snapshot unavailable.")
					: finding("unavailable", provenance.error);
			if (
				args?.cwd !== undefined ||
				(args?.args !== undefined && (!Array.isArray(args.args) || args.args.length > 0)) ||
				provenance?.stable !== true
			)
				return rule.allowLimitations && limited.has(check)
					? finding("limited", "Explicit limitation recorded; snapshot is stale.")
					: finding("stale", "Check lacks a stable snapshot of the full declared invocation.");
			let current = snapshots.get(check);
			if (!current) {
				try {
					if (!context) {
						try {
							context = snapshotContext(policyRoot);
						} catch (error) {
							context = error instanceof Error ? error : new Error(String(error));
						}
					}
					if (context instanceof Error) throw context;
					const resolved = context.resolve(check);
					if (resolved.kind !== "catalog" && resolved.kind !== "package" && resolved.kind !== "toolchain")
						throw new Error(
							`quality check '${check}' is not declared: ${resolved.kind === "unresolved" ? resolved.message : resolved.kind}`,
						);
					current = { snapshot: captureSnapshot(context, policy, check, resolved), resolution: resolved };
				} catch (error) {
					current = error instanceof Error ? error : new Error(String(error));
				}
				snapshots.set(check, current);
			}
			if (current instanceof Error)
				return rule.allowLimitations && limited.has(check)
					? finding("limited", "Explicit limitation recorded; snapshot unavailable.")
					: finding("unavailable", current.message);
			if (context && !(context instanceof Error)) {
				const activeContext = context;
				const uncovered = paths.find(
					(filename) =>
						qualityPathMatches(root, policyRoot, filename, rule.paths) &&
						!activeContext.enumerated.has(qualityRelativePath(root, policyRoot, filename)),
				);
				if (uncovered !== undefined)
					return rule.allowLimitations && limited.has(check)
						? finding("limited", "Explicit limitation recorded; changed input coverage is unavailable.")
						: finding(
								"unavailable",
								`Changed source '${uncovered}' is outside the Git-enumerated snapshot; freshness cannot be established.`,
							);
			}
			if (
				!receiptMatchesResolution(details, current.resolution, policyRoot) ||
				JSON.stringify(provenance.snapshot) !== JSON.stringify(current.snapshot)
			)
				return rule.allowLimitations && limited.has(check)
					? finding("limited", "Explicit limitation recorded; snapshot is stale.")
					: finding("stale", "Source inputs, check declaration, or policy changed since verification.");
			return finding("passed", "Latest check passed against the current source and policy snapshot.");
		}),
	);
}
