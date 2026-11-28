// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Static } from "typebox";
import { Type } from "typebox";
import {
	AcpCollectivesAudience as CollectivesAudience,
	AcpCollectivesCapability as CollectivesCapability,
	AcpCollectivesCursor as CollectivesCursor,
	AcpCollectivesDeltaEntry as CollectivesDeltaEntry,
	AcpCollectivesDeltas as CollectivesDeltas,
	AcpCollectivesFollowResult as CollectivesFollowResult,
	AcpCollectivesRights as CollectivesRights,
	AcpCollectivesSnapshot as CollectivesSnapshot,
	AcpCollectivesUpdateNotification as CollectivesUpdateNotification,
	AcpScopedCollective as ScopedCollective,
} from "./wire.js";

export {
	CollectivesAudience,
	CollectivesCapability,
	CollectivesCursor,
	CollectivesDeltaEntry,
	CollectivesDeltas,
	CollectivesFollowResult,
	CollectivesRights,
	CollectivesSnapshot,
	CollectivesUpdateNotification,
	ScopedCollective,
};

const closed = { additionalProperties: false };

export const CollectivesDeltasRequest = Type.Object(
	{
		cursor: CollectivesCursor,
		maxBytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: 262_144 })),
	},
	closed,
);
export type CollectivesDeltasRequest = Static<typeof CollectivesDeltasRequest>;

export const FleetCollectivesResponse = Type.Object(
	{
		items: Type.Array(CollectivesSnapshot, { maxItems: 64 }),
	},
	closed,
);
export type FleetCollectivesResponse = Static<typeof FleetCollectivesResponse>;

export type CollectivesReadRequest =
	| { kind: "session"; sessionId: string }
	| { kind: "deltas"; sessionId: string; cursor: CollectivesCursor; maxBytes?: number }
	| { kind: "list" };
