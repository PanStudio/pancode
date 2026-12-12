// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Static, Type } from "typebox";
import { ClientIdentity } from "./auth.js";
import { Id } from "./common.js";

export const SessionControlState = Type.Union([
	Type.Literal("unknown"),
	Type.Literal("held"),
	Type.Literal("reserved"),
]);
export type SessionControlState = Static<typeof SessionControlState>;

export const SessionControlAction = Type.Union([
	Type.Object(
		{
			action: Type.Literal("handover"),
			targetClientId: Id,
			/** Grant revision observed when initiating handover, preventing stale-grant upgrade after a round trip. */
			grantId: Type.Optional(Type.Integer({ minimum: 1 })),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Literal("reclaim"),
		},
		{ additionalProperties: false },
	),
]);
export type SessionControlAction = Static<typeof SessionControlAction>;

/** Who currently holds input control of a live session, or whether control is reserved after holder loss. */
export const SessionControl = Type.Object(
	{
		sessionId: Id,
		state: SessionControlState,
		/** Current active holder, or null while control is reserved after holder loss. */
		controller: Type.Union([ClientIdentity, Type.Null()]),
		/** Verified owner allowed to reclaim control after confirmed holder loss. */
		owner: Type.Union([ClientIdentity, Type.Null()]),
		/** Monotonic grant id from the host, or null when control state is unknown/unprojected. */
		grantId: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
		/** Other connected, admitted watchers currently eligible to receive an explicit handover. */
		watchers: Type.Array(ClientIdentity, { maxItems: 64 }),
		/** True only when `you` is the verified owner and control is reserved after confirmed holder loss. */
		canReclaim: Type.Boolean(),
		you: ClientIdentity,
	},
	{ additionalProperties: false },
);
export type SessionControl = Static<typeof SessionControl>;
