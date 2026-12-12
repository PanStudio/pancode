// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Static, Type } from "typebox";
import { ClientIdentity } from "./auth.js";
import { Id } from "./common.js";

const closed = { additionalProperties: false };
const OpaqueId = Type.String({ minLength: 1, maxLength: 128 });

export const ControlLink = Type.Object(
	{
		linkId: OpaqueId,
		label: Type.String({ maxLength: 80 }),
		surface: Type.Union([
			Type.Literal("tui"),
			Type.Literal("attach"),
			Type.Literal("acp"),
			Type.Literal("gui"),
			Type.Literal("headless"),
			Type.Literal("voice"),
		]),
		isOwner: Type.Boolean(),
	},
	closed,
);
export type ControlLink = Static<typeof ControlLink>;

export const SessionControlState = Type.Union([
	Type.Literal("unknown"),
	Type.Literal("held"),
	Type.Literal("reserved"),
	Type.Literal("ended"),
]);
export type SessionControlState = Static<typeof SessionControlState>;

export const SessionControlAction = Type.Union([
	Type.Object(
		{
			action: Type.Literal("handover"),
			targetLinkId: OpaqueId,
			/** Exact opaque host grantId captured at the holder's originating gesture. */
			grantId: OpaqueId,
		},
		closed,
	),
	Type.Object(
		{
			action: Type.Literal("reclaim"),
		},
		closed,
	),
]);
export type SessionControlAction = Static<typeof SessionControlAction>;

/** Host-adjudicated session input control view scoped to the requesting viewer's bound host link. */
export const SessionControl = Type.Object(
	{
		sessionId: Id,
		seq: Type.Integer({ minimum: 0 }),
		state: SessionControlState,
		/** Host-reported current holder link, or null while reserved/unknown/ended. */
		holder: Type.Union([ControlLink, Type.Null()]),
		/** Projection of holder into ClientIdentity shape; never an independent authority. */
		controller: Type.Union([ClientIdentity, Type.Null()]),
		/** This viewer's own server-bound host linkId, or null when unbound/unknown. */
		linkId: Type.Union([OpaqueId, Type.Null()]),
		/** Opaque host grantId ONLY for this viewer when it holds input; null for every watcher. */
		grantId: Type.Union([OpaqueId, Type.Null()]),
		/** Live input-eligible target links reported by the host (linkId != holder). */
		targets: Type.Array(ControlLink, { maxItems: 64 }),
		/** Strictly host-reported permitted.reclaim for this viewer's bound link. */
		canReclaim: Type.Boolean(),
		/** Strictly host-reported permitted.handover for this viewer's bound link. */
		canHandover: Type.Boolean(),
		you: ClientIdentity,
	},
	closed,
);
export type SessionControl = Static<typeof SessionControl>;
