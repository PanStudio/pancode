// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { acceptanceFromTaskFlags, TaskAcceptanceError } from "../domains/dispatch/task-acceptance.js";
import { formatUserTaskHandoff } from "../domains/user-tasks/handoff.js";
import {
	createUserTasksStore,
	type UserTask,
	type UserTaskEdit,
	type UserTaskPlacement,
	type UserTasksStore,
	UserTasksStoreError,
} from "../domains/user-tasks/store.js";
import { jsonDocument, writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const USAGE = `Usage:
  pancode tasks [list] [--all] [--json]
  pancode tasks add [--note <text>] [--expect <path>] [--verify <checkId>[:<duration>]] [--json] <text>
  pancode tasks edit <uN> [--title <text>] [--note <text> | --clear-note] [--expect <path>] [--verify <checkId>[:<duration>]] [--clear-acceptance] [--json] [<text>]
  pancode tasks reorder <uN> (--before <uM> | --after <uM> | --top | --bottom) [--json]
  pancode tasks hand <uN> [--session <id>] [--json]
  pancode tasks block <uN> [--json] <reason>
  pancode tasks unblock <uN> [--json]
  pancode tasks done|remove <uN> [--json]
`;

const HELP = `${USAGE}
list hides done and dropped tasks by default; pass --all to include them.
--expect and --verify are repeatable. Check ids must be declared in package.json or .pancode/verifiers.yaml.
edit changes only what it names: text or --title retitles, --expect and --verify replace the whole acceptance,
and --clear-note and --clear-acceptance remove them. Only open, handed, picked or blocked tasks can be edited.
Every verb prints lines for a person by default. With --json, list and reorder print the task array, edit, hand,
block, unblock, done and remove print the task record, and add prints {"version":1,"task":{...}}.`;

const TASK_ID = /^u[1-9]\d*$/u;

/** One task as `pancode tasks` lists it: id, state, title, links, and any blocked reason or completion claim. */
function taskLine(task: UserTask): string {
	const links = [
		...(task.boardTaskId !== undefined ? [`board ${task.boardTaskId}`] : []),
		...(task.handedSessionId !== undefined ? [`session ${task.handedSessionId}`] : []),
	];
	const said = task.status === "blocked" ? task.blockedReason : task.status === "done" ? task.evidence : undefined;
	const reason = said ? ` — ${said}` : "";
	return `${task.id}  ${task.status}  ${task.title}${links.length > 0 ? `  (${links.join(", ")})` : ""}${reason}`;
}

const VERBS = new Set(["add", "list", "edit", "reorder", "hand", "block", "unblock", "done", "remove"]);

class TasksUsageError extends Error {
	constructor(
		message: string,
		readonly slug: ErrorSlug = "usage",
	) {
		super(message);
	}
}

function unexpected(arg: string): TasksUsageError {
	return arg.startsWith("-")
		? new TasksUsageError(`unknown flag: ${arg}`, "unknown_flag")
		: new TasksUsageError(`unexpected argument: ${arg}`);
}

interface LeafSpec {
	readonly values?: ReadonlyArray<string>;
	readonly repeatable?: ReadonlyArray<string>;
	readonly booleans?: ReadonlyArray<string>;
}

interface Leaf {
	readonly values: Map<string, string[]>;
	readonly booleans: Set<string>;
	readonly positionals: string[];
}

/**
 * One verb's arguments: declared flags anywhere, everything after `--` is text.
 * `--json` is every leaf's output flag; `runTasksCommand` reads it before the
 * walk, so here it is skipped where a flag may stand and refused as a value.
 */
function parseLeaf(rest: ReadonlyArray<string>, spec: LeafSpec): Leaf {
	const leaf: Leaf = { values: new Map(), booleans: new Set(), positionals: [] };
	for (let index = 0; index < rest.length; index++) {
		const token = rest[index] ?? "";
		if (token === "--") {
			leaf.positionals.push(...rest.slice(index + 1));
			break;
		}
		if (token === "--json") continue;
		if (!token.startsWith("--")) {
			leaf.positionals.push(token);
			continue;
		}
		if (spec.booleans?.includes(token)) {
			if (leaf.booleans.has(token)) throw new TasksUsageError(`repeated flag ${token}`);
			leaf.booleans.add(token);
			continue;
		}
		if (!spec.values?.includes(token)) throw unexpected(token);
		const value = rest[++index];
		if (!value || value.startsWith("--")) throw new TasksUsageError(`${token} requires a value`);
		const prior = leaf.values.get(token);
		if (prior && !spec.repeatable?.includes(token)) throw new TasksUsageError(`repeated flag ${token}`);
		leaf.values.set(token, [...(prior ?? []), value]);
	}
	return leaf;
}

/** The uN an edit or reorder names; a malformed id is a usage error, not a lookup. */
function requireTaskId(action: string, token: string | undefined, flag?: string): string {
	if (token === undefined) throw new TasksUsageError(`tasks ${action} requires a task id (uN)`);
	if (flag === undefined && token.startsWith("-")) throw unexpected(token);
	if (!TASK_ID.test(token)) {
		throw new TasksUsageError(`${flag ?? `tasks ${action}`} requires a task id (uN), not ${token}`);
	}
	return token;
}

function printTask(task: UserTask, json: boolean): void {
	console.log(json ? JSON.stringify(task, null, 2) : taskLine(task));
}

function printTasks(tasks: ReadonlyArray<UserTask>, json: boolean): void {
	if (json) console.log(JSON.stringify(tasks, null, 2));
	else if (tasks.length === 0) console.log("no operator tasks in this project; add one: pancode tasks add <text>");
	else for (const task of tasks) console.log(taskLine(task));
}

/**
 * `--expect`/`--verify` the project cannot honor (an unknown check id, a bad timeout or path) is a usage error,
 * exit 2; a check catalog that cannot be read or parsed stays an `io` failure, exit 1.
 */
function taskAcceptance(expected: string[], verify: string[]): ReturnType<typeof acceptanceFromTaskFlags> {
	try {
		return acceptanceFromTaskFlags(process.cwd(), expected, verify);
	} catch (error) {
		if (error instanceof TaskAcceptanceError) throw new TasksUsageError(error.message);
		throw error;
	}
}

function isClosedTask(task: UserTask): boolean {
	return task.status === "done" || task.status === "dropped";
}

function runList(store: UserTasksStore, rest: ReadonlyArray<string>, json: boolean): void {
	if (rest.includes("--")) throw unexpected("--");
	const leaf = parseLeaf(rest, { booleans: ["--all"] });
	const [extra] = leaf.positionals;
	if (extra !== undefined) throw unexpected(extra);
	const all = leaf.booleans.has("--all");
	const tasks = store.snapshot();
	const visible = all ? tasks : tasks.filter((task) => !isClosedTask(task));
	if (json) {
		console.log(JSON.stringify(visible, null, 2));
		return;
	}
	if (visible.length === 0) {
		console.log(
			tasks.length === 0
				? "no operator tasks in this project; add one: pancode tasks add <text>"
				: `no active operator tasks (${tasks.length} done/dropped hidden; pass --all to show them)`,
		);
		return;
	}
	for (const task of visible) console.log(taskLine(task));
}

function runAdd(store: UserTasksStore, rest: ReadonlyArray<string>, json: boolean): void {
	const leaf = parseLeaf(rest, { values: ["--note", "--expect", "--verify"], repeatable: ["--expect", "--verify"] });
	const text = leaf.positionals.join(" ");
	if (text.trim().length === 0) throw new TasksUsageError("tasks add requires the task text");
	const acceptance = taskAcceptance(leaf.values.get("--expect") ?? [], leaf.values.get("--verify") ?? []);
	const task = store.add(text, leaf.values.get("--note")?.[0], acceptance);
	if (json) console.log(JSON.stringify(jsonDocument({ task })));
	else console.log(`logged operator task ${task.id}: ${task.title}`);
}

function editPatch(leaf: Leaf): UserTaskEdit {
	const words = leaf.positionals.slice(1);
	const titleFlag = leaf.values.get("--title")?.[0];
	const note = leaf.values.get("--note")?.[0];
	const clearNote = leaf.booleans.has("--clear-note");
	const expected = leaf.values.get("--expect") ?? [];
	const verify = leaf.values.get("--verify") ?? [];
	const clearAcceptance = leaf.booleans.has("--clear-acceptance");
	if (words.length > 0 && titleFlag !== undefined) {
		throw new TasksUsageError("give the new title as text or with --title, not both", "flag_conflict");
	}
	if (note !== undefined && clearNote) {
		throw new TasksUsageError("--note and --clear-note are exclusive", "flag_conflict");
	}
	if ((expected.length > 0 || verify.length > 0) && clearAcceptance) {
		throw new TasksUsageError("--expect and --verify are exclusive with --clear-acceptance", "flag_conflict");
	}
	const title = words.length > 0 ? words.join(" ") : titleFlag;
	const acceptance = clearAcceptance ? null : taskAcceptance(expected, verify);
	return {
		...(title !== undefined ? { title } : {}),
		...(note !== undefined ? { note } : clearNote ? { note: null } : {}),
		...(acceptance !== undefined ? { acceptance } : {}),
	};
}

function runEdit(store: UserTasksStore, rest: ReadonlyArray<string>, json: boolean): void {
	const leaf = parseLeaf(rest, {
		values: ["--title", "--note", "--expect", "--verify"],
		repeatable: ["--expect", "--verify"],
		booleans: ["--clear-note", "--clear-acceptance"],
	});
	const id = requireTaskId("edit", leaf.positionals[0]);
	const patch = editPatch(leaf);
	if (Object.keys(patch).length === 0) {
		throw new TasksUsageError(
			"tasks edit requires a change: --title, --note, --clear-note, --expect, --verify or --clear-acceptance",
		);
	}
	printTask(store.edit(id, patch), json);
}

function reorderPlacement(leaf: Leaf): UserTaskPlacement {
	const before = leaf.values.get("--before")?.[0];
	const after = leaf.values.get("--after")?.[0];
	const chosen = [
		...(before !== undefined ? ["--before"] : []),
		...(after !== undefined ? ["--after"] : []),
		...(leaf.booleans.has("--top") ? ["--top"] : []),
		...(leaf.booleans.has("--bottom") ? ["--bottom"] : []),
	];
	if (chosen.length > 1) {
		throw new TasksUsageError("choose one of --before, --after, --top or --bottom", "flag_conflict");
	}
	if (before !== undefined) return { before: requireTaskId("reorder", before, "--before") };
	if (after !== undefined) return { after: requireTaskId("reorder", after, "--after") };
	if (chosen[0] === "--top") return { position: "top" };
	if (chosen[0] === "--bottom") return { position: "bottom" };
	throw new TasksUsageError("tasks reorder requires --before <uM>, --after <uM>, --top or --bottom");
}

function runReorder(store: UserTasksStore, rest: ReadonlyArray<string>, json: boolean): void {
	const leaf = parseLeaf(rest, { values: ["--before", "--after"], booleans: ["--top", "--bottom"] });
	const [token, extra] = leaf.positionals;
	const id = requireTaskId("reorder", token);
	if (extra !== undefined) throw unexpected(extra);
	printTasks(store.reorder(id, reorderPlacement(leaf)), json);
}

function sessionFlag(leaf: Leaf): string | undefined {
	const raw = leaf.values.get("--session")?.[0];
	if (raw === undefined) return undefined;
	const session = raw.trim();
	if (session.length === 0 || /\s/u.test(session)) {
		throw new TasksUsageError("--session requires a session id without whitespace");
	}
	return session;
}

function runBlock(store: UserTasksStore, rest: ReadonlyArray<string>, json: boolean): void {
	const leaf = parseLeaf(rest, {});
	const id = requireTaskId("block", leaf.positionals[0]);
	const reason = leaf.positionals.slice(1).join(" ").trim();
	if (reason.length === 0) throw new TasksUsageError("tasks block requires a reason");
	printTask(store.block(id, reason), json);
}

function runIdVerb(
	store: UserTasksStore,
	action: "hand" | "unblock" | "done" | "remove",
	rest: ReadonlyArray<string>,
	json: boolean,
): void {
	// These verbs take no text, so `--` is an extra argument here, not a separator.
	if (rest.includes("--")) throw unexpected("--");
	const leaf = parseLeaf(rest, action === "hand" ? { values: ["--session"] } : {});
	const [token, extra] = leaf.positionals;
	// Only hand and unblock check the id's shape; done and remove leave an unknown id to the store (not_found, exit 1).
	if (token === undefined) throw new TasksUsageError(`tasks ${action} requires a task id (uN)`);
	if (token.startsWith("-")) throw unexpected(token);
	const id = action === "hand" || action === "unblock" ? requireTaskId(action, token) : token;
	if (extra !== undefined) throw unexpected(extra);
	const session = sessionFlag(leaf);
	const task =
		action === "remove"
			? store.drop(id)
			: action === "done"
				? store.done(id)
				: action === "unblock"
					? store.unblock(id)
					: store.hand(id, session);
	printTask(task, json);
	if (action !== "hand") return;
	console.error(
		session === undefined
			? "CLI hand records the inbox state only; it does not start a session or submit the interactive /tasks hand turn. " +
					"Pass this pickup prompt to pancode run in the same project:\n" +
					formatUserTaskHandoff(task)
			: `CLI hand recorded the inbox state for session ${session}; a PanCode terminal on that session submits the pickup turn itself, ` +
					`or pass this pickup prompt to pancode run --resume ${session}:\n` +
					formatUserTaskHandoff(task),
	);
}

/** Usage errors and refused store changes exit 2; a missing task or an unreadable store exits 1. */
function reportFailure(error: unknown, path: ReadonlyArray<string>, json: boolean): number {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof TasksUsageError) {
		writeCliFailure({ path, slug: error.slug, message, json });
		return 2;
	}
	if (error instanceof UserTasksStoreError && (error.code === "invalid_state" || error.code === "validation")) {
		writeCliFailure({ path, slug: "usage", message, json });
		return 2;
	}
	const slug = error instanceof UserTasksStoreError && error.code === "not_found" ? "not_found" : "io";
	writeCliFailure({ path, slug, message, json });
	return 1;
}

export function runTasksCommand(argv: string[]): number {
	// `--json` is a flag of every leaf, not task text, unless it follows "--".
	// It stays in the argv so a value flag right before it still reads as missing
	// its value; each leaf skips it where a flag may stand.
	const end = argv.indexOf("--");
	const options = end === -1 ? argv : argv.slice(0, end);
	const json = options.includes("--json");
	let verbAt = 0;
	while (argv[verbAt] === "--json") verbAt++;
	const args = argv.slice(verbAt);
	const implicitList = args.length === 0 || args[0] === "--all";
	const action = implicitList ? "list" : (args[0] ?? "list");
	const rest = implicitList ? args : args.slice(1);
	const path = ["tasks", ...(VERBS.has(action) ? [action] : [])];
	try {
		if (options.includes("--help") || options.includes("-h")) {
			console.log(HELP);
			return 0;
		}
		const store = createUserTasksStore({ cwd: process.cwd() });
		if (action === "add") runAdd(store, rest, json);
		else if (action === "edit") runEdit(store, rest, json);
		else if (action === "reorder") runReorder(store, rest, json);
		else if (action === "block") runBlock(store, rest, json);
		else if (action === "list") runList(store, rest, json);
		else if (action === "hand" || action === "unblock" || action === "done" || action === "remove")
			runIdVerb(store, action, rest, json);
		else
			throw action.startsWith("-")
				? new TasksUsageError(`unknown flag: ${action}`, "unknown_flag")
				: new TasksUsageError(`unknown tasks command: ${action}`, "unknown_command");
		return 0;
	} catch (error) {
		return reportFailure(error, path, json);
	}
}
