// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { canonicalProjectRoot } from "../core/project-root.js";
import { isSafeId } from "../core/safe-id.js";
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
import { readSessionMeta } from "../engine/session.js";
import { liveSessionView, ownerOnThisHost } from "../lib/heartbeat/heartbeat.js";
import { type FlagDeclarations, parseCommandFlags } from "./lib/flags.js";
import { helpRequested, leafUsage } from "./lib/help.js";
import { jsonDocument, writeCliFailure } from "./lib/json-out.js";
import { CliUsageError } from "./lib/usage-error.js";
import { leaves as tasksLeaves, spec as tasksSpec } from "./specs/tasks.js";

const USAGE = `Usage:
  pancode ${tasksSpec.usage}
  pancode ${leafUsage(tasksLeaves, "tasks add")}
  pancode ${leafUsage(tasksLeaves, "tasks edit")}
  pancode ${leafUsage(tasksLeaves, "tasks reorder")}
  pancode ${leafUsage(tasksLeaves, "tasks hand")}
  pancode ${leafUsage(tasksLeaves, "tasks block")}
  pancode ${leafUsage(tasksLeaves, "tasks unblock")}
  pancode ${leafUsage(tasksLeaves, "tasks done")}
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

const JSON_FLAG = { json: { kind: "boolean" } } as const satisfies FlagDeclarations;

function unexpected(path: ReadonlyArray<string>, arg: string): CliUsageError {
	return arg.startsWith("-")
		? new CliUsageError(path, "unknown_flag", `unknown flag: ${arg}`)
		: new CliUsageError(path, "usage", `unexpected argument: ${arg}`);
}

/**
 * One verb's arguments: declared flags anywhere, everything after `--` is text.
 * `--json` is declared on every leaf so `runTasksCommand` can read it before the
 * walk while a value flag right before `--json` still reads as missing its value.
 */
function parseTaskFlags<const D extends FlagDeclarations>(
	path: ReadonlyArray<string>,
	rest: ReadonlyArray<string>,
	declarations: D,
) {
	const parsed = parseCommandFlags(rest, declarations);
	if (!parsed.ok) throw new CliUsageError(path, parsed.slug, parsed.message);
	for (const [name, value] of Object.entries(parsed.flags)) {
		if (value === "" || (Array.isArray(value) && value.some((item) => item === ""))) {
			throw new CliUsageError(path, "usage", `--${name} requires a value`);
		}
	}
	return parsed;
}

/** The uN an edit or reorder names; a malformed id is a usage error, not a lookup. */
function requireTaskId(action: string, token: string | undefined, flag?: string): string {
	const path = ["tasks", action];
	if (token === undefined) throw new CliUsageError(path, "usage", `tasks ${action} requires a task id (uN)`);
	if (flag === undefined && token.startsWith("-")) throw unexpected(path, token);
	if (!TASK_ID.test(token)) {
		throw new CliUsageError(path, "usage", `${flag ?? `tasks ${action}`} requires a task id (uN), not ${token}`);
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
function taskAcceptance(
	path: ReadonlyArray<string>,
	expected: string[],
	verify: string[],
): ReturnType<typeof acceptanceFromTaskFlags> {
	try {
		return acceptanceFromTaskFlags(process.cwd(), expected, verify);
	} catch (error) {
		if (error instanceof TaskAcceptanceError) throw new CliUsageError(path, "usage", error.message);
		throw error;
	}
}

function isClosedTask(task: UserTask): boolean {
	return task.status === "done" || task.status === "dropped";
}

function runList(store: UserTasksStore, rest: ReadonlyArray<string>, json: boolean): void {
	const path = ["tasks", "list"];
	if (rest.includes("--")) throw unexpected(path, "--");
	const { flags, positional } = parseTaskFlags(path, rest, { ...JSON_FLAG, all: { kind: "boolean" } });
	const [extra] = positional;
	if (extra !== undefined) throw unexpected(path, extra);
	const all = flags.all === true;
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
	const path = ["tasks", "add"];
	const { flags, positional } = parseTaskFlags(path, rest, {
		...JSON_FLAG,
		note: { kind: "value" },
		expect: { kind: "value", repeatable: true },
		verify: { kind: "value", repeatable: true },
	});
	const text = positional.join(" ");
	if (text.trim().length === 0) throw new CliUsageError(path, "usage", "tasks add requires the task text");
	const acceptance = taskAcceptance(path, flags.expect ?? [], flags.verify ?? []);
	const task = store.add(text, flags.note, acceptance);
	if (json) console.log(JSON.stringify(jsonDocument({ task })));
	else console.log(`logged operator task ${task.id}: ${task.title}`);
}

function editPatch(
	flags: {
		title?: string;
		note?: string;
		"clear-note"?: boolean;
		expect?: string[];
		verify?: string[];
		"clear-acceptance"?: boolean;
	},
	positional: ReadonlyArray<string>,
): UserTaskEdit {
	const path = ["tasks", "edit"];
	const words = positional.slice(1);
	const titleFlag = flags.title;
	const note = flags.note;
	const clearNote = flags["clear-note"] === true;
	const expected = flags.expect ?? [];
	const verify = flags.verify ?? [];
	const clearAcceptance = flags["clear-acceptance"] === true;
	if (words.length > 0 && titleFlag !== undefined) {
		throw new CliUsageError(path, "flag_conflict", "give the new title as text or with --title, not both");
	}
	if (note !== undefined && clearNote) {
		throw new CliUsageError(path, "flag_conflict", "--note and --clear-note are exclusive");
	}
	if ((expected.length > 0 || verify.length > 0) && clearAcceptance) {
		throw new CliUsageError(path, "flag_conflict", "--expect and --verify are exclusive with --clear-acceptance");
	}
	const title = words.length > 0 ? words.join(" ") : titleFlag;
	const acceptance = clearAcceptance ? null : taskAcceptance(path, expected, verify);
	return {
		...(title !== undefined ? { title } : {}),
		...(note !== undefined ? { note } : clearNote ? { note: null } : {}),
		...(acceptance !== undefined ? { acceptance } : {}),
	};
}

function runEdit(store: UserTasksStore, rest: ReadonlyArray<string>, json: boolean): void {
	const path = ["tasks", "edit"];
	const { flags, positional } = parseTaskFlags(path, rest, {
		...JSON_FLAG,
		title: { kind: "value" },
		note: { kind: "value" },
		expect: { kind: "value", repeatable: true },
		verify: { kind: "value", repeatable: true },
		"clear-note": { kind: "boolean" },
		"clear-acceptance": { kind: "boolean" },
	});
	const id = requireTaskId("edit", positional[0]);
	const patch = editPatch(flags, positional);
	if (Object.keys(patch).length === 0) {
		throw new CliUsageError(
			path,
			"usage",
			"tasks edit requires a change: --title, --note, --clear-note, --expect, --verify or --clear-acceptance",
		);
	}
	printTask(store.edit(id, patch), json);
}

function reorderPlacement(flags: {
	before?: string;
	after?: string;
	top?: boolean;
	bottom?: boolean;
}): UserTaskPlacement {
	const path = ["tasks", "reorder"];
	const { before, after } = flags;
	const chosen = [
		...(before !== undefined ? ["--before"] : []),
		...(after !== undefined ? ["--after"] : []),
		...(flags.top === true ? ["--top"] : []),
		...(flags.bottom === true ? ["--bottom"] : []),
	];
	if (chosen.length > 1) {
		throw new CliUsageError(path, "flag_conflict", "choose one of --before, --after, --top or --bottom");
	}
	if (before !== undefined) return { before: requireTaskId("reorder", before, "--before") };
	if (after !== undefined) return { after: requireTaskId("reorder", after, "--after") };
	if (chosen[0] === "--top") return { position: "top" };
	if (chosen[0] === "--bottom") return { position: "bottom" };
	throw new CliUsageError(path, "usage", "tasks reorder requires --before <uM>, --after <uM>, --top or --bottom");
}

function runReorder(store: UserTasksStore, rest: ReadonlyArray<string>, json: boolean): void {
	const path = ["tasks", "reorder"];
	const { flags, positional } = parseTaskFlags(path, rest, {
		...JSON_FLAG,
		before: { kind: "value" },
		after: { kind: "value" },
		top: { kind: "boolean" },
		bottom: { kind: "boolean" },
	});
	const [token, extra] = positional;
	const id = requireTaskId("reorder", token);
	if (extra !== undefined) throw unexpected(path, extra);
	printTasks(store.reorder(id, reorderPlacement(flags)), json);
}

/** Where the session works, from its live record or, once it saved a turn, its metadata; null when there is no such session. */
function sessionCwd(id: string): string | null {
	const live = liveSessionView(id);
	if (live !== null && ownerOnThisHost(live) !== "gone") return live.record.cwd;
	try {
		return readSessionMeta(id).cwd;
	} catch {
		// Neither open nor saved, or its metadata cannot be read, so no terminal can resume it.
		return null;
	}
}

/** The session a hand names. Only a session of this project reads this inbox, so any other would leave the task waiting. */
function sessionFlag(path: ReadonlyArray<string>, raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	const session = raw.trim();
	if (session.length === 0 || /\s/u.test(session)) {
		throw new CliUsageError(path, "usage", "--session requires a session id without whitespace");
	}
	const cwd = isSafeId(session) ? sessionCwd(session) : null;
	if (cwd === null || canonicalProjectRoot(cwd) !== canonicalProjectRoot(process.cwd()))
		throw new UserTasksStoreError(
			"not_found",
			`this project has no session ${session}; 'pancode session list' shows the open ones and 'pancode session history' the saved ones, by full id`,
		);
	return session;
}

function runBlock(store: UserTasksStore, rest: ReadonlyArray<string>, json: boolean): void {
	const path = ["tasks", "block"];
	const { positional } = parseTaskFlags(path, rest, JSON_FLAG);
	const id = requireTaskId("block", positional[0]);
	const reason = positional.slice(1).join(" ").trim();
	if (reason.length === 0) throw new CliUsageError(path, "usage", "tasks block requires a reason");
	printTask(store.block(id, reason), json);
}

function runIdVerb(
	store: UserTasksStore,
	action: "hand" | "unblock" | "done" | "remove",
	rest: ReadonlyArray<string>,
	json: boolean,
): void {
	const path = ["tasks", action];
	// These verbs take no text, so `--` is an extra argument here, not a separator.
	if (rest.includes("--")) throw unexpected(path, "--");
	let positional: string[];
	let rawSession: string | undefined;
	if (action === "hand") {
		const parsed = parseTaskFlags(path, rest, { ...JSON_FLAG, session: { kind: "value" } });
		positional = parsed.positional;
		rawSession = parsed.flags.session;
	} else {
		const parsed = parseTaskFlags(path, rest, JSON_FLAG);
		positional = parsed.positional;
	}
	const [token, extra] = positional;
	// Only hand and unblock check the id's shape; done and remove leave an unknown id to the store (not_found, exit 1).
	if (token === undefined) throw new CliUsageError(path, "usage", `tasks ${action} requires a task id (uN)`);
	if (token.startsWith("-")) throw unexpected(path, token);
	const id = action === "hand" || action === "unblock" ? requireTaskId(action, token) : token;
	if (extra !== undefined) throw unexpected(path, extra);
	const session = sessionFlag(path, rawSession);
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
	if (error instanceof CliUsageError) {
		writeCliFailure({ path: error.path, slug: error.slug, message, json });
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
	// its value; each leaf declares it where a flag may stand.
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
		if (helpRequested(argv)) {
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
				? new CliUsageError(path, "unknown_flag", `unknown flag: ${action}`)
				: new CliUsageError(path, "unknown_command", `unknown tasks command: ${action}`);
		return 0;
	} catch (error) {
		return reportFailure(error, path, json);
	}
}
