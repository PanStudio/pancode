// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Static, Type } from "typebox";
import { ClientIdentity } from "./auth.js";
import { Id } from "./common.js";
import { AcpSessionControlViewSchema } from "./wire.js";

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
		/** Strictly host-reported permitted.answerQuestion for this viewer's bound link. */
		canAnswerQuestion: Type.Boolean(),
		/** Strictly host-reported operator-only answer right while holding input. */
		canAnswerOperatorOnly: Type.Boolean(),
		/** Strictly host-reported human-holder elicitation decision right while holding input. */
		canAnswerElicitation: Type.Boolean(),
		/** Strictly host-reported permitted.approve for this viewer's bound link. */
		canApprove: Type.Boolean(),
		you: ClientIdentity,
	},
	closed,
);
export type SessionControl = Static<typeof SessionControl>;

const WatchedQuestionAnswer = Type.Object(
	{
		options: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 32 })),
		text: Type.Optional(Type.String({ minLength: 1, maxLength: 8_192 })),
	},
	closed,
);

/** Host-adjudicated control and input actions forwarded over an existing live observe subscription. */
export const WatchedSessionActionBody = Type.Union([
	Type.Object(
		{
			subscriptionId: OpaqueId,
			linkId: OpaqueId,
			action: Type.Literal("handover"),
			targetLinkId: OpaqueId,
			/** Exact opaque grantId captured from the holder's `control.yourGrantId`. */
			grantId: OpaqueId,
		},
		closed,
	),
	Type.Object(
		{
			subscriptionId: OpaqueId,
			linkId: OpaqueId,
			action: Type.Literal("reclaim"),
		},
		closed,
	),
	Type.Object(
		{
			subscriptionId: OpaqueId,
			linkId: OpaqueId,
			action: Type.Literal("rescue"),
		},
		closed,
	),
	Type.Object(
		{
			subscriptionId: OpaqueId,
			linkId: OpaqueId,
			action: Type.Literal("say"),
			grantId: OpaqueId,
			text: Type.String({ minLength: 1, maxLength: 8_192 }),
		},
		closed,
	),
	Type.Object(
		{
			subscriptionId: OpaqueId,
			linkId: OpaqueId,
			action: Type.Literal("interrupt"),
			grantId: OpaqueId,
		},
		closed,
	),
	Type.Object(
		{
			subscriptionId: OpaqueId,
			linkId: OpaqueId,
			action: Type.Literal("reply"),
			grantId: OpaqueId,
			requestId: OpaqueId,
			answers: Type.Array(WatchedQuestionAnswer, { minItems: 1, maxItems: 16 }),
		},
		closed,
	),
	Type.Object(
		{
			subscriptionId: OpaqueId,
			linkId: OpaqueId,
			action: Type.Literal("approve"),
			grantId: OpaqueId,
			requestId: OpaqueId,
		},
		closed,
	),
	Type.Object(
		{
			subscriptionId: OpaqueId,
			linkId: OpaqueId,
			action: Type.Literal("deny"),
			grantId: OpaqueId,
			requestId: OpaqueId,
		},
		closed,
	),
	Type.Object(
		{
			subscriptionId: OpaqueId,
			linkId: OpaqueId,
			action: Type.Literal("eligibility"),
			grantId: OpaqueId,
			targetLinkId: OpaqueId,
			inputEligible: Type.Boolean(),
		},
		closed,
	),
	Type.Object(
		{
			subscriptionId: OpaqueId,
			linkId: OpaqueId,
			action: Type.Literal("stop"),
			grantId: OpaqueId,
			reason: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
		},
		closed,
	),
]);
export type WatchedSessionActionBody = Static<typeof WatchedSessionActionBody>;

export const WatchedSessionActionResult = Type.Object(
	{
		ok: Type.Literal(true),
		subscriptionId: OpaqueId,
		linkId: Type.Union([OpaqueId, Type.Null()]),
		detail: Type.Optional(Type.String({ maxLength: 512 })),
		requestId: Type.Optional(OpaqueId),
		control: Type.Optional(AcpSessionControlViewSchema),
	},
	closed,
);
export type WatchedSessionActionResult = Static<typeof WatchedSessionActionResult>;
