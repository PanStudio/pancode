// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Where a detachable worker on another host stands, as this process knows it. `transport.ts` owns the one instance and
 * acts on its moves; every reader asks the state.
 *
 * Must never: a run says its worker stopped while that worker still works on its host. Only the host's own answer that
 * the process is gone makes a stopped worker `dead`; a stop with any other answer, or none, ends `unknown`. And a lost
 * connection never stops a worker: it only leads to `reconnecting`.
 */
import type { SpawnedWorker, SpawnedWorkerResult } from "./worker-spawn.js";

/** Who ended the worker: this process, or this process after the host reported a silent worker. */
type RemoteStopSource = "request" | "stale";
/** `finished` and `dead` are proven, `never-started` was never admitted, `unknown` may still be running. */
type RemoteFate = "never-started" | "finished" | "dead" | "unknown";

export type RemoteWorkerState =
	/** The worker holds its model run until it is admitted, so it does no work here. */
	| { readonly phase: "launching" }
	| { readonly phase: "live"; readonly channel: SpawnedWorker }
	/** The link is down and the worker goes on alone. Frames for it wait in `held` until a dial attaches. */
	| {
			readonly phase: "reconnecting";
			readonly dialing: SpawnedWorker | null;
			readonly held: ReadonlyArray<unknown>;
	  }
	/** `fate` is null while the host has not answered. */
	| { readonly phase: "stopping"; readonly by: RemoteStopSource; readonly fate: RemoteFate | null }
	| { readonly phase: "settled"; readonly by: RemoteStopSource | null; readonly fate: RemoteFate };

export type RemoteWorkerEvent =
	/** The attested identity is on disk; the admit frame goes out next. */
	| { readonly type: "admitted"; readonly channel: SpawnedWorker }
	/** The channel or a dial ended without the worker's verified end. */
	| { readonly type: "link-lost" }
	| { readonly type: "dialing"; readonly channel: SpawnedWorker }
	| { readonly type: "attached" }
	| { readonly type: "hold"; readonly frame: unknown }
	| { readonly type: "stop"; readonly by: RemoteStopSource }
	/** What the host said about the process this side asked it to end. */
	| { readonly type: "host-answered"; readonly gone: boolean }
	/** Proof that needs no stop: verified final metadata, or an attach that found the process gone. */
	| { readonly type: "ended"; readonly fate: "finished" | "dead" }
	/** The run settles with what is known now. */
	| { readonly type: "settle" };

const MAX_HELD_FRAMES = 64;
/**
 * How long a host may take to answer one ssh call, a stop included. Above ssh's own 10 s connect timeout, so ssh
 * itself reports a host that does not answer; a call that shares a lost connection ends only here.
 */
export const SSH_ANSWER_BOUND_MS = 15_000;

/** The next state, or `state` itself when the event is refused, so a caller reads a refusal by identity. */
export function nextRemoteWorkerState(state: RemoteWorkerState, event: RemoteWorkerEvent): RemoteWorkerState {
	// The result is out. Late frames, drops, stops and answers change nothing and nobody is told.
	if (state.phase === "settled") return state;
	switch (event.type) {
		case "admitted":
			// Refused after a stop: the caller fails the admission, so the worker exits without a model call and the
			// run says it never started. A second admission is ignored.
			return state.phase === "launching" ? { phase: "live", channel: event.channel } : state;
		case "link-lost":
			if (state.phase === "live") return { phase: "reconnecting", dialing: null, held: [] };
			if (state.phase === "reconnecting" && state.dialing !== null) return { ...state, dialing: null };
			// Ignored: launching has no worker to reach again, and a stop ends its own channel.
			return state;
		case "dialing":
			// Ignored after a stop: the caller ends the dial it just made.
			return state.phase === "reconnecting" ? { ...state, dialing: event.channel } : state;
		case "attached":
			// The caller sends `held` on. Ignored without a dial, on every later frame, and after a stop.
			return state.phase === "reconnecting" && state.dialing !== null ? { phase: "live", channel: state.dialing } : state;
		case "hold":
			// Refused when full or not reconnecting: the sender is told the worker takes no input.
			return state.phase === "reconnecting" && state.held.length < MAX_HELD_FRAMES
				? { ...state, held: [...state.held, event.frame] }
				: state;
		case "stop":
			if (state.phase === "launching") return { phase: "stopping", by: event.by, fate: "never-started" };
			// The caller asks the host to end the process. A second stop is ignored: the first one is on its way.
			return state.phase === "stopping" ? state : { phase: "stopping", by: event.by, fate: null };
		case "host-answered":
			// Ignored unless a stop is waiting for it; the first answer stands.
			return state.phase === "stopping" && state.fate === null
				? { ...state, fate: event.gone ? "dead" : "unknown" }
				: state;
		case "ended":
			// Refused for a worker never admitted: it has no end to prove.
			if (state.phase === "launching" || (state.phase === "stopping" && state.fate === "never-started")) return state;
			return { phase: "settled", by: state.phase === "stopping" ? state.by : null, fate: event.fate };
		case "settle":
			if (state.phase === "launching") return { phase: "settled", by: null, fate: "never-started" };
			if (state.phase === "stopping") return { phase: "settled", by: state.by, fate: state.fate ?? "unknown" };
			// Given up without a stop: the worker works on alone until its own deadline.
			return { phase: "settled", by: null, fate: "unknown" };
	}
}

const FATE_WORDS: Record<RemoteFate, string> = {
	"never-started": "never started",
	finished: "had already finished",
	dead: "is confirmed stopped",
	unknown: "may still be running: its host did not confirm that it stopped",
};

/** What a settled run tells the person, the agent and the retry policy about its worker's end. */
export function remoteEndFacts(
	state: RemoteWorkerState,
	hostId: string,
): Pick<SpawnedWorkerResult, "remoteEnd" | "remoteCleanupIncomplete"> {
	if (state.phase !== "settled" || (state.by === null && state.fate !== "unknown")) return {};
	return {
		remoteEnd: `the worker on ${hostId} ${FATE_WORDS[state.fate]}`,
		...(state.fate === "unknown" ? { remoteCleanupIncomplete: true } : {}),
	};
}
