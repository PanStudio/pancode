// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `arena --without <unit>`: the one handbook section, rule file or skill that one of a round's two coders does without.
 * It is resolved in a clean checkout of the contest's first commit, with the selection a worker's prompt is built from,
 * so a name that matches nothing and a unit the coder is never given are refused before any model runs.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { readLayeredSettings } from "../core/settings-layers.js";
import type { ContestSettings } from "../domains/agentives/index.js";
import type { AgentSpec } from "../domains/agents/spec.js";
import { compileHandbook, type HandbookUnit, handbookSections } from "../domains/context/handbook-units.js";
import { loadProjectRules, selectActiveRules } from "../domains/context/index.js";
import { loadProjectPancodeMd } from "../domains/context/pancode-md.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { resolveDispatchPathScope } from "../domains/dispatch/path-scope.js";
import { packWorkerScopedRules, selectHandbookForWorker } from "../domains/dispatch/worker-dynamic-prompt.js";
import { withCleanCommitCheckout } from "./verify/measure-commit.js";
import { git } from "./worktree-git.js";

const RULES = ".pancode/rules/";
const SKILL = "skill:";

export interface ContestUnit {
	/** The one spelling of its name, whichever the operator typed. */
	unit: string;
	given: NonNullable<ContestSettings["without"]>["given"];
	/** What the operator should know before the first coder starts. */
	notes: string[];
	/** The skill one coder is not offered; absent when the unit is in a file. */
	skill?: string;
	/** Take the unit out of its file in one coder's own copy. */
	removeFrom: (worktree: string) => void;
}

/**
 * The candidate of `round` that does without the unit. It alternates, so the coder that starts first, whose requests a
 * local server caches or queues first, is not always the same one.
 */
export const withoutSeat = (round: number): number => (round % 2 === 1 ? 2 : 1);

/** What the repository's own files give a coder that starts from the checkout at `cwd`. */
function unitsOf(cwd: string, base: DispatchRequest, spec: AgentSpec) {
	const { workingContextPaths } = resolveDispatchPathScope({ ...base, cwd });
	const bounded = spec.projectContextTier === "bounded";
	const handbooks = bounded ? loadProjectPancodeMd(cwd).files : [];
	const { rules } = loadProjectRules(cwd);
	const active = selectActiveRules(
		rules,
		workingContextPaths.map((path) => (isAbsolute(path) ? relative(cwd, path) : path)),
	);
	const select = (sources: ReadonlyArray<{ path: string; source: string }>) =>
		selectHandbookForWorker([...sources], { ...spec, workingContextPaths, cwd });
	const selection = select(handbooks);
	const onRead = new Set(
		packWorkerScopedRules({
			cwd,
			projectRules: rules.filter((rule) => rule.enabled && !active.includes(rule)),
			handbookUnits: selection?.omittedScopedUnits ?? [],
		}).map(({ id }) => id),
	);
	return { handbooks, rules, active, select, selection, onRead };
}
type Units = ReturnType<typeof unitsOf>;

function namesIn({ handbooks, rules }: Units, { skills }: AgentSpec): string[] {
	const names = [
		...handbooks.flatMap(({ path, source }) =>
			handbookSections(source).map((section) => `${basename(path)}#${section.slug}`),
		),
		...rules.map(({ id }) => `${RULES}${id}`),
		...skills.map((skill) => `${SKILL}${skill}`),
	];
	return [...new Set(names)];
}

/** Resolve `name` against the commit every coder starts from, or refuse it. */
export function resolveContestUnit(input: {
	name: string;
	root: string;
	start: string;
	base: DispatchRequest;
	spec: AgentSpec | undefined;
}): Promise<ContestUnit> {
	const { name, root, start, base, spec } = input;
	return withCleanCommitCheckout(
		{ root, commit: start, settings: readLayeredSettings(root).settings },
		async ({ path }) => {
			if (spec === undefined) throw new Error(`there is no agent ${base.agentId} to test ${name} on`);
			const units = unitsOf(path, base, spec);
			const [file = "", heading] = name.split(/#(.*)/su);
			if (name.startsWith(SKILL)) return skillUnit(name, spec);
			if (heading !== undefined) return sectionUnit(file, heading, units, spec);
			if (name.startsWith(RULES)) return ruleUnit(name, units, spec, { root, start });
			throw noMatch(name, namesIn(units, spec));
		},
	);
}

const noMatch = (name: string, names: ReadonlyArray<string>): Error =>
	new Error(
		`there is no ${name} in the commit the coders start from${names.length === 0 ? ", which has no section, rule file or skill to leave out" : `; it has ${names.join(", ")}`}`,
	);
const notGiven = (name: string, why: string): Error => new Error(`a coder is never given ${name}: ${why}`);

function skillUnit(name: string, spec: AgentSpec): ContestUnit {
	const skill = name.slice(SKILL.length);
	if (!spec.skills.includes(skill))
		throw notGiven(
			name,
			spec.skills.length === 0 ? "it is offered no skill by name" : `it is offered only ${spec.skills.join(", ")}`,
		);
	// With none of its own a worker is offered the whole catalog, where it would find this one again.
	if (spec.skills.length === 1)
		throw new Error(`${name} is the only skill a coder is offered by name; without it, it may load any, this one too`);
	return { unit: name, given: "offered", notes: [], skill, removeFrom: () => undefined };
}

function ruleUnit(name: string, units: Units, spec: AgentSpec, at: { root: string; start: string }): ContestUnit {
	const rule = units.rules.find(({ id }) => `${RULES}${id}` === name);
	if (rule === undefined) {
		const here = loadProjectRules(at.root).rules.some(({ id }) => `${RULES}${id}` === name);
		if (here)
			throw notGiven(name, `it is not in commit ${at.start.slice(0, 12)}, so no coder's copy has it; commit it first`);
		throw noMatch(name, namesIn(units, spec));
	}
	if (!rule.enabled) throw notGiven(name, "it says enabled: false");
	const always = units.active.includes(rule);
	if (!always && !units.onRead.has(rule.id)) throw notGiven(name, "more rules are scoped to paths than a worker takes");
	return {
		unit: name,
		given: always ? "always" : "on-read",
		notes: always ? [] : [onReadNote(name, rule.paths)],
		removeFrom: (worktree) => hideFromGit(worktree, name, () => null),
	};
}

const onReadNote = (name: string, paths: ReadonlyArray<string> = []): string =>
	`a coder is given ${name} only once it reads a file under ${paths.join(", ")}`;

function sectionUnit(file: string, heading: string, units: Units, spec: AgentSpec): ContestUnit {
	const handbook = units.handbooks.find(({ path }) => basename(path) === file);
	const sections = handbook === undefined ? [] : handbookSections(handbook.source);
	const found = sections.filter(
		({ slug, title }) => slug === heading || title.toLowerCase() === heading.trim().toLowerCase(),
	);
	const [section] = found;
	if (handbook === undefined || section === undefined) throw noMatch(`${file}#${heading}`, namesIn(units, spec));
	const name = `${file}#${section.slug}`;
	if (found.length > 1)
		throw new Error(
			`${file} has ${found.length} sections named ${heading}, on lines ${found.map(({ from }) => from + 1).join(" and ")}; give them different headings`,
		);
	if (units.selection === null)
		throw notGiven(name, "a handbook without rules under its headings goes out as its first characters");
	const unitsBy = (source: string): HandbookUnit[] => compileHandbook(source, handbook.path)?.units ?? [];
	const own = unitsBy(handbook.source).filter((unit) => unit.section === section.title);
	const { unitIds, droppedIds } = units.selection;
	const inPrompt = own.filter(({ id }) => unitIds.includes(id));
	const onRead = own.filter(({ id }) => units.onRead.has(`handbook:${id}`));
	if (inPrompt.length === 0 && onRead.length === 0)
		throw notGiven(
			name,
			own.length === 0
				? "it holds no rule"
				: own.some(({ id }) => droppedIds.includes(id))
					? "the rules before it fill the room a worker has for the handbook"
					: `its rules are for ${[...new Set(own.flatMap(({ audience }) => audience))].join(" and ")} work`,
		);
	const without = (source: string): string => withoutLines(source, section);
	const after = units.select(
		units.handbooks.map(({ path, source }) => ({ path, source: path === handbook.path ? without(source) : source })),
	);
	const every = units.handbooks.flatMap(({ path, source }) => compileHandbook(source, path)?.units ?? []);
	const movedIn = every.filter(({ id }) => after?.unitIds.includes(id) && !unitIds.includes(id));
	const always = inPrompt.length > 0;
	return {
		unit: name,
		given: always ? "always" : "on-read",
		notes: [
			always
				? `a coder's prompt has ${inPrompt.length} of the ${own.length} rules of ${name}`
				: onReadNote(name, [...new Set(onRead.flatMap(({ paths }) => paths ?? []))]),
			...(movedIn.length > 0
				? [
						`without it, ${movedIn.length} other rules take the free room: ${[...new Set(movedIn.map((each) => each.section))]
							.map(
								(from) =>
									`${from} (${movedIn.flatMap((each) => (each.section === from ? opening(each.text) : [])).join(", ")})`,
							)
							.join("; ")}`,
					]
				: []),
		],
		removeFrom: (worktree) => hideFromGit(worktree, file, without),
	};
}

/** The first words of a rule, without its bullet. */
function opening(text: string): string {
	const line = (text.split("\n", 1)[0] ?? "").replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "");
	return line.length > 48 ? `"${line.slice(0, 47).trimEnd()}…"` : `"${line}"`;
}

/** `source` without the lines of a section, with the line endings it has. */
function withoutLines(source: string, { from, to }: { from: number; to: number }): string {
	const lines = source.split(/(?<=\r\n|\r(?!\n)|\n)/u);
	return [...lines.slice(0, from), ...lines.slice(to)].join("");
}

/**
 * Change one tracked file of a coder's own copy, or delete it when `change` answers null. Marked skip-worktree first, so
 * no diff, status or commit of that copy shows the change: the coder is not told of it and it never lands.
 */
function hideFromGit(worktree: string, file: string, change: (source: string) => string | null): void {
	const target = join(worktree, file);
	const next = change(readFileSync(target, "utf8"));
	git(worktree, ["update-index", "--skip-worktree", "--", file]);
	if (next === null) rmSync(target);
	else writeFileSync(target, next);
}
