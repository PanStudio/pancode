// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { RuntimeKind } from "../../core/runtime-vocabulary.js";
import type { BodyOf } from "../../lib/worker-wire/agentives.js";

/** Honest capability row recorded on `member.join` (spec 6.3). */
export type MemberCapabilities = BodyOf<"member.join">["capabilities"];

export interface MemberCapabilitiesInput {
	/** Resolved worker runtime (`http` | `sdk` | `subprocess`); omitted for ACP delegation. */
	runtime?: { readonly id: string; readonly kind: RuntimeKind };
	/** True when this member runs through external ACP delegation rather than a PanCode worker. */
	delegated?: boolean;
	/**
	 * True when the runtime exposes a live directive (`steer`) channel for this run:
	 * native HTTP workers, Claude SDK, and ACP peers whose adapter supports live prompt steering
	 * (`agy` 1.5.0+). Ignored for subprocess runtimes, which never steer.
	 */
	steers?: boolean;
	/**
	 * True when the `ledger` tool is bridged and admitted on this run's surface (native HTTP with
	 * tool support, or Claude SDK when `ledger` is in its bridged tool set). Ignored for
	 * subprocess, other SDK, and ACP runtimes, which carry no `ledger` tool.
	 */
	bridgesLedger?: boolean;
	/**
	 * True when the runtime drains addressed peer messages at turn boundaries (native HTTP
	 * pi-agent-core only). Ignored for SDK, subprocess, and ACP runtimes, which carry no
	 * turn-boundary peer-data hook.
	 */
	peerData?: boolean;
}

/** Honest capability row for every single-shot subprocess runtime (codex-cli, claude-code, opencode-cli, pi-cli, antigravity-code). */
export const SUBPROCESS_MEMBER_CAPABILITIES: Readonly<MemberCapabilities> = Object.freeze({
	hostFacts: true,
	readBoard: false,
	propose: false,
	peerData: false,
	directive: false,
	abort: true,
});

/**
 * Derive the honest `member.join` capability row for a runtime (spec 6.3).
 * Never claims a capability the runtime adapter does not actually implement:
 * - native (`http`, including `copilot-sdk`): hostFacts, abort, peerData (default true),
 *   directive (default true), readBoard/propose when `bridgesLedger` holds (default true).
 * - Claude SDK (`sdk`, `claude-sdk`): hostFacts, abort, directive (default true),
 *   readBoard/propose when `bridgesLedger` is true, peerData always false.
 * - other SDK (`sdk`, other id): hostFacts, abort, directive only when `steers` is true;
 *   readBoard, propose, peerData always false.
 * - subprocess (`codex-cli`, `claude-code`, `opencode-cli`, `pi-cli`, `antigravity-code`):
 *   hostFacts and abort only; readBoard, propose, peerData, directive always false.
 * - ACP delegation (`delegated: true`): hostFacts, abort, directive only when `steers` is true;
 *   readBoard, propose, peerData always false.
 */
export function memberCapabilities(input: MemberCapabilitiesInput): MemberCapabilities {
	if (input.delegated === true) {
		return {
			hostFacts: true,
			readBoard: false,
			propose: false,
			peerData: false,
			directive: input.steers === true,
			abort: true,
		};
	}
	const runtime = input.runtime;
	if (runtime === undefined || runtime.kind === "subprocess") {
		return { ...SUBPROCESS_MEMBER_CAPABILITIES };
	}
	if (runtime.kind === "http") {
		const ledger = input.bridgesLedger ?? true;
		return {
			hostFacts: true,
			readBoard: ledger,
			propose: ledger,
			peerData: input.peerData ?? ledger,
			directive: input.steers ?? true,
			abort: true,
		};
	}
	if (runtime.kind === "sdk" && runtime.id === "claude-sdk") {
		const ledger = input.bridgesLedger === true;
		return {
			hostFacts: true,
			readBoard: ledger,
			propose: ledger,
			peerData: false,
			directive: input.steers ?? true,
			abort: true,
		};
	}
	return {
		hostFacts: true,
		readBoard: false,
		propose: false,
		peerData: false,
		directive: input.steers === true,
		abort: true,
	};
}
