// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Pure capability constants shared between the ACP `initialize` handshake and heavy runtime modules. */

/**
 * The closed set of option ids a `session/request_permission` from this server
 * offers, announced at initialize. `allow-once` grants; the two rejects deny and
 * differ only in what happens to the rest of the turn. `allow-session-scope`
 * rides only a sandbox escape whose card names a session scope (M-7), and grants
 * the call and that scope. A client that returns anything this ask did not offer
 * is denied, so minting `allow-always` cannot buy a grant this server never offered.
 */
export const ACP_PERMISSION_OPTION_IDS = [
	"allow-once",
	"reject-once",
	"reject-and-stop",
	"allow-session-scope",
] as const;

export const ACP_ASIDE_DRAFT_COUNTS = { min: 1, max: 4, default: 3 } as const;
export const ACP_STEERING_MODES = ["next-slot", "end-of-turn"] as const;
export const ACP_QUEUE_EDIT_OPS = ["remove", "restore", "move", "set_kind", "send_now"] as const;
