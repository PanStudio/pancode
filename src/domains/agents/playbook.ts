// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { enabledPluginResourceRoots } from "../plugins/index.js";
import { resolvePackPathReference, resolvePackReferences } from "./pack-references.js";
/**
 * Repo-owned playbooks (Symphony P5: work policy lives in the repo, versioned
 * and strictly validated). A playbook is what the fleet runs.
 *
 * A playbook is a Markdown file at `.pancode/playbooks/<name>.md` with typed
 * YAML front matter and a prompt-template body. Discovery is project-scope
 * only: no precedence tiers, no global fallbacks. The body uses strict
 * `{{var}}` rendering: every placeholder must resolve from operator-supplied
 * variables or the run fails before any dispatch happens. No filters, no
 * logic, no partial rendering.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { sameDirectory } from "../../core/leading-cd.js";
import { resolvePackageRoot } from "../../core/package-root.js";
import { parsePackagedYaml } from "../../core/packaged-yaml.js";
import { normalizePathBoundary, PATH_BOUNDARY_MAX_ENTRIES } from "../../core/path-boundary.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { pancodeConfigDir } from "../../core/xdg.js";
import { parseFrontmatter } from "./frontmatter.js";
import {
	loadPlaybookCommands,
	type PlaybookCommandRegistry,
	playbookSchemaErrorText,
	resolvePlaybookCommandArgs,
	validatePlaybookCommandArgs,
} from "./playbook-commands.js";

/**
 * Where a step may change things. `readonly` changes nothing; `workspace` edits the operator's checkout; `worktree`
 * edits like `workspace`, but the whole run (every step, checks and code steps included) runs in one task worktree
 * cut from HEAD on `pancode/task/<fleet root id>` and kept, so the operator lands it with `fleet land <root>`.
 */
export type PlaybookStepScope = "readonly" | "workspace" | "worktree";
export type PlaybookOnFailure = "stop" | "continue";

/**
 * The first playbook version whose steps declare a write boundary, and the
 * version at which boundaries are enforced at all.
 *
 * Enforcement is opt-in by version. A v3 playbook's `workspace` step is the
 * whole checkout, with no boundary check. A v4 playbook asks for boundaries by saying so, and then every
 * one of its steps declares one, including `readonly`, which is the empty
 * allowlist stated out loud.
 */
const PLAYBOOK_WRITE_BOUNDARY_VERSION = 4;
const PLAYBOOK_DYNAMIC_STEP_VERSION = 5;
/** The first version an agent step may declare `expect: red`: the versions whose loops judge the green. */
const PLAYBOOK_EXPECT_RED_VERSION = 3;

/**
 * Upper bound on any declared loop. A loop is bounded in the playbook, and the
 * bound is bounded here: five attempts already costs five verifications and
 * four repair dispatches, and a workflow that needs more than that is not
 * converging.
 */
const PLAYBOOK_LOOP_MAX_ATTEMPTS = 5;

/**
 * A step a model runs. Its authority, role, and route come from its recipe.
 *
 * `writes` is the boundary, and it deliberately lives here rather than on the
 * recipe. A recipe is identity: which model, which tools, which result
 * playbook, which role. A boundary is a property of one use of that agent in
 * one workflow, and the same `coder` legitimately owns `src/` in one playbook and
 * `docs/` in another. Putting it on the recipe would need a merge rule between
 * the two declarations (widen? intersect? override?), and every answer to that
 * question is a way for a boundary to end up wider than the playbook an
 * operator read. Present only in `PLAYBOOK_WRITE_BOUNDARY_VERSION` playbooks.
 */
export interface PlaybookAgentStep {
	kind: "agent";
	id: string;
	agent: string;
	scope: PlaybookStepScope;
	dependencies: ReadonlyArray<string>;
	writes?: ReadonlyArray<string>;
	connection?: string;
	profile?: string;
	/**
	 * A test-first step: it writes a test that must fail, and hands it to a step that depends on it. The grade
	 * passes the failure the host observed on its final tree, and the step fails if the host observed none.
	 */
	expect?: "red";
}

export interface PlaybookGateStep {
	kind: "gate";
	id: string;
	agent: string;
	path: string;
	run: string;
	scope: "workspace";
	dependencies: ReadonlyArray<string>;
	connection?: string;
	profile?: string;
}

export interface PlaybookPlanStep {
	kind: "plan";
	id: string;
	agent: string;
	roster: ReadonlyArray<string>;
	maxTasks: number;
	proposals: boolean;
	scope: PlaybookStepScope;
	dependencies: ReadonlyArray<string>;
	writes?: ReadonlyArray<string>;
	connection?: string;
	profile?: string;
}

/**
 * A step code runs. `command` is an id into the repo's command registry, never
 * an invocation: an agent rediscovering the test runner burns a context window
 * to learn what a subprocess already knows.
 *
 * `commitFrom` marks the step as a commit: its message is the words of the
 * agent that produced the work, read from the first listed candidate that both
 * ran and answered a `commitMessage`. The list is ordered most recent first,
 * because the work product a commit describes is whatever last touched it, and
 * a loop id stands for that loop's repair attempts.
 */
export interface PlaybookCodeStep {
	kind: "code";
	id: string;
	command: string;
	args?: ReadonlyArray<string>;
	scope: PlaybookStepScope;
	dependencies: ReadonlyArray<string>;
	commitFrom?: ReadonlyArray<string>;
	writes?: ReadonlyArray<string>;
}

/** The verification half of a loop: the question that decides continuation. */
export type PlaybookLoopCheck =
	| {
			kind: "code";
			command: string;
			args?: ReadonlyArray<string>;
			scope: PlaybookStepScope;
			writes?: ReadonlyArray<string>;
	  }
	| {
			kind: "agent";
			agent: string;
			scope: PlaybookStepScope;
			writes?: ReadonlyArray<string>;
			connection?: string;
			profile?: string;
			/** What this check judges beyond the request; it never sees the playbook body. */
			instructions?: string;
	  }
	| { kind: "gate"; gate: string };

/** Bound on an agent check's `instructions`, which reach every attempt of the check verbatim. */
export const PLAYBOOK_CHECK_INSTRUCTIONS_MAX_CHARS = 4000;

/** The repair half. Always an agent: a deterministic repair is just a check. */
export interface PlaybookLoopRepair {
	kind: "agent";
	agent: string;
	scope: PlaybookStepScope;
	writes?: ReadonlyArray<string>;
	connection?: string;
	profile?: string;
}

/**
 * A bounded check/repair loop.
 *
 * `maxAttempts` is the number of verifications, so the loop dispatches at most
 * `maxAttempts - 1` repairs. The bound is declared, never inferred: an
 * undeclared bound is an unbounded spend, and the playbook is where an operator
 * gets to see the ceiling before anything runs.
 *
 * The loop compiles to statically unrolled, conditionally executed plan nodes,
 * so the execution plan stays a deterministic hashed DAG and every attempt
 * keeps its own receipt.
 */
export interface PlaybookLoopStep {
	kind: "loop";
	id: string;
	maxAttempts: number;
	dependencies: ReadonlyArray<string>;
	check: PlaybookLoopCheck;
	repair: PlaybookLoopRepair;
}

export type PlaybookStep =
	| PlaybookAgentStep
	| PlaybookCodeStep
	| PlaybookLoopStep
	| PlaybookGateStep
	| PlaybookPlanStep;

/**
 * Playbook schema version.
 *
 * v1 is an agent-only playbook. v2 is the version
 * that may contain code steps. v3 adds bounded loops and commit steps. v4 adds
 * declared write boundaries and enforces them. Each is a deliberate bump rather
 * than an additive optional discriminant, because the difference is not
 * cosmetic: a reader that does not understand code steps must refuse the whole
 * playbook rather than run a partial DAG whose deterministic gates are absent,
 * a reader that does not understand loops would run one verification where
 * three were declared, and a reader that does not understand `writes` would run
 * a step the playbook says is confined to `docs/` with the whole tree in reach.
 * A version literal gives that reader a clear refusal instead of an obscure
 * unknown-property error deep in a step.
 */
export type PlaybookVersion = 1 | 2 | 3 | 4 | 5;

export interface Playbook {
	version: PlaybookVersion;
	name: string;
	description: string;
	steps: ReadonlyArray<PlaybookStep>;
	maxWorkers: number;
	budgetUsd: number | null;
	onFailure: PlaybookOnFailure;
	writers?: 1;
	/** Prompt template body with unresolved {{var}} placeholders. */
	body: string;
	path: string;
}

export type PlaybookSource = "builtin" | "plugin" | "user" | "project";

export interface PlaybookListing {
	name: string;
	path: string;
	source: PlaybookSource;
	playbook: Playbook | null;
	error: string | null;
	/**
	 * The command ids a well-formed playbook binds when the repo declares no
	 * registry at all, or a builtin binds that the registry lacks; null in every other case.
	 *
	 * This is the difference between a playbook that is wrong and one this repo
	 * has not finished configuring. Two of the three shipped builtins bind code
	 * steps, so a fresh checkout listed them as `invalid` beside an error that
	 * named a file and no way to produce it. They stay unrunnable either way
	 * (`playbook` is null and `error` is set, so nothing can plan one by
	 * accident), but an operator can tell which of the two problems they have.
	 */
	needsCommands: ReadonlyArray<string> | null;
}

const PlaybookScopeSchema = Type.Union([Type.Literal("readonly"), Type.Literal("workspace"), Type.Literal("worktree")]);

/** The `writes` allowlist exists only from `PLAYBOOK_WRITE_BOUNDARY_VERSION`. */
function writesSchema(version: PlaybookVersion) {
	return version >= PLAYBOOK_WRITE_BOUNDARY_VERSION
		? { writes: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: PATH_BOUNDARY_MAX_ENTRIES })) }
		: {};
}

function routeSchema(version: PlaybookVersion) {
	return version >= PLAYBOOK_DYNAMIC_STEP_VERSION
		? { connection: Type.Optional(Type.String({ minLength: 1 })), profile: Type.Optional(Type.String({ minLength: 1 })) }
		: {};
}

function agentStepSchema(version: PlaybookVersion) {
	return Type.Object(
		{
			kind: Type.Optional(Type.Literal("agent")),
			id: Type.String({ minLength: 1 }),
			agent: Type.String({ minLength: 1 }),
			scope: PlaybookScopeSchema,
			dependencies: Type.Array(Type.String({ minLength: 1 })),
			...writesSchema(version),
			...routeSchema(version),
			...(version >= PLAYBOOK_EXPECT_RED_VERSION ? { expect: Type.Optional(Type.Literal("red")) } : {}),
		},
		{ additionalProperties: false },
	);
}

function gateStepSchema() {
	return Type.Object(
		{
			kind: Type.Literal("gate"),
			id: Type.String({ minLength: 1 }),
			agent: Type.String({ minLength: 1 }),
			path: Type.String({ minLength: 1 }),
			run: Type.String({ minLength: 1 }),
			scope: Type.Optional(Type.Union([Type.Literal("workspace"), Type.Literal("worktree")])),
			dependencies: Type.Array(Type.String({ minLength: 1 })),
			...routeSchema(5),
		},
		{ additionalProperties: false },
	);
}

function planStepSchema() {
	return Type.Object(
		{
			kind: Type.Literal("plan"),
			id: Type.String({ minLength: 1 }),
			agent: Type.Optional(Type.String({ minLength: 1 })),
			roster: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 16 }),
			maxTasks: Type.Integer({ minimum: 1, maximum: 16 }),
			proposals: Type.Optional(Type.Boolean()),
			scope: PlaybookScopeSchema,
			dependencies: Type.Array(Type.String({ minLength: 1 })),
			...writesSchema(5),
			...routeSchema(5),
		},
		{ additionalProperties: false },
	);
}

function codeStepSchema(version: PlaybookVersion) {
	return Type.Object(
		{
			kind: Type.Literal("code"),
			id: Type.String({ minLength: 1 }),
			command: Type.String({ minLength: 1 }),
			args: Type.Optional(Type.Array(Type.String({ maxLength: 8192, pattern: "^[^\\u0000]*$" }), { maxItems: 64 })),
			scope: PlaybookScopeSchema,
			dependencies: Type.Array(Type.String({ minLength: 1 })),
			...(version >= 3 ? { commitFrom: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })) } : {}),
			...writesSchema(version),
		},
		{ additionalProperties: false },
	);
}

function loopStepSchema(version: PlaybookVersion) {
	return Type.Object(
		{
			kind: Type.Literal("loop"),
			id: Type.String({ minLength: 1 }),
			// Required and finite: this is the whole point of the construct.
			maxAttempts: Type.Integer({ minimum: 1, maximum: PLAYBOOK_LOOP_MAX_ATTEMPTS }),
			dependencies: Type.Array(Type.String({ minLength: 1 })),
			check: Type.Union([
				Type.Object(
					{
						kind: Type.Literal("code"),
						command: Type.String({ minLength: 1 }),
						args: Type.Optional(Type.Array(Type.String({ maxLength: 8192, pattern: "^[^\\u0000]*$" }), { maxItems: 64 })),
						scope: PlaybookScopeSchema,
						...writesSchema(version),
					},
					{ additionalProperties: false },
				),
				...(version >= PLAYBOOK_DYNAMIC_STEP_VERSION
					? [
							Type.Object(
								{ kind: Type.Literal("gate"), gate: Type.String({ minLength: 1 }) },
								{ additionalProperties: false },
							),
						]
					: []),
				Type.Object(
					{
						kind: Type.Literal("agent"),
						agent: Type.String({ minLength: 1 }),
						scope: PlaybookScopeSchema,
						...writesSchema(version),
						...routeSchema(version),
						instructions: Type.Optional(Type.String({ minLength: 1, maxLength: PLAYBOOK_CHECK_INSTRUCTIONS_MAX_CHARS })),
					},
					{ additionalProperties: false },
				),
			]),
			repair: Type.Object(
				{
					kind: Type.Optional(Type.Literal("agent")),
					agent: Type.String({ minLength: 1 }),
					scope: PlaybookScopeSchema,
					...writesSchema(version),
					...routeSchema(version),
				},
				{ additionalProperties: false },
			),
		},
		{ additionalProperties: false },
	);
}

function stepSchema(version: PlaybookVersion) {
	if (version === 1) return agentStepSchema(1);
	if (version === 2) return Type.Union([agentStepSchema(2), codeStepSchema(2)]);
	if (version === 5) {
		return Type.Union([
			agentStepSchema(version),
			codeStepSchema(version),
			loopStepSchema(version),
			gateStepSchema(),
			planStepSchema(),
		]);
	}
	return Type.Union([agentStepSchema(version), codeStepSchema(version), loopStepSchema(version)]);
}

function frontmatterSchema(version: PlaybookVersion) {
	return Type.Object(
		{
			version: Type.Literal(version),
			name: Type.String({ minLength: 1 }),
			description: Type.Optional(Type.String()),
			steps: Type.Array(stepSchema(version), { minItems: 1 }),
			maxWorkers: Type.Integer({ minimum: 1 }),
			budgetUsd: Type.Optional(Type.Number()),
			onFailure: Type.Union([Type.Literal("stop"), Type.Literal("continue")]),
			...(version >= PLAYBOOK_DYNAMIC_STEP_VERSION ? { writers: Type.Optional(Type.Literal(1)) } : {}),
		},
		{ additionalProperties: false },
	);
}

const SCHEMAS: Readonly<Record<PlaybookVersion, ReturnType<typeof frontmatterSchema>>> = {
	1: frontmatterSchema(1),
	2: frontmatterSchema(2),
	3: frontmatterSchema(3),
	4: frontmatterSchema(4),
	5: frontmatterSchema(5),
};

function playbookVersion(frontmatter: Record<string, unknown>): PlaybookVersion | null {
	const value = frontmatter.version;
	return value === 1 || value === 2 || value === 3 || value === 4 || value === 5 ? value : null;
}

function firstSchemaError(frontmatter: Record<string, unknown>, version: PlaybookVersion): string | null {
	const schema = SCHEMAS[version];
	if (Value.Check(schema, frontmatter)) return null;
	return playbookSchemaErrorText(schema, Value.Errors(schema, frontmatter), "front matter failed validation");
}

function projectPlaybooksDir(cwd: string): string {
	return join(pancodeProjectRoot(cwd, "playbooks"), ".pancode", "playbooks");
}

type RawStep = {
	kind?: "agent" | "code" | "loop" | "gate" | "plan";
	id: string;
	agent?: string;
	command?: string;
	args?: string[];
	commitFrom?: string[];
	writes?: string[];
	maxAttempts?: number;
	check?: {
		kind: "code" | "agent" | "gate";
		command?: string;
		args?: string[];
		agent?: string;
		gate?: string;
		scope: PlaybookStepScope;
		writes?: string[];
		connection?: string;
		profile?: string;
		instructions?: string;
	};
	repair?: {
		kind?: "agent";
		agent: string;
		scope: PlaybookStepScope;
		writes?: string[];
		connection?: string;
		profile?: string;
	};
	connection?: string;
	profile?: string;
	path?: string;
	run?: string;
	roster?: string[];
	expect?: "red";
	maxTasks?: number;
	proposals?: boolean;
} & Pick<PlaybookAgentStep, "scope"> & { dependencies: string[] };

/** Normalized declaration, or nothing when this version declares no boundary. */
function normalizedWrites(writes: string[] | undefined): { writes?: ReadonlyArray<string> } {
	return writes === undefined ? {} : { writes: normalizePathBoundary(writes) };
}

function normalizeStep(step: RawStep): PlaybookStep {
	const route = (value: { connection?: string; profile?: string }): { connection?: string; profile?: string } => ({
		...(value.connection !== undefined ? { connection: value.connection } : {}),
		...(value.profile !== undefined ? { profile: value.profile } : {}),
	});
	if (step.kind === "gate") {
		return {
			kind: "gate",
			id: step.id,
			agent: step.agent ?? "",
			path: step.path ?? "",
			run: step.run ?? "",
			scope: "workspace",
			dependencies: [...step.dependencies],
			...route(step),
		};
	}
	if (step.kind === "plan") {
		return {
			kind: "plan",
			id: step.id,
			agent: step.agent ?? "architect",
			roster: [...(step.roster ?? [])],
			maxTasks: step.maxTasks ?? 0,
			proposals: step.proposals ?? false,
			scope: step.scope,
			dependencies: [...step.dependencies],
			...normalizedWrites(step.writes),
			...route(step),
		};
	}
	if (step.kind === "loop") {
		const check = step.check as NonNullable<RawStep["check"]>;
		const repair = step.repair as NonNullable<RawStep["repair"]>;
		return {
			kind: "loop",
			id: step.id,
			maxAttempts: step.maxAttempts ?? 0,
			dependencies: [...step.dependencies],
			check:
				check.kind === "code"
					? {
							kind: "code",
							command: check.command ?? "",
							...(check.args ? { args: [...check.args] } : {}),
							scope: check.scope,
							...normalizedWrites(check.writes),
						}
					: check.kind === "gate"
						? { kind: "gate", gate: check.gate ?? "" }
						: {
								kind: "agent",
								agent: check.agent ?? "",
								scope: check.scope,
								...normalizedWrites(check.writes),
								...route(check),
								...(check.instructions !== undefined ? { instructions: check.instructions.trim() } : {}),
							},
			repair: {
				kind: "agent",
				agent: repair.agent,
				scope: repair.scope,
				...normalizedWrites(repair.writes),
				...route(repair),
			},
		};
	}
	if (step.kind === "code") {
		return {
			kind: "code",
			id: step.id,
			command: step.command ?? "",
			...(step.args ? { args: [...step.args] } : {}),
			scope: step.scope,
			dependencies: [...step.dependencies],
			...(step.commitFrom !== undefined ? { commitFrom: [...step.commitFrom] } : {}),
			...normalizedWrites(step.writes),
		};
	}
	return {
		kind: "agent",
		id: step.id,
		agent: step.agent ?? "",
		scope: step.scope,
		dependencies: [...step.dependencies],
		...normalizedWrites(step.writes),
		...route(step),
		...(step.expect === "red" ? { expect: "red" as const } : {}),
	};
}

/** Plan-node id of one unrolled loop verification. Attempts are 1-based. */
export function playbookLoopCheckStepId(loopId: string, attempt: number): string {
	return `${loopId}.check.${attempt}`;
}

/** Plan-node id of one unrolled loop repair. Repair `n` follows check `n`. */
export function playbookLoopRepairStepId(loopId: string, attempt: number): string {
	return `${loopId}.repair.${attempt}`;
}

/** Every id this playbook will occupy in a compiled plan, declared or generated. */
function occupiedIds(playbook: Pick<Playbook, "steps">): Map<string, string> {
	const owners = new Map<string, string>();
	for (const step of playbook.steps) {
		owners.set(step.id, step.id);
		if (step.kind !== "loop") continue;
		for (let attempt = 1; attempt <= step.maxAttempts; attempt++) {
			owners.set(playbookLoopCheckStepId(step.id, attempt), step.id);
			if (attempt < step.maxAttempts) owners.set(playbookLoopRepairStepId(step.id, attempt), step.id);
		}
	}
	return owners;
}

/**
 * An expect-red step writes a test and hands it on, so it must be able to write and a later step must depend on
 * it: a red test is never where a chain ends.
 */
function checkExpectRed(playbook: Pick<Playbook, "steps" | "path">, step: PlaybookAgentStep): void {
	if (step.scope === "readonly") {
		throw new Error(
			`playbook ${playbook.path}: step '${step.id}' expects red, so it must write the test; scope readonly cannot`,
		);
	}
	if (!playbook.steps.some((other) => other.dependencies.includes(step.id))) {
		throw new Error(
			`playbook ${playbook.path}: step '${step.id}' expects red, so a later step must depend on it and turn its test green`,
		);
	}
}

/**
 * Reject a playbook whose graph cannot execute: duplicate or colliding ids,
 * dangling dependencies, self-reference, a cycle, or a commit whose message
 * source is not something it waits for.
 *
 * A cycle among steps is the "mutually looping" declaration the loop construct
 * exists to replace. Loops are bounded and unrolled; a dependency edge that
 * comes back around is not, so it is refused here rather than discovered as a
 * scheduling deadlock.
 */
export function validatePlaybookGraph(playbook: Pick<Playbook, "steps" | "path">): void {
	const declared = new Set<string>();
	for (const step of playbook.steps) {
		if (declared.has(step.id)) throw new Error(`playbook ${playbook.path}: duplicate step id '${step.id}'`);
		declared.add(step.id);
	}
	const owners = new Map<string, string>();
	for (const step of playbook.steps) {
		if (step.kind !== "loop") continue;
		for (const [generated, owner] of occupiedIds({ steps: [step] })) {
			if (generated === step.id) continue;
			if (declared.has(generated)) {
				throw new Error(`playbook ${playbook.path}: step id '${generated}' collides with an id loop '${owner}' generates`);
			}
			owners.set(generated, owner);
		}
	}
	for (const step of playbook.steps) {
		if (step.kind === "loop" && step.check.kind === "gate") {
			const gateId = step.check.gate;
			const gate = playbook.steps.find((candidate) => candidate.id === gateId);
			if (gate?.kind !== "gate") {
				throw new Error(`playbook ${playbook.path}: loop '${step.id}' names unknown gate '${gateId}'`);
			}
		}
		if (step.kind === "agent" && step.expect === "red") checkExpectRed(playbook, step);
		for (const dependency of step.dependencies) {
			if (dependency === step.id) throw new Error(`playbook ${playbook.path}: step '${step.id}' depends on itself`);
			if (!declared.has(dependency)) {
				throw new Error(`playbook ${playbook.path}: step '${step.id}' has unknown dependency '${dependency}'`);
			}
		}
	}
	// Kahn's algorithm over declared steps. Loop members are internal and
	// linear, so a playbook-level cycle can only run through declared edges.
	const remaining = new Set(declared);
	const settled = new Set<string>();
	while (remaining.size > 0) {
		const ready = playbook.steps.filter(
			(step) => remaining.has(step.id) && step.dependencies.every((dependency) => settled.has(dependency)),
		);
		if (ready.length === 0) {
			throw new Error(`playbook ${playbook.path}: dependency cycle among steps ${[...remaining].sort().join(", ")}`);
		}
		for (const step of ready) {
			remaining.delete(step.id);
			settled.add(step.id);
		}
	}
	const ancestors = playbookStepAncestors(playbook.steps);
	for (const step of playbook.steps) {
		if (step.kind !== "code" || step.commitFrom === undefined) continue;
		for (const source of step.commitFrom) {
			const target = playbook.steps.find((candidate) => candidate.id === source);
			if (target === undefined) {
				throw new Error(`playbook ${playbook.path}: commit step '${step.id}' names unknown source '${source}'`);
			}
			if (target.kind === "code") {
				throw new Error(
					`playbook ${playbook.path}: commit step '${step.id}' source '${source}' is a code step and authors no commit message`,
				);
			}
			if (!(ancestors.get(step.id)?.has(source) ?? false)) {
				throw new Error(
					`playbook ${playbook.path}: commit step '${step.id}' must depend on its message source '${source}'`,
				);
			}
		}
	}
}

/** One declared position that runs, with the boundary it declared. */
export interface PlaybookStepBoundary {
	/** Playbook-level position id: a loop half is named `<loop>.check` / `<loop>.repair`. */
	id: string;
	scope: PlaybookStepScope;
	/** The allowlist, or undefined when this playbook version declares no boundary. */
	writes: ReadonlyArray<string> | undefined;
}

/**
 * The boundary of one position. `readonly` is the empty allowlist rather than
 * an absence: a step that declares it changes nothing is making a checkable
 * claim, and that is the claim enforcement checks. Below
 * `PLAYBOOK_WRITE_BOUNDARY_VERSION` there is no claim at all, which is what
 * `undefined` says.
 */
export function playbookStepWriteBoundary(
	version: PlaybookVersion,
	scope: PlaybookStepScope,
	writes: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined {
	if (version < PLAYBOOK_WRITE_BOUNDARY_VERSION) return undefined;
	return scope === "readonly" ? [] : [...(writes ?? [])];
}

/** Every position a playbook runs, including both halves of every loop. */
export function playbookStepBoundaries(playbook: Pick<Playbook, "steps" | "version">): PlaybookStepBoundary[] {
	const boundaries: PlaybookStepBoundary[] = [];
	const add = (id: string, scope: PlaybookStepScope, writes: ReadonlyArray<string> | undefined): void => {
		boundaries.push({ id, scope, writes: playbookStepWriteBoundary(playbook.version, scope, writes) });
	};
	for (const step of playbook.steps) {
		if (step.kind === "loop") {
			if (step.check.kind === "gate") {
				const gateId = step.check.gate;
				const gate = playbook.steps.find((candidate) => candidate.id === gateId);
				if (gate?.kind === "gate") add(`${step.id}.check`, "workspace", [gate.path]);
			} else add(`${step.id}.check`, step.check.scope, step.check.writes);
			add(`${step.id}.repair`, step.repair.scope, step.repair.writes);
			continue;
		}
		if (step.kind === "gate") {
			add(step.id, "workspace", [step.path]);
			continue;
		}
		add(step.id, step.scope, step.writes);
	}
	return boundaries;
}

/**
 * Per-position boundary rules for a boundary-enforcing playbook.
 *
 * A `workspace` step must say what it may change. Leaving it undeclared in a
 * playbook that enforces boundaries is the ambiguous case the version bump
 * exists to remove: the reader cannot tell whether the author meant "the whole
 * tree" or forgot, and one of those two readings silently disables enforcement
 * for every step scheduled beside it.
 */
function validateWriteBoundaries(playbook: Pick<Playbook, "steps" | "version" | "path">): void {
	if (playbook.version < PLAYBOOK_WRITE_BOUNDARY_VERSION) return;
	for (const position of playbookStepBoundaries(playbook)) {
		if (position.scope !== "readonly" && (position.writes?.length ?? 0) === 0) {
			throw new Error(
				`playbook ${playbook.path}: step '${position.id}' has scope '${position.scope}' and must declare a non-empty 'writes' allowlist at version ${PLAYBOOK_WRITE_BOUNDARY_VERSION}`,
			);
		}
	}
	for (const step of playbook.steps) {
		const declared: Array<{ id: string; scope: PlaybookStepScope; writes: ReadonlyArray<string> | undefined }> =
			step.kind === "loop"
				? [
						...(step.check.kind === "gate"
							? []
							: [{ id: `${step.id}.check`, scope: step.check.scope, writes: step.check.writes }]),
						{ id: `${step.id}.repair`, scope: step.repair.scope, writes: step.repair.writes },
					]
				: step.kind === "gate"
					? []
					: [{ id: step.id, scope: step.scope, writes: step.writes }];
		for (const position of declared) {
			if (position.scope === "readonly" && position.writes !== undefined) {
				throw new Error(
					`playbook ${playbook.path}: step '${position.id}' is 'readonly', which is the empty allowlist; remove its 'writes' or give it scope 'workspace' or 'worktree'`,
				);
			}
		}
	}
}

/** Transitive dependency closure per declared step id. */
function playbookStepAncestors(steps: ReadonlyArray<PlaybookStep>): ReadonlyMap<string, ReadonlySet<string>> {
	const direct = new Map(steps.map((step) => [step.id, step.dependencies]));
	const closure = new Map<string, Set<string>>();
	const resolve = (id: string, seen: Set<string>): Set<string> => {
		const cached = closure.get(id);
		if (cached !== undefined) return cached;
		const result = new Set<string>();
		if (seen.has(id)) return result;
		seen.add(id);
		for (const dependency of direct.get(id) ?? []) {
			result.add(dependency);
			for (const inherited of resolve(dependency, seen)) result.add(inherited);
		}
		closure.set(id, result);
		return result;
	};
	for (const step of steps) resolve(step.id, new Set());
	return closure;
}

/**
 * Structural parse only. Command ids are bound against the repo registry by
 * `validatePlaybookCommands`, which the loaders call; keeping the two apart lets
 * a caller validate playbook text without touching the filesystem. `parseText`
 * parses the frontmatter YAML, as in `parseFrontmatter`.
 */
export function parsePlaybook(raw: string, sourcePath: string, parseText?: (text: string) => unknown): Playbook {
	const { frontmatter, body } = parseFrontmatter(raw, sourcePath, parseText);
	const version = playbookVersion(frontmatter);
	if (version === null) {
		throw new Error(`playbook ${sourcePath}: version must be 1, 2, 3, 4, or 5`);
	}
	if (version < PLAYBOOK_WRITE_BOUNDARY_VERSION) assertNoWritesBefore(frontmatter, sourcePath, version);
	if (version < PLAYBOOK_DYNAMIC_STEP_VERSION) assertNoV5FieldsBefore(frontmatter, sourcePath, version);
	if (version >= PLAYBOOK_DYNAMIC_STEP_VERSION) assertNoGateWrites(frontmatter, sourcePath);
	const schemaError = firstSchemaError(frontmatter, version);
	if (schemaError !== null) {
		throw new Error(`playbook ${sourcePath}: ${schemaError}`);
	}
	const fm = frontmatter as {
		version: PlaybookVersion;
		name: string;
		description?: string;
		steps: RawStep[];
		maxWorkers: number;
		budgetUsd?: number;
		onFailure: PlaybookOnFailure;
		writers?: 1;
	};
	if (fm.budgetUsd !== undefined && !(fm.budgetUsd > 0)) {
		throw new Error(`playbook ${sourcePath}: budgetUsd must be a positive number`);
	}
	const trimmedBody = body.trim();
	if (trimmedBody.length === 0) {
		throw new Error(`playbook ${sourcePath}: prompt body is empty`);
	}
	const playbook: Playbook = {
		version,
		name: fm.name,
		description: fm.description ?? "",
		steps: fm.steps.map(normalizeStep),
		maxWorkers: fm.maxWorkers,
		budgetUsd: fm.budgetUsd ?? null,
		onFailure: fm.onFailure,
		...(fm.writers === 1 ? { writers: 1 as const } : {}),
		body: trimmedBody,
		path: sourcePath,
	};
	validatePlaybookGraph(playbook);
	validateWorktreeScope(playbook);
	validateWriteBoundaries(playbook);
	validateV5Declarations(playbook);
	validateCheckInstructions(playbook);
	return playbook;
}

/**
 * Check instructions are literal: placeholder discovery, the task positional and unresolved-variable errors read only
 * the body, so a `{{name}}` here would reach the checker unrendered.
 */
function validateCheckInstructions(playbook: Pick<Playbook, "steps" | "path">): void {
	for (const step of playbook.steps) {
		if (step.kind !== "loop" || step.check.kind !== "agent" || step.check.instructions === undefined) continue;
		if (step.check.instructions.length === 0) {
			throw new Error(`playbook ${playbook.path}: loop '${step.id}' check instructions are empty`);
		}
		if (step.check.instructions.includes("{{")) {
			throw new Error(`playbook ${playbook.path}: loop '${step.id}' check instructions take no {{placeholders}}`);
		}
	}
}

/** The scope each declared position asked for, gate steps included (a gate's scope is optional). */
function declaredScopes(steps: ReadonlyArray<PlaybookStep>): Array<{ id: string; scope: PlaybookStepScope }> {
	return steps.flatMap((step) => {
		if (step.kind !== "loop") return [{ id: step.id, scope: step.scope }];
		return [
			...(step.check.kind === "gate" ? [] : [{ id: `${step.id}.check`, scope: step.check.scope }]),
			{ id: `${step.id}.repair`, scope: step.repair.scope },
		];
	});
}

/** True when any step asks for `worktree`: the whole run then executes in one kept task worktree. */
export function playbookRunsInTaskWorktree(playbook: Pick<Playbook, "steps">): boolean {
	return declaredScopes(playbook.steps).some((position) => position.scope === "worktree");
}

/**
 * A run has one place it writes. `worktree` moves every step into the task worktree, so a `workspace` step beside it
 * would be read as "edit the operator's checkout" and silently edit the worktree instead.
 */
function validateWorktreeScope(playbook: Pick<Playbook, "steps" | "path">): void {
	const positions = declaredScopes(playbook.steps);
	const isolated = positions.find((position) => position.scope === "worktree");
	if (isolated === undefined) return;
	// A gate step's scope is optional and normalizes to `workspace`; it runs wherever the run runs.
	const gates = new Set(playbook.steps.filter((step) => step.kind === "gate").map((step) => step.id));
	const shared = positions.find((position) => position.scope === "workspace" && !gates.has(position.id));
	if (shared === undefined) return;
	throw new Error(
		`playbook ${playbook.path}: step '${isolated.id}' has scope 'worktree' but step '${shared.id}' has scope 'workspace'; one run writes in one place, so give every writing step scope 'worktree' or none`,
	);
}

function validateV5Declarations(playbook: Playbook): void {
	if (playbook.version < PLAYBOOK_DYNAMIC_STEP_VERSION) return;
	const route = (id: string, value: { connection?: string; profile?: string }): void => {
		if (value.connection !== undefined && value.profile !== undefined) {
			throw new Error(`playbook ${playbook.path}: step '${id}' may declare connection or profile, never both`);
		}
	};
	for (const step of playbook.steps) {
		if (step.kind === "agent" || step.kind === "plan" || step.kind === "gate") route(step.id, step);
		if (step.kind === "plan" && new Set(step.roster).size !== step.roster.length) {
			throw new Error(`playbook ${playbook.path}: plan step '${step.id}' roster contains duplicate agents`);
		}
		if (step.kind === "gate") {
			let normalized: ReadonlyArray<string>;
			try {
				normalized = normalizePathBoundary([step.path]);
			} catch (error) {
				throw new Error(
					`playbook ${playbook.path}: gate '${step.id}' path is invalid: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (normalized[0] !== step.path.replaceAll("\\", "/")) {
				throw new Error(`playbook ${playbook.path}: gate '${step.id}' path must be normalized and repository-relative`);
			}
		}
		if (step.kind !== "loop") continue;
		if (step.check.kind === "agent") route(`${step.id}.check`, step.check);
		route(`${step.id}.repair`, step.repair);
	}
}

/**
 * A `writes` key under a version below {@link PLAYBOOK_WRITE_BOUNDARY_VERSION} is refused by name rather than as an
 * unknown property, because the two readings are far apart: the author wrote a
 * boundary and the runtime would have ignored it.
 */
function assertNoWritesBefore(frontmatter: Record<string, unknown>, sourcePath: string, version: number): void {
	const steps = Array.isArray(frontmatter.steps) ? frontmatter.steps : [];
	const declaresWrites = (value: unknown): boolean =>
		typeof value === "object" && value !== null && "writes" in (value as Record<string, unknown>);
	for (const step of steps) {
		const raw = step as Record<string, unknown>;
		if (declaresWrites(raw) || declaresWrites(raw.check) || declaresWrites(raw.repair)) {
			throw new Error(
				`playbook ${sourcePath}: 'writes' requires playbook version ${PLAYBOOK_WRITE_BOUNDARY_VERSION}; this playbook declares version ${version}, where the declaration would not be enforced`,
			);
		}
	}
}

function assertNoGateWrites(frontmatter: Record<string, unknown>, sourcePath: string): void {
	for (const value of Array.isArray(frontmatter.steps) ? frontmatter.steps : []) {
		if (typeof value !== "object" || value === null) continue;
		const step = value as Record<string, unknown>;
		if (step.kind !== "gate" || typeof step.id !== "string" || step.id.length === 0 || !("writes" in step)) continue;
		throw new Error(
			`playbook ${sourcePath}: gate step '${step.id}' must not declare 'writes'; its write boundary is derived from 'path'`,
		);
	}
}

function assertNoV5FieldsBefore(frontmatter: Record<string, unknown>, sourcePath: string, version: number): void {
	const forbidden = ["connection", "profile"] as const;
	if ("writers" in frontmatter) {
		throw new Error(
			`playbook ${sourcePath}: 'writers' requires playbook version ${PLAYBOOK_DYNAMIC_STEP_VERSION}; this playbook declares version ${version}`,
		);
	}
	for (const value of Array.isArray(frontmatter.steps) ? frontmatter.steps : []) {
		if (typeof value !== "object" || value === null) continue;
		const step = value as Record<string, unknown>;
		if (step.kind === "plan" || step.kind === "gate") {
			throw new Error(
				`playbook ${sourcePath}: kind '${String(step.kind)}' requires playbook version ${PLAYBOOK_DYNAMIC_STEP_VERSION}; this playbook declares version ${version}`,
			);
		}
		for (const candidate of [step, step.check, step.repair]) {
			if (typeof candidate !== "object" || candidate === null) continue;
			for (const field of forbidden) {
				if (field in candidate) {
					throw new Error(
						`playbook ${sourcePath}: '${field}' requires playbook version ${PLAYBOOK_DYNAMIC_STEP_VERSION}; this playbook declares version ${version}`,
					);
				}
			}
		}
	}
}

/**
 * Every registered command this playbook invokes, in declaration order: the
 * declared code steps plus the deterministic half of every loop. A loop's
 * check is a code step in every way that matters to the registry, so it is
 * bound to a real command by the same validation.
 */
export function playbookCodeSteps(
	playbook: Playbook,
): Array<{ id: string; command: string; args?: ReadonlyArray<string> }> {
	const steps: Array<{ id: string; command: string; args?: ReadonlyArray<string> }> = [];
	for (const step of playbook.steps) {
		if (step.kind === "code")
			steps.push({ id: step.id, command: step.command, ...(step.args ? { args: step.args } : {}) });
		else if (step.kind === "gate") steps.push({ id: step.id, command: step.run });
		else if (step.kind === "loop" && step.check.kind === "code") {
			steps.push({
				id: playbookLoopCheckStepId(step.id, 1),
				command: step.check.command,
				...(step.check.args ? { args: step.check.args } : {}),
			});
		}
	}
	return steps;
}

/** Where a repo declares what its playbook command ids run, relative to its root. */
export const PLAYBOOK_COMMANDS_REPO_PATH = ".pancode/playbooks/commands.yaml";

/** How to declare the ids a playbook runs, for the surfaces that report them missing by name. */
export const PLAYBOOK_COMMANDS_REMEDY = `declare each id under \`commands:\` in ${PLAYBOOK_COMMANDS_REPO_PATH} with an \`argv\` list; \`pancode playbook commands init\` drafts the file from the project's scripts when it does not exist yet`;

/**
 * A well-formed playbook whose code steps run commands this repo has not declared: there is no registry at all, or
 * the playbook is a builtin and the registry lacks ids it runs. Separate from every other validation failure because
 * it is the one an operator fixes by declaring commands rather than by correcting the playbook. A builtin's ids are
 * not the operator's to choose, so a registry written for another playbook (only `test`, say) leaves `sdlc` unfinished
 * setup, not broken (R2-F18). A project playbook naming an id its own repo never declared is a mistake in that
 * playbook and stays invalid.
 */
export class PlaybookCommandRegistryMissingError extends Error {
	constructor(
		label: string,
		readonly commands: ReadonlyArray<string>,
		registryExists: boolean,
	) {
		super(
			registryExists
				? `${label}: ${PLAYBOOK_COMMANDS_REPO_PATH} does not declare ${commands.join(", ")}, which its code steps run`
				: `${label}: code steps require a command registry at ${PLAYBOOK_COMMANDS_REPO_PATH} declaring ${commands.join(", ")}`,
		);
		this.name = "PlaybookCommandRegistryMissingError";
	}
}

/** A builtin is named, not located: its path is inside the install and tells an operator nothing they can edit. */
function playbookLabel(playbook: Playbook): string {
	return isBuiltinPlaybook(playbook) ? `builtin playbook ${playbook.name}` : `playbook ${playbook.path}`;
}

function isBuiltinPlaybook(playbook: Playbook): boolean {
	return dirname(playbook.path) === builtinPlaybooksDir();
}

/**
 * Bind every code step to a registered command. A playbook that names a
 * command the repo has not declared is unrunnable, and so is one that declares
 * code steps in a repo with no registry at all. Silence here would be the
 * failure mode this whole mechanism exists to prevent: a green test phase that
 * never ran a test.
 */
export function validatePlaybookCommands(
	playbook: Playbook,
	registry: PlaybookCommandRegistry | null,
	vars?: Readonly<Record<string, string>>,
): void {
	const codeSteps = playbookCodeSteps(playbook);
	if (codeSteps.length === 0) return;
	const runs = [...new Set(codeSteps.map((step) => step.command))].sort();
	if (registry === null) throw new PlaybookCommandRegistryMissingError(playbookLabel(playbook), runs, false);
	const undeclared = runs.filter((id) => !registry.commands.has(id));
	if (undeclared.length > 0 && isBuiltinPlaybook(playbook))
		throw new PlaybookCommandRegistryMissingError(playbookLabel(playbook), undeclared, true);
	for (const step of codeSteps) {
		const command = registry.commands.get(step.command);
		if (!command) {
			const known = [...registry.commands.keys()].sort().join(", ");
			throw new Error(
				`${playbookLabel(playbook)}: step '${step.id}' names unknown command '${step.command}' (registered: ${known || "none"})`,
			);
		}
		const args = vars === undefined ? (step.args ?? []) : resolvePlaybookCommandArgs(step.args ?? [], vars);
		validatePlaybookCommandArgs(command, args, { allowTemplates: vars === undefined });
	}
}

/**
 * Where the shipped SDLC chains live. Builtin playbooks are packaged beside the
 * builtin recipes they reference, and a project file of the same name shadows
 * one: a repo that wants a different `sdlc` writes `.pancode/playbooks/sdlc.md`
 * and gets it, with no precedence surprises beyond that single rule.
 */
function builtinPlaybooksDir(): string {
	return join(resolvePackageRoot(), "src", "domains", "agents", "playbooks");
}

/** A builtin playbook is package bytes, so its frontmatter comes from the build's parse (src/core/packaged-yaml.ts). */
function readPlaybookFile(path: string, source: PlaybookSource): Playbook {
	return parsePlaybook(readFileSync(path, "utf8"), path, source === "builtin" ? parsePackagedYaml : undefined);
}

/** Build only (scripts/build-preparsed-yaml.ts): parses each shipped playbook as the loaders do, so the build records it. */
export function parseBuiltinPlaybooks(): void {
	const dir = builtinPlaybooksDir();
	for (const file of listDirectory(dir)) {
		try {
			readPlaybookFile(join(dir, file), "builtin");
		} catch {
			// A builtin that fails validation fails its own tests; its YAML is recorded before validation runs.
		}
	}
}

export function resolvePlaybookReferences(
	playbook: Playbook,
	source: { source: PlaybookSource; rootPath?: string },
): Playbook {
	if (!source.rootPath) return playbook;
	const context = { rootPath: source.rootPath, plugin: source.source === "plugin" };
	// Authored text is resolved after schema parsing; paths cannot inject YAML keys.
	return {
		...playbook,
		body: resolvePackReferences(playbook.body, context),
		steps: playbook.steps.map((step) => {
			if (step.kind === "code" && step.args)
				return { ...step, args: step.args.map((arg) => resolvePackPathReference(arg, context)) };
			if (step.kind === "loop" && step.check.kind === "code" && step.check.args)
				return {
					...step,
					check: { ...step.check, args: step.check.args.map((arg) => resolvePackPathReference(arg, context)) },
				};
			return step;
		}),
	};
}

function playbookSources(cwd: string): ReadonlyArray<{ dir: string; source: PlaybookSource; rootPath?: string }> {
	return [
		{ dir: builtinPlaybooksDir(), source: "builtin" },
		...enabledPluginResourceRoots("playbooks", cwd)
			.sort((left, right) => left.source.localeCompare(right.source))
			.map((root) => ({ dir: root.path, rootPath: root.rootPath, source: "plugin" as const })),
		{ dir: join(pancodeConfigDir(), "playbooks"), source: "user" },
		{ dir: projectPlaybooksDir(cwd), source: "project" },
	];
}

/**
 * Playbook files a later source hides: a user or project playbook with a builtin's or an earlier
 * source's name replaces it, so `/fleet run <name>` runs the later file. Doctor names each one.
 */
export function shadowedPlaybooks(
	cwd: string,
): Array<{ name: string; path: string; source: PlaybookSource; by: PlaybookSource; byPath: string }> {
	const seen = new Map<string, { path: string; source: PlaybookSource }>();
	const shadowed: Array<{ name: string; path: string; source: PlaybookSource; by: PlaybookSource; byPath: string }> = [];
	for (const { dir, source } of playbookSources(cwd)) {
		for (const file of listDirectory(dir)) {
			const name = basename(file, ".md");
			const path = join(dir, file);
			const previous = seen.get(name);
			if (previous !== undefined) shadowed.push({ name, ...previous, by: source, byPath: path });
			seen.set(name, { path, source });
		}
	}
	return shadowed;
}

function locatePlaybook(cwd: string, name: string): { path: string; source: PlaybookSource; rootPath?: string } | null {
	for (const source of [...playbookSources(cwd)].reverse()) {
		const candidate = join(source.dir, `${name}.md`);
		if (existsSync(candidate))
			return { path: candidate, source: source.source, ...(source.rootPath ? { rootPath: source.rootPath } : {}) };
	}
	return null;
}

/**
 * The lookup name for what an operator typed. A bare name that resolves today keeps resolving; `hello.md` that
 * does not falls back to `hello`; a path resolves only when it names an existing `.md` file directly in the
 * project's playbooks directory, and then to that file's bare name, so a path never reaches a file the bare
 * names could not.
 */
function playbookLookupName(cwd: string, raw: string): string {
	const dir = projectPlaybooksDir(cwd);
	if (!/[\\/]/.test(raw)) {
		if (raw.length > 3 && raw.endsWith(".md") && locatePlaybook(cwd, raw) === null) return raw.slice(0, -3);
		return raw;
	}
	const file = resolve(cwd, raw);
	if (file.endsWith(".md") && existsSync(file) && statSync(file).isFile() && sameDirectory(dirname(file), dir)) {
		return basename(file, ".md");
	}
	throw new Error(
		`playbook path refused: ${raw} is not a .md file in ${dir}; pass a playbook name (hello for ${join(dir, "hello.md")}) or a builtin name`,
	);
}

export function loadPlaybook(cwd: string, requested: string): Playbook {
	const name = playbookLookupName(cwd, requested);
	const located = locatePlaybook(cwd, name);
	if (located === null) {
		const dir = projectPlaybooksDir(cwd);
		throw new Error(
			`playbook not found: ${join(dir, `${name}.md`)} (and no builtin named '${name}'); pass a playbook name (hello for ${join(dir, "hello.md")}) or a builtin name`,
		);
	}
	const playbook = resolvePlaybookReferences(readPlaybookFile(located.path, located.source), located);
	validatePlaybookCommands(playbook, playbookCommandsFor(cwd, playbook));
	return playbook;
}

/**
 * The command registry a playbook binds, or null when it invokes no registered
 * command. Only a playbook that runs a command reads the file, so a registry
 * that does not parse fails those playbooks and no others, as `listPlaybooks`
 * reports them.
 */
export function playbookCommandsFor(cwd: string, playbook: Playbook): PlaybookCommandRegistry | null {
	return playbookCodeSteps(playbook).length === 0 ? null : loadPlaybookCommands(cwd);
}

function listDirectory(dir: string): string[] {
	if (!existsSync(dir)) return [];
	try {
		return readdirSync(dir)
			.filter((name) => name.endsWith(".md"))
			.sort();
	} catch {
		return [];
	}
}

/**
 * Enumerate the builtin playbooks plus every plugin, user and project one, later
 * sources shadowing earlier ones of the same name. Invalid files are listed with their
 * error, never hidden: an operator must see exactly what is invalid, and a
 * builtin that needs a command this repo has not registered is listed with the ids it needs.
 */
export function listPlaybooks(cwd: string): PlaybookListing[] {
	let registry: PlaybookCommandRegistry | null = null;
	let registryError: string | null = null;
	try {
		registry = loadPlaybookCommands(cwd);
	} catch (err) {
		registryError = err instanceof Error ? err.message : String(err);
	}
	const listings = new Map<string, PlaybookListing>();
	const sources = playbookSources(cwd);
	for (const { dir, source, rootPath } of sources) {
		for (const file of listDirectory(dir)) {
			const path = join(dir, file);
			const name = basename(file, ".md");
			try {
				const playbook = resolvePlaybookReferences(readPlaybookFile(path, source), {
					source,
					...(rootPath ? { rootPath } : {}),
				});
				if (registryError !== null && playbookCodeSteps(playbook).length > 0) throw new Error(registryError);
				validatePlaybookCommands(playbook, registry);
				listings.set(name, { name, path, source, playbook, error: null, needsCommands: null });
			} catch (err) {
				listings.set(name, {
					name,
					path,
					source,
					playbook: null,
					error: err instanceof Error ? err.message : String(err),
					// A registry this repo never wrote, or one lacking ids a builtin runs, is
					// unfinished setup. A registry that does not parse, or one missing an id a
					// project playbook names, is a real error and stays one.
					needsCommands: err instanceof PlaybookCommandRegistryMissingError ? err.commands : null,
				});
			}
		}
	}
	return [...listings.values()].sort((left, right) => left.name.localeCompare(right.name));
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g;

/** The `{{var}}` names a playbook prompt uses, each once, in order of first use. */
export function playbookPromptVariables(body: string): string[] {
	return [...new Set(Array.from(body.matchAll(PLACEHOLDER_RE), (match) => match[1] as string))];
}

/**
 * Strict template rendering (Symphony §5.4). Every `{{var}}` must resolve;
 * an unresolved placeholder throws with the full list of missing names.
 */
export function renderPlaybookPrompt(body: string, vars: Readonly<Record<string, string>>): string {
	const missing = new Set<string>();
	const rendered = body.replace(PLACEHOLDER_RE, (_match, name: string) => {
		const value = vars[name];
		if (value === undefined) {
			missing.add(name);
			return "";
		}
		return value;
	});
	if (missing.size > 0) {
		const example = [...missing].map((name) => `--var ${name}="..."`).join(" ");
		throw new Error(`playbook prompt: unresolved template variables: ${[...missing].join(", ")} (pass ${example})`);
	}
	return rendered;
}
