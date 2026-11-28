// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The capability row a `member.join` carries (spec 13 F1): what the member's runtime can do with the ledger, so the
 * board and the operator see which seats can read, post, receive peer data, take a directive or be aborted. The kernel
 * enforces `propose`: a seat whose latest join says false has its posts refused.
 */

import type { BodyOf } from "../../lib/worker-wire/agentives.js";

export type MemberCapabilities = BodyOf<"member.join">["capabilities"];

export interface CapabilityInput {
	/** `kind` is the runtime vocabulary's http | sdk | subprocess; `id` tells the Claude SDK from other SDKs. */
	runtime: { id: string; kind: string };
	/** An ACP delegated run: the peer agent owns its own loop and tools. */
	delegated: boolean;
	/** The run takes live steers. */
	steers: boolean;
	/** The Claude SDK bridges PanCode's `ledger` tool into its tool set. */
	bridgesLedger: boolean;
}

export function capabilityRow(input: CapabilityInput): MemberCapabilities {
	const base = { hostFacts: true, abort: true };
	if (input.delegated) return { ...base, readBoard: false, propose: false, peerData: false, directive: input.steers };
	if (input.runtime.kind === "http")
		return { ...base, readBoard: true, propose: true, peerData: true, directive: input.steers };
	if (input.runtime.kind === "sdk") {
		const bridged = input.runtime.id === "claude-sdk" && input.bridgesLedger;
		return { ...base, readBoard: bridged, propose: bridged, peerData: false, directive: input.steers };
	}
	return { ...base, readBoard: false, propose: false, peerData: false, directive: false };
}
