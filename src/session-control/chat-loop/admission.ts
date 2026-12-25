// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { snapshotTurnConstraints } from "../../core/turn-constraints.js";
import type { ChatLoop, ChatSubmitOptions } from "../chat-loop.js";
import type { ChatLoopAdmissionState } from "../turn-state.js";
import type { ChatLoopScope } from "./scope.js";

/**
 * The submit admission: a tracked submit that records every run still going, behind a FIFO gate that admits one
 * submit at a time and opens the preparation window from the keystroke.
 */
export function createChatLoopAdmission(
	loop: Pick<ChatLoopScope, "deps" | "holdPrompt" | "hostRunContext" | "keepalive" | "prewarm" | "trackSubmit">,
	state: ChatLoopAdmissionState,
	submitInner: ChatLoop["submit"],
): { submitTracked: ChatLoop["submit"]; submit: ChatLoop["submit"] } {
	const { deps, holdPrompt, hostRunContext, keepalive, prewarm, trackSubmit } = loop;
	const runTracked = (
		text: string,
		options: ChatSubmitOptions | undefined,
		submitGenerationAtTicket: number | undefined,
	): Promise<void> => {
		// A public submit carries the serial it read at its ticket; an internal one is current from here.
		const operatorStopSerialAtTicket = options?.operatorStopSerialAtTicket ?? state.operatorStopSerial;
		const priorSubmitAtTicket = state.activeSubmit;
		const ticketSeq = ++state.submitSeq;
		const preparationToken = options?.machineTurn?.preparationToken;
		state.machinePreparation = preparationToken === undefined ? null : { token: preparationToken, runtime: null };
		return trackSubmit(() =>
			submitInner(text, {
				...options,
				operatorStopSerialAtTicket,
				priorSubmitAtTicket,
				ticketSeq,
				...(submitGenerationAtTicket === undefined ? {} : { submitGenerationAtTicket }),
			}).finally(() => {
				if (state.machinePreparation?.token === preparationToken) state.machinePreparation = null;
			}),
		);
	};
	/** An internal resubmit skips the gate below, never the window: its prompt left the queue and is not on the stream. */
	const submitTracked: ChatLoop["submit"] = (text, options) => {
		const release = holdPrompt();
		const onAdmitted = (): void => {
			release();
			options?.onAdmitted?.();
		};
		return runTracked(text, { ...options, onAdmitted }, undefined).finally(release);
	};

	// FIFO admission gate. Between entry and the start of its run a fresh
	// submit awaits the connection probe, auto-compaction, and the session prompt
	// compile; a second submit arriving in that window used to run the same
	// pipeline concurrently, skip the probe the first one was still awaiting,
	// append its user turn first, and leave the first to fail on the engine's
	// active-prompt invariant after its turn was already in the ledger. Each
	// submit now waits for the previous one to either own the stream or return,
	// then reads the turn phase again, so a prompt typed during boot lands
	// as the next steer or follow-up in the order it was typed. The gate is
	// released at admission, not settlement, so steering stays immediate.
	let admissionTail: Promise<void> | null = null;
	const submit: ChatLoop["submit"] = (text, options = {}) => {
		// Read at the ticket, before preparation or the gate can await: an Esc while this submit waits behind the gate
		// refuses its admission, and a detached queued batch goes back held. Pin `submitGeneration` when no `/new`
		// creation is in flight so a session switch during preparation or the FIFO wait cannot admit this prompt into
		// the new session; when `pendingCreate` is already running, let the prompt run in the session being created.
		const stopSerialAtTicket = state.operatorStopSerial;
		const hadPendingCreateAtTicket = (deps.session?.pendingCreate() ?? null) !== null;
		const submitGenerationAtTicket = hadPendingCreateAtTicket ? undefined : state.submitGeneration;
		const constraints = snapshotTurnConstraints(options.constraints);
		options = {
			...options,
			...(constraints === undefined ? {} : { constraints }),
			// Sent now off the queue, a worker's answer is still the worker's.
			...(options.queued?.workerResult === true ? { workerResult: true } : {}),
		};
		// Capture before admission can await. Internal resubmits inherit the
		// async scope; every independent public submit explicitly starts its own.
		const hostRun = options.hostRun === undefined ? undefined : structuredClone(options.hostRun);
		// The operator owns the slot from the keystroke, not from admission. The
		// prefix the pre-warm already pushed through stays in it either way, so
		// aborting here costs nothing and stops the real turn from queueing behind
		// a request nobody is waiting on.
		prewarm.cancel();
		// While a run streams this text becomes its steer or follow-up, and the run's keepalive stays its own.
		if (state.phase.kind !== "streaming") keepalive.cancel();
		const previous = admissionTail;
		let openGate: () => void = () => {};
		const ticket = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		admissionTail = ticket;
		const releaseTicket = (): void => {
			openGate();
			if (admissionTail === ticket) admissionTail = null;
		};
		// The window opens here, not at admission: the caller has already cleared
		// the editor and painted the prompt, and a submit that queues behind the
		// FIFO gate is still a prompt PanCode is holding. It closes once, at
		// whichever of admission and settlement comes first, so a refused probe
		// and a blocked overflow preflight close it as reliably as a turn that
		// reaches the stream.
		const release = holdPrompt();
		const start = async (): Promise<void> => {
			const { onPreparationVisible, ...submitOptions } = options;
			try {
				await onPreparationVisible?.();
			} catch {
				// A presentation observer cannot refuse a turn after the editor has
				// consumed it. The ordinary render path can recover on its next tick.
			}
			if (
				(options.isAdmissionCurrent?.() === false ||
					(submitGenerationAtTicket !== undefined && state.submitGeneration !== submitGenerationAtTicket)) &&
				options.queuedBatch === undefined &&
				options.queued === undefined
			) {
				releaseTicket();
				return;
			}
			return hostRunContext
				.run(hostRun, () =>
					runTracked(
						text,
						{
							...submitOptions,
							operatorStopSerialAtTicket: stopSerialAtTicket,
							onAdmitted: () => {
								releaseTicket();
								release();
								options.onAdmitted?.();
							},
						},
						submitGenerationAtTicket,
					),
				)
				.finally(releaseTicket);
		};
		const run = previous ? previous.then(start) : start();
		return run.finally(release);
	};
	return { submitTracked, submit };
}
