// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `arena --without <unit>`: the one handbook section, rule file or skill that one of a round's two coders does without.
 * It is resolved in a clean checkout of the contest's first commit, with the selection a worker's prompt is built from,
 * so a name that matches nothing and a unit the coder is never given are refused before any model runs.
 */
import { rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readLayeredSettings } from "../core/settings-layers.js";
import type { ContestSettings } from "../domains/agentives/index.js";
import { splitHandbook } from "../domains/context/handbook-units.js";
import { loadProjectPancodeMd, loadProjectRules, selectActiveRules } from "../domains/context/index.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { resolveDispatchPathScope } from "../domains/dispatch/path-scope.js";
import { packWorkerScopedRules, selectHandbookForWorker } from "../domains/dispatch/worker-dynamic-prompt.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import type { RegisteredDispatchToolDeps } from "./dispatch-call.js";
import { withCleanCommitCheckout } from "./verify/measure-commit.js";
import { git } from "./worktree-git.js";

export interface ContestUnit {
	/** As the contest records it, under the one spelling of its name, whichever the operator typed. */
	without: NonNullable<ContestSettings["without"]>;
	/** What the operator should know before the first coder starts. */
	notes: string[];
	/** The skill one coder is not offered; absent when the unit is in a file. */
	skill?: string;
	/** Take the unit out of its file in one coder's own copy. */
	removeFrom?: (worktree: string) => void;
}

/** Resolve `name` against the commit every coder starts from, or refuse it; no model has run by then. */
export async function resolveContestUnit(
	deps: RegisteredDispatchToolDeps,
	{ root, start, routes }: Pick<ContestSettings, "root" | "start" | "routes">,
	base: DispatchRequest,
	name: string,
): Promise<ContestUnit> {
	const [route = ""] = routes;
	const kind = getRuntimeRegistry().get(deps.dispatch.preview?.({ ...base, route }).runtimeId ?? "")?.kind;
	if (kind !== "http" && kind !== "sdk")
		throw new Error(`${route} runs in a harness that reads these files its own way; name a coder PanCode runs itself`);
	const spec = deps.getAgentSpecs?.().find(({ id }) => id === base.agentId);
	if (spec === undefined) throw new Error(`there is no agent ${base.agentId} to test ${name} on`);
	const refuse: (why: string, unit?: string) => never = (why, unit = name) => {
		throw new Error(`a coder is never given ${unit}: ${why}`);
	};
	const { skills } = spec;
	if (name.startsWith("skill:")) {
		const skill = name.slice("skill:".length);
		if (!skills.includes(skill))
			refuse(skills.length === 0 ? "it is offered no skill by name" : `it is offered only ${skills.join(", ")}`);
		// With none of its own a worker is offered the whole catalog, where it would find this one again.
		if (skills.length === 1)
			throw new Error(`${name} is the only skill a coder is offered by name; without it, it may load any, this one too`);
		return { without: { unit: name, given: "offered" }, notes: [], skill };
	}
	const { settings } = readLayeredSettings(root);
	return withCleanCommitCheckout({ root, commit: start, settings }, async ({ path: cwd }) => {
		const { workingContextPaths } = resolveDispatchPathScope({ ...base, cwd });
		// The checkout is a repository of its own, so no handbook but the one at its root applies.
		const [handbook] = spec.projectContextTier === "bounded" ? loadProjectPancodeMd(cwd).files : [];
		const { path, source } = handbook ?? { path: "", source: "" };
		const file = basename(path);
		const { sections, units } = splitHandbook(source);
		const select = (text: string) =>
			selectHandbookForWorker([{ path, source: text }], { ...spec, workingContextPaths, cwd });
		const selection = select(source);
		const { rules } = loadProjectRules(cwd);
		const active = selectActiveRules(rules, workingContextPaths);
		const projectRules = rules.filter((rule) => !active.includes(rule));
		const handbookUnits = selection?.omittedScopedUnits ?? [];
		const onRead = packWorkerScopedRules({ cwd, projectRules, handbookUnits }).map(({ id }) => id);
		const ruleName = ({ id }: { id: string }): string => `.pancode/rules/${id}`;
		/** `paths` are the files the unit is for, if a coder is given it only once it reads one; `rest` is `at` without it. */
		const found = (unit: string, at: string, rest?: string, paths?: string[], notes: string[] = []): ContestUnit => ({
			without: { unit, ...(paths ? { given: "on-read", paths } : { given: "always" }) },
			notes: [
				...(paths ? [`a coder is given ${unit} only once it reads a file under ${paths.join(", ")}`] : []),
				...notes,
			],
			removeFrom: (worktree) => {
				// Marked first, so no diff, status or commit of this copy shows the change: the coder is not told, and it never lands.
				git(worktree, ["update-index", "--skip-worktree", "--", at]);
				if (rest === undefined) rmSync(join(worktree, at));
				else writeFileSync(join(worktree, at), rest);
			},
		});
		const rule = rules.find((each) => ruleName(each) === name);
		if (rule !== undefined) {
			if (!rule.enabled) refuse("it says enabled: false");
			const always = active.includes(rule);
			if (!always && !onRead.includes(rule.id)) refuse("more rules are scoped to paths than a worker takes");
			return found(name, name, undefined, always ? undefined : rule.paths);
		}
		if (loadProjectRules(root).rules.some((each) => ruleName(each) === name))
			refuse(`it is not in commit ${start.slice(0, 12)}, so no coder's copy has it; commit it first`);
		const heading = name.startsWith(`${file}#`) ? name.slice(file.length + 1) : "";
		const named = sections.filter(
			({ slug, title }) => slug === heading || title.toLowerCase() === heading.trim().toLowerCase(),
		);
		const [section] = named;
		if (section === undefined) {
			const files = [...sections.map(({ slug }) => `${file}#${slug}`), ...rules.map(ruleName)];
			const has = [...new Set([...files, ...skills.map((skill) => `skill:${skill}`)])].join(", ");
			throw new Error(
				`there is no ${name} in the commit the coders start from${has ? `; it has ${has}` : ", which has no section, rule file or skill to leave out"}`,
			);
		}
		if (named.length > 1)
			throw new Error(
				`${file} has ${named.length} sections named ${heading}, on lines ${named.map(({ from }) => from + 1).join(" and ")}; give them different headings`,
			);
		const unit = `${file}#${section.slug}`;
		if (selection === null) refuse("a handbook without rules under its headings goes out as its first characters", unit);
		const { unitIds, droppedIds } = selection;
		const own = units.filter((each) => each.section === section.title);
		const inPrompt = own.filter(({ id }) => unitIds.includes(id));
		const later = own.filter(({ id }) => onRead.includes(`handbook:${id}`));
		if (own.length === 0) refuse("it holds no rule", unit);
		if (inPrompt.length + later.length === 0) {
			if (own.some(({ id }) => droppedIds.includes(id)))
				refuse("the rules before it fill the room a worker has for the handbook", unit);
			refuse(`its rules are for ${[...new Set(own.flatMap(({ audience }) => audience))].join(" and ")} work`, unit);
		}
		// Split with the line endings it has.
		const lines = source.split(/(?<=\r\n|\r(?!\n)|\n)/u);
		const rest = [...lines.slice(0, section.from), ...lines.slice(section.to)].join("");
		const after = select(rest);
		const movedIn = units.filter(({ id }) => after?.unitIds.includes(id) && !unitIds.includes(id));
		const from = [...new Set(movedIn.map((each) => each.section))].map(
			(title) => `${title} (${movedIn.flatMap((each) => (each.section === title ? opening(each.text) : [])).join(", ")})`,
		);
		const notes = [
			...(inPrompt.length > 0 ? [`a coder's prompt has ${inPrompt.length} of the ${own.length} rules of ${unit}`] : []),
			...(from.length > 0 ? [`without it, ${movedIn.length} other rules take the free room: ${from.join("; ")}`] : []),
		];
		const paths = inPrompt.length > 0 ? undefined : [...new Set(later.flatMap((each) => each.paths ?? []))];
		return found(unit, file, rest, paths, notes);
	});
}

/** The first words of a rule, without its bullet. */
function opening(text: string): string {
	const line = (text.split("\n", 1)[0] ?? "").replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "");
	return line.length > 48 ? `"${line.slice(0, 47).trimEnd()}…"` : `"${line}"`;
}
