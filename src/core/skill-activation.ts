// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isPackIdentity } from "./pack-identity.js";

type SkillActivationTrigger = "slash-command" | "tool" | "host";
type PendingSkillRequestSource = "slash-command" | "selector" | "marketplace" | "recipe";

/**
 * The one reply shape every surface teaches for skill suggestions: the
 * context(scope="skills") listing footer, the first-turn middleware
 * reminder, and the operator-gate denial all cite this exact line so the
 * model learns a single protocol.
 */
export const SKILL_SUGGESTION_ANCHOR = "Suggested skill: /skill <name>";

/**
 * The part of the anchor a real reply keeps once `<name>` is substituted.
 *
 * Surfaces that recognize a suggestion in live output must match this, not the
 * template: no model ever writes the literal `<name>`, so a full-anchor test is
 * always false. The chat panel's glyph guard was exactly that, and the
 * suggestion held the turn's ■ while the answer beneath it hung plain.
 */
export const SKILL_SUGGESTION_PREFIX = SKILL_SUGGESTION_ANCHOR.slice(0, SKILL_SUGGESTION_ANCHOR.indexOf("<name>"));

/**
 * The four fixed answer labels of a marketplace install offer. Every surface
 * that teaches or reads the offer (the marketplace-offer middleware, the
 * skills fragment, the context listing footer) cites these exact strings, so
 * the after_tool observer that records declines and runs consented installs
 * recognizes the operator's choice by label identity, never by paraphrase.
 */
export const SKILL_INSTALL_OFFER_OPTION_PROJECT = "Install for this project";
export const SKILL_INSTALL_OFFER_OPTION_USER = "Install globally";
export const SKILL_INSTALL_OFFER_OPTION_NOT_NOW = "Not now";
export const SKILL_INSTALL_OFFER_OPTION_NEVER = "Never offer this skill";

/**
 * The marker the model echoes in an install-offer question so the harness binds
 * the operator's answer to that offer. It is plumbing: the tool seam hides it
 * from every surface that shows the question and puts it back before the
 * answer reaches the model and the after_tool observer. The tag travels only in
 * a system reminder, so injected user or file content cannot forge it onto an
 * unrelated question.
 */
export function skillInstallOfferTag(offerTag: string): string {
	return `[pancode-install:${offerTag}]`;
}

const SKILL_INSTALL_OFFER_TAG_PATTERN = /[ \t]*\[pancode-install:[^\]\s]*\][ \t]*/gu;
const SKILL_INSTALL_OFFER_TAG_TEST = /\[pancode-install:[^\]\s]+\]/u;

/** True when `text` carries PanCode's install-offer binding marker. */
export function hasSkillInstallOfferTag(text: string): boolean {
	return text.includes("[pancode-install:") && SKILL_INSTALL_OFFER_TAG_TEST.test(text);
}

/** The question as an operator should read it, without the binding marker. */
export function stripSkillInstallOfferTag(text: string): string {
	if (!text.includes("[pancode-install:")) return text;
	return text.replace(SKILL_INSTALL_OFFER_TAG_PATTERN, " ").replace(/ +\n/gu, "\n").trim();
}

export interface PendingSkillRequest {
	name: string;
	args: string;
	source: PendingSkillRequestSource;
	installed: boolean;
	/** Why a skill file of this name does not load: the file and its mistake. */
	problem?: string;
	filePath?: string;
	marketplaceRef?: string;
	/** The copy of a skill that is not installed here in another agent's folder, and the host `pancode interop adopt` takes. */
	unadopted?: { filePath: string; host: string };
}

/** Tool surface a loaded SKILL.md declares for its own workflow. */
export interface SkillDeclaredToolPolicy {
	/** Only a positively identified model load may release its own workflow. */
	modelOwned?: true;
	allowedTools?: ReadonlyArray<string>;
	disallowedTools?: ReadonlyArray<string>;
}

export interface PendingSkillToolPolicy {
	allowedSkillNames: ReadonlyArray<string>;
	requests: ReadonlyArray<PendingSkillRequest>;
	loadedSkillNames: Set<string>;
	/** Declared tool policy per successfully loaded skill, recorded by context(scope=skills). */
	loadedSkillPolicies: Map<string, SkillDeclaredToolPolicy>;
	/**
	 * True once this policy is a surface that outlived the turn that armed it.
	 * The narrowing is identical; the flag exists so a load request the policy
	 * does not cover reads as "only the operator activates skills" rather than
	 * claiming a pending request that no longer exists.
	 */
	carriedSurface?: boolean;
	/**
	 * True when the session's autonomy level lets the model activate an
	 * installed skill itself instead of emitting the suggestion anchor and
	 * waiting for `/skill`. Activation is the same per-run policy the operator's
	 * path produces: skills only ever narrow the tool surface, so this grants
	 * nothing the level had not already granted. Marketplace (not yet
	 * installed) skills stay operator-gated at every level.
	 */
	modelActivation?: boolean;
	/** Yolo treats a skill's positive tool list as guidance; explicit denials still apply. */
	allowListAdvisory?: boolean;
	/** Already admitted tools needed to deliver the worker's required result. Explicit skill denials still win. */
	resultTools?: ReadonlyArray<string>;
}

/**
 * The loaded workflows carried after an interactive turn ends.
 *
 * A skill an operator loaded narrows the tools for the workflow it started,
 * and a multi-turn workflow (an interview skill asking a question per turn)
 * is still inside that workflow on the operator's next message. Dropping the
 * narrowing at turn end handed the workflow back the full surface partway
 * through, which is how a `bash` call correctly refused in turn one ran in
 * turn six. Keep ownership for instruction-only workflows too: they have no
 * tool surface, but their instructions can still be selected for compaction or released.
 */
export function carriedSkillPolicy(policy: PendingSkillToolPolicy | undefined): PendingSkillToolPolicy | undefined {
	if (!policy?.loadedSkillPolicies.size) return undefined;
	return {
		allowedSkillNames: [...policy.allowedSkillNames],
		requests: [...policy.requests],
		loadedSkillNames: new Set(policy.loadedSkillNames),
		loadedSkillPolicies: new Map(policy.loadedSkillPolicies),
		carriedSurface: true,
		...(policy.allowListAdvisory === undefined ? {} : { allowListAdvisory: policy.allowListAdvisory }),
		...(policy.resultTools === undefined ? {} : { resultTools: policy.resultTools }),
	};
}

/** Skill names contributing a declaration to an armed surface, for the operator notice. */
export function skillSurfaceNames(policy: PendingSkillToolPolicy | undefined): ReadonlyArray<string> {
	if (!policy) return [];
	return [...policy.loadedSkillPolicies]
		.filter(
			([, entry]) => (policy.allowListAdvisory !== true && entry.allowedTools?.length) || entry.disallowedTools?.length,
		)
		.map(([name]) => name);
}

/**
 * Why a skill did not load, as the context tool's error details state it, so
 * a refusal reads as plainly as a load instead of as the model-facing text.
 */
export type SkillRefusalKind =
	| "manual-only"
	| "untrusted"
	| "not-imported"
	| "not-installed"
	| "not-ready"
	| "unknown"
	| "operator-only"
	| "recipe-bound"
	| "not-requested"
	| "already-loaded"
	| "unapproved"
	| "unverified"
	| "unavailable";

export interface SkillLoadRefusal {
	subject: "skill";
	name: string;
	kind: SkillRefusalKind;
	/** Where an installed or discovered skill sits (`not-ready`, `not-imported`). */
	scope?: string;
	/** Where a discovered skill came from (`not-imported`). */
	source?: string;
	/** The installed package's state (`not-ready`). */
	state?: string;
}

export function isSkillLoadRefusal(value: unknown): value is SkillLoadRefusal {
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return record.subject === "skill" && typeof record.name === "string" && typeof record.kind === "string";
}

/** Session custom entry that records a change to the armed skill surface, so a resume states it again. */
export const SKILL_SURFACE_ENTRY = "skillSurface";

/**
 * A change to the tool surface skills arm across turns, as the transcript
 * states it: `armed` (a surface now narrows the tools), `replaced` (another
 * skill's surface took over), `cleared` (the full tool surface is back).
 * `loaded` is a skill that loaded without narrowing anything; its load row
 * already says so, and no surface changed.
 */
export interface SkillSurfaceChange {
	version: 1;
	state: "armed" | "replaced" | "cleared" | "loaded";
	/** Skills whose surface is armed now (armed, replaced), or that loaded (loaded). */
	names: string[];
	/** Skills whose surface this change replaced or cleared. */
	previous: string[];
	/** Tools the armed surface allows, when its skills declared an allow-list. */
	allowedTools: string[];
	/** Tools the armed surface removes, when its skills declared only exclusions. */
	disallowedTools: string[];
}

/** The change from one armed surface to the next, or null when the surface did not change. */
export function skillSurfaceChange(
	previous: ReadonlyArray<string>,
	next: PendingSkillToolPolicy | undefined,
): SkillSurfaceChange | null {
	const names = [...skillSurfaceNames(next)];
	if (names.join("\u0000") === previous.join("\u0000")) return null;
	const limits = skillToolLimits(next);
	return {
		version: 1,
		state: names.length === 0 ? "cleared" : previous.length === 0 ? "armed" : "replaced",
		names,
		previous: [...previous],
		allowedTools: limits?.allowedTools ?? [],
		disallowedTools: limits?.deniedTools ?? [],
	};
}

export function isSkillSurfaceChange(value: unknown): value is SkillSurfaceChange {
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	const strings = (field: unknown) => Array.isArray(field) && field.every((item) => typeof item === "string");
	return (
		record.version === 1 &&
		(record.state === "armed" ||
			record.state === "replaced" ||
			record.state === "cleared" ||
			record.state === "loaded") &&
		strings(record.names) &&
		strings(record.previous) &&
		strings(record.allowedTools) &&
		strings(record.disallowedTools)
	);
}

/**
 * The activation notice distinguishes model-owned workflows from host and requested ones.
 */
export function skillSurfaceLabels(policy: PendingSkillToolPolicy | undefined): ReadonlyArray<string> {
	if (!policy) return [];
	return [...policy.loadedSkillPolicies].map(([name, entry]) => {
		const request = policy.requests.find((item) => item.name === name);
		const owner = request ? (request.source === "recipe" ? "recipe" : "operator") : entry.modelOwned ? "model" : "host";
		return `${name} (${owner})`;
	});
}

/**
 * Stamp (or clear) the model-activation grant on the policy this turn runs
 * under, creating one when nothing else did. Keep the last settled selection
 * intact until the turn commits its loads and releases to the transcript.
 */
export function withModelSkillActivation(
	policy: PendingSkillToolPolicy | undefined,
	enabled: boolean,
): PendingSkillToolPolicy | undefined {
	if (policy) {
		return {
			...policy,
			loadedSkillNames: new Set(policy.loadedSkillNames),
			loadedSkillPolicies: new Map(policy.loadedSkillPolicies),
			modelActivation: enabled,
		};
	}
	if (!enabled) return undefined;
	return {
		allowedSkillNames: [],
		requests: [],
		loadedSkillNames: new Set<string>(),
		loadedSkillPolicies: new Map<string, SkillDeclaredToolPolicy>(),
		modelActivation: true,
	};
}

/** Omission from a workflow allow-list never takes away its coordination tools. Effects and explicit denials still apply. */
const SKILL_COORDINATION_TOOLS = [
	"finish",
	"limitation",
	"tasks",
	"monitor",
	"ask_user",
	"context",
	"job",
	"gateway",
	"agents",
	"decide",
	"terminal",
	"steer",
	"ledger",
];

/** The same declaration-only ceiling for an immediate call and a job that may outlive this turn. */
export function skillToolLimits(policy: PendingSkillToolPolicy | undefined) {
	if (!policy?.loadedSkillPolicies.size) return undefined;
	const declarations = [...policy.loadedSkillPolicies.values()];
	const deniedTools = [...new Set(declarations.flatMap((entry) => entry.disallowedTools ?? []))];
	// Co-selected skills share tools, but a model load cannot widen an operator/host/recipe selection.
	const allowedBy = (model: boolean) =>
		new Set(
			declarations.filter((entry) => (entry.modelOwned === true) === model).flatMap((entry) => entry.allowedTools ?? []),
		);
	const protectedTools = allowedBy(false);
	const modelTools = allowedBy(true);
	const restrict = policy.allowListAdvisory !== true && (protectedTools.size > 0 || modelTools.size > 0);
	if (!restrict && deniedTools.length === 0) return undefined;
	const allowedTools = restrict
		? [
				...new Set([
					...(protectedTools.size === 0
						? modelTools
						: [...protectedTools].filter((name) => modelTools.size === 0 || modelTools.has(name))),
					...SKILL_COORDINATION_TOOLS,
					...(policy.resultTools ?? []),
				]),
			]
		: undefined;
	return {
		...(allowedTools === undefined ? {} : { allowedTools }),
		...(deniedTools.length === 0 ? {} : { deniedTools }),
	};
}

export interface SkillToolSurfaceViolation {
	/** Every loaded skill that contributed a declaration to the merged surface. */
	skills: ReadonlyArray<string>;
	/** Merged allowed-tools union when allow-narrowing applies; null for a disallow hit. */
	mergedAllowedTools: ReadonlyArray<string> | null;
	/** Skills whose disallowed-tools name the tool directly. */
	disallowedBy: ReadonlyArray<string>;
	/** True when the surface outlived the turn that armed it, which changes the lifetime the block message states. */
	carriedSurface: boolean;
}

/**
 * Evaluate a tool call against the tool surface declared by the skills loaded
 * so far under `policy`. A receipt or coordination call is exempt only from
 * positive narrowing, never from an explicit denial or a host restriction.
 */
export function evaluateSkillToolSurface(
	policy: PendingSkillToolPolicy | undefined,
	tool: string,
): SkillToolSurfaceViolation | null {
	const limits = skillToolLimits(policy);
	if (!policy || !limits) return null;
	const denied = limits.deniedTools?.includes(tool) === true;
	if (!denied && (limits.allowedTools === undefined || limits.allowedTools.includes(tool))) return null;
	const entries = [...policy.loadedSkillPolicies];
	return {
		skills: entries
			.filter(([, entry]) => entry.allowedTools?.length || entry.disallowedTools?.length)
			.map(([name]) => name),
		mergedAllowedTools: denied ? null : (limits.allowedTools ?? null),
		disallowedBy: denied
			? entries.filter(([, entry]) => entry.disallowedTools?.includes(tool)).map(([name]) => name)
			: [],
		carriedSurface: policy.carriedSurface === true,
	};
}

/**
 * Per-run skill policy for a dispatched worker whose agent recipe declares
 * skills. The worker may load exactly these skill names; anything else gets
 * the same deterministic rejection an unrequested skill gets interactively.
 */
export function agentSkillToolPolicy(
	skillNames: ReadonlyArray<string>,
	resultTools: ReadonlyArray<string> = [],
): PendingSkillToolPolicy | undefined {
	const allowedSkillNames = [...new Set(skillNames.map((name) => name.trim()).filter((name) => name.length > 0))];
	if (allowedSkillNames.length === 0) return undefined;
	return {
		allowedSkillNames,
		requests: allowedSkillNames.map((name) => ({ name, args: "", source: "recipe" as const, installed: true })),
		loadedSkillNames: new Set<string>(),
		loadedSkillPolicies: new Map<string, SkillDeclaredToolPolicy>(),
		resultTools: [...new Set(resultTools)],
	};
}

export interface SkillActivation {
	owner?: import("./pack-identity.js").PackIdentity;
	name: string;
	filePath: string;
	hash: string;
	source: string;
	/** Precise root provenance, for example extension:user:<id> or codex-project. */
	sourceOrigin?: string;
	/** Pinned-manifest comparison verdict; "mismatch" records skill_drift. */
	drift?: "match" | "mismatch";
	/** Who requested the load; "recipe" is the worker's admitted bound skill policy. */
	requestSource?: "recipe" | "model" | "operator";
	triggeredBy: SkillActivationTrigger;
	turnId?: string;
	/**
	 * Dispatch run whose worker performed this activation. Absent on
	 * main-agent activations; set when a dispatch completion folds a worker
	 * receipt's activations into the session ledger.
	 */
	runId?: string;
}

interface SkillActivationSource {
	owner?: import("./pack-identity.js").PackIdentity;
	name: string;
	filePath: string;
	hash: string;
	source: string;
	sourceOrigin?: string;
	sourceInfo?: { source?: string; owner?: import("./pack-identity.js").PackIdentity };
}

function trimmedString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function skillActivationFromSource(
	source: SkillActivationSource,
	triggeredBy: SkillActivationTrigger,
	turnId?: string,
): SkillActivation {
	const sourceOrigin = trimmedString(source.sourceOrigin) ?? trimmedString(source.sourceInfo?.source);
	const owner = source.owner ?? source.sourceInfo?.owner;
	return {
		name: source.name,
		filePath: source.filePath,
		hash: source.hash,
		source: source.source,
		...(sourceOrigin ? { sourceOrigin } : {}),
		triggeredBy,
		...(owner ? { owner } : {}),
		...(turnId ? { turnId } : {}),
	};
}

export function skillActivationFromToolDetails(details: unknown, turnId?: string): SkillActivation | null {
	if (!details || typeof details !== "object" || Array.isArray(details)) return null;
	const record = details as Record<string, unknown>;
	const name = trimmedString(record.name);
	const filePath = trimmedString(record.filePath) ?? trimmedString(record.path);
	const hash = trimmedString(record.hash);
	const source = trimmedString(record.source);
	const sourceOrigin = trimmedString(record.sourceOrigin) ?? trimmedString(record.origin);
	if (!name || !filePath || !hash || !source) return null;
	const activation = skillActivationFromSource(
		{ name, filePath, hash, source, ...(sourceOrigin ? { sourceOrigin } : {}) },
		"tool",
		turnId,
	);
	if (record.drift === "match" || record.drift === "mismatch") activation.drift = record.drift;
	const owner = record.owner ?? (record.sourceInfo as SkillActivationSource["sourceInfo"])?.owner;
	if (isPackIdentity(owner)) activation.owner = owner;
	if (record.activation === "recipe" || record.activation === "model" || record.activation === "operator") {
		activation.requestSource = record.activation;
	}
	return activation;
}

export function isSkillActivation(value: unknown): value is SkillActivation {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.name === "string" &&
		typeof record.filePath === "string" &&
		typeof record.hash === "string" &&
		typeof record.source === "string" &&
		(record.sourceOrigin === undefined || typeof record.sourceOrigin === "string") &&
		(record.owner === undefined || isPackIdentity(record.owner)) &&
		(record.requestSource === undefined ||
			record.requestSource === "recipe" ||
			record.requestSource === "model" ||
			record.requestSource === "operator") &&
		(record.triggeredBy === "slash-command" || record.triggeredBy === "tool" || record.triggeredBy === "host") &&
		(record.turnId === undefined || typeof record.turnId === "string") &&
		(record.runId === undefined || typeof record.runId === "string")
	);
}
