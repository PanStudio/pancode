// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { PancodeSettings } from "../../core/config.js";
import { PANE_PEER_IDS } from "../../core/pane-peers.js";
import { relaunchScript } from "../../core/relaunch-script.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import { pancodePaneEnv } from "../../domains/panes/child-env.js";
import type { MuxContract, MuxOpenUtilityPaneRequest, MuxPaneRecord, MuxPaneRef } from "../../domains/panes/index.js";
import {
	PANE_HANDOFF_LABEL_SUFFIX,
	PANE_INTERRUPT_KEYS,
	type PanesCommandExitSummary,
	type PanesOpenResult,
	type PanesOperations,
	type PanesReadResult,
	type PanesSendResult,
	type PanesWaitResult,
	panePeerBinary,
} from "../../domains/panes/operations.js";
import { deliverPeerPrompt, PEER_INBOX_TOKEN } from "../../domains/panes/peer-inbox.js";
import { paneDisplayName } from "./layout.js";

const DEFAULT_READ_LINES = 120;
const MAX_READ_LINES = 400;
const DEFAULT_WAIT_MS = 120_000;
const MAX_WAIT_MS = 600_000;
const WAIT_GRACE_MS = 5_000;
const WAIT_POLL_MS = 500;
/** How long a send waits for a PanCode peer to confirm it has the prompt. */
const PEER_RECEIPT_MS = 10_000;
/** Ceiling on one agent-state request inside a wait; the wait's own budget can only shorten it. */
const AGENT_RPC_MS = 5_000;

function noAgentReason(label: string): string {
	return `the pane host recognizes no running agent in ${label}: the peer has not finished starting, or it has exited`;
}

function unsupportedReason(label: string): string {
	return `the pane host does not admit prompts for ${label}, and PanCode does not type into a peer by any other route. Ask the operator to give that pane its input`;
}

function blockedReason(label: string): string {
	return `${label} is blocked on an approval or a question for its operator; PanCode does not answer for them`;
}

/** The panes `read`, `send` and `wait` may address: peers PanCode handed off to, nothing else. */
function handoffPanes(owned: ReadonlyArray<MuxPaneRecord>): ReadonlyArray<MuxPaneRecord> {
	return owned.filter((record) => record.label.endsWith(PANE_HANDOFF_LABEL_SUFFIX));
}

export interface PanesPeerOperationsContext {
	mux: MuxContract;
	getSettings: () => Readonly<PancodeSettings>;
	getCwd: () => string;
	agentRefusal?: () => string | null;
	probe: (name: string) => string | null;
	unavailableReason: () => string;
	matchOwnedPane: (owned: ReadonlyArray<MuxPaneRecord>, target: string) => MuxPaneRecord | null;
	beginPendingOpen: (label: string) => string;
	endPendingOpen: (id: string) => void;
	openUtility: (
		request: Omit<MuxOpenUtilityPaneRequest, "onRefused">,
	) => Promise<MuxPaneRef | { refused: string } | null>;
	getExitedCommandSummary?: (name: string) => PanesCommandExitSummary | undefined;
}

export function createPanesPeerOperations(
	ctx: PanesPeerOperationsContext,
): Required<Pick<PanesOperations, "peers" | "handoff" | "read" | "send" | "wait">> {
	/** Request ids of sends a peer took but never confirmed, so a repeat reuses the id and cannot double-deliver. */
	const unconfirmedPeerRequests = new Map<string, string>();

	return {
		peers() {
			return PANE_PEER_IDS.map((peer) => {
				const binary = panePeerBinary(peer);
				return { peer, binary, found: peer === "pancode" || ctx.probe(binary) !== null };
			});
		},

		async handoff(request): Promise<PanesOpenResult> {
			const refusal = ctx.agentRefusal?.() ?? null;
			if (refusal !== null) return { status: "refused", reason: refusal };
			if (!PANE_PEER_IDS.includes(request.peer))
				return { status: "refused", reason: `unknown coding peer: ${request.peer}` };
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			const brief = request.brief?.trim() ?? "";
			if (Buffer.byteLength(brief, "utf8") > 8_192) {
				return { status: "refused", reason: "peer handoff brief exceeds 8192 UTF-8 bytes" };
			}
			let cwd: string;
			try {
				const selected = request.cwd ?? ctx.getCwd();
				cwd = realpathSync(isAbsolute(selected) ? selected : resolve(ctx.getCwd(), selected));
				if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
			} catch {
				return {
					status: "refused",
					reason: `peer handoff workspace is not an existing directory: ${request.cwd ?? ctx.getCwd()}`,
				};
			}
			const binary = panePeerBinary(request.peer);
			// A PanCode peer is this install, which a pancode on PATH may not be (FX-14.9).
			const binaryPath = request.peer === "pancode" ? process.execPath : ctx.probe(binary);
			if (binaryPath === null) {
				return {
					status: "missing-binary",
					preset: request.peer,
					binary,
					installHint: `install ${binary}`,
					detail: `${binary} was not found`,
				};
			}
			const script = process.argv[1];
			const argv =
				request.peer === "pancode" && script !== undefined ? [binaryPath, relaunchScript(script)] : [binaryPath];
			if (brief) {
				// A second PanCode takes no prompt on its command line; its task is typed in.
				if (request.peer === "pancode") {
					return {
						status: "refused",
						reason:
							"a second PanCode takes no brief on its command line: open it without one, then type its task into the new pane",
					};
				}
				// The brief is free text: it rides as `textArg`, out of band of the pane's shell.
				if (request.peer === "antigravity") argv.push("--prompt-interactive");
				else if (request.peer === "opencode") argv.push("--prompt");
				else if (request.peer === "pi") argv.push("--");
			}
			const label = `${request.peer}${PANE_HANDOFF_LABEL_SUFFIX}`;
			const pendingId = ctx.beginPendingOpen(label);
			try {
				const ref = await ctx.openUtility({
					argv,
					...(brief ? { textArg: brief } : {}),
					cwd,
					label,
					title: label,
					// A second PanCode must run against this PanCode's directories and keys, not the pane host's,
					// and keep desktop notifications muted so managed peer panes do not spam the session (D2).
					...(request.peer === "pancode"
						? { env: pancodePaneEnv(process.env, ctx.getSettings().connections, { managedPane: true }) }
						: {}),
				});
				if (ref === null) return { status: "unavailable", reason: `pane host refused to open ${label}` };
				if ("refused" in ref) return { status: "refused", reason: ref.refused };
				return { status: "opened", label, paneId: ref.paneId, cwd };
			} finally {
				ctx.endPendingOpen(pendingId);
			}
		},

		async read(target: string, lines = DEFAULT_READ_LINES): Promise<PanesReadResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			const match = ctx.matchOwnedPane(handoffPanes(ctx.mux.list()), target);
			if (!match) return { status: "not-found", target };
			const read = await ctx.mux.readPane(match.ref.paneId, Math.max(1, Math.min(MAX_READ_LINES, Math.trunc(lines))));
			if (read === null) return { status: "unavailable", reason: `the pane host could not read ${match.label}` };
			return { status: "read", paneId: match.ref.paneId, label: match.label, text: read.text, truncated: read.truncated };
		},

		async send(request): Promise<PanesSendResult> {
			const refusal = ctx.agentRefusal?.() ?? null;
			if (refusal !== null) return { status: "refused", reason: refusal };
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			const text = request.text ?? "";
			const interrupt = request.interrupt;
			if (text.length > 0 && interrupt !== undefined) {
				return { status: "refused", reason: "send takes text or an interrupt, never both in one call" };
			}
			if (text.length === 0 && interrupt === undefined) {
				return { status: "refused", reason: "nothing to send: give text, or interrupt with esc or ctrl+c" };
			}
			if (interrupt !== undefined && !PANE_INTERRUPT_KEYS.includes(interrupt)) {
				return {
					status: "refused",
					reason: `the only keys PanCode presses in a peer are ${PANE_INTERRUPT_KEYS.join(" and ")}`,
				};
			}
			if (Buffer.byteLength(text, "utf8") > 8_192) {
				return { status: "refused", reason: "pane input exceeds 8192 UTF-8 bytes" };
			}
			const match = ctx.matchOwnedPane(handoffPanes(ctx.mux.list()), request.target);
			if (!match) return { status: "not-found", target: request.target };
			const paneId = match.ref.paneId;
			// Both forms need a live recognized peer that is not blocked. For text
			// the host checks again under its own lock; for an interrupt this
			// reading is the check, and an interrupt cannot approve anything.
			const peer = await ctx.mux.paneAgent(paneId);
			if (peer === null) return { status: "unavailable", reason: `the pane host could not report on ${match.label}` };
			if (peer.agent === null) return { status: "refused", reason: noAgentReason(match.label) };
			if (peer.state === "blocked") return { status: "refused", reason: blockedReason(match.label) };
			if (interrupt !== undefined) {
				if (!(await ctx.mux.interruptPane(paneId, interrupt))) {
					return { status: "unavailable", reason: `the pane host refused the interrupt for ${match.label}` };
				}
				return { status: "sent", paneId, label: match.label };
			}
			// A PanCode peer is reached through its own inbox, never its terminal: the
			// pane host admits prompts only for agent kinds it knows, and text typed
			// into a PanCode could land in an approval dialog.
			if (match.label === `pancode${PANE_HANDOFF_LABEL_SUFFIX}`) {
				const detection = ctx.mux.detection();
				const key = `${paneId}\u0000${text}`;
				const delivery = await deliverPeerPrompt({
					stateDir: resolvePancodeDirs().state,
					token: peer.tokens[PEER_INBOX_TOKEN],
					paneId,
					socketPath: detection.socketPath ?? "",
					fromPaneId: detection.self.paneId ?? "",
					text,
					timeoutMs: PEER_RECEIPT_MS,
					...(unconfirmedPeerRequests.has(key) ? { requestId: unconfirmedPeerRequests.get(key) as string } : {}),
					...(request.signal ? { signal: request.signal } : {}),
				});
				if (delivery.status === "unconfirmed") unconfirmedPeerRequests.set(key, delivery.requestId);
				else unconfirmedPeerRequests.delete(key);
				if (delivery.status === "accepted") {
					return { status: "sent", paneId, label: match.label, ...(delivery.via === "queue" ? { queued: true } : {}) };
				}
				if (delivery.status === "refused") {
					return {
						status: "refused",
						reason:
							delivery.reason === "blocked"
								? blockedReason(match.label)
								: `${match.label} did not take the prompt (${delivery.reason}): ${delivery.detail}`,
					};
				}
				if (delivery.status === "unconfirmed") {
					return {
						status: "unconfirmed",
						paneId,
						label: match.label,
						reason: `${delivery.reason}. It may already be on its queue: read the pane before deciding, and a repeat of the same text is delivered at most once`,
					};
				}
				return { status: "refused", reason: `nothing was delivered to ${match.label}: ${delivery.reason}` };
			}
			const outcome = await ctx.mux.promptPane(paneId, text);
			if (outcome.status === "sent") return { status: "sent", paneId, label: match.label };
			if (outcome.status === "failed") return { status: "unavailable", reason: outcome.reason };
			return {
				status: "refused",
				reason:
					outcome.why === "blocked"
						? blockedReason(match.label)
						: outcome.why === "unsupported"
							? unsupportedReason(match.label)
							: noAgentReason(match.label),
			};
		},

		async wait(target: string, options = {}): Promise<PanesWaitResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			const match = ctx.matchOwnedPane(handoffPanes(ctx.mux.list()), target);
			if (!match) {
				const needle = target.trim().toLowerCase();
				if (needle.length > 0) {
					const cmdPane = ctx.mux
						.list()
						.find((record) => record.kind === "command" && paneDisplayName(record).toLowerCase() === needle);
					if (cmdPane) {
						return {
							status: "refused",
							reason: `waiting on command pane '${paneDisplayName(cmdPane)}' requires match or regex`,
						};
					}
					const exited = ctx.mux
						.exitedPanes()
						.find((entry) => entry.kind === "command" && entry.name.toLowerCase() === needle);
					if (exited) {
						const exit = ctx.getExitedCommandSummary?.(exited.name);
						return { status: "gone", target: exited.name, ...(exit !== undefined ? { exit } : {}) };
					}
				}
				return { status: "not-found", target };
			}
			const paneId = match.ref.paneId;
			const signal = options.signal;
			const budget = Math.max(1_000, Math.min(MAX_WAIT_MS, Math.trunc(options.timeoutMs ?? DEFAULT_WAIT_MS)));
			const started = performance.now();
			// A prompt sent a moment ago has not flipped the peer to `working` yet,
			// so an idle reading inside the grace window is not a settled one.
			let sawWorking = false;
			let last = "unknown";
			const cancelled = (): PanesWaitResult => ({ status: "cancelled", paneId, label: match.label });
			for (;;) {
				const remaining = budget - (performance.now() - started);
				if (remaining <= 0) break;
				if (signal?.aborted) return cancelled();
				// The reading carries the abort and what is left of the budget, so a
				// host that stops answering cannot hold the wait past either.
				const peer = await ctx.mux.paneAgent(paneId, {
					timeoutMs: Math.max(1, Math.min(AGENT_RPC_MS, Math.ceil(remaining))),
					...(signal ? { signal } : {}),
				});
				// An abort that landed while the reading was in flight wins over
				// whatever the reading says.
				if (signal?.aborted) return cancelled();
				if (peer === null) {
					// Either the pane closed or the host did not answer. Only the
					// registry can tell them apart, and only the first is an ending.
					if (!ctx.mux.list().some((record) => record.ref.paneId === paneId)) {
						return { status: "gone", target: match.label };
					}
					last = "unknown";
				} else if (peer.agent === null) {
					last = "unrecognized";
				} else {
					last = peer.state;
					if (peer.state === "working") sawWorking = true;
					else if (peer.state === "blocked") return { status: "settled", paneId, label: match.label, state: "blocked" };
					else if (
						(peer.state === "idle" || peer.state === "done") &&
						(sawWorking || performance.now() - started >= WAIT_GRACE_MS)
					) {
						return { status: "settled", paneId, label: match.label, state: peer.state };
					}
				}
				const left = budget - (performance.now() - started);
				if (left <= 0) break;
				try {
					await sleep(Math.min(WAIT_POLL_MS, left), undefined, signal ? { signal } : {});
				} catch {
					// The only way this sleep rejects is the abort.
					return cancelled();
				}
			}
			return { status: "timed-out", paneId, label: match.label, state: last };
		},
	};
}
