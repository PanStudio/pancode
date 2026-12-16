// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The terminal host port: what the `terminal` tool, and the rail's folderless-thread start, ask of the terminal a
 * session draws into. Only an attended TUI drawing straight into PanTerm reaches PanTerm, through the binding
 * (`terminal-binding.ts`) it loads on its first op. A headless run and an ACP session answer every op `unavailable`
 * without loading anything; workers never get the tool. Tools never read `PANTERM_*` themselves; this port does.
 *
 * Launch. `open` runs PanCode (a peer Panos, a worker or fleet view, an attached session) or an operator-approved
 * command in a new tab or a split, tagged for this session (`src/tools/terminal-registry.ts`). A Panos launch stages the
 * cross-session mail launch first, so the child learns its creator and receives its task as mail, never as typed
 * keys. `launchPancode` is the same launch for a caller that names things itself, such as the rail.
 *
 * Read-only views follow their opener's lifecycle. Commands and peer sessions live independently.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isSafeId } from "../core/safe-id.js";
import type { LaunchFirst, SessionLaunch } from "../domains/agentives/mail-ops.js";
import { attachSocketReady } from "../domains/attach/index.js";
import type { HostTab } from "../domains/dispatch/index.js";
import { WORKER_CONTROL_TOKEN_ENV } from "../domains/dispatch/worker-control-mailbox.js";
import {
	PANTERM_CLOSE_AFTER_RUN_FLAG,
	PANTERM_LANE_FLAG,
	PANTERM_PARENT_TAB_FLAG,
	unknownPantermRequest,
} from "../lib/panterm/control.js";
import type {
	PantermControlErrorKind,
	PantermControlFailure,
	PantermControlResult,
	PantermEvent,
	PantermOpenTabRequest,
	PantermPaneRect,
	PantermPlacement,
	PantermPlaceRequest,
	PantermSplitRequest,
	PantermSurface,
	PantermWindowSurface,
} from "../lib/panterm/control-types.js";
import { pantermTabTitle } from "../lib/panterm/thread-tabs.js";
import { viewOwnerArg } from "../lib/panterm/view-owner.js";
import {
	DEFAULT_FLOAT_RECT,
	freeTerminalName,
	TERMINAL_TASK_MAX,
	TERMINAL_VIEW_KINDS,
	type TerminalEntry,
	type TerminalKind,
	type TerminalPlacement,
	TerminalRegistry,
	type TerminalSnapshot,
	terminalNameProblem,
	terminalTag,
} from "../tools/terminal-registry.js";

/** A failed op: PanTerm's own failure kinds, `unavailable` for every surface that draws into no PanTerm. */
export type TerminalFailure = PantermControlFailure;
type TerminalResult<T extends object = object> = ({ readonly ok: true } & T) | TerminalFailure;

/** The PanTerm control v2 client (`src/lib/panterm/control.ts`) as the binding hands it over; no call throws. */
export interface PantermClient {
	list(): Promise<PantermControlResult<{ surfaces: ReadonlyArray<PantermSurface> }>>;
	watch?(
		onSnapshot: (surfaces: readonly PantermWindowSurface[]) => void,
		onEnd: (why: PantermControlFailure) => void,
	): Promise<PantermControlResult<{ unsubscribe(): void }>>;
	place?(request: PantermPlaceRequest): Promise<PantermControlResult<{ tabId: string; paneId: string }>>;
	/** Where each pane of each strip tab sits in its tab (#65). A window without the request refuses it. */
	layout(): Promise<PantermControlResult<{ panes: ReadonlyArray<PantermPaneRect> }>>;
	open(request: PantermOpenTabRequest): Promise<PantermControlResult<{ tabId: string; paneId: string }>>;
	split(request: PantermSplitRequest): Promise<PantermControlResult<{ paneId: string }>>;
	close(id: string): Promise<PantermControlResult>;
	/** Take a tab out of the strip, or put it back without selecting it (#63). A window without hidden tabs refuses both. */
	hide(id: string): Promise<PantermControlResult>;
	show(id: string): Promise<PantermControlResult>;
	focus(id: string): Promise<PantermControlResult>;
	title(id: string, text: string): Promise<PantermControlResult>;
	resize(id: string, ratio: number): Promise<PantermControlResult>;
	send(id: string, text: string): Promise<PantermControlResult>;
	/** One long-lived event stream; `onEnd` gets the failure that ended it, or null. The returned function ends it. */
	subscribe(onEvent: (event: PantermEvent) => void, onEnd: (failure: PantermControlFailure | null) => void): () => void;
}

/** Stages a child's creator link and first mail before it starts (`prepareSessionLaunch`, cross-session mail). */
export type StageSessionLaunch = (
	creatorSessionId: string,
	first: LaunchFirst | undefined,
) => Promise<{ readonly ok: true; readonly launch: SessionLaunch } | { readonly ok: false; readonly error: string }>;

/** What PanTerm needs to start a program in a tab or pane, as this platform runs it. */
export interface TerminalProgram {
	readonly program: string;
	readonly args: ReadonlyArray<string>;
	readonly cwd: string;
	readonly title: string;
	/** Variables PanTerm sets for the program on top of its own environment (it carries them into WSL too). */
	readonly env?: Readonly<Record<string, string>>;
}

/** This process as PanTerm sees it; built by `terminal-binding.ts`. */
export interface TerminalBinding {
	/** Null while this build carries no PanTerm control v2 client; every op then answers `unavailable`. */
	readonly client: PantermClient | null;
	/** This PanCode's own tab and pane, as PanTerm told its child. */
	readonly self: { readonly tabId: string | null; readonly paneId: string | null };
	/** The argv that runs this same PanCode build. */
	readonly pancode: ReadonlyArray<string>;
	/** The environment a PanCode child needs to share this session's PanCode home. */
	readonly homeEnv: Readonly<Record<string, string>>;
	/** Null while this build carries no cross-session mail. */
	readonly stageLaunch: StageSessionLaunch | null;
	/** The session that claimed a staged launch, as its creator's mail host recorded it; null after `timeoutMs`. */
	awaitLaunch?(creatorSessionId: string, token: string, timeoutMs: number, signal?: AbortSignal): Promise<string | null>;
	/** `stageLaunch` for a child on a fleet host: the record is staged there through this session's mail relay. */
	stageHostLaunch?(
		creatorSessionId: string,
		endpoint: HostTab["endpoint"],
		first: LaunchFirst | undefined,
		token?: string,
	): ReturnType<StageSessionLaunch>;
	/**
	 * `vector` as a PanTerm program in `cwd` (through wsl.exe from WSL) that PanTerm starts with `env` set, or why it
	 * cannot run.
	 */
	program(
		vector: ReadonlyArray<string>,
		tab: { cwd: string; title: string },
		env: Readonly<Record<string, string>>,
	): TerminalProgram | { readonly error: string };
}

/** One open, resolved: the tool resolves it at admission so the operator approves exactly this. */
export interface TerminalOpenPlan {
	readonly name: string;
	readonly kind: TerminalKind;
	readonly where: TerminalPlacement;
	/** A new tab that starts hidden (#63): it runs with no place in the strip until someone shows it. */
	readonly hidden?: boolean;
	/** The PanTerm id to split; absent splits this PanCode's own pane. */
	readonly nearId?: string;
	readonly ratio?: number;
	readonly cwd: string;
	readonly title?: string;
	/** panos: the first task, sent by mail. */
	readonly task?: string;
	/** panos: extra PanCode arguments for the child. */
	readonly args?: ReadonlyArray<string>;
	/** worker-view: the run; dashboard: the agent ledger or fleet root (default this session's ledger). */
	readonly run?: string;
	/** worker-view in its own tab: the tab closes itself after the run ends. Set for a tab Panos opens, never the person (#68). */
	readonly closesAfterRun?: boolean;
	/** pancode-view: the session to attach to. */
	readonly session?: string;
	/** command: the shell command, which runs outside the sandbox as the operator. */
	readonly command?: string;
	/**
	 * A tab on a fleet host: the window runs `argv`, ssh into the host's keep-alive tmux session, where the Panos or
	 * the command runs. `cwd` above is then only the local folder that ssh starts in.
	 */
	readonly remote?: HostTab;
}

interface TerminalOpened {
	readonly entry: TerminalEntry;
	/** panos with a task: the task id receipts name. */
	readonly taskId?: string;
	/** panos launched with mail: the new session's address, once it claimed its launch. */
	readonly session?: string;
	/** Something the caller should tell its operator, such as a launch without a creator link. */
	readonly note?: string;
	/** A host tab: whether its tmux session was started by this open or was already running on the host. */
	readonly hostSession?: "new" | "reattached";
}

export interface PancodeLaunchRequest {
	readonly cwd: string;
	readonly title?: string;
	readonly task?: string;
	readonly args?: ReadonlyArray<string>;
	readonly where?: TerminalPlacement;
	/** The listed name of the surface to split beside; absent splits this PanCode's own pane. */
	readonly near?: string;
	readonly name?: string;
}

export interface TerminalHost {
	/** Why no op can run here when the surface alone decides it (headless run, ACP); null when PanTerm must say. */
	readonly surfaceUnavailable: string | null;
	/** Every surface by name, refreshed from PanTerm. */
	snapshot(): Promise<TerminalResult<{ snapshot: TerminalSnapshot }>>;
	/**
	 * Every surface as last listed and as the window's events have moved it since, with no request to the window; null
	 * until the first {@link snapshot}. What the window map reads (#65).
	 */
	current(): TerminalSnapshot | null;
	/** Where each pane of each strip tab sits in its tab, by PanTerm id, for telling a pane's neighbours (#65). */
	layout(): Promise<TerminalResult<{ panes: ReadonlyArray<PantermPaneRect> }>>;
	open(plan: TerminalOpenPlan, signal?: AbortSignal): Promise<TerminalResult<TerminalOpened>>;
	move(entry: TerminalEntry, placement: PantermPlacement): Promise<TerminalResult>;
	/** Open a PanCode session in a tab or split: the one launch path the terminal tool and the rail share. */
	launchPancode(request: PancodeLaunchRequest, signal?: AbortSignal): Promise<TerminalResult<TerminalOpened>>;
	close(entry: TerminalEntry): Promise<TerminalResult>;
	/** Close every surface this session owns; each failure is reported, none stops the rest. */
	closeOwned(): Promise<TerminalResult<{ closed: string[]; failed: Array<{ name: string; error: string }> }>>;
	focus(entry: TerminalEntry): Promise<TerminalResult>;
	/** Take a tab out of the strip; what runs in it keeps running (#63). */
	hide(entry: TerminalEntry): Promise<TerminalResult>;
	/** Put a hidden tab back in the strip, without selecting it. */
	show(entry: TerminalEntry): Promise<TerminalResult>;
	title(entry: TerminalEntry, text: string): Promise<TerminalResult>;
	resize(entry: TerminalEntry, ratio: number): Promise<TerminalResult>;
	send(entry: TerminalEntry, text: string): Promise<TerminalResult>;
	/** Called after an event changed the registry; returns the unsubscribe. */
	onChange(listener: () => void): () => void;
	/** Stop the event stream; the surfaces stay open. */
	dispose(): void;
}

export interface TerminalHostOptions {
	/** Only `tui` can draw into PanTerm. */
	readonly surface: "tui" | "run" | "acp";
	readonly sessionId: () => string | null;
	/** Binds the host on its first op; absent loads `terminal-binding.ts`. */
	readonly bind?: () => Promise<TerminalBinding | { readonly unavailable: string }>;
	/** Mint an owner-authenticated worker-control token for a local worker-view tab. */
	readonly mintWorkerControlToken?: (runId: string) => string | null;
	/** Asks a fleet host whether a host tab's session exists; absent runs the dispatch domain's ssh probe. */
	readonly probeHostTab?: (tab: HostTab) => Promise<HostTabProbe>;
}

const HOST_SESSION = { exists: "reattached", absent: "new" } as const;
type HostTabProbe =
	| { readonly ok: true; readonly state: "exists" | "absent" }
	| { readonly ok: false; readonly error: string };

/** A host that is down or has no tmux refuses here, before any tab exists to show a dead ssh. */
async function probeHostSession(tab: HostTab, probe: TerminalHostOptions["probeHostTab"]): Promise<HostTabProbe> {
	if (probe !== undefined) return await probe(tab);
	return await (await import("../domains/dispatch/index.js")).probeHostTab(tab.endpoint, tab.name);
}

const SURFACE_UNAVAILABLE: Readonly<Record<"run" | "acp", string>> = {
	run: "a headless pancode run draws into no terminal, so it has no tabs or panes to manage",
	acp: "an ACP session's client owns the screen, so PanCode has no tabs or panes to manage there",
};
const NO_CLIENT = "this PanCode build carries no window control client";
const TASK_TITLE_MAX = 200;
/** How long a Panos launch waits for its child to claim the launch, so the caller can name it. */
const LAUNCH_CHECK_IN_MS = 10_000;
const LAUNCH_TOKEN = /^[0-9a-f]{32}$/u;

/** The PanCode flags that resume a session instead of starting one (`src/cli/argv.ts`). */
function resumesSession(arg: string): boolean {
	return arg === "--resume" || arg === "-r" || arg.startsWith("--resume=") || arg === "--continue" || arg === "-c";
}

function failure(kind: PantermControlErrorKind, error: string): TerminalFailure {
	return { ok: false, kind, error };
}

function firstLine(text: string, max: number): string {
	const line = (text.split("\n").find((part) => part.trim().length > 0) ?? text).trim();
	return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

/** The task a Panos launch carries, as the first mail its child admits from this session. */
async function taskMail(task: string, sessionId: string): Promise<{ first: LaunchFirst; taskId: string }> {
	const { sessionAddress, TASK_RECEIPT_STATES } = await import("../lib/mailbox/envelope.js");
	const taskId = `t${randomBytes(4).toString("hex")}`;
	return {
		taskId,
		first: {
			kind: "task.assign",
			body: {
				taskId,
				title: firstLine(task, TASK_TITLE_MAX),
				note: task.trim(),
				dependsOn: [],
				reportTo: sessionAddress(sessionId),
				notifyOn: [...TASK_RECEIPT_STATES],
			},
		},
	};
}

/**
 * A new Panos on a fleet host, with or without a task: the launch is staged on that host through the mail relay, and
 * its token rides the tab's tmux session environment, so the child claims it as a same-host child does and records
 * this session as its creator. The task, when there is one, is the launch's first mail.
 */
async function hostPanosLaunch(
	remote: HostTab,
	task: string | undefined,
	binding: TerminalBinding,
	sessionId: string,
): Promise<TerminalResult<{ taskId?: string; launchToken?: string; note?: string }>> {
	if (task !== undefined && task.length > TERMINAL_TASK_MAX)
		return failure("refused", `task is over ${TERMINAL_TASK_MAX} characters; put the detail in a file and name it`);
	if (remote.launchToken !== undefined && !LAUNCH_TOKEN.test(remote.launchToken))
		return failure("refused", "host tab launch token must be 32 lowercase hex characters");
	if (binding.stageHostLaunch === undefined) {
		if (task !== undefined)
			return failure("unavailable", "this PanCode build carries no mail relay; open the tab without task");
		const note = "this build carries no mail relay, so the new session does not know who opened it";
		return { ok: true, note };
	}
	try {
		const mail = task === undefined ? undefined : await taskMail(task, sessionId);
		const staged = await binding.stageHostLaunch(sessionId, remote.endpoint, mail?.first, remote.launchToken);
		if (!staged.ok) {
			const what = task === undefined ? "session launch" : "task";
			return failure("failed", `the ${what} could not be staged on ${remote.endpoint.id}: ${staged.error}`);
		}
		if (remote.launchToken !== undefined && staged.launch.token !== remote.launchToken)
			return failure("failed", "the staged launch token did not match the approved host tab command");
		const launchToken = staged.launch.token;
		return { ok: true, launchToken, ...(mail !== undefined ? { taskId: mail.taskId } : {}) };
	} catch (error) {
		return failure("failed", error instanceof Error ? error.message : String(error));
	}
}

function resolveWorkerViewEntry(pancode: ReadonlyArray<string>): string | null {
	if (pancode.length < 2) return null;
	const entryScript = pancode[1];
	if (entryScript === undefined || entryScript.length === 0) return null;
	const normalized = entryScript.replaceAll("\\", "/");
	let candidate: string | null = null;
	if (normalized.endsWith("/dist/cli/index.js") || normalized === "dist/cli/index.js") {
		candidate = join(dirname(dirname(entryScript)), "interactive", "worker-view", "entry.js");
	} else if (normalized.endsWith("/bin/pancode.cjs") || normalized === "bin/pancode.cjs") {
		candidate = join(dirname(dirname(entryScript)), "dist", "interactive", "worker-view", "entry.js");
	}
	if (candidate === null || !existsSync(candidate)) return null;
	return candidate;
}

async function programFor(
	plan: TerminalOpenPlan,
	binding: TerminalBinding,
	sessionId: string,
	mintWorkerControlToken?: (runId: string) => string | null,
	/** A host tab whose tmux session already runs: it is reattached, and its Panos already has its creator. */
	hostSessionExists = false,
): Promise<TerminalResult<{ program: TerminalProgram; taskId?: string; launchToken?: string; note?: string }>> {
	const pancode = (args: readonly string[], title: string, env: Readonly<Record<string, string>> = {}) =>
		binding.program(
			[
				...binding.pancode,
				...args,
				...(TERMINAL_VIEW_KINDS.has(plan.kind) || plan.kind === "worker-view" ? [viewOwnerArg(sessionId)] : []),
			],
			{ cwd: plan.cwd, title: pantermTabTitle(title) },
			{ ...binding.homeEnv, ...env },
		);
	let built: TerminalProgram | { readonly error: string };
	let taskId: string | undefined;
	let launchToken: string | undefined;
	let note: string | undefined;
	if (plan.remote !== undefined) {
		// The host's tmux session runs the Panos or the command; this window runs only the ssh attached to it.
		const title = pantermTabTitle(plan.title ?? `${plan.name} on ${plan.remote.endpoint.id}`);
		const task = plan.kind === "panos" ? plan.task?.trim() || undefined : undefined;
		const stages = plan.kind === "panos" && !hostSessionExists;
		const staged = stages ? await hostPanosLaunch(plan.remote, task, binding, sessionId) : null;
		if (staged !== null && !staged.ok) return staged;
		if (staged !== null) ({ taskId, launchToken, note } = staged);
		built = binding.program(plan.remote.argv, { cwd: plan.cwd, title }, {});
	} else if (plan.kind === "panos") {
		const task = plan.task?.trim() || undefined;
		if (task !== undefined && task.length > TERMINAL_TASK_MAX)
			return failure("refused", `task is over ${TERMINAL_TASK_MAX} characters; put the detail in a file and name it`);
		const title = plan.title ?? task ?? (basename(plan.cwd) || plan.name);
		let env: Readonly<Record<string, string>> = {};
		// A resumed session already has its creator and its mail.
		if (plan.args?.some(resumesSession)) {
			if (task) return failure("refused", "a resumed session takes its task by mail; send it with the agents tool");
		} else if (binding.stageLaunch === null) {
			if (task)
				return failure(
					"unavailable",
					"this PanCode build carries no cross-session mail, so a new session could not receive its task; open it without task",
				);
			note = "this build carries no cross-session mail, so the new session does not know who opened it";
		} else {
			let mail: { first: LaunchFirst; taskId: string } | undefined;
			if (task) {
				try {
					mail = await taskMail(task, sessionId);
				} catch (error) {
					return failure("refused", error instanceof Error ? error.message : String(error));
				}
			}
			const staged = await binding.stageLaunch(sessionId, mail?.first);
			if (!staged.ok) return failure("failed", `the session launch could not be staged: ${staged.error}`);
			env = staged.launch.env;
			launchToken = staged.launch.token;
			taskId = mail?.taskId;
		}
		built = pancode(plan.args ?? [], title, env);
	} else if (plan.kind === "worker-view") {
		const parent = binding.self.paneId ?? binding.self.tabId;
		const lane = [
			PANTERM_LANE_FLAG,
			...(parent !== null ? [PANTERM_PARENT_TAB_FLAG, parent] : []),
			...(plan.closesAfterRun ? [PANTERM_CLOSE_AFTER_RUN_FLAG] : []),
		];
		const workerViewEntry = resolveWorkerViewEntry(binding.pancode);
		const title = plan.title ?? "Worker view";
		if (workerViewEntry !== null && binding.pancode[0] !== undefined) {
			// Every owned worker-view surface (tab, split, or float) gets the control token consistently;
			// `worker-view` is excluded from `TERMINAL_VIEW_KINDS`, so `terminal send` always asks the operator.
			const controlToken = plan.run ? (mintWorkerControlToken?.(plan.run) ?? null) : null;
			const env =
				controlToken !== null ? { ...binding.homeEnv, [WORKER_CONTROL_TOKEN_ENV]: controlToken } : binding.homeEnv;
			built = binding.program(
				[binding.pancode[0], workerViewEntry, plan.run ?? "", "--all", ...lane, viewOwnerArg(sessionId)],
				{ cwd: plan.cwd, title: pantermTabTitle(title) },
				env,
			);
		} else {
			built = pancode(["fleet", "view", plan.run ?? "", "--follow", "--all", ...lane], title);
		}
	} else if (plan.kind === "dashboard") {
		built =
			plan.where === "float"
				? pancode(["fleet", "view", sessionId, "--task-board", "--follow"], "Task board")
				: pancode(
						["fleet", "view", plan.run ?? sessionId, "--collective", "--follow", "--all"],
						plan.title ?? "Fleet board",
					);
	} else if (plan.kind === "pancode-view") {
		const session = plan.session ?? "";
		if (!isSafeId(session))
			return failure("refused", `pancode-view needs a valid session id (got ${JSON.stringify(session)})`);
		if (process.platform === "win32")
			return failure("unavailable", "pancode-view needs a Unix attach socket, which this build does not use on Windows");
		if (!attachSocketReady(session)) {
			return failure(
				"refused",
				`session ${session} is not open for attach on this host; its operator must run /attach observe (or /attach approve or /attach pair) in that session first`,
			);
		}
		built = pancode(["session", "attach", session, "--role", "observer"], plan.title ?? "Session view");
	} else {
		const command = plan.command ?? "";
		built = binding.program(
			["/bin/sh", "-c", command],
			{ cwd: plan.cwd, title: pantermTabTitle(plan.title ?? command) },
			{},
		);
	}
	if ("error" in built) return failure("unavailable", built.error);
	return {
		ok: true,
		program: built,
		...(taskId !== undefined ? { taskId } : {}),
		...(launchToken !== undefined ? { launchToken } : {}),
		...(note !== undefined ? { note } : {}),
	};
}

function isPermanentChannelFailure(why: PantermControlFailure | null | undefined): boolean {
	return why != null && (why.kind === "unavailable" || why.kind === "refused" || why.kind === "not-running");
}

function paneOf(entry: TerminalEntry): TerminalResult<{ paneId: string }> {
	return entry.paneId !== null
		? { ok: true, paneId: entry.paneId }
		: failure("refused", `'${entry.name}' is a tab of several panes; name one of its panes`);
}

/** An unprompted close of an owned tab must not destroy a foreign pane added after admission. */
function resolveCloseTarget(entry: TerminalEntry, current: TerminalSnapshot): TerminalResult<{ targetId: string }> {
	if (entry.kind === "tab" && entry.owned && !entry.hasForeignPanes) {
		const latest = current.entries.find((item) => item.kind === "tab" && item.id === entry.id);
		if (latest?.hasForeignPanes) {
			if (entry.paneId === null) return failure("refused", `'${entry.name}' now holds surfaces this session did not open`);
			return { ok: true, targetId: entry.paneId };
		}
	}
	return { ok: true, targetId: entry.id };
}

/** Wait for a newly launched child to claim its staged launch token without failing the open on timeout or abort. */
async function awaitLaunchCheckIn(
	binding: TerminalBinding,
	sessionId: string,
	launchToken: string,
	disposeSignal: AbortSignal,
	signal: AbortSignal | undefined,
): Promise<TerminalResult<{ readonly session?: string; readonly note?: string }>> {
	if (binding.awaitLaunch === undefined) return { ok: true };
	const waitAbort = new AbortController();
	const onAbort = (): void => waitAbort.abort();
	if (disposeSignal.aborted || signal?.aborted) waitAbort.abort();
	else {
		disposeSignal.addEventListener("abort", onAbort, { once: true });
		signal?.addEventListener("abort", onAbort, { once: true });
	}
	let child: string | null = null;
	try {
		child = await binding.awaitLaunch(sessionId, launchToken, LAUNCH_CHECK_IN_MS, waitAbort.signal);
	} catch {
		// Failing to observe check-in never turns an opened surface into a failed launch.
		child = null;
	} finally {
		disposeSignal.removeEventListener("abort", onAbort);
		signal?.removeEventListener("abort", onAbort);
	}
	if (disposeSignal.aborted) return failure("unavailable", "the session this terminal host served has ended");
	if (child !== null) return { ok: true, session: child };
	return {
		ok: true,
		note: signal?.aborted
			? "stopped waiting for the new session to check in; the agents list action shows it as a child once it does"
			: `the new session has not checked in after ${LAUNCH_CHECK_IN_MS / 1000} s; the agents list action shows it as a child once it does`,
	};
}

export function createTerminalHost(options: TerminalHostOptions): TerminalHost {
	const surfaceUnavailable = options.surface === "tui" ? null : SURFACE_UNAVAILABLE[options.surface];
	const registry = new TerminalRegistry();
	const listeners = new Set<() => void>();
	const disposeAbort = new AbortController();
	let bound: Promise<TerminalBinding | { readonly unavailable: string }> | null = null;
	let stopEvents: (() => void) | null = null;
	let watching: Promise<TerminalResult> | null = null;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let legacy = false;
	let legacySeq = 0;
	let legacyAppliedSeq = 0;
	let eventsBroken = false;
	let disposed = false;
	/** This PanCode's own tab and pane as of the last list; null before it. */
	let listedSelf: TerminalBinding["self"] | null = null;

	const notifyListeners = (): void => {
		for (const listener of listeners) listener();
	};

	const bind = async (): Promise<TerminalResult<{ binding: TerminalBinding; client: PantermClient }>> => {
		if (surfaceUnavailable !== null) return failure("unavailable", surfaceUnavailable);
		if (disposed) return failure("unavailable", "the session this terminal host served has ended");
		bound ??= (options.bind ?? (async () => (await import("./terminal-binding.js")).bindTerminal()))().catch(
			(error: unknown) => ({
				unavailable: `window control did not load: ${error instanceof Error ? error.message : String(error)}`,
			}),
		);
		const binding = await bound;
		if ("unavailable" in binding) return failure("unavailable", binding.unavailable);
		if (binding.client === null) return failure("unavailable", NO_CLIENT);
		return { ok: true, binding, client: binding.client };
	};

	const scheduleRetry = (why?: PantermControlFailure | null): void => {
		if (disposed || retry || isPermanentChannelFailure(why)) return;
		retry = setTimeout(() => {
			retry = undefined;
			if (!disposed && !watching) void snapshot();
		}, 1000);
		retry.unref();
	};

	const watchLegacy = (client: PantermClient): void => {
		if (stopEvents !== null || eventsBroken || disposed) return;
		stopEvents = client.subscribe(
			(event) => {
				registry.apply(event);
				notifyListeners();
			},
			(ended) => {
				stopEvents = null;
				// A stream PanTerm refused or that is gone stays off; a transient drop reconnects automatically.
				if (isPermanentChannelFailure(ended)) {
					eventsBroken = true;
					return;
				}
				watching = null;
				scheduleRetry(ended);
			},
		);
	};

	const connectWindow = async (client: PantermClient, self: TerminalBinding["self"]): Promise<TerminalResult> => {
		if (legacy || !client.watch) {
			legacy = true;
			return { ok: true };
		}
		const reconnect = (why?: PantermControlFailure): void => {
			watching = null;
			listedSelf = null;
			stopEvents = null;
			scheduleRetry(why);
		};
		const result = await client.watch((surfaces) => {
			if (disposed) return;
			registry.reconcile(surfaces);
			listedSelf = self;
			notifyListeners();
		}, reconnect);
		if (!result.ok) {
			if (unknownPantermRequest(result)) {
				legacy = true;
				return { ok: true };
			}
			reconnect(result);
			return result;
		}
		if (disposed) result.unsubscribe();
		else stopEvents = result.unsubscribe;
		return { ok: true };
	};

	const snapshot = async (): Promise<TerminalResult<{ snapshot: TerminalSnapshot }>> => {
		const bound = await bind();
		if (!bound.ok) return bound;
		watching ??= connectWindow(bound.client, bound.binding.self);
		const connected = await watching;
		if (!connected.ok) return connected;
		if (legacy) {
			watchLegacy(bound.client);
			const seq = ++legacySeq;
			const listed = await bound.client.list();
			if (!listed.ok) return listed;
			if (seq > legacyAppliedSeq) {
				legacyAppliedSeq = seq;
				registry.reconcile(listed.surfaces);
				listedSelf = bound.binding.self;
				notifyListeners();
			}
		}
		if (disposed || !listedSelf) return failure("unavailable", "window watch ended");
		return {
			ok: true,
			snapshot: registry.snapshot(options.sessionId(), bound.binding.self.paneId, bound.binding.self.tabId),
		};
	};

	// Control replies and watch batches travel on separate connections. Either can arrive first.
	const waitForPane = (id: string, tabId?: string, place?: PantermWindowSurface["place"]): Promise<boolean> =>
		new Promise((resolve) => {
			const finish = (found: boolean): void => {
				clearTimeout(timer);
				listeners.delete(check);
				disposeAbort.signal.removeEventListener("abort", check);
				resolve(found);
			};
			const check = (): void => {
				if (disposed || registry.hasPane(id, tabId, place)) finish(!disposed);
			};
			const timer = setTimeout(() => finish(false), 5000);
			listeners.add(check);
			disposeAbort.signal.addEventListener("abort", check);
			check();
		});

	const launchSurface = async (
		plan: TerminalOpenPlan,
		signal?: AbortSignal,
	): Promise<TerminalResult<TerminalOpened>> => {
		const callerAborted = (): boolean => signal?.aborted === true;
		const bound = await bind();
		if (!bound.ok) return bound;
		if (callerAborted()) return failure("failed", "aborted before opening surface");
		const { binding, client } = bound;
		const sessionId = options.sessionId();
		if (sessionId === null || !isSafeId(sessionId))
			return failure("refused", "this PanCode has no addressable session yet, so nothing it opened could be owned");
		const nameProblem = terminalNameProblem(plan.name);
		if (nameProblem !== null) return failure("refused", nameProblem);
		if (plan.hidden && plan.kind === "panos") return failure("refused", "a PanCode session cannot be hidden");
		const listed = await snapshot();
		if (!listed.ok) return listed;
		const taskBoard = plan.kind === "dashboard" && plan.where === "float";
		const self = listed.snapshot.find("self");
		const target = plan.nearId ?? (plan.where === "float" ? self?.tabId : self?.paneId);
		if (plan.where !== "tab" && !target)
			return failure("refused", "this PanCode does not know its own pane, so name a surface with near");
		const placement: PantermPlacement =
			plan.where === "tab"
				? { where: plan.hidden ? "parked" : "tab" }
				: plan.where === "float"
					? { where: "float", target: target ?? "", rect: DEFAULT_FLOAT_RECT }
					: { where: plan.where, target: target ?? "", ...(plan.ratio !== undefined ? { ratio: plan.ratio } : {}) };
		if (taskBoard && placement.where === "float") {
			const existing = listed.snapshot.entries.find((e) => e.owned && e.taskBoard && !e.exited);
			if (existing) {
				let entry = existing;
				if (existing.hidden || existing.tabId !== placement.target || existing.place !== "float") {
					const moved = await move(existing, placement);
					if (!moved.ok) return moved;
					const refreshed = await snapshot();
					const updated = refreshed.ok
						? refreshed.snapshot.entries.find((item) => item.paneId === existing.paneId)
						: undefined;
					if (updated) entry = updated;
				}
				return { ok: true, entry, note: "The task board was already open." };
			}
		}
		const probed = plan.remote !== undefined ? await probeHostSession(plan.remote, options.probeHostTab) : null;
		if (probed !== null && !probed.ok) return failure("refused", probed.error);
		// tmux would attach to the running session and drop the launch token; its Panos takes the task by mail.
		if (plan.remote !== undefined && probed?.state === "exists" && plan.task?.trim())
			return failure(
				"refused",
				`pc-${plan.remote.name} already runs on ${plan.remote.endpoint.id}; send it the task with agents assign`,
			);
		const hostSessionExists = probed?.state === "exists";
		const built = await programFor(plan, binding, sessionId, options.mintWorkerControlToken, hostSessionExists);
		if (!built.ok) return built;
		if (disposed || callerAborted() || sessionId !== options.sessionId())
			return failure("failed", "session changed before opening surface");
		const { program } = built;
		// A custom tab title masks the live task title sent by OSC 0.
		const live = plan.remote === undefined && (plan.kind === "worker-view" || (plan.kind === "panos" && !plan.task));
		const title = live ? "" : program.title;
		const ref = plan.run ?? plan.session ?? (plan.kind === "dashboard" ? sessionId : undefined);
		const launch = {
			cwd: program.cwd,
			tag: terminalTag(sessionId, plan.kind, plan.name),
			program: program.program,
			args: program.args,
			...(program.env !== undefined ? { env: program.env } : {}),
		};
		const launched = {
			kind: plan.kind,
			cwd: plan.cwd,
			taskBoard,
			...(plan.kind === "worker-view" && plan.run !== undefined ? { run: plan.run } : {}),
		};
		let paneId: string;
		const placed =
			client.place && !legacy
				? await client.place({
						...placement,
						source: "new",
						focus: false,
						launch: {
							...launch,
							...(plan.where === "tab" ? { title } : {}),
							...(ref ? { ref } : {}),
						},
					})
				: null;
		if (placed && !placed.ok && !unknownPantermRequest(placed)) return placed;
		if (placed?.ok) {
			paneId = placed.paneId;
		} else if (plan.where === "float") {
			return failure("refused", "this window does not support floating panes");
		} else if (plan.where === "tab") {
			const opened = await client.open({
				...launch,
				title,
				...(plan.hidden === true ? { hidden: true } : {}),
			});
			if (!opened.ok) return opened;
			paneId = opened.paneId;
		} else {
			const split = await client.split({
				...launch,
				direction: plan.where,
				...(target ? { target } : {}),
				...(plan.ratio !== undefined ? { ratio: plan.ratio } : {}),
			});
			if (!split.ok) return split;
			paneId = split.paneId;
		}
		if (!legacy && !(await waitForPane(paneId)))
			return failure("failed", `'${plan.name}' opened but was not reported by the window`);
		if (legacy) legacyAppliedSeq = ++legacySeq;
		registry.markOpened(launched, paneId);
		if (taskBoard) notifyListeners();
		// PanTerm selects what it opens in the strip; the operator's keyboard stays with this PanCode, as worker lane tabs do.
		const home = binding.self.paneId ?? binding.self.tabId;
		if (!placed?.ok && home !== null && plan.hidden !== true) await client.focus(home);
		// The child is listed before it claims its launch; until then this session's own mail host calls it foreign.
		let session: string | undefined;
		let note = built.note;
		if (built.launchToken !== undefined && binding.awaitLaunch !== undefined) {
			const checkedIn = await awaitLaunchCheckIn(binding, sessionId, built.launchToken, disposeAbort.signal, signal);
			if (!checkedIn.ok) return checkedIn;
			session = checkedIn.session;
			if (checkedIn.note !== undefined) note = checkedIn.note;
		}
		const refreshed = await snapshot();
		const entry = refreshed.ok ? refreshed.snapshot.entries.find((item) => item.paneId === paneId) : undefined;
		if (entry === undefined)
			return failure(
				"failed",
				`'${plan.name}' opened but the PanCode window no longer lists it; its program may have exited`,
			);
		return {
			ok: true,
			entry,
			...(built.taskId !== undefined ? { taskId: built.taskId } : {}),
			...(session !== undefined ? { session } : {}),
			...(note !== undefined ? { note } : {}),
			...(probed?.ok ? { hostSession: HOST_SESSION[probed.state] } : {}),
		};
	};

	let openingBoard: Promise<TerminalResult<TerminalOpened>> | null = null;
	const open: TerminalHost["open"] = (plan, signal) => {
		if (plan.kind !== "dashboard" || plan.where !== "float") return launchSurface(plan, signal);
		openingBoard ??= launchSurface(plan, signal).finally(() => {
			openingBoard = null;
		});
		return openingBoard;
	};

	const act = async (call: (client: PantermClient) => Promise<PantermControlResult>): Promise<TerminalResult> => {
		const bound = await bind();
		if (!bound.ok) return bound;
		return await call(bound.client);
	};
	const close = async (entry: TerminalEntry): Promise<TerminalResult> => {
		const bound = await bind();
		if (!bound.ok) return bound;
		const target = resolveCloseTarget(
			entry,
			registry.snapshot(options.sessionId(), bound.binding.self.paneId, bound.binding.self.tabId),
		);
		if (!target.ok) return target;
		const closed = await bound.client.close(target.targetId);
		if (closed.ok && legacy) registry.forget(target.targetId);
		return closed;
	};
	/** A request only a tab takes. `moved` says where the tab went, for a window whose events are not heard. */
	const onTab = async (
		entry: TerminalEntry,
		verb: "title" | "hide" | "show",
		call: (client: PantermClient) => Promise<PantermControlResult>,
	): Promise<TerminalResult> => {
		if (entry.kind !== "tab")
			return failure(
				"refused",
				`'${entry.name}' is a pane; only a tab ${verb === "title" ? "has a title" : "is hidden or shown"}`,
			);
		const result = await act(call);
		if (result.ok && legacy && verb !== "title") {
			registry.apply({ type: verb === "hide" ? "hidden" : "shown", id: entry.id });
			notifyListeners();
		}
		return result;
	};

	const move: TerminalHost["move"] = async (entry, placement) => {
		const pane = paneOf(entry);
		if (!pane.ok) return pane;
		if (placement.where === "parked" && (entry.self || entry.reportedKind === "panos" || entry.launch === "panos"))
			return failure("refused", "a PanCode session cannot be hidden");
		return act(async (client) => {
			if (!client.place || legacy) return failure("refused", "this window does not support moving panes");
			const moved = await client.place({ ...placement, source: pane.paneId, focus: false });
			if (!moved.ok) return moved;
			const place = placement.where === "parked" || placement.where === "float" ? placement.where : "tile";
			if (!(await waitForPane(pane.paneId, moved.tabId, place)))
				return failure("failed", "the window did not confirm the pane's new placement");
			return { ok: true };
		});
	};
	return {
		surfaceUnavailable,
		snapshot,
		open,
		move,
		async launchPancode(request, signal) {
			const listed = await snapshot();
			if (!listed.ok) return listed;
			const near = request.near === undefined ? undefined : listed.snapshot.find(request.near);
			if (request.near !== undefined && near === undefined)
				return failure("refused", `no surface is named '${request.near}'`);
			const name = request.name ?? freeTerminalName(listed.snapshot, "panos");
			if (listed.snapshot.find(name) !== undefined) return failure("refused", `'${name}' already names a surface`);
			return await open(
				{
					name,
					kind: "panos",
					where: request.where ?? "tab",
					cwd: request.cwd,
					...(near !== undefined ? { nearId: near.paneId ?? near.id } : {}),
					...(request.title !== undefined ? { title: request.title } : {}),
					...(request.task !== undefined ? { task: request.task } : {}),
					...(request.args !== undefined ? { args: request.args } : {}),
				},
				signal,
			);
		},
		close,
		async closeOwned() {
			const bound = await bind();
			if (!bound.ok) return bound;
			const listed = await snapshot();
			if (!listed.ok) return listed;
			const owned = listed.snapshot.entries.filter((entry) => entry.owned);
			const closedTabs = new Set<string>();
			const closed: string[] = [];
			const failed: Array<{ name: string; error: string }> = [];
			// Tabs first: a tab takes its panes with it, unless it also holds a pane this session did not open.
			for (const entry of [
				...owned.filter((item) => item.kind === "tab"),
				...owned.filter((item) => item.kind === "pane"),
			]) {
				if (entry.kind === "pane" && closedTabs.has(entry.tabId)) {
					closed.push(entry.name);
					continue;
				}
				if (entry.kind === "tab" && entry.hasForeignPanes) {
					// Never close an operator's pane inside an owned tab; close only the owned pane when one is absorbed.
					if (entry.paneId === null) continue;
					const result = await bound.client.close(entry.paneId);
					if (result.ok) {
						if (legacy) registry.forget(entry.paneId);
						closed.push(entry.name);
					} else failed.push({ name: entry.name, error: result.error });
					continue;
				}
				const result = await close(entry);
				if (result.ok) {
					closed.push(entry.name);
					if (entry.kind === "tab") closedTabs.add(entry.id);
				} else failed.push({ name: entry.name, error: result.error });
			}
			return { ok: true, closed, failed };
		},
		focus: (entry) => act((client) => client.focus(entry.paneId ?? entry.id)),
		async layout() {
			const bound = await bind();
			if (!bound.ok) return bound;
			return await bound.client.layout();
		},
		hide: (entry) => onTab(entry, "hide", (client) => client.hide(entry.id)),
		show: (entry) => onTab(entry, "show", (client) => client.show(entry.id)),
		title: (entry, text) => onTab(entry, "title", (client) => client.title(entry.id, text)),
		async resize(entry, ratio) {
			const pane = paneOf(entry);
			return pane.ok ? await act((client) => client.resize(pane.paneId, ratio)) : pane;
		},
		async send(entry, text) {
			const bound = await bind();
			if (!bound.ok) return bound;
			const pane = paneOf(entry);
			return pane.ok ? await bound.client.send(pane.paneId, text) : pane;
		},
		current: () =>
			listedSelf === null ? null : registry.snapshot(options.sessionId(), listedSelf.paneId, listedSelf.tabId),
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose() {
			if (disposed) return;
			if (listedSelf && bound) {
				const { paneId, tabId } = listedSelf;
				const views = registry
					.snapshot(options.sessionId(), paneId, tabId)
					.entries.filter(
						(entry) =>
							entry.openedHere &&
							entry.launch &&
							(TERMINAL_VIEW_KINDS.has(entry.launch) || entry.launch === "worker-view") &&
							!entry.exited,
					);
				// Never close a container: a command may now share it. The views also follow the owner across crashes.
				void bound.then((binding) => {
					if ("unavailable" in binding) return;
					for (const view of views) if (view.paneId) void binding.client?.close(view.paneId);
				});
			}
			disposed = true;
			clearTimeout(retry);
			disposeAbort.abort();
			stopEvents?.();
			stopEvents = null;
			listeners.clear();
		},
	};
}
