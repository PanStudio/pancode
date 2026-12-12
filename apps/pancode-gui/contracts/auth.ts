// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Static, Type } from "typebox";

/** A browser window, launcher probe or proxy hop the server has issued a credential to. */
const ClientId = Type.String({ pattern: "^[A-Za-z0-9_-]{8,64}$" });
const ClientLabel = Type.String({ minLength: 1, maxLength: 80 });
/** 32 bytes as 43 base64url characters: the launch token and every credential, ticket, challenge and proof. */
export const Token = Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" });
export const ClientIdentity = Type.Object({ clientId: ClientId, label: ClientLabel }, { additionalProperties: false });
export type ClientIdentity = Static<typeof ClientIdentity>;

/**
 * The only request the launch token opens. `resume` asks for the id this window held before a reload
 * or a server restart; the server grants it only while no live credential holds that id.
 */
export const ClientBootstrap = Type.Object(
	{
		label: Type.Optional(ClientLabel),
		resume: Type.Optional(ClientId),
		/** A challenge from POST /api/auth/challenge, spent by this request. */
		challenge: Type.Optional(Token),
		/** A launcher's proof that it holds the launch token, over `challenge` and the port it dialed; the token itself is never sent. */
		proof: Type.Optional(Token),
		/** A single-use launch ticket from the URL a launcher opened. */
		ticket: Type.Optional(Token),
	},
	{ additionalProperties: false },
);
export type ClientBootstrap = Static<typeof ClientBootstrap>;
export const ClientCredential = Type.Object(
	{
		clientId: ClientId,
		label: ClientLabel,
		/** Bearer for every other API request. Held in memory; never placed in a URL. */
		credential: Token,
		expiresAt: Type.String(),
		/** Seconds until the server refuses this credential, and until the client should rotate it. */
		expiresIn: Type.Integer({ minimum: 1 }),
		rotateIn: Type.Integer({ minimum: 0 }),
		/** The app's answer to a launcher's proof, which tells the launcher this listener holds the same launch token. */
		serverProof: Type.Optional(Token),
	},
	{ additionalProperties: false },
);
export type ClientCredential = Static<typeof ClientCredential>;
/** A single-use, short-lived challenge a launcher proves the launch token over, so a proof works once and only here. */
export const LaunchChallenge = Type.Object(
	{ challenge: Token, expiresIn: Type.Integer({ minimum: 1 }) },
	{ additionalProperties: false },
);
export type LaunchChallenge = Static<typeof LaunchChallenge>;
/** A single-use, short-lived proof for the one request a browser cannot attach a header to. */
export const EventTicket = Type.Object(
	{ ticket: Token, expiresIn: Type.Integer({ minimum: 1 }) },
	{ additionalProperties: false },
);
export type EventTicket = Static<typeof EventTicket>;
/** Optional request body for POST /api/auth/launch-ticket; `network` requests the 10-minute off-host ticket lifetime. */
export const LaunchTicketRequest = Type.Object(
	{ network: Type.Optional(Type.Boolean()) },
	{ additionalProperties: false },
);
export type LaunchTicketRequest = Static<typeof LaunchTicketRequest>;
/** A browser signed in at this computer's tailnet address that survives restarts until signed out or idle for 7 days. */
export const TailnetDevice = Type.Object(
	{
		id: ClientId,
		label: ClientLabel,
		lastSeen: Type.String(),
		current: Type.Boolean(),
		active: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export type TailnetDevice = Static<typeof TailnetDevice>;
export const TailnetDevices = Type.Object({ devices: Type.Array(TailnetDevice) }, { additionalProperties: false });
export type TailnetDevices = Static<typeof TailnetDevices>;
export const TailnetDeviceParams = Type.Object({ id: ClientId }, { additionalProperties: false });
export type TailnetDeviceParams = Static<typeof TailnetDeviceParams>;
