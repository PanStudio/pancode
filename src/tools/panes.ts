// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { bashSecretValues } from "../core/bash-exec.js";
import { PANE_PEER_IDS, type PanePeerId } from "../core/pane-peers.js";
import { UNTRUSTED_CONTENT_BANNER } from "../core/untrusted-content.js";
import type { PanesCommandExitSummary, PanesOperations, PanesViewId } from "../domains/panes/operations.js";
import { PANE_INTERRUPT_KEYS, PANES_VIEWS, type PaneInterruptKey } from "../domains/panes/operations.js";
import {
	type MuxPanePlacement,
	type MuxTabLayout,
	PANE_LAYOUTS,
	PANE_PLACEMENTS,
	type PanesShareCapReason,
} from "../domains/panes/types.js";
import { flowHandoffRefusal } from "../domains/safety/information-flow.js";
import { maskCommandOutput } from "../lib/output-mask/output-mask.js";
import { consumeBoundKeyboardAdmission, createPanesAdmissionHooks, panesToolSurface } from "./panes-surface.js";
import type { RegistryDeps, ToolInvokeOptions } from "./registry/contract.js";
import type { ToolResult, ToolSpec } from "./tool-spec.js";

/**
 * The `panes` tool: terminals and layout addressed strictly by name.
 *
 * Pane host ids never appear in tool results.
 */

export interface PanesToolDeps {
	panes: PanesOperations;
	flow?: RegistryDeps["flow"];
}

async function describeInventory(deps: PanesToolDeps): Promise<ToolResult> {
	const inv = await deps.panes.inventory();
	const header = `panes ${inv.available ? "available" : "unavailable"}`;
	const dockLine = inv.docks
		.map((dock) => `${dock.slot} ${dock.state}${dock.detail ? ` (${dock.detail})` : ""}`)
		.join("; ");
	const tabLine = inv.tabs
		.map((tab) => `${tab.name}${tab.focused ? " [focused]" : ""} (${tab.paneCount} panes)`)
		.join("; ");
	const rows = inv.panes.map((pane) => {
		const statusText = pane.status === "exited" && pane.exit !== undefined ? formatExitStatus(pane.exit) : pane.status;
		return `- ${pane.name} (${pane.kind}, tab ${pane.tab}, ${pane.visibility}, ${statusText}${pane.focused ? ", focused" : ""})`;
	});
	return {
		kind: "ok",
		output: [
			header,
			...(dockLine.length > 0 ? [`docks: ${dockLine}`] : []),
			...(tabLine.length > 0 ? [`tabs: ${tabLine}`] : []),
			...(rows.length > 0 ? rows : ["- no PanCode-owned panes"]),
		].join("\n"),
		details: { action: "list", available: inv.available, docks: inv.docks, tabs: inv.tabs, panes: inv.panes },
	};
}

/** The shared failure wording for the three actions that address a handoff pane. */
function handoffMiss(
	result: { status: "not-found"; target: string } | { status: "refused" | "unavailable"; reason: string },
): string {
	return result.status === "not-found"
		? `no handoff pane matches '${result.target}'; open one with action=handoff`
		: result.reason;
}

function shareCapNote(
	placement: { share?: number; shareCapped?: boolean; shareCapReason?: PanesShareCapReason; stacked?: boolean },
	showShare: "always" | "when-capped" | "never" = "always",
): string {
	const show = showShare === "always" || (showShare === "when-capped" && placement.shareCapped);
	const prefix = show && placement.share !== undefined ? ` at share ${placement.share}` : "";
	if (placement.shareCapped) {
		if (placement.shareCapReason === "dock-column") {
			return `${prefix} (stacked under the dock, capped to half the dock column)`;
		}
		if (placement.shareCapReason === "dock-max") return `${prefix} (capped to the 0.5 dock maximum)`;
		return `${prefix} (capped to keep PanCode at least 60 columns)`;
	}
	return placement.stacked ? `${prefix} (stacked under the dock)` : prefix;
}

function formatExitStatus(exit: Pick<PanesCommandExitSummary, "outcome" | "exitCode">): string {
	return exit.outcome === "ran"
		? `exited (code ${exit.exitCode ?? "?"})`
		: `exited (${exit.outcome}${exit.exitCode !== null ? `, code ${exit.exitCode}` : ""})`;
}

function maskPaneOutput(text: string, truncated: boolean, secrets: ReadonlyArray<string>): string {
	return maskCommandOutput(
		truncated && !text.startsWith("[... ") ? `[... 0 bytes omitted ...]\n${text}` : text,
		secrets,
	);
}

function formatExitedCommandOutput(
	name: string,
	exit: PanesCommandExitSummary | undefined,
	secrets: ReadonlyArray<string>,
): string {
	if (exit === undefined) return `pane '${name}' has closed or exited`;
	const parts = [`pane '${name}' ${formatExitStatus(exit)}`];
	if (exit.detail !== undefined && exit.detail.length > 0) {
		parts.push(maskCommandOutput(exit.detail, secrets));
	}
	if (exit.tail !== undefined && exit.tail.length > 0) {
		parts.push(`${UNTRUSTED_CONTENT_BANNER}\n--- ${name} last output ---\n${maskCommandOutput(exit.tail, secrets)}`);
	}
	return parts.join("\n");
}

async function formatGoneError(name: string, exit: PanesCommandExitSummary | undefined): Promise<ToolResult> {
	const secrets = exit !== undefined ? await bashSecretValues() : [];
	return { kind: "error", message: `panes: ${formatExitedCommandOutput(name, exit, secrets)}` };
}

async function handleWaitCommandOutput(
	deps: PanesToolDeps,
	target: string,
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	if (args.match !== undefined && typeof args.match !== "string") {
		return { kind: "error", message: "panes: match must be text" };
	}
	if (args.regex !== undefined && typeof args.regex !== "string") {
		return { kind: "error", message: "panes: regex must be text" };
	}
	const waited = await deps.panes.waitOutput({
		target,
		...(typeof args.match === "string" ? { match: args.match } : {}),
		...(typeof args.regex === "string" ? { regex: args.regex } : {}),
		...(typeof args.lines === "number" ? { lines: args.lines } : {}),
		...(typeof args.timeout_ms === "number" ? { timeoutMs: args.timeout_ms } : {}),
		...(options?.signal ? { signal: options.signal } : {}),
	});
	if (waited.status === "matched") {
		const secrets = await bashSecretValues();
		const text = maskPaneOutput(waited.text, waited.truncated, secrets);
		let matchedLine: string | null = null;
		if (waited.matchedLine !== null) {
			if (waited.truncated && waited.matchedLine === waited.text.split("\n", 1)[0]) {
				const omitted = /^\[\.\.\. (\d+) bytes omitted \.\.\.\]\n/u.exec(text);
				const dropped = omitted !== null ? Number(omitted[1]) : 0;
				const masked = maskPaneOutput(waited.matchedLine, true, secrets);
				matchedLine =
					dropped === 0 ||
					(!waited.text.startsWith("[... ") && dropped >= Buffer.byteLength(waited.matchedLine, "utf8")) ||
					masked.startsWith("[... 0 bytes omitted ...]\n")
						? null
						: masked;
			} else {
				matchedLine = maskCommandOutput(waited.matchedLine, secrets);
			}
		}
		const output = `${UNTRUSTED_CONTENT_BANNER}\n--- ${waited.name} matched${waited.truncated ? ", truncated" : ""} ---\n${matchedLine !== null ? `matched: ${matchedLine}\n` : ""}${text}`;
		return {
			kind: "ok",
			output,
			details: { action: "wait", name: waited.name, matched: true, truncated: waited.truncated },
		};
	}
	if (waited.status === "timed-out") {
		return {
			kind: "ok",
			output: `pane '${waited.name}' did not match within the wait budget. Call action=read or action=wait again.`,
			details: { action: "wait", name: waited.name, matched: false, timedOut: true },
		};
	}
	if (waited.status === "cancelled") {
		return { kind: "error", message: `panes: the wait on '${waited.name}' was cancelled` };
	}
	if (waited.status === "gone") {
		return await formatGoneError(waited.target, waited.exit);
	}
	if (waited.status === "not-found") {
		return { kind: "error", message: `panes: no pane matches '${waited.target}'` };
	}
	return { kind: "error", message: `panes: ${waited.reason}` };
}

export function createPanesTool(deps: PanesToolDeps): ToolSpec {
	return {
		...panesToolSurface,
		...createPanesAdmissionHooks(deps.panes),
		async run(args, options): Promise<ToolResult> {
			const action = typeof args.action === "string" ? args.action : "";
			// An argv field never reaches the operations layer. Refusing loudly is
			// better than ignoring it, because a model that believed it opened a
			// command pane would report work it did not do.
			if ("argv" in args) {
				return {
					kind: "error",
					message:
						"panes: argv panes are operator-only; use action=open with view or command, or ask the operator to run /panes open <command>",
				};
			}
			const target = typeof args.target === "string" ? args.target.trim() : "";
			if (action === "list") return await describeInventory(deps);
			if (action === "show") {
				if (target.length === 0) return { kind: "error", message: "panes: action=show requires target" };
				const result = await deps.panes.show(target);
				if (result.status === "watching") {
					return {
						kind: "ok",
						output: `the workers dock is now following ${result.agentId} (run ${result.runId}).`,
						details: { action: "show", runId: result.runId, agentId: result.agentId },
					};
				}
				if (result.status === "not-found") {
					const known = result.candidates.length > 0 ? ` Live runs: ${result.candidates.join(", ")}.` : "";
					return { kind: "error", message: `panes: no live run matches '${result.target}'.${known}` };
				}
				return { kind: "error", message: `panes: ${result.reason}` };
			}
			if (action === "open") {
				const hasCommand = args.command !== undefined;
				if (hasCommand && typeof args.command !== "string") {
					return { kind: "error", message: "panes: command must be text" };
				}
				if (!hasCommand) {
					const view = typeof args.view === "string" ? args.view : "";
					if (!(PANES_VIEWS as ReadonlyArray<string>).includes(view)) {
						return {
							kind: "error",
							message: `panes: action=open requires view, one of ${PANES_VIEWS.join(", ")}`,
						};
					}
				}
				if (args.view !== undefined && typeof args.view !== "string") {
					return { kind: "error", message: "panes: view must be text" };
				}
				if (args.name !== undefined && typeof args.name !== "string") {
					return { kind: "error", message: "panes: name must be text" };
				}
				if (
					args.where !== undefined &&
					(typeof args.where !== "string" || !(PANE_PLACEMENTS as ReadonlyArray<string>).includes(args.where))
				) {
					return { kind: "error", message: `panes: where must be one of ${PANE_PLACEMENTS.join(", ")}` };
				}
				if (args.tab !== undefined && typeof args.tab !== "string") {
					return { kind: "error", message: "panes: tab must be text" };
				}
				if (args.cwd !== undefined && typeof args.cwd !== "string") {
					return { kind: "error", message: "panes: cwd must be text" };
				}
				if (args.share !== undefined && typeof args.share !== "number") {
					return { kind: "error", message: "panes: share must be a number" };
				}
				const result = await deps.panes.open({
					...(hasCommand ? { command: args.command as string } : {}),
					...(typeof args.view === "string" ? { view: args.view as PanesViewId } : {}),
					...(typeof args.name === "string" ? { name: args.name } : {}),
					...(typeof args.where === "string" ? { where: args.where as MuxPanePlacement } : {}),
					...(typeof args.tab === "string" ? { tab: args.tab } : {}),
					...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
					...(typeof args.share === "number" ? { share: args.share } : {}),
					...(hasCommand && options?.turnConstraints?.readOnly === true ? { readOnly: true } : {}),
				});
				if (result.status === "opened") {
					const name = result.name ?? result.label;
					const location =
						result.where === "background" ? " (parked)" : result.tab !== undefined ? ` in tab '${result.tab}'` : "";
					const shareNote = shareCapNote(result);
					return {
						kind: "ok",
						output:
							result.paneId === null && result.label === "files"
								? `completed the ${name} pick.`
								: result.where === "background"
									? `opened pane '${name}' (parked)${shareNote}.`
									: result.revealed
										? `the ${name} pane was parked and is now shown${shareNote}.`
										: result.existing
											? `the ${name} pane was already open and is now focused${shareNote}.`
											: `opened pane '${name}'${location}${shareNote}.`,
						details: {
							action: "open",
							...(hasCommand ? { kind: "command" } : { view: args.view as string }),
							name,
							...(result.tab !== undefined ? { tab: result.tab } : {}),
							...(result.where !== undefined ? { where: result.where } : {}),
							...(result.share !== undefined ? { share: result.share } : {}),
							...(result.shareCapped ? { shareCapped: true } : {}),
							...(result.stacked ? { stacked: true } : {}),
						},
					};
				}
				if (result.status === "missing-binary") {
					return { kind: "error", message: `panes: ${result.detail}` };
				}
				return { kind: "error", message: `panes: ${result.reason}` };
			}
			if (action === "focus" || action === "zoom") {
				const bound = consumeBoundKeyboardAdmission(args);
				if (bound === undefined) {
					return { kind: "error", message: `panes: action=${action} requires an admitted pane target` };
				}
				if (bound.kind === "refused") return { kind: "error", message: bound.message };
				if (bound.kind === "focus") {
					const result = await deps.panes.executeFocusTarget(bound.target);
					if (result.status === "focused") {
						return {
							kind: "ok",
							output: result.kind === "self" ? "focused PanCode." : `focused ${result.kind} '${result.name}'.`,
							details: { action: "focus", kind: result.kind, name: result.name },
						};
					}
					if (result.status === "not-found") {
						return { kind: "error", message: `panes: no pane or tab matches '${result.target}'` };
					}
					return { kind: "error", message: `panes: ${result.reason}` };
				}
				const result = await deps.panes.executeZoomTarget(bound.target, bound.zoomMode);
				if (result.status === "zoomed") {
					const name = result.name ?? result.label;
					return {
						kind: "ok",
						output: bound.zoomMode === "on" ? `zoomed '${name}'.` : `unzoomed '${name}'.`,
						details: { action: "zoom", name, zoom: bound.zoomMode },
					};
				}
				if (result.status === "not-found") {
					return { kind: "error", message: `panes: no pane matches '${result.target}'` };
				}
				return { kind: "error", message: `panes: ${result.reason}` };
			}
			if (action === "rename") {
				if (target.length === 0) return { kind: "error", message: "panes: action=rename requires target" };
				const nextName = typeof args.name === "string" ? args.name.trim() : "";
				if (nextName.length === 0) return { kind: "error", message: "panes: action=rename requires name" };
				const result = await deps.panes.rename(target, nextName);
				if (result.status === "renamed") {
					return {
						kind: "ok",
						output: `renamed ${result.kind} '${result.from}' to '${result.to}'.`,
						details: { action: "rename", kind: result.kind, from: result.from, to: result.to },
					};
				}
				if (result.status === "not-found") {
					return { kind: "error", message: `panes: no pane or tab matches '${result.target}'` };
				}
				return { kind: "error", message: `panes: ${result.reason}` };
			}
			if (action === "resize") {
				if (target.length === 0) return { kind: "error", message: "panes: action=resize requires target" };
				if (typeof args.share !== "number")
					return { kind: "error", message: "panes: action=resize requires numeric share" };
				const result = await deps.panes.resize(target, args.share);
				if (result.status === "resized") {
					const capNote = shareCapNote(result, "never");
					return {
						kind: "ok",
						output: `resized pane '${result.name}' to share ${result.share}${capNote}.`,
						details: {
							action: "resize",
							name: result.name,
							share: result.share,
							...(result.shareCapped ? { shareCapped: true } : {}),
						},
					};
				}
				if (result.status === "not-found") {
					return { kind: "error", message: `panes: no pane matches '${result.target}'` };
				}
				return { kind: "error", message: `panes: ${result.reason}` };
			}
			if (action === "park") {
				if (target.length === 0) return { kind: "error", message: "panes: action=park requires target" };
				const result = await deps.panes.park(target);
				if (result.status === "parked") {
					return {
						kind: "ok",
						output: `parked pane '${result.name}'.`,
						details: { action: "park", name: result.name },
					};
				}
				if (result.status === "not-found") {
					return { kind: "error", message: `panes: no pane matches '${result.target}'` };
				}
				return { kind: "error", message: `panes: ${result.reason}` };
			}
			if (action === "wake") {
				if (target.length === 0) return { kind: "error", message: "panes: action=wake requires target" };
				const result = await deps.panes.wake(target);
				if (result.status === "woken") {
					const shareNote = shareCapNote(result, "when-capped");
					return {
						kind: "ok",
						output: `woke pane '${result.name}'${shareNote}.`,
						details: {
							action: "wake",
							name: result.name,
							...(result.share !== undefined ? { share: result.share } : {}),
							...(result.shareCapped ? { shareCapped: true } : {}),
							...(result.stacked ? { stacked: true } : {}),
						},
					};
				}
				if (result.status === "not-found") {
					return { kind: "error", message: `panes: no pane matches '${result.target}'` };
				}
				return { kind: "error", message: `panes: ${result.reason}` };
			}
			if (action === "arrange") {
				const layout = typeof args.layout === "string" ? args.layout : "";
				if (!(PANE_LAYOUTS as ReadonlyArray<string>).includes(layout)) {
					return { kind: "error", message: `panes: action=arrange requires layout, one of ${PANE_LAYOUTS.join(", ")}` };
				}
				if (args.tab !== undefined && typeof args.tab !== "string") {
					return { kind: "error", message: "panes: tab must be text" };
				}
				const result = await deps.panes.arrange({
					...(typeof args.tab === "string" ? { tab: args.tab } : {}),
					layout: layout as MuxTabLayout,
				});
				if (result.status === "arranged") {
					return {
						kind: "ok",
						output: `arranged ${result.count} pane(s) in tab '${result.tab}' as ${result.layout}.`,
						details: { action: "arrange", count: result.count, layout: result.layout, tab: result.tab },
					};
				}
				if (result.status === "not-found") {
					return { kind: "error", message: `panes: no tab matches '${result.target}'` };
				}
				return { kind: "error", message: `panes: ${result.reason}` };
			}
			if (action === "handoff") {
				const peer = typeof args.peer === "string" ? args.peer : "";
				if (!(PANE_PEER_IDS as ReadonlyArray<string>).includes(peer)) {
					return { kind: "error", message: `panes: handoff requires peer, one of ${PANE_PEER_IDS.join(", ")}` };
				}
				if (args.brief !== undefined && typeof args.brief !== "string")
					return { kind: "error", message: "panes: brief must be text" };
				if (args.cwd !== undefined && typeof args.cwd !== "string")
					return { kind: "error", message: "panes: cwd must be text" };
				if (typeof args.brief === "string") {
					const refusal = deps.flow?.refusal() ?? flowHandoffRefusal("panes-handoff", deps.flow?.carried() ?? null);
					if (refusal !== null) return { kind: "error", message: refusal };
				}
				const result = await deps.panes.handoff({
					peer: peer as PanePeerId,
					...(typeof args.brief === "string" ? { brief: args.brief } : {}),
					...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
				});
				if (result.status === "opened") {
					return {
						kind: "ok",
						output: `opened ${peer} in pane '${result.label}'; interactive handoff in ${result.cwd}; no managed run record is produced.`,
						details: { action: "handoff", peer, name: result.label, workspace: result.cwd, managed: false },
					};
				}
				return { kind: "error", message: `panes: ${result.status === "missing-binary" ? result.detail : result.reason}` };
			}
			if (action === "send") {
				if (target.length === 0) return { kind: "error", message: "panes: action=send requires target" };
				if (args.text !== undefined && typeof args.text !== "string")
					return { kind: "error", message: "panes: text must be text" };
				if ("keys" in args) {
					return {
						kind: "error",
						message: `panes: send takes no keys; use interrupt, one of ${PANE_INTERRUPT_KEYS.join(", ")}`,
					};
				}
				const interrupt = typeof args.interrupt === "string" ? args.interrupt : undefined;
				if (interrupt !== undefined && !(PANE_INTERRUPT_KEYS as ReadonlyArray<string>).includes(interrupt)) {
					return { kind: "error", message: `panes: interrupt must be one of ${PANE_INTERRUPT_KEYS.join(", ")}` };
				}
				// Typed input leaves the session the same way a handoff brief does.
				if (typeof args.text === "string" && args.text.length > 0) {
					const refusal = deps.flow?.refusal() ?? flowHandoffRefusal("panes-handoff", deps.flow?.carried() ?? null);
					if (refusal !== null) return { kind: "error", message: refusal };
				}
				const result = await deps.panes.send({
					target,
					...(typeof args.text === "string" ? { text: args.text } : {}),
					...(interrupt !== undefined ? { interrupt: interrupt as PaneInterruptKey } : {}),
					...(options?.signal ? { signal: options.signal } : {}),
				});
				if (result.status === "unconfirmed") {
					return {
						kind: "ok",
						output: `not confirmed for ${result.label}: ${result.reason}.`,
						details: { action: "send", name: result.label, confirmed: false },
					};
				}
				if (result.status === "sent") {
					return {
						kind: "ok",
						output: result.queued
							? `${result.label} is mid-run and holds the prompt until its current turn finishes. Use action=wait, then action=read.`
							: `sent to ${result.label}. Use action=wait, then action=read.`,
						details: { action: "send", name: result.label },
					};
				}
				return { kind: "error", message: `panes: ${handoffMiss(result)}` };
			}
			if (action === "wait") {
				if (target.length === 0) return { kind: "error", message: "panes: action=wait requires target" };
				if (args.match !== undefined || args.regex !== undefined) {
					return await handleWaitCommandOutput(deps, target, args, options);
				}
				const result = await deps.panes.wait(target, {
					...(typeof args.timeout_ms === "number" ? { timeoutMs: args.timeout_ms } : {}),
					...(options?.signal ? { signal: options.signal } : {}),
				});
				if (result.status === "settled") {
					return {
						kind: "ok",
						output:
							result.state === "blocked"
								? `${result.label} is blocked: it is asking its operator for an approval or an answer. Read it and report; do not answer for the operator.`
								: `${result.label} settled (${result.state}). Read it with action=read.`,
						details: { action: "wait", name: result.label, state: result.state },
					};
				}
				if (result.status === "cancelled")
					return { kind: "error", message: `panes: the wait on ${result.label} was cancelled` };
				if (result.status === "timed-out") {
					return {
						kind: "ok",
						output: `${result.label} has not settled: its state is ${result.state} after the wait budget, so nothing is known to have finished. Read it, or wait again.`,
						details: { action: "wait", name: result.label, state: result.state, timedOut: true },
					};
				}
				if (result.status === "gone") {
					return await formatGoneError(result.target, result.exit);
				}
				return { kind: "error", message: `panes: ${handoffMiss(result)}` };
			}
			if (action === "read") {
				if (target.length === 0) return { kind: "error", message: "panes: action=read requires target" };
				const lines = typeof args.lines === "number" ? args.lines : undefined;
				const cmdRead = await deps.panes.readCommand(target, lines);
				if (cmdRead.status === "read") {
					const text = maskPaneOutput(cmdRead.text, cmdRead.truncated, await bashSecretValues());
					return {
						kind: "ok",
						output: `${UNTRUSTED_CONTENT_BANNER}\n--- ${cmdRead.name}${cmdRead.truncated ? ", truncated" : ""} ---\n${text}`,
						details: { action: "read", name: cmdRead.name, truncated: cmdRead.truncated },
					};
				}
				if (cmdRead.status === "gone") {
					if (cmdRead.exit !== undefined) {
						return {
							kind: "ok",
							output: formatExitedCommandOutput(cmdRead.target, cmdRead.exit, await bashSecretValues()),
							details: {
								action: "read",
								name: cmdRead.target,
								exited: true,
								outcome: cmdRead.exit.outcome,
								exitCode: cmdRead.exit.exitCode,
							},
						};
					}
					return await formatGoneError(cmdRead.target, undefined);
				}
				if (cmdRead.status === "refused" || cmdRead.status === "unavailable") {
					return { kind: "error", message: `panes: ${cmdRead.reason}` };
				}
				const result = await deps.panes.read(target, lines);
				if (result.status === "read") {
					// A peer's terminal shows whatever its commands printed, so it is masked as bash output is.
					const text = maskPaneOutput(result.text, result.truncated, await bashSecretValues());
					return {
						kind: "ok",
						output: `${UNTRUSTED_CONTENT_BANNER}\n--- ${result.label}${result.truncated ? ", truncated" : ""} ---\n${text}`,
						details: { action: "read", name: result.label, truncated: result.truncated },
					};
				}
				if (result.status === "not-found") {
					return {
						kind: "error",
						message: `panes: no command or handoff pane matches '${target}' (it may have been closed)`,
					};
				}
				return { kind: "error", message: `panes: ${handoffMiss(result)}` };
			}
			if (action === "close") {
				if (target.length === 0) return { kind: "error", message: "panes: action=close requires target" };
				const result = await deps.panes.close(target);
				if (result.status === "closed") {
					const noun = result.kind === "tab" ? "tab" : "pane(s)";
					const kept = result.keptForeign ? " (left non-PanCode panes open)" : "";
					return {
						kind: "ok",
						output: `closed ${result.closed} ${noun}${result.labels.length > 0 ? `: ${result.labels.join(", ")}` : ""}${kept}.`,
						details: {
							action: "close",
							closed: result.closed,
							...(result.kind ? { kind: result.kind } : {}),
							...(result.keptForeign ? { keptForeign: true } : {}),
						},
					};
				}
				if (result.status === "not-found") {
					return { kind: "error", message: `panes: no PanCode-owned pane or tab matches '${result.target}'` };
				}
				return { kind: "error", message: `panes: ${result.reason}` };
			}
			return {
				kind: "error",
				message: `panes: action must be list, open, focus, rename, resize, zoom, park, wake, arrange, close, show, handoff, send, wait, or read; got '${action}'`,
			};
		},
	};
}
