// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { errorText } from "../../../core/type-guards.js";
import type { McpClient, McpTeardownOutcome } from "../../../domains/mcp/index.js";
import { McpError } from "../../../domains/mcp/index.js";

/**
 * How long a remote server stays open with nobody using it. Longer than the five minutes an event job may wait
 * between two polls, so a polling job never finds its server closed.
 */
const MCP_REMOTE_IDLE_MS = 5.5 * 60_000;

/** One launch of a server. `ready` settles when it serves or has failed, `close` when its processes are gone; neither rejects. */
export interface McpLaunch {
	ready: Promise<void>;
	close(): Promise<McpTeardownOutcome>;
	killOnExit(): void;
}

/** A reload waits for tool calls alone; the idle sweep waits for every use, an open event stream included. */
type McpUse = "calls" | "others";

type McpConnection =
	| { kind: "down" }
	/** Starting and listing its tools, for `waiters` callers. `reason` is why the launch before it failed. */
	| { kind: "connecting"; launch: McpLaunch; waiters: number; reason: string | null }
	| ({ kind: "up"; launch: McpLaunch; client: McpClient; lastUsed: number; relist: Promise<void> | null } & Record<
			McpUse,
			number
	  >)
	/** Ending without a failure; the next use waits for the teardown and starts it again. */
	| { kind: "closing"; launch: McpLaunch }
	/** Shown with its reason until the next use starts it again. */
	| { kind: "failed"; launch: McpLaunch | null; reason: string; needsAuth: boolean }
	/** Its session no longer has this server, so it never starts again, whoever still holds it. */
	| { kind: "retired"; launch: McpLaunch | null };

type McpConnectionEvent =
	| { type: "start"; launch: McpLaunch }
	| { type: "want"; at: number }
	| { type: "cancel"; launch: McpLaunch }
	| { type: "ready"; launch: McpLaunch; client: McpClient; at: number }
	| { type: "use"; launch: McpLaunch; use: McpUse }
	| { type: "release"; launch: McpLaunch; use: McpUse; at: number }
	| { type: "relist"; launch: McpLaunch; relist: Promise<void> | null }
	| { type: "idle"; at: number }
	| { type: "fail"; launch: McpLaunch; error: unknown }
	| { type: "revoke"; reason: string }
	| { type: "retire" }
	| { type: "closed"; launch: McpLaunch };

/**
 * Fold one event into a server's connection. No caller that stops waiting, and no idle timer, may ever end a
 * connection another caller waits on or uses. Entering `closing`, `failed` or `retired` ends the launch; nothing else does.
 *
 * A refused event returns `prev` itself and is ignored without a notice, because whoever it concerns hears it
 * elsewhere: the caller that cancelled gets its abort, and a caller whose server is not up reads that from the state.
 */
function stepMcpConnection(prev: McpConnection, event: McpConnectionEvent): McpConnection {
	if (prev.kind === "retired") return prev;
	// The late word of an earlier launch says nothing about this one.
	if ("launch" in event && event.type !== "start" && (prev.kind === "down" || prev.launch !== event.launch)) return prev;
	switch (event.type) {
		case "start":
			// Refused while a launch lives or is being torn down: one server never has two process groups.
			return prev.kind === "down" || prev.kind === "failed"
				? { kind: "connecting", launch: event.launch, waiters: 0, reason: prev.kind === "failed" ? prev.reason : null }
				: prev;
		case "want":
			if (prev.kind === "connecting") return { ...prev, waiters: prev.waiters + 1 };
			return prev.kind === "up" ? { ...prev, lastUsed: event.at } : prev;
		case "cancel":
			// Once the server is up the cancelled caller holds nothing of it.
			if (prev.kind !== "connecting") return prev;
			return prev.waiters > 1 ? { ...prev, waiters: prev.waiters - 1 } : { kind: "closing", launch: prev.launch };
		case "ready": {
			// Refused once closing or failed: a server that answers after its end is not served.
			if (prev.kind !== "connecting") return prev;
			const { launch, client, at } = event;
			return { kind: "up", launch, client, calls: 0, others: 0, lastUsed: at, relist: null };
		}
		case "use":
			return prev.kind === "up" ? { ...prev, [event.use]: prev[event.use] + 1 } : prev;
		case "release":
			return prev.kind === "up" && prev[event.use] > 0
				? { ...prev, [event.use]: prev[event.use] - 1, lastUsed: event.at }
				: prev;
		case "relist":
			return prev.kind === "up" ? { ...prev, relist: event.relist } : prev;
		case "idle":
			return prev.kind === "up" && prev.calls + prev.others === 0 && event.at - prev.lastUsed >= MCP_REMOTE_IDLE_MS
				? { kind: "closing", launch: prev.launch }
				: prev;
		case "fail":
			// The first reason stands, and the end of a server PanCode is closing is no failure.
			if (prev.kind !== "connecting" && prev.kind !== "up") return prev;
			return {
				kind: "failed",
				launch: event.launch,
				reason: errorText(event.error),
				needsAuth: event.error instanceof McpError && event.error.code === "auth",
			};
		case "revoke":
			return {
				kind: "failed",
				launch: prev.kind === "down" ? null : prev.launch,
				reason: event.reason,
				needsAuth: false,
			};
		case "retire":
			return { kind: "retired", launch: prev.kind === "down" ? null : prev.launch };
		case "closed":
			return prev.kind === "failed" ? prev : { kind: "down" };
	}
}

/** The one owner of a server's connection: every reader asks it, and every change is an event sent to it. */
export interface McpConnectionOwner {
	now(): McpConnection;
	/** Whether it is starting or up, so a use that may not launch a server may still join it. */
	started(): boolean;
	/** The client of a server that is up. */
	client(): McpClient | null;
	/** Why its last launch failed, until one serves, or that it is retired. */
	failure(): string | null;
	send(event: McpConnectionEvent): void;
	/** Wait until the processes of a connection that has ended are gone; one in use is left alone. */
	ended(): Promise<void>;
	/** End the connection for good and wait until its processes are gone. */
	retire(): Promise<void>;
}

export function createMcpConnectionOwner(): McpConnectionOwner {
	let now: McpConnection = { kind: "down" };
	const send = (event: McpConnectionEvent): void => {
		const prev = now;
		now = stepMcpConnection(prev, event);
		if (now !== prev) void endedLaunch()?.close();
	};
	const endedLaunch = (): McpLaunch | null =>
		now.kind === "closing" || now.kind === "failed" || now.kind === "retired" ? now.launch : null;
	const ended = async (): Promise<void> => {
		const launch = endedLaunch();
		await launch?.close();
		await launch?.ready;
	};
	return {
		now: () => now,
		started: () => now.kind === "connecting" || now.kind === "up",
		client: () => (now.kind === "up" ? now.client : null),
		failure() {
			if (now.kind === "retired") return "a reload or the end of its session closed it";
			return now.kind === "failed" || now.kind === "connecting" ? now.reason : null;
		},
		send,
		ended,
		retire() {
			send({ type: "retire" });
			return ended();
		},
	};
}

/**
 * The client as everyone gets it: each request, and each event stream while it is open, counts as a use of its
 * launch, so no kind of use can be forgotten where it is made.
 */
export function countedMcpClient(client: McpClient, owner: McpConnectionOwner, launch: () => McpLaunch): McpClient {
	const using = async <T>(use: McpUse, work: Promise<T>): Promise<T> => {
		const held = launch();
		const before = owner.now();
		owner.send({ type: "use", launch: held, use });
		const counted = owner.now() !== before;
		try {
			return await work;
		} finally {
			if (counted) owner.send({ type: "release", launch: held, use, at: performance.now() });
		}
	};
	const request =
		<A extends unknown[], T>(run: (...args: A) => Promise<T>) =>
		(...args: A): Promise<T> =>
			using("others", run(...args));
	return {
		...client,
		get pid() {
			return client.pid;
		},
		listTools: request(client.listTools),
		callTool: (...args) => using("calls", client.callTool(...args)),
		listResources: request(client.listResources),
		readResource: request(client.readResource),
		listPrompts: request(client.listPrompts),
		getPrompt: request(client.getPrompt),
		complete: request(client.complete),
		listEvents: request(client.listEvents),
		pollEvents: request(client.pollEvents),
		streamEvents(...args) {
			const stream = client.streamEvents(...args);
			void using("others", stream.ended);
			return stream;
		},
		skills() {
			const skills = client.skills();
			if (skills === null) return null;
			return {
				...skills,
				listSkills: request(skills.listSkills),
				getSkill: request(skills.getSkill),
				readResource: request(skills.readResource),
				readDirectory: request(skills.readDirectory),
			};
		},
	};
}
