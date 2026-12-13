// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Summary carry (CONTRACTS.md §3.5).
 *
 * A later summary embeds the current validated folded payload: the same
 * identity, the same agent-authored note, the original policy, the original
 * commit envelope/outcome/refs and spent attempts, with `state` advanced to the
 * latest delivery, acknowledgement, pause or explicit resume. It never
 * manufactures a commit and never turns an eviction-only outcome into a
 * summarized one.
 *
 * This function is a projection of a validated fold. It neither reads a clock,
 * mints an id, nor writes anything.
 */

import type { ContinuityCheckpointPayload, ContinuityFoldResult } from "./contract.js";
import { HANDOFF_SCHEMA_VERSION } from "./contract.js";
import { isContinuityCheckpointPayload } from "./validate.js";

/**
 * The payload a summary written now should carry, or null when this fold has
 * nothing durable to carry.
 *
 * A carry requires a commit: before one exists there is no checkpoint to
 * project, only an in-flight transaction whose own records are the evidence.
 * The result is validated before being returned, so a fold that produced a
 * shape this core would refuse to read back cannot be written out.
 */
export function continuityPayloadFromFold(fold: ContinuityFoldResult): ContinuityCheckpointPayload | null {
	// Only a validated fold may be published. This is not the same as execution
	// authority: a paused or inherited historical transaction is recall-only and
	// still carries perfectly well, while a chain with conflicting copies or a
	// malformed record has nothing trustworthy to write forward.
	if (!fold.validated) return null;
	if (!fold.identity || !fold.accepted || !fold.policy || !fold.commit || !fold.state) return null;
	const payload: ContinuityCheckpointPayload = {
		schemaVersion: HANDOFF_SCHEMA_VERSION,
		identity: fold.identity,
		accepted: fold.accepted,
		policy: fold.policy,
		commit: fold.commit,
		state: fold.state,
	};
	return isContinuityCheckpointPayload(payload) ? payload : null;
}
