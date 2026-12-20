// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The one refusal policy for typed dispatch intent.
 *
 * Typed intent (#155) is authoritative for policy-bearing scope (#158) and the
 * prose-inference path (#159) serves requests without it. This module
 * answers, for any dispatch producer, what happens when intent is omitted, partially declared,
 * carries a version this build does not speak, or contradicts another field on
 * the same request.
 *
 * The answer is either nothing or a refusal. A request is refused when it states
 * two incompatible things about authority, or states one this build cannot
 * interpret, and the dispatch never runs. Omitted or partial intent is not
 * reported here: it never widens authority, so it cannot change admission.
 *
 * Every rule below is written to preserve one invariant: no path through this
 * module widens read, write, or verification authority to resolve an ambiguity.
 * When the compatible reading and the declared reading disagree about what a
 * worker may touch, the answer is a refusal, never the union.
 *
 * The compatibility and plan-selection rules are pure: no filesystem, no clock,
 * no package-layout lookup. A source checkout and an installed package classify
 * identical input identically, which is what makes the version rules verifiable
 * rather than environmental. Only the optional `cwd` physical containment check
 * on `architectPlanOutsideWriteRoots` inspects filesystem symlinks.
 */

import path from "node:path";
import { artifactDefaultPath, PANCODE_ARTIFACT_DIR } from "../../core/artifact-paths.js";
import { pathBoundaryCovers, writeRootsCover } from "../../core/path-boundary.js";
import { canonicalizePath, canonicalizeRawPath } from "../../core/path-canonical.js";
import { isSameOrDescendant, isStrictDescendant } from "../../core/path-containment.js";
import { isRecord } from "../../core/type-guards.js";
import type { ResultContract } from "../agents/result-contract-types.js";
import { admissionDiagnostic } from "./admission-diagnostic.js";
import { type DispatchIntent, isDispatchIntent } from "./intent.js";

/** The intent shape this build speaks. Bump with the `DispatchIntent` interface. */
const DISPATCH_INTENT_VERSION = 2;

/**
 * Every intent version this build accepts. Deliberately not a range: a reader
 * that accepts "2 or newer" accepts fields it cannot interpret, and a reader
 * that accepts "2 or lower" reads another shape under these rules. Membership in
 * this list is the whole test.
 */
const DISPATCH_INTENT_SUPPORTED_VERSIONS: ReadonlyArray<number> = [DISPATCH_INTENT_VERSION];

/**
 * Stable reason codes. These are a contract: they appear in refusal messages,
 * diagnostics, and contract tests, and callers may branch on them. Renaming one
 * is a breaking change to every surface that reports dispatch admission.
 */
type DispatchIntentCompatibilityCode =
	/** `intent.version` names a version this build does not speak. */
	| "intent_version_unsupported"
	/** Present but not a normalized intent for a reason other than its version. */
	| "intent_malformed"
	/** A declared expected output lies outside every declared write root. */
	| "intent_outputs_outside_write_roots"
	/** Write roots declared on a request whose autonomy cannot write. */
	| "intent_write_without_authority"
	/** A narrowed intent reaches outside the intent it is supposed to narrow. */
	| "intent_scope_widening";

interface DispatchIntentCompatibilityFinding {
	code: DispatchIntentCompatibilityCode;
	decision: "refuse";
	/** Operator-facing text, prefixed with the code and naming the fix. */
	message: string;
}

interface DispatchIntentCompatibilityInput {
	/** The request's `intent` field exactly as the producer set it. */
	intent?: unknown;
	/** Request-level read-only restriction, when the producer set one. */
	readOnly?: unknown;
}

function finding(code: DispatchIntentCompatibilityCode, detail: string): DispatchIntentCompatibilityFinding {
	return { code, decision: "refuse", message: admissionDiagnostic(`${code}: ${detail}`) };
}

function declaredVersion(value: Record<string, unknown>): number | null {
	return typeof value.version === "number" && Number.isInteger(value.version) ? value.version : null;
}

/** Whether an intent-shaped value carries a version this build can interpret. */
function isSupportedDispatchIntentVersion(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const version = declaredVersion(value);
	return version !== null && DISPATCH_INTENT_SUPPORTED_VERSIONS.includes(version);
}

function versionFinding(value: Record<string, unknown>): DispatchIntentCompatibilityFinding {
	const version = declaredVersion(value);
	const supported = DISPATCH_INTENT_SUPPORTED_VERSIONS.join(", ");
	if (version === null) {
		return finding(
			"intent_version_unsupported",
			`intent carries no integer version; this build speaks dispatch intent version ${supported}. Re-declare the intent through the dispatch tool rather than replaying a stored object.`,
		);
	}
	return finding(
		"intent_version_unsupported",
		`intent declares version ${version}; this build speaks dispatch intent version ${supported}. A stored plan or spec at another version is refused: re-declare read_roots, write_roots, relevant_paths, expected_outputs, and verification on a fresh dispatch call.`,
	);
}

function outputsOutsideWriteRoots(intent: DispatchIntent): DispatchIntentCompatibilityFinding | null {
	if (intent.writeRoots.length === 0 || intent.expectedOutputs.length === 0) return null;
	const outside = intent.expectedOutputs.filter((output) => !writeRootsCover(intent.writeRoots, output));
	if (outside.length === 0) return null;
	return finding(
		"intent_outputs_outside_write_roots",
		`expected_outputs [${outside.join(", ")}] lie outside intent.write_roots [${intent.writeRoots.join(", ")}]. The write boundary would block exactly the outputs the task is required to produce, so correct expected_outputs to the actual file paths within the authorized write_roots. expected_outputs are file paths, never actions such as commit or the repository marker ".". The host commits worktree tasks; the worker only edits and reports.`,
	);
}

const NON_SELECTABLE_GATE_ROLES: ReadonlySet<string> = new Set(["reviewer", "judge", "synthesis", "member"]);
const CONTROL_CHARS = /[\p{Cc}\p{Cf}]/u;
const ARTIFACT_DIR_SEGMENTS = PANCODE_ARTIFACT_DIR.split("/");

type ArchitectPlanContract = Extract<ResultContract, { kind: "architect-plan" }>;

/**
 * Whether this request's effective `architect-plan` path may be selected from
 * its typed dispatch intent: writable, outside gate verdict and council member
 * roles, with no coordinator contract override, and inherited from a recipe
 * declaring the default `artifactDefaultPath("plan")`.
 */
export function isSelectableArchitectPlan(
	req: {
		readOnly?: boolean | undefined;
		gate?: { role?: string | undefined } | undefined;
		resultContractOverride?: ResultContract | undefined;
	},
	recipe: { resultContract?: ResultContract | null | undefined } | null | undefined,
): boolean {
	if (req.readOnly === true) return false;
	if (req.gate?.role !== undefined && NON_SELECTABLE_GATE_ROLES.has(req.gate.role)) return false;
	if (req.resultContractOverride !== undefined) return false;
	const contract = recipe?.resultContract;
	return contract?.kind === "architect-plan" && contract.path === artifactDefaultPath("plan");
}

function parsePosixRelativePath(raw: string): { segments: string[]; trailingSlash: boolean } | null {
	if (CONTROL_CHARS.test(raw)) return null;
	const trimmed = raw.trim();
	if (trimmed.length === 0) return null;
	if (trimmed.includes("\\") || trimmed.startsWith("/") || /^[A-Za-z]:/u.test(trimmed)) return null;
	const trailingSlash = trimmed.endsWith("/");
	const segments = trimmed.split("/").filter((segment) => segment.length > 0);
	if (segments.length === 0) return null;
	for (const segment of segments) {
		if (segment === "." || segment === "..") return null;
	}
	return { segments, trailingSlash };
}

function isAtOrBelowArtifactDir(segments: ReadonlyArray<string>): boolean {
	if (segments.length < ARTIFACT_DIR_SEGMENTS.length) return false;
	return ARTIFACT_DIR_SEGMENTS.every((part, index) => segments[index] === part);
}

/** Validate and normalize a strict child file path under `.pancode/artifacts/`. */
function strictArtifactFilePath(raw: string): string | null {
	const parsed = parsePosixRelativePath(raw);
	if (parsed === null || parsed.trailingSlash) return null;
	if (!isAtOrBelowArtifactDir(parsed.segments) || parsed.segments.length <= ARTIFACT_DIR_SEGMENTS.length) return null;
	return parsed.segments.join("/");
}

function normalizeFixedContractPath(raw: string): string {
	const parsed = parsePosixRelativePath(raw);
	if (parsed !== null && !parsed.trailingSlash) return parsed.segments.join("/");
	return path.posix.normalize(
		raw
			.trim()
			.replace(/^\.\//u, "")
			.replace(/\/{2,}/gu, "/"),
	);
}

/**
 * Pure, deterministic resolution of an `architect-plan` contract's target path
 * from normalized dispatch intent. Fixed contracts never move and refuse
 * contradicting `expected_outputs`. Selectable plans resolve from one explicit
 * output strictly under `.pancode/artifacts/`, or from one unique destination
 * inferred from write roots at or below `.pancode/artifacts/`.
 */
export function resolveArchitectPlanContract(
	agentId: string,
	contract: ArchitectPlanContract,
	intent: Pick<DispatchIntent, "writeRoots" | "expectedOutputs"> | undefined,
	selectable: boolean,
): ArchitectPlanContract {
	if (!selectable) {
		const outputs = intent?.expectedOutputs ?? [];
		if (outputs.length === 0) return contract;
		const fixedNormalized = normalizeFixedContractPath(contract.path);
		const normalizedOutputs: string[] = [];
		for (const output of outputs) {
			const parsed = parsePosixRelativePath(output);
			if (parsed === null || parsed.trailingSlash) {
				throw new Error(
					admissionDiagnostic(
						`dispatch: agent '${agentId}' has a fixed plan path ${contract.path}, which contradicts intent.expected_outputs [${outputs.join(", ")}]. Remove expected_outputs or set it to ${contract.path}.`,
					),
				);
			}
			normalizedOutputs.push(parsed.segments.join("/"));
		}
		const distinct = [...new Set(normalizedOutputs)];
		if (distinct.length !== 1 || distinct[0] !== fixedNormalized) {
			throw new Error(
				admissionDiagnostic(
					`dispatch: agent '${agentId}' has a fixed plan path ${contract.path}, which contradicts intent.expected_outputs [${outputs.join(", ")}]. Remove expected_outputs or set it to ${contract.path}.`,
				),
			);
		}
		return contract;
	}

	const outputs = intent?.expectedOutputs ?? [];
	if (outputs.length > 0) {
		const validOutputs: string[] = [];
		const invalidOutputs: string[] = [];
		for (const output of outputs) {
			const normalized = strictArtifactFilePath(output);
			if (normalized === null) invalidOutputs.push(output);
			else validOutputs.push(normalized);
		}
		const distinctValid = [...new Set(validOutputs)];
		const distinctRaw = [...new Set([...distinctValid, ...invalidOutputs])];
		if (distinctRaw.length > 1) {
			throw new Error(
				admissionDiagnostic(
					`dispatch: agent '${agentId}' writes one plan file, but intent.expected_outputs [${outputs.join(", ")}] names multiple destinations. Declare one explicit plan file under ${PANCODE_ARTIFACT_DIR}/ covered by intent.write_roots.`,
				),
			);
		}
		if (invalidOutputs.length > 0 || distinctValid.length !== 1 || distinctValid[0] === undefined) {
			throw new Error(
				admissionDiagnostic(
					`dispatch: agent '${agentId}' writes its plan strictly under ${PANCODE_ARTIFACT_DIR}/, so intent.expected_outputs [${outputs.join(", ")}] is invalid. Name one file path strictly under ${PANCODE_ARTIFACT_DIR}/ (for example ${PANCODE_ARTIFACT_DIR}/a/PLAN.md or ${PANCODE_ARTIFACT_DIR}/a.md) covered by intent.write_roots.`,
				),
			);
		}
		return { kind: "architect-plan", path: distinctValid[0] };
	}

	if (intent === undefined || intent.writeRoots.length === 0) {
		return contract;
	}

	const defaultPlanPath = artifactDefaultPath("plan");
	const candidates: string[] = [];
	for (const root of intent.writeRoots) {
		const parsed = parsePosixRelativePath(root);
		if (parsed === null) {
			if (root.includes(PANCODE_ARTIFACT_DIR)) {
				throw new Error(
					admissionDiagnostic(
						`dispatch: agent '${agentId}' cannot derive a plan path from malformed intent.write_roots entry '${root}'. Declare a clean POSIX path under ${PANCODE_ARTIFACT_DIR}/ (for example ${PANCODE_ARTIFACT_DIR}/a).`,
					),
				);
			}
			continue;
		}
		if (!isAtOrBelowArtifactDir(parsed.segments)) continue;
		let candidate: string;
		if (parsed.segments.length === ARTIFACT_DIR_SEGMENTS.length) {
			candidate = defaultPlanPath;
		} else {
			const joined = parsed.segments.join("/");
			const basename = parsed.segments[parsed.segments.length - 1] ?? "";
			candidate = !parsed.trailingSlash && basename.endsWith(".md") ? joined : `${joined}/PLAN.md`;
		}
		const validated = strictArtifactFilePath(candidate);
		if (validated === null) {
			throw new Error(
				admissionDiagnostic(
					`dispatch: agent '${agentId}' cannot derive a valid plan file under ${PANCODE_ARTIFACT_DIR}/ from intent.write_roots entry '${root}'. Declare one explicit plan file in intent.expected_outputs covered by intent.write_roots.`,
				),
			);
		}
		candidates.push(validated);
	}

	if (candidates.length === 0) {
		return contract;
	}

	const distinctCandidates = [...new Set(candidates)];
	const selected = distinctCandidates[0];
	if (distinctCandidates.length !== 1 || selected === undefined) {
		throw new Error(
			admissionDiagnostic(
				`dispatch: agent '${agentId}' cannot infer a single plan path from intent.write_roots [${intent.writeRoots.join(", ")}] (candidates: ${distinctCandidates.join(", ")}). Declare one explicit plan file in intent.expected_outputs covered by intent.write_roots.`,
			),
		);
	}
	return { kind: "architect-plan", path: selected };
}

function architectPlanPhysicalContainmentRefusal(agentId: string, planPath: string, cwd: string): string | null {
	const canonicalCwd = canonicalizePath(cwd);
	if (canonicalCwd === null) {
		return admissionDiagnostic(
			`dispatch: agent '${agentId}' cannot resolve workspace root '${cwd}' for plan path ${planPath}.`,
		);
	}
	const target = canonicalizeRawPath(planPath, canonicalCwd);
	const pinned = path.resolve(canonicalCwd, planPath);
	if (target === null || !isSameOrDescendant(target, canonicalCwd) || target !== pinned) {
		return admissionDiagnostic(
			`dispatch: agent '${agentId}' plan path ${planPath} resolves outside its canonical destination in workspace ${canonicalCwd} (symlink redirection or unresolvable path). Use an ordinary non-symlinked path under ${PANCODE_ARTIFACT_DIR}/.`,
		);
	}
	if (strictArtifactFilePath(planPath) !== null) {
		const artifactDir = path.join(canonicalCwd, PANCODE_ARTIFACT_DIR);
		const canonicalArtifactDir = canonicalizePath(artifactDir);
		if (
			canonicalArtifactDir === null ||
			!isSameOrDescendant(canonicalArtifactDir, canonicalCwd) ||
			!isStrictDescendant(target, artifactDir) ||
			!isStrictDescendant(target, canonicalArtifactDir)
		) {
			return admissionDiagnostic(
				`dispatch: agent '${agentId}' plan path ${planPath} resolves outside ${PANCODE_ARTIFACT_DIR}/ in workspace ${canonicalCwd}. Remove any symlink redirecting ${PANCODE_ARTIFACT_DIR}/ or its descendants.`,
			);
		}
	}
	return null;
}

/**
 * An architect run writes its plan only at its contract path. Write roots that exclude that path admit a worker whose
 * one result the boundary refuses, which costs a whole run to discover; refuse the request instead (row 295). When
 * `cwd` is supplied, also refuse symlink redirections or unresolvable physical destinations outside canonical `cwd`
 * and `.pancode/artifacts/`.
 */
export function architectPlanOutsideWriteRoots(
	agentId: string,
	contract: { kind: string; path?: string },
	intent: Pick<DispatchIntent, "writeRoots"> | undefined,
	cwd?: string,
	selectable?: boolean,
): string | null {
	if (contract.kind !== "architect-plan" || contract.path === undefined) return null;
	if (intent !== undefined && intent.writeRoots.length > 0 && !writeRootsCover(intent.writeRoots, contract.path)) {
		const isSelectable = selectable ?? contract.path === artifactDefaultPath("plan");
		const guidance =
			isSelectable && contract.path === artifactDefaultPath("plan")
				? `Add ${contract.path} or a path under ${PANCODE_ARTIFACT_DIR}/ to intent.write_roots, or omit write_roots.`
				: isSelectable
					? `Cover ${contract.path} in intent.write_roots, or set intent.expected_outputs to a file under ${PANCODE_ARTIFACT_DIR}/ covered by intent.write_roots.`
					: `Cover ${contract.path} in intent.write_roots.`;
		return admissionDiagnostic(
			`dispatch: agent '${agentId}' writes its plan only to ${contract.path}, which intent.write_roots [${intent.writeRoots.join(", ")}] exclude. ${guidance}`,
		);
	}
	if (cwd !== undefined) {
		return architectPlanPhysicalContainmentRefusal(agentId, contract.path, cwd);
	}
	return null;
}

function writeWithoutAuthority(intent: DispatchIntent, readOnly: unknown): DispatchIntentCompatibilityFinding | null {
	if (intent.writeRoots.length === 0 || readOnly !== true) return null;
	return finding(
		"intent_write_without_authority",
		`intent.write_roots [${intent.writeRoots.join(", ")}] was declared on a read-only request. A read-only worker cannot be granted the declared trees and the declaration cannot be silently dropped, because dropping it would leave the request claiming a write scope nothing enforces. Declare write_roots only on a writing request.`,
	);
}

/**
 * Every refusal of one dispatch request's intent under the compatibility rules.
 *
 * Refusals are returned in a stable order: version and shape first (a value this
 * build cannot read makes every later question meaningless), then the
 * contradictions between intent and its neighbouring fields. Callers treat any
 * refusal as terminal; an omitted intent has none.
 */
export function classifyDispatchIntentCompatibility(
	input: DispatchIntentCompatibilityInput,
): DispatchIntentCompatibilityFinding[] {
	const findings: DispatchIntentCompatibilityFinding[] = [];
	if (input.intent === undefined) return findings;
	if (!isRecord(input.intent)) {
		findings.push(
			finding(
				"intent_malformed",
				"intent must be an object carrying normalized read_roots, write_roots, relevant_paths, expected_outputs, and verification.",
			),
		);
		return findings;
	}
	if (!isSupportedDispatchIntentVersion(input.intent)) {
		findings.push(versionFinding(input.intent));
		return findings;
	}
	if (!isDispatchIntent(input.intent)) {
		findings.push(
			finding(
				"intent_malformed",
				`intent declares supported version ${DISPATCH_INTENT_VERSION} but is not a normalized intent: path lists must be deduplicated and sorted, pathProvenance must match the declared fields exactly, and every verification entry must name a declared check with an integer timeout. Re-declare it through the dispatch tool rather than hand-building the normalized object.`,
			),
		);
		return findings;
	}
	const intent = input.intent;
	const outputs = outputsOutsideWriteRoots(intent);
	if (outputs !== null) findings.push(outputs);
	const authority = writeWithoutAuthority(intent, input.readOnly);
	if (authority !== null) findings.push(authority);
	return findings;
}

/**
 * Whether a narrowed intent stays inside the intent it narrows.
 *
 * Batch tasks, agent profiles, and playbooks may all restate scope more
 * tightly than the call that contains them. Narrowing is monotonic: a per-task
 * declaration may shrink the ceiling and may never reach outside it. Read scope
 * is checked against reads plus writes because a declared write root is
 * necessarily readable; write scope is checked against writes alone, and an
 * enclosing intent without write roots bounds writes only by the workspace.
 */
export function dispatchIntentScopeWidening(
	ceiling: Pick<DispatchIntent, "readRoots" | "writeRoots" | "relevantPaths">,
	narrowed: Pick<DispatchIntent, "readRoots" | "writeRoots" | "relevantPaths">,
): DispatchIntentCompatibilityFinding | null {
	const ceilings = {
		readRoots: [...ceiling.readRoots, ...ceiling.writeRoots],
		writeRoots: [...ceiling.writeRoots],
		relevantPaths: [...ceiling.readRoots, ...ceiling.writeRoots, ...ceiling.relevantPaths],
	} as const;
	for (const field of ["readRoots", "writeRoots", "relevantPaths"] as const) {
		// An enclosing intent that declares no write roots puts no write boundary
		// on the worker: it writes anywhere under its cwd. Its write ceiling is
		// that workspace, not empty, so declaring roots there confines the worker.
		// Normalization already refuses roots that are absolute or escape the
		// repository (F-C12).
		if (field === "writeRoots" && ceiling.writeRoots.length === 0) continue;
		// No read roots is the whole repository, as normalization reads "." (intent.ts), so what a member reads or names
		// as relevant is bounded by the workspace alone; normalization already refuses a path that leaves it.
		if (field !== "writeRoots" && ceiling.readRoots.length === 0) continue;
		const outside = narrowed[field].find(
			(candidate) => !pathBoundaryCovers(ceilings[field], candidate) && !writeRootsCover(ceiling.writeRoots, candidate),
		);
		if (outside === undefined) continue;
		return finding(
			"intent_scope_widening",
			`${field} entry '${outside}' is outside the enclosing intent ceiling [${ceilings[field].join(", ") || "empty"}]. A narrower scope may shrink the ceiling and never reach outside it; add the path to the enclosing declaration or drop it here.`,
		);
	}
	return null;
}
