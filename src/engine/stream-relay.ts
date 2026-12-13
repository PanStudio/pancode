// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One relay for every model call (#39). A call used to pass through a nest of wrappers that each made a new stream,
 * started their own pump, copied every event and turned a throw into an error of their own. The relay runs one pump
 * over the source and hands each event to named stages instead. Stages keep today's nesting: `stages[0]` is the
 * outermost wrapper, option hooks run outer to inner before the call opens, and event, terminal and throw hooks run
 * inner to outer, so every stage sees what the wrapper in its place saw.
 *
 * Retries restart a whole attempt and stay outside the relay; `retryOnce` is the one shape they share.
 */
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Model,
	StreamOptions,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { zeroUsage } from "./types.js";

/** Where a throw left the call: before the source stream existed, or while it ran. */
export type RelayPhase = "open" | "stream";

/** What a stage may do to the call beyond the event it is handed. */
export interface RelayControl {
	/**
	 * The caller's signal joined with the relay's own, aborted once any stage settles the call. A stage that can settle
	 * puts it on the options it hands inward, as the wrappers that joined their own controllers did.
	 */
	readonly signal: AbortSignal;
	/** The caller's signal as the relay received it. */
	readonly callerSignal: AbortSignal | undefined;
	/** Whether the call already ended. */
	readonly settled: boolean;
	/**
	 * End the call now with this message (idle, tool-argument, worker-limit and malformed-tool stops). Stages outside
	 * the calling one still see it as an error event; stages inside it and the source see nothing more, and the source
	 * is aborted after the message is delivered.
	 */
	settle(message: AssistantMessage): void;
}

/** One wrapper's behaviour, by hook. Every hook is optional; a stage with none is a no-op. */
export interface RelayStage {
	readonly name: string;
	/** Reshape the options before the call opens; may settle the call, which then never opens. */
	options?(options: StreamOptions | undefined, ctl: RelayControl): StreamOptions | undefined;
	/** Map one event: return it, a replacement, several events, or null to drop it. */
	event?(
		event: AssistantMessageEvent,
		ctl: RelayControl,
	): AssistantMessageEvent | readonly AssistantMessageEvent[] | null;
	/**
	 * Annotate or replace a terminal message: the message of a `done` or `error` event this stage just passed on
	 * (`via: "event"`, after its `event` hook), the source's `result()` when the source ended without one
	 * (`via: "result"`), or the message an outer stage settled the call with before a terminal reached this stage
	 * (`via: "settled"`). Mutating the message in place and returning nothing is allowed, as the wrappers did.
	 */
	terminal?(
		message: AssistantMessage,
		via: "event" | "result" | "settled",
		ctl: RelayControl,
	): AssistantMessage | undefined;
	/**
	 * A throw inside this stage's reach: in `open` while the source was being opened (dispatch threw, or an inner
	 * stage's option hook did), in `stream` while it ran. Return `false` where the wrapper had no catch for that phase,
	 * so the throw passes outward; otherwise the stage catches it: return a replacement for `base` or decorate `base`
	 * in place. The caught message then reaches the stages outside this one as an error event.
	 */
	thrown?(base: AssistantMessage, phase: RelayPhase): AssistantMessage | false | undefined;
	/** Release timers and listeners once the call ended, however it ended. */
	dispose?(): void;
}

function isTerminal(event: AssistantMessageEvent): event is Extract<AssistantMessageEvent, { type: "done" | "error" }> {
	return event.type === "done" || event.type === "error";
}

function errorEvent(message: AssistantMessage): AssistantMessageEvent {
	return { type: "error", reason: message.stopReason === "aborted" ? "aborted" : "error", error: message };
}

/**
 * Open one call through `open` and relay its events through `stages` (`stages[0]` outermost; falsy entries are stages
 * that do not apply to this call). `open` runs synchronously inside this call, as the nest's dispatch did.
 */
export function relayStream<O extends StreamOptions>(
	model: Model<Api>,
	options: O | undefined,
	open: (options: O | undefined) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
	stages: ReadonlyArray<RelayStage | null | undefined | false>,
): AssistantMessageEventStream {
	const active = stages.filter((stage): stage is RelayStage => Boolean(stage));
	const innermost = active.length - 1;
	const output = createAssistantMessageEventStream();
	const controller = new AbortController();
	const callerSignal = options?.signal;
	const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
	let finished = false;
	let disposed = false;

	const dispose = (): void => {
		if (disposed) return;
		disposed = true;
		for (const stage of active) stage.dispose?.();
	};
	const end = (message?: AssistantMessage): void => {
		if (finished) return;
		finished = true;
		output.end(message);
		dispose();
	};
	const push = (event: AssistantMessageEvent): void => {
		if (finished) return;
		output.push(event);
		// The terminal event settled the result; later source events would be dropped by the output anyway.
		if (isTerminal(event)) end();
	};
	const terminalized = new Set<number>();
	const withTerminal = (
		index: number,
		stage: RelayStage,
		ctl: RelayControl,
		event: AssistantMessageEvent,
	): AssistantMessageEvent => {
		if (!stage.terminal || !isTerminal(event)) return event;
		const message = event.type === "done" ? event.message : event.error;
		terminalized.add(index);
		const replaced = stage.terminal(message, "event", ctl);
		if (replaced === undefined || replaced === message) return event;
		return event.type === "done" ? { ...event, message: replaced } : { ...event, error: replaced };
	};
	/** The stage whose hook is running, so a throw is caught where its wrapper would have caught it. */
	let running = innermost;
	const passOne = (event: AssistantMessageEvent, from: number): void => {
		if (finished) return;
		let index = from;
		while (index >= 0) {
			const stage = active[index] as RelayStage;
			if (stage.event || stage.terminal) break;
			index -= 1;
		}
		if (index < 0) {
			running = innermost;
			push(event);
			return;
		}
		const stage = active[index] as RelayStage;
		const ctl = controls[index] as RelayControl;
		running = index;
		const produced = stage.event ? stage.event(event, ctl) : event;
		if (finished) return;
		if (produced === null) return;
		if (Array.isArray(produced)) {
			for (const item of produced as readonly AssistantMessageEvent[]) {
				running = index;
				const finalized = withTerminal(index, stage, ctl, item);
				if (finished) return;
				passOne(finalized, index - 1);
				if (finished) return;
			}
			return;
		}
		const finalized = withTerminal(index, stage, ctl, produced as AssistantMessageEvent);
		if (finished) return;
		passOne(finalized, index - 1);
	};
	/** Carry events from stage `from` outward and on to the caller, depth-first per emitted item. */
	const pass = (events: readonly AssistantMessageEvent[], from: number): void => {
		for (const event of events) {
			passOne(event, from);
			if (finished) return;
		}
		running = innermost;
	};
	/** End the call with `message`, delivered as an error event to the stages from `from` outward. */
	const deliver = (message: AssistantMessage, from: number): void => {
		pass([errorEvent(message)], from);
		// A stage that dropped the error must not leave the caller waiting on a stream nobody ends.
		end(message);
	};
	const fail = (cause: unknown, phase: RelayPhase, from: number): void => {
		if (finished) return;
		// A cancelled call often dies with a plain network error, so the caller's own signal decides too.
		const aborted = (cause instanceof Error && cause.name === "AbortError") || callerSignal?.aborted === true;
		const base: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage(),
			stopReason: aborted ? "aborted" : "error",
			errorMessage: cause instanceof Error ? cause.message : String(cause),
			timestamp: Date.now(),
		};
		try {
			for (let index = from; index >= 0; index -= 1) {
				const stage = active[index] as RelayStage;
				if (!stage.thrown) continue;
				running = index;
				const caught = stage.thrown(base, phase);
				if (caught === false) continue;
				deliver(caught ?? base, index - 1);
				return;
			}
			deliver(base, -1);
		} catch {
			// A stage that throws while handling a throw still ends the call, with the first cause.
			end(base);
		}
	};
	const control = (index: number): RelayControl => ({
		signal,
		callerSignal,
		get settled() {
			return finished;
		},
		settle(message: AssistantMessage) {
			if (finished) return;
			let settled = message;
			for (let inner = innermost; inner > index; inner -= 1) {
				if (terminalized.has(inner)) continue;
				const stage = active[inner] as RelayStage;
				if (!stage.terminal) continue;
				terminalized.add(inner);
				try {
					settled = stage.terminal(settled, "settled", controls[inner] as RelayControl) ?? settled;
				} catch {
					// An inner observer that throws during early settlement must not prevent the call from ending.
				}
				if (finished) return;
			}
			deliver(settled, index - 1);
			controller.abort(new Error(settled.errorMessage ?? "stream settled"));
		},
	});
	const controls = active.map((_, index) => control(index));

	let shaped: StreamOptions | undefined = options;
	for (let index = 0; index < active.length; index += 1) {
		const hook = (active[index] as RelayStage).options;
		if (!hook) continue;
		try {
			shaped = hook.call(active[index], shaped, controls[index] as RelayControl);
		} catch (cause) {
			// A wrapper reshaped its options outside its own catch, so the stage outside it catches.
			fail(cause, "open", index - 1);
			return output;
		}
		if (finished) return output;
	}
	let opened: AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
	try {
		opened = open(shaped as O | undefined);
	} catch (cause) {
		fail(cause, "open", innermost);
		return output;
	}
	void (async () => {
		let source: AssistantMessageEventStream;
		try {
			source = await opened;
		} catch (cause) {
			fail(cause, "open", innermost);
			return;
		}
		if (finished) return;
		try {
			for await (const event of source) {
				if (finished) return;
				pass([event], innermost);
				if (finished) return;
			}
			const result = await source.result();
			if (finished) return;
			let message = result;
			for (let index = innermost; index >= 0; index -= 1) {
				const stage = active[index] as RelayStage;
				if (!stage.terminal) continue;
				running = index;
				message = stage.terminal(message, "result", controls[index] as RelayControl) ?? message;
				if (finished) return;
			}
			end(message);
		} catch (cause) {
			fail(cause, "stream", running);
		}
	})();
	return output;
}

/** How a retry beyond `decide` and `again` behaves; every hook is optional. */
export interface RetryHooks<R> {
	/** A first attempt that threw instead of ending: a reason retries, null ends through `failed`. */
	thrown?(cause: unknown): R | null;
	/** Events the caller sees between the attempts, such as the end of a block the first attempt left open. */
	between?(reason: R): readonly AssistantMessageEvent[];
	/** Each non-start event of the second attempt on its way out; null drops it. */
	second?(event: AssistantMessageEvent): AssistantMessageEvent | null;
	/**
	 * The terminal message when an attempt throws without a retry (`attempt`), when `again` throws (`again`, with the
	 * deciding event) or when an attempt ends without a terminal event (`unended`). Undefined keeps the default: an
	 * attempt that threw or ended ends the output with its own `result()`, and a failed `again` forwards the deciding
	 * event and keeps reading the first attempt.
	 */
	failed?(
		cause: unknown,
		phase: "attempt" | "again" | "unended",
		event?: AssistantMessageEvent,
	): AssistantMessage | undefined;
}

/**
 * Give a call one more whole attempt (#39). `decide` reads each first-attempt event before it is forwarded, with
 * whether a non-start event already reached the caller; a reason drops that event, ends the first attempt and asks
 * `again` for the second, and null forwards it. `decide` is consulted until `again` has been asked once. `start`
 * events are held until the attempt's next event, so the caller sees exactly one start: a retried attempt replaces a
 * start it never forwarded, and a second attempt's start is dropped once one went out. `again` returning null forwards
 * the deciding event and keeps reading the first attempt.
 */
export function retryOnce<R>(
	first: AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
	decide: (event: AssistantMessageEvent, forwarded: boolean) => R | null,
	again: (reason: R) => AssistantMessageEventStream | null | Promise<AssistantMessageEventStream | null>,
	hooks: RetryHooks<R> = {},
): AssistantMessageEventStream {
	const output = createAssistantMessageEventStream();
	void (async () => {
		let source: AssistantMessageEventStream | undefined;
		let held: AssistantMessageEvent[] = [];
		let started = false;
		let forwarded = false;
		let spent = false;
		let second = false;
		let terminal = false;
		const flush = (): void => {
			for (const start of held) output.push(start);
			if (held.length > 0) started = true;
			held = [];
		};
		const forward = (event: AssistantMessageEvent): void => {
			flush();
			if (event.type === "start") started = true;
			if (isTerminal(event)) terminal = true;
			output.push(event);
		};
		const failWith = (message: AssistantMessage): void => {
			flush();
			output.push(errorEvent(message));
			output.end(message);
		};
		const settle = async (cause: unknown, phase: "attempt" | "unended"): Promise<void> => {
			const message = hooks.failed?.(cause, phase);
			if (message) {
				failWith(message);
				return;
			}
			if (phase === "unended") flush();
			output.end(await source?.result().catch(() => undefined));
		};
		const runSecond = async (next: AssistantMessageEventStream): Promise<void> => {
			second = true;
			source = next;
			terminal = false;
			for await (const event of next) {
				if (event.type === "start") {
					held = [];
					if (!started) forward(event);
					continue;
				}
				const mapped = hooks.second ? hooks.second(event) : event;
				if (mapped) forward(mapped);
			}
			if (!terminal) await settle(new Error("stream ended without a done or error event"), "unended");
			else output.end(await next.result());
		};
		/** True when the second attempt took the call over or a failure ended it. */
		const retry = async (reason: R, deciding?: AssistantMessageEvent): Promise<boolean> => {
			spent = true;
			let next: AssistantMessageEventStream | null;
			try {
				next = await again(reason);
			} catch (cause) {
				const message = hooks.failed?.(cause, "again", deciding);
				if (!message) return false;
				failWith(message);
				return true;
			}
			if (next === null) return false;
			for (const event of hooks.between?.(reason) ?? []) forward(event);
			await runSecond(next);
			return true;
		};
		const retryThrown = async (cause: unknown): Promise<boolean> => {
			if (second || spent) return false;
			const reason = hooks.thrown?.(cause) ?? null;
			return reason !== null && (await retry(reason));
		};
		try {
			try {
				source = await first;
			} catch (cause) {
				if (!(await retryThrown(cause))) await settle(cause, "attempt");
				return;
			}
			for await (const event of source) {
				if (event.type === "start" && !forwarded) {
					held.push(event);
					continue;
				}
				const reason = spent ? null : decide(event, forwarded);
				if (reason !== null && (await retry(reason, event))) return;
				forwarded = true;
				forward(event);
			}
			if (!terminal) await settle(new Error("stream ended without a done or error event"), "unended");
			else output.end(await source.result());
		} catch (cause) {
			if (!(await retryThrown(cause))) await settle(cause, "attempt");
		}
	})();
	return output;
}
