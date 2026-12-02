// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { EgressOrigin, EgressPresetPacks } from "../../core/sandbox/egress/policy.js";
import {
	egressGrants,
	egressPresetForOrigin,
	egressPresetOrigins,
	installedEgressPresetPacks,
	originKey,
} from "../../core/sandbox/egress/policy.js";
import type { MainSandboxPolicy } from "../../core/sandbox/main-session.js";
import { ToolNames } from "../../core/tool-names.js";
import { SHELL_EGRESS_RULE_ID } from "../../core/views/approval-words.js";
import type { ClassifierCall } from "../../domains/safety/action-classifier.js";
import { evaluateAdmission } from "../../domains/safety/admission.js";
import type { SafetyDecision } from "../../domains/safety/contract.js";
import type { PermissionRequiredMeta, RegistryDeps, RegistryVerdict, ToolInvokeOptions } from "./contract.js";
import { withRegistryScope } from "./nested-calls.js";
import { PARK_ABORT_REASON } from "./verdicts.js";

const DENY_HINT = "Denying is remembered until this session ends or restarts.";

/** A call parked on the approval queue for an ask only the operator answers. */
export interface OperatorAskEntry {
	call: ClassifierCall;
	decision: SafetyDecision;
	meta: PermissionRequiredMeta;
	resolve(verdict: RegistryVerdict): void;
	closePark(): void;
	options?: ToolInvokeOptions;
	abortCleanup?: () => void;
	/** Settles the ask once the operator approves it, in place of the registry's own resume. */
	approve?(requestedBy: string | undefined): void;
	/** Settles the ask as unasked (not remembered as a denial) when its turn ends. */
	cancelUnasked?(): void;
}

/** The registry's approval queue, as the operator-only asks use it. */
export interface OperatorAskQueue {
	parked: OperatorAskEntry[];
	/** True while a surface listens for approval cards. */
	cardsRendered(): boolean;
	nextRequestId(): string;
	cancel(requestId: string, reason: string): void;
	record(
		call: ClassifierCall,
		decision: SafetyDecision,
		disposition: "allowed" | "blocked" | "permission_requested",
		overrides?: { reasonCode?: string; requestId?: string },
	): void;
	notify(call: ClassifierCall, decision: SafetyDecision, meta: PermissionRequiredMeta): void;
}

/** Parks an operator-only ask: a run abort cancels it, and it is recorded as requested and shown on the card. */
export function enqueueOperatorAsk(queue: OperatorAskQueue, entry: OperatorAskEntry, reasonCode: string): void {
	const signal = entry.options?.signal;
	if (signal !== undefined) {
		const abort = () => queue.cancel(entry.meta.requestId, PARK_ABORT_REASON);
		signal.addEventListener("abort", abort, { once: true });
		entry.abortCleanup = () => signal.removeEventListener("abort", abort);
	}
	queue.parked.push(entry);
	queue.record(entry.call, entry.decision, "permission_requested", { requestId: entry.meta.requestId, reasonCode });
	queue.notify(entry.call, entry.decision, entry.meta);
}

/**
 * `safety.egress.main` for the main session's contained shells, with the
 * attended live ask (D10). Origins the operator allowed or refused are kept
 * per session and end with it.
 */
export function createShellEgress(
	deps: Pick<
		RegistryDeps,
		"sandboxEgress" | "currentSessionId" | "principal" | "operatorAttends" | "unattendedAsks" | "safety"
	>,
	queue: OperatorAskQueue,
) {
	const sessions = new Map<string, { granted: Set<string>; denied: Set<string> }>();
	/** One live ask per origin per session, shared by every launch waiting on it. */
	const asks = new Map<string, Promise<boolean | "unasked">>();
	const sessionKey = (options: ToolInvokeOptions | undefined) => options?.sessionId ?? deps.currentSessionId?.() ?? "";
	const session = (options: ToolInvokeOptions | undefined) => {
		const key = sessionKey(options);
		let state = sessions.get(key);
		if (state === undefined) {
			state = { granted: new Set(), denied: new Set() };
			sessions.set(key, state);
		}
		return state;
	};

	const park = (
		origin: EgressOrigin,
		key: string,
		options: ToolInvokeOptions | undefined,
		presetPacks?: EgressPresetPacks,
		sourceCall?: ClassifierCall,
	): Promise<boolean | "unasked"> => {
		const url =
			origin.port === 443
				? `https://${origin.host}/`
				: origin.port === 80
					? `http://${origin.host}/`
					: `tcp://${origin.host}:${origin.port}`;
		const probe: ClassifierCall = Object.freeze({ tool: ToolNames.WebRead, args: Object.freeze({ url }) });
		const sourceCommand =
			typeof sourceCall?.args?.command === "string" && sourceCall.args.command.trim().length > 0
				? sourceCall.args.command
				: undefined;
		const sourceScript =
			typeof sourceCall?.args?.script === "string" && sourceCall.args.script.trim().length > 0
				? sourceCall.args.script
				: undefined;
		const cardArgs: Record<string, unknown> = {
			url,
			...(sourceCommand !== undefined ? { command: sourceCommand } : {}),
			...(sourceScript !== undefined ? { script: sourceScript } : {}),
		};
		const call: ClassifierCall = Object.freeze({
			tool: sourceCall?.tool ?? ToolNames.Bash,
			args: Object.freeze(cardArgs),
		});
		const preset = egressPresetForOrigin(origin);
		const bundleKeys = preset !== null ? egressPresetOrigins(preset) : [key];
		const targetLabel = preset !== null && bundleKeys.length > 1 ? `${bundleKeys.join(", ")} (preset ${preset})` : key;
		const packs = preset !== null ? presetPacks?.[preset] : undefined;
		const how = "Settings -> Safety -> Sandbox, pancode configure --settings, or user settings.yaml";
		const grantNote =
			preset !== null
				? `safety.egress.main.presets (${preset})${packs?.length ? ` (declared by ${packs.join(", ")})` : ""} or safety.egress.main.allow grants it for good (${how}).`
				: `safety.egress.main.allow grants it for good (${how}).`;
		const detail = `Allow your session's sandboxed commands to connect to ${targetLabel}? Approving lasts until this session ends or restarts; ${grantNote}`;
		const admission = evaluateAdmission({
			principal: "main",
			effects: [probe],
			safety: deps.safety,
			autonomy: "default",
			confirmationRuleId: SHELL_EGRESS_RULE_ID,
			confirmationText: { detail, hints: [DENY_HINT] },
		});
		if (admission.kind !== "ask") {
			if (admission.kind === "deny") queue.record(call, admission.decision, "blocked");
			return Promise.resolve(false);
		}
		const decision: SafetyDecision = {
			...admission.decision,
			kind: "ask",
			confirmationRuleId: SHELL_EGRESS_RULE_ID,
			rejection: { short: `Sandboxed command wants network access: ${targetLabel}`, detail, hints: [DENY_HINT] },
		};
		const meta: PermissionRequiredMeta = {
			requestId: queue.nextRequestId(),
			axis: `net:${SHELL_EGRESS_RULE_ID}`,
			approvalAuthority: "operator",
			...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
			...(options?.turnId !== undefined ? { turnId: options.turnId } : {}),
			...(options?.toolCallId !== undefined ? { toolCallId: options.toolCallId } : {}),
		};
		const reasonCode = `confirmation:${SHELL_EGRESS_RULE_ID}`;
		return new Promise<boolean | "unasked">((resolve) => {
			const entry: OperatorAskEntry = {
				call,
				decision,
				meta,
				closePark: () => {},
				...(options !== undefined ? { options } : {}),
				resolve(verdict) {
					resolve(verdict.kind === "ok" && verdict.result.kind === "ok");
				},
				approve(requestedBy) {
					queue.record(call, decision, "allowed", { requestId: meta.requestId, reasonCode });
					entry.resolve(egressApprovedVerdict(decision, meta.requestId, requestedBy));
				},
				cancelUnasked() {
					resolve("unasked");
				},
			};
			enqueueOperatorAsk(queue, entry, reasonCode);
		});
	};

	/**
	 * The live ask: a contained command's connection to an origin outside its
	 * grants waits while the operator decides on the approval card every
	 * surface already renders. Approving grants that exact origin to the
	 * session's contained commands until the session ends; a denial, the
	 * card's unattended window or a cancelled call is remembered as a denial
	 * for the session, while cancelling as unasked when the turn settles leaves
	 * denial memory untouched so the next command asks again. Within its turn,
	 * the card outlives a command that gives up waiting, and its answer still
	 * holds for the session's next command. Workers, headless runs and contained
	 * yolo, which nobody answers, are refused at once.
	 */
	const requestApproval = async (
		origin: EgressOrigin,
		options: ToolInvokeOptions | undefined,
		presetPacks?: EgressPresetPacks,
		sourceCall?: ClassifierCall,
	): Promise<boolean | "session" | "unasked"> => {
		const key = originKey(origin);
		const state = session(options);
		if (state.granted.has(key)) return "session";
		if (state.denied.has(key)) return false;
		if (
			(deps.principal ?? "main") !== "main" ||
			options?.signal?.aborted === true ||
			!queue.cardsRendered() ||
			deps.operatorAttends?.() !== true ||
			deps.unattendedAsks?.() === true
		)
			return "unasked";
		const preset = egressPresetForOrigin(origin);
		const bundleKeys = preset !== null ? egressPresetOrigins(preset) : [key];
		const askKey = `${sessionKey(options)}\u0000${preset !== null ? `preset:${preset}` : key}`;
		const pending = asks.get(askKey);
		if (pending !== undefined) return await pending;
		const asked = withRegistryScope(options, () => park(origin, key, options, presetPacks, sourceCall)).then(
			(outcome) => {
				if (outcome === true) for (const entry of bundleKeys) state.granted.add(entry);
				else if (outcome === false) for (const entry of bundleKeys) state.denied.add(entry);
				return outcome;
			},
		);
		asks.set(askKey, asked);
		try {
			return await asked;
		} finally {
			asks.delete(askKey);
		}
	};

	return {
		/**
		 * `safety.egress.main` on a contained call's policy: off loses the
		 * network, open keeps the host's, proxied reaches only PanCode's proxy
		 * with the operator's grants and the origins approved this session, and
		 * asks the operator about any other while the call runs.
		 */
		apply(
			policy: MainSandboxPolicy,
			options: ToolInvokeOptions | undefined,
			sourceCall?: ClassifierCall,
		): MainSandboxPolicy {
			const settings = deps.sandboxEgress?.();
			if (settings === undefined || settings.main.mode === "open") return policy;
			if (settings.main.mode === "off") return { ...policy, network: false };
			const workspace = policy.readOnly === true ? process.cwd() : (policy.writableRoots[0] ?? process.cwd());
			const presetPacks = installedEgressPresetPacks(workspace);
			return {
				...policy,
				egress: {
					grants: egressGrants(settings.main.allow, settings.main.presets, session(options).granted),
					ask: (origin) => requestApproval(origin, options, presetPacks, sourceCall),
					denyHint:
						"the operator can allow it when asked, or add it to safety.egress.main.presets or safety.egress.main.allow in Settings (Safety -> Sandbox), pancode configure --settings, or user settings.yaml",
					...(presetPacks !== undefined ? { presetPacks } : {}),
					...(settings.upstreamProxy !== null ? { upstreamProxy: settings.upstreamProxy } : {}),
				},
			};
		},
	};
}

/** The verdict an operator's approval of a parked egress ask settles with. */
function egressApprovedVerdict(
	decision: SafetyDecision,
	requestId: string,
	requestedBy: string | undefined,
): RegistryVerdict {
	return {
		kind: "ok",
		decision,
		result: {
			kind: "ok",
			output: "Network access approved for this session's sandboxed commands.",
			details: { requestId, requestedBy },
		},
	};
}
