// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { snapshotTurnConstraints } from "../../core/turn-constraints.js";
import type { ChatLoop, ChatSubmitOptions } from "../chat-loop.js";
import type { ChatLoopAdmissionState } from "../turn-state.js";
import type { ChatLoopScope } from "./scope.js";
import { attachSubmitTicketMeta } from "./submit-turn.js";

/**
 * The submit admission: a tracked submit that records every run still going, behind a FIFO gate that admits one
 * submit at a time and opens the preparation window from the keystroke.
 */
export function createChatLoopAdmission(
	loop: Pick<
		ChatLoopScope,
		"deps" | "enterPreparation" | "hostRunContext" | "keepalive" | "leavePreparation" | "prewarm"
	>,
	state: ChatLoopAdmissionState,
	submitInner: ChatLoop["submit"],
	isStreaming: () => boolean,
): { submitTracked: ChatLoop["submit"]; submit: ChatLoop["submit"] } {
	const { deps, enterPreparation, hostRunContext, keepalive, leavePreparation, prewarm } = loop;
	// A steer or follow-up during a run is a submit that returns at once; the run stays active until the last tracked
	// submit settles, so the keepalive keeps the cached prefix warm while the run waits on its tools.
	let submitsInFlight = 0;
	const runTracked = (
		text: string,
		options: ChatSubmitOptions | undefined,
		submitGenerationAtTicket: number | undefined,
	): Promise<void> => {
		// A public submit carries the serial it read at its ticket; an internal one is current from here.
		const operatorStopSerialAtTicket = options?.operatorStopSerialAtTicket ?? state.operatorStopSerial;
		const priorSubmit = state.activeSubmit;
		const ticketSeq = ++state.submitSeq;
		const preparationToken = options?.machineTurn?.preparationToken;
		state.machinePreparation = preparationToken === undefined ? null : { token: preparationToken, runtime: null };
		// The flag brackets the whole submit, including the early returns an
		// admission failure takes, so a refused turn does not leave the pre-warm
		// believing a turn is still running.
		state.turnActive = true;
		submitsInFlight += 1;
		const innerOptions = attachSubmitTicketMeta(
			{ ...options, operatorStopSerialAtTicket, priorSubmitAtTicket: priorSubmit },
			{
				ticketSeq,
				...(submitGenerationAtTicket === undefined ? {} : { submitGenerationAtTicket }),
			},
		);
		const run = submitInner(text, innerOptions).finally(() => {
			if (state.machinePreparation?.token === preparationToken) state.machinePreparation = null;
			submitsInFlight -= 1;
			if (submitsInFlight > 0) return;
			state.turnActive = false;
			keepalive.cancel();
		});
		// A steer during a run is a submit that returns at once. Replacing the record with it forgot the
		// live run, so an interrupt's wait for the cancel to settle returned early and shutdown could stop the writer
		// under a persisting turn. The record covers every submit still going.
		state.activeSubmit = Promise.all([priorSubmit, run.catch(() => {})]).then(() => {});
		return run;
	};
	const submitTracked: ChatLoop["submit"] = (text, options) => runTracked(text, options, undefined);

	// FIFO admission gate. Between entry and `state.streaming = true` a fresh
	// submit awaits the connection probe, auto-compaction, and the session prompt
	// compile; a second submit arriving in that window used to run the same
	// pipeline concurrently, skip the probe the first one was still awaiting,
	// append its user turn first, and leave the first to fail on the engine's
	// active-prompt invariant after its turn was already in the ledger. Each
	// submit now waits for the previous one to either own the stream or return,
	// then re-evaluates `state.streaming`, so a prompt typed during boot lands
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
		options = { ...options, ...(constraints === undefined ? {} : { constraints }) };
		// Capture before admission can await. Internal resubmits inherit the
		// async scope; every independent public submit explicitly starts its own.
		const hostRun = options.hostRun === undefined ? undefined : structuredClone(options.hostRun);
		// The operator owns the slot from the keystroke, not from admission. The
		// prefix the pre-warm already pushed through stays in it either way, so
		// aborting here costs nothing and stops the real turn from queueing behind
		// a request nobody is waiting on.
		prewarm.cancel();
		// While a run streams this text becomes its steer or follow-up, and the run's keepalive stays its own.
		if (!isStreaming()) keepalive.cancel();
		const previous = admissionTail;
		let release: () => void = () => {};
		const ticket = new Promise<void>((resolve) => {
			release = resolve;
		});
		admissionTail = ticket;
		const releaseTicket = (): void => {
			release();
			if (admissionTail === ticket) admissionTail = null;
		};
		// The window opens here, not at admission: the caller has already cleared
		// the editor and painted the prompt, and a submit that queues behind the
		// FIFO gate is still a prompt PanCode is holding. It closes once, at
		// whichever of admission and settlement comes first, so a refused probe
		// and a blocked overflow preflight close it as reliably as a turn that
		// reaches the stream.
		enterPreparation();
		let leftPreparation = false;
		const leaveOnce = (): void => {
			if (leftPreparation) return;
			leftPreparation = true;
			leavePreparation();
		};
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
								leaveOnce();
								options.onAdmitted?.();
							},
						},
						submitGenerationAtTicket,
					),
				)
				.finally(releaseTicket);
		};
		const run = previous ? previous.then(start) : start();
		return run.finally(leaveOnce);
	};
	return { submitTracked, submit };
}
