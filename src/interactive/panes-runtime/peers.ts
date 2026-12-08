// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { PancodeSettings } from "../../core/config.js";
import { PANE_PEER_IDS, type PanePeerId } from "../../core/pane-peers.js";
import { relaunchScript } from "../../core/relaunch-script.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import { pancodePaneEnv } from "../../domains/panes/child-env.js";
import { clampPaneShare } from "../../domains/panes/dock-controller.js";
import {
	type MuxContract,
	type MuxOpenedPaneRef,
	type MuxOpenUtilityPaneRequest,
	type MuxPaneRecord,
	PANE_PLACEMENTS,
} from "../../domains/panes/index.js";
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
import {
	checkOpenNames,
	clampInt,
	findNameCollision,
	lookupExitedCommandGone,
	paneDisplayName,
	validatePaneName,
} from "./layout.js";

export const DEFAULT_READ_LINES = 120;
export const MAX_READ_LINES = 400;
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

/** Expand a leading `~` or `~/` (and `~\` on Windows) to the user's home directory without altering other characters. */
export function expandHomeDir(selected: string, platform: NodeJS.Platform = process.platform): string {
	if (selected === "~") return homedir();
	if (selected.startsWith("~/") || (platform === "win32" && selected.startsWith("~\\"))) {
		const rest = selected.slice(2).replace(platform === "win32" ? /^[/\\]+/u : /^\/+/u, "");
		return rest.length > 0 ? resolve(homedir(), rest) : homedir();
	}
	return selected;
}

/** Pick a unique, non-reserved new tab name from `desired`, never colliding with `excludeName` or any existing tab/pane. */
async function pickUniqueTabName(
	mux: MuxContract,
	desired: string,
	peer: PanePeerId,
	excludeName?: string,
): Promise<string> {
	const excludedLower = excludeName?.toLowerCase();
	const resolveAvailable = async (candidate: string): Promise<string | null> => {
		const checked = validatePaneName(candidate);
		if (!checked.ok) return null;
		if (excludedLower !== undefined && checked.name.toLowerCase() === excludedLower) return null;
		return (await findNameCollision(mux, checked.name)) === null ? checked.name : null;
	};
	const trimmed = desired.trim().slice(0, 48);
	const direct = await resolveAvailable(trimmed);
	if (direct !== null) return direct;
	const hasControl = [...trimmed].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
	const rawStem = trimmed.slice(0, 40).trimEnd();
	const stem = rawStem.length > 0 && !hasControl ? rawStem : `${peer}-tab`;
	for (let index = 2; index < 100; index += 1) {
		const candidate = await resolveAvailable(`${stem}-${index}`);
		if (candidate !== null) return candidate;
	}
	return `${peer}-${Date.now()}`;
}

/** Pick a unique pane name for a handoff placed in a named tab when `name` is omitted. */
async function pickTabHandoffName(mux: MuxContract, peer: PanePeerId, tabName: string): Promise<string> {
	const scoped = validatePaneName(`${peer} (${tabName.slice(0, 36).trimEnd()})`);
	if (scoped.ok && (await checkOpenNames(mux, scoped.name, tabName)) === null) return scoped.name;
	for (let index = 2; index < 100; index += 1) {
		const candidate = validatePaneName(`${peer} (${tabName.slice(0, 30).trimEnd()}) ${index}`);
		if (candidate.ok && (await checkOpenNames(mux, candidate.name, tabName)) === null) return candidate.name;
	}
	return `${peer}-${Date.now()}`;
}

export interface PanesPeerOperationsContext {
	mux: MuxContract;
	getSettings: () => Readonly<PancodeSettings>;
	getCwd: () => string;
	agentRefusal?: () => string | null;
	probe: (name: string) => string | null;
	unavailableReason: () => string;
	matchOwnedPane: (owned: ReadonlyArray<MuxPaneRecord>, target: string) => MuxPaneRecord | null;
	serializeNamespace: <T>(task: () => Promise<T>) => Promise<T>;
	beginPendingOpen: (label: string) => string;
	endPendingOpen: (id: string) => void;
	openUtility: (
		request: Omit<MuxOpenUtilityPaneRequest, "onRefused">,
	) => Promise<MuxOpenedPaneRef | { refused: string } | null>;
	getExitedCommandSummary?: (name: string) => PanesCommandExitSummary | undefined;
	/** The launch a live command pane came from, by its current pane id. */
	commandLaunchOf?: (paneId: string) => string | undefined;
	/** How one command pane launch's command ended. */
	getLaunchExitSummary?: (launchId: string) => PanesCommandExitSummary | undefined;
}

/**
 * A command pane waited on without a pattern: its command exiting (the pane leaves), the budget or a cancel ends the
 * wait, so a long command runs where the operator can watch it while the agent waits for its exit code (u90).
 */
async function waitCommandExit(
	ctx: PanesPeerOperationsContext,
	pane: MuxPaneRecord,
	options: { timeoutMs?: number; signal?: AbortSignal },
): Promise<PanesWaitResult> {
	let paneId = pane.ref.paneId;
	// A command pane this session opened is keyed to its launch before it is listed; any other has no exit to report.
	const launch = ctx.commandLaunchOf?.(paneId);
	const label = paneDisplayName(pane);
	const { signal } = options;
	const ended = await new Promise<"gone" | "timed-out" | "cancelled">((resolve) => {
		if (signal?.aborted) {
			resolve("cancelled");
			return;
		}
		const finish = (how: "gone" | "timed-out" | "cancelled"): void => {
			clearTimeout(timer);
			stopGone();
			stopMoved?.();
			signal?.removeEventListener("abort", onAbort);
			resolve(how);
		};
		const onAbort = (): void => finish("cancelled");
		const timer = setTimeout(() => finish("timed-out"), clampInt(options.timeoutMs, DEFAULT_WAIT_MS, 1_000, MAX_WAIT_MS));
		const stopGone = ctx.mux.onPaneGone((record) => {
			if (record.ref.paneId === paneId) finish("gone");
		});
		// A park, wake or tab move can give the pane a new id; follow it so its exit still ends the wait.
		const stopMoved = ctx.mux.onPaneMoved?.((move) => {
			if (move.previousPaneId === paneId) paneId = move.ref.paneId;
		});
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	if (ended === "timed-out") return { status: "timed-out", paneId, label, state: "running" };
	if (ended === "cancelled") return { status: "cancelled", paneId, label };
	// By launch, never by name: a renamed pane and a new one opened under its old name each keep their own exit.
	const exit = launch === undefined ? undefined : ctx.getLaunchExitSummary?.(launch);
	return { status: "gone", target: label, ...(exit !== undefined ? { exit } : {}) };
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

		handoff(request): Promise<PanesOpenResult> {
			const run = async (): Promise<PanesOpenResult> => {
				const refusal = ctx.agentRefusal?.() ?? null;
				if (refusal !== null) return { status: "refused", reason: refusal };
				if (!PANE_PEER_IDS.includes(request.peer))
					return { status: "refused", reason: `unknown coding peer: ${request.peer}` };
				if (request.where !== undefined && !(PANE_PLACEMENTS as ReadonlyArray<string>).includes(request.where)) {
					return { status: "refused", reason: `where must be one of ${PANE_PLACEMENTS.join(", ")}` };
				}
				if (
					request.share !== undefined &&
					(!Number.isFinite(request.share) || request.share <= 0.05 || request.share >= 0.95)
				) {
					return { status: "refused", reason: "share must be a number between 0.05 and 0.95" };
				}
				if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
				const brief = request.brief?.trim() ?? "";
				if (Buffer.byteLength(brief, "utf8") > 8_192) {
					return { status: "refused", reason: "peer handoff brief exceeds 8192 UTF-8 bytes" };
				}
				let cwd: string;
				try {
					const selected = expandHomeDir(request.cwd ?? ctx.getCwd());
					cwd = realpathSync(isAbsolute(selected) ? selected : resolve(ctx.getCwd(), selected));
					if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
				} catch {
					return {
						status: "refused",
						reason: `peer handoff workspace is not an existing directory: ${request.cwd ?? ctx.getCwd()}`,
					};
				}
				let validatedName: string | undefined;
				if (request.name !== undefined) {
					const checked = validatePaneName(request.name);
					if (!checked.ok) return { status: "refused", reason: checked.reason };
					validatedName = checked.name;
				}
				let resolvedTab: string | undefined;
				if (request.tab !== undefined) {
					const checked = validatePaneName(request.tab);
					if (!checked.ok) return { status: "refused", reason: `invalid tab: ${checked.reason}` };
					resolvedTab = checked.name;
				}
				if (request.where === "background" && resolvedTab !== undefined) {
					return { status: "refused", reason: "tab cannot be combined with where=background" };
				}
				if (request.where === "tab") {
					if (resolvedTab !== undefined) {
						const nonTabCollision = await findNameCollision(ctx.mux, resolvedTab, { allowExistingTab: true });
						if (nonTabCollision !== null)
							return { status: "refused", reason: `invalid tab '${resolvedTab}': ${nonTabCollision}` };
						// A tab handoff opens a new tab instead of splitting an existing tab of the same name.
						if ((await findNameCollision(ctx.mux, resolvedTab)) !== null) {
							resolvedTab = await pickUniqueTabName(ctx.mux, resolvedTab, request.peer, validatedName);
						}
					} else {
						resolvedTab = await pickUniqueTabName(ctx.mux, basename(cwd), request.peer, validatedName);
					}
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
				let effectiveName: string;
				if (validatedName !== undefined) {
					const collision = await checkOpenNames(ctx.mux, validatedName, resolvedTab);
					if (collision !== null) return { status: "refused", reason: collision };
					effectiveName = validatedName;
				} else if (resolvedTab !== undefined) {
					const tabCollision = await findNameCollision(ctx.mux, resolvedTab, { allowExistingTab: true });
					if (tabCollision !== null) return { status: "refused", reason: `invalid tab '${resolvedTab}': ${tabCollision}` };
					effectiveName = await pickTabHandoffName(ctx.mux, request.peer, resolvedTab);
				} else {
					// Default handoffs (including `/panes peer`) keep the canonical label so newest-wins targeting stays intact.
					effectiveName = label;
				}
				const appliedShare = request.share !== undefined ? clampPaneShare(request.share) : undefined;
				const pendingId = ctx.beginPendingOpen(effectiveName);
				try {
					const ref = await ctx.openUtility({
						argv,
						...(brief ? { textArg: brief } : {}),
						cwd,
						label,
						name: effectiveName,
						title: effectiveName,
						kind: "peer",
						...(request.where !== undefined ? { where: request.where } : {}),
						...(resolvedTab !== undefined ? { tab: resolvedTab } : {}),
						...(appliedShare !== undefined ? { share: appliedShare } : {}),
						// A second PanCode must run against this PanCode's directories and keys, not the pane host's,
						// and keep desktop notifications muted so managed peer panes do not spam the session (D2).
						...(request.peer === "pancode"
							? { env: pancodePaneEnv(process.env, ctx.getSettings().connections, { managedPane: true }) }
							: {}),
					});
					if (ref === null) return { status: "unavailable", reason: `pane host refused to open ${effectiveName}` };
					if ("refused" in ref) return { status: "refused", reason: ref.refused };
					const { tabId: _tabId, workspaceId: _workspaceId, ...placement } = ref;
					return {
						status: "opened",
						label,
						name: effectiveName,
						...(resolvedTab !== undefined ? { tab: resolvedTab } : {}),
						...(request.where !== undefined ? { where: request.where } : {}),
						...placement,
						cwd,
					};
				} finally {
					ctx.endPendingOpen(pendingId);
				}
			};
			return ctx.serializeNamespace(run);
		},

		async read(target: string, lines?: number): Promise<PanesReadResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			const match = ctx.matchOwnedPane(handoffPanes(ctx.mux.list()), target);
			if (!match) return { status: "not-found", target };
			const display = paneDisplayName(match);
			const read = await ctx.mux.readPane(match.ref.paneId, clampInt(lines, DEFAULT_READ_LINES, 1, MAX_READ_LINES));
			if (read === null) return { status: "unavailable", reason: `the pane host could not read ${display}` };
			return { status: "read", paneId: match.ref.paneId, label: display, text: read.text, truncated: read.truncated };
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
			const ownedPeers = handoffPanes(ctx.mux.list());
			const match =
				request.paneId !== undefined
					? (ownedPeers.find((record) => record.ref.paneId === request.paneId) ?? null)
					: ctx.matchOwnedPane(ownedPeers, request.target);
			if (!match) return { status: "not-found", target: request.target };
			const paneId = match.ref.paneId;
			const display = paneDisplayName(match);
			// Both forms need a live recognized peer that is not blocked. For text
			// the host checks again under its own lock; for an interrupt this
			// reading is the check, and an interrupt cannot approve anything.
			const peer = await ctx.mux.paneAgent(paneId);
			if (peer === null) return { status: "unavailable", reason: `the pane host could not report on ${display}` };
			if (peer.agent === null) return { status: "refused", reason: noAgentReason(display) };
			if (peer.state === "blocked") return { status: "refused", reason: blockedReason(display) };
			if (interrupt !== undefined) {
				if (!(await ctx.mux.interruptPane(paneId, interrupt))) {
					return { status: "unavailable", reason: `the pane host refused the interrupt for ${display}` };
				}
				return { status: "sent", paneId, label: display };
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
					return { status: "sent", paneId, label: display, ...(delivery.via === "queue" ? { queued: true } : {}) };
				}
				if (delivery.status === "refused") {
					return {
						status: "refused",
						reason:
							delivery.reason === "blocked"
								? blockedReason(display)
								: `${display} did not take the prompt (${delivery.reason}): ${delivery.detail}`,
					};
				}
				if (delivery.status === "unconfirmed") {
					return {
						status: "unconfirmed",
						paneId,
						label: display,
						reason: `${delivery.reason}. It may already be on its queue: read the pane before deciding, and a repeat of the same text is delivered at most once`,
					};
				}
				return { status: "refused", reason: `nothing was delivered to ${display}: ${delivery.reason}` };
			}
			const outcome = await ctx.mux.promptPane(paneId, text);
			if (outcome.status === "sent") return { status: "sent", paneId, label: display };
			if (outcome.status === "failed") return { status: "unavailable", reason: outcome.reason };
			return {
				status: "refused",
				reason:
					outcome.why === "blocked"
						? blockedReason(display)
						: outcome.why === "unsupported"
							? unsupportedReason(display)
							: noAgentReason(display),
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
					if (cmdPane) return await waitCommandExit(ctx, cmdPane, options);
					const gone = lookupExitedCommandGone(ctx.mux, target, ctx.getExitedCommandSummary);
					if (gone) return gone;
				}
				return { status: "not-found", target };
			}
			const paneId = match.ref.paneId;
			const display = paneDisplayName(match);
			const signal = options.signal;
			const budget = clampInt(options.timeoutMs, DEFAULT_WAIT_MS, 1_000, MAX_WAIT_MS);
			const started = performance.now();
			// A prompt sent a moment ago has not flipped the peer to `working` yet,
			// so an idle reading inside the grace window is not a settled one.
			let sawWorking = false;
			let last = "unknown";
			const cancelled = (): PanesWaitResult => ({ status: "cancelled", paneId, label: display });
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
						return { status: "gone", target: display };
					}
					last = "unknown";
				} else if (peer.agent === null) {
					last = "unrecognized";
				} else {
					last = peer.state;
					if (peer.state === "working") sawWorking = true;
					else if (peer.state === "blocked") return { status: "settled", paneId, label: display, state: "blocked" };
					else if (
						(peer.state === "idle" || peer.state === "done") &&
						(sawWorking || performance.now() - started >= WAIT_GRACE_MS)
					) {
						return { status: "settled", paneId, label: display, state: peer.state };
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
			return { status: "timed-out", paneId, label: display, state: last };
		},
	};
}
