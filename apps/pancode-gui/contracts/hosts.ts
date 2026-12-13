// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Static } from "typebox";
import { Type } from "typebox";
import { Id } from "./common.js";

const closed = { additionalProperties: false };
const nullableText = Type.Union([Type.String(), Type.Null()]);
export const HostId = Type.String({ pattern: "^(?!local$)[A-Za-z0-9][A-Za-z0-9_-]{0,63}$" });
export const EndpointKey = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const HostAdd = Type.Object(
	{
		id: HostId,
		host: Type.String({ minLength: 1, maxLength: 253, pattern: "^[A-Za-z0-9:][A-Za-z0-9._:-]*$" }),
		user: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_][A-Za-z0-9_.-]*$" })),
		port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
		maxWorkers: Type.Integer({ minimum: 1, maximum: 1024 }),
		labels: Type.Array(Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" }), {
			maxItems: 32,
			uniqueItems: true,
		}),
	},
	closed,
);
export type HostAdd = Static<typeof HostAdd>;
export const HostMutation = Type.Union([
	Type.Object({ action: Type.Literal("add"), host: HostAdd }, closed),
	Type.Object({ action: Type.Literal("remove"), id: HostId, confirmed: Type.Literal(true) }, closed),
	Type.Object({ action: Type.Literal("check"), id: HostId, confirmed: Type.Literal(true) }, closed),
]);
export type HostMutation = Static<typeof HostMutation>;
const HostChecks = Type.Object(
	{
		reachable: Type.Boolean(),
		pancodePresent: Type.Boolean(),
		versionMatch: Type.Boolean(),
		pathParity: Type.Boolean(),
		stateDirWritable: Type.Boolean(),
	},
	closed,
);
export const Host = Type.Object(
	{
		id: HostId,
		endpointKey: EndpointKey,
		host: Type.String(),
		user: nullableText,
		port: Type.Union([Type.Integer(), Type.Null()]),
		maxWorkers: Type.Integer(),
		labels: Type.Array(Type.String()),
		// The current fleet registry has no enable/disable switch.
		enabled: Type.Null(),
		readiness: Type.Union([
			Type.Literal("not checked"),
			Type.Literal("ready for this project"),
			Type.Literal("needs attention"),
			Type.Literal("offline"),
		]),
		reason: nullableText,
		checkedAt: nullableText,
		ageMs: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
		checks: Type.Union([HostChecks, Type.Null()]),
		localVersion: nullableText,
		remoteVersion: nullableText,
		note: nullableText,
		project: Type.Union([
			Type.Null(),
			Type.Object(
				{
					kind: Type.Union([Type.Literal("shared"), Type.Literal("independent"), Type.Literal("unverified")]),
					head: nullableText,
					reason: nullableText,
				},
				closed,
			),
		]),
	},
	closed,
);
export type Host = Static<typeof Host>;
export const Hosts = Type.Object(
	{
		/** Null with no workspace open: the registry is listed, and no project's readiness applies. */
		workspaceId: Type.Union([Id, Type.Null()]),
		projectRoot: Type.Union([Type.String(), Type.Null()]),
		observedAt: Type.String(),
		hosts: Type.Array(Host),
	},
	closed,
);
export type Hosts = Static<typeof Hosts>;

/** How far this app has come in reaching a host's own GUI over SSH. */
export const HostAttachmentState = Type.Union([
	Type.Literal("detached"),
	Type.Literal("connecting"),
	Type.Literal("ready"),
	Type.Literal("failed"),
	Type.Literal("version-mismatch"),
]);
export type HostAttachmentState = Static<typeof HostAttachmentState>;
export const HostAttachment = Type.Object(
	{
		id: HostId,
		endpointKey: EndpointKey,
		destination: Type.String(),
		host: Type.String(),
		state: HostAttachmentState,
		/** When the state was entered. */
		since: Type.String(),
		/** Why the attachment failed or was refused; null in every other state. */
		detail: nullableText,
		/** Reconnects made since the last explicit open. */
		attempt: Type.Integer({ minimum: 0 }),
		/** When the next reconnect is due, while one is scheduled. */
		retryAt: nullableText,
		/** What the host's own GUI reported about itself once it answered. */
		remote: Type.Union([
			Type.Null(),
			Type.Object({ pancode: Type.String(), build: nullableText, host: Type.String() }, closed),
		]),
	},
	closed,
);
export type HostAttachment = Static<typeof HostAttachment>;
export const HostAttachments = Type.Object({ attachments: Type.Array(HostAttachment) }, closed);
export type HostAttachments = Static<typeof HostAttachments>;

export const HostCandidate = Type.Object(
	{
		name: Type.String(),
		address: Type.String(),
		os: nullableText,
		online: Type.Union([Type.Boolean(), Type.Null()]),
		source: Type.Union([Type.Literal("tailscale"), Type.Literal("ssh-config")]),
		registeredAs: nullableText,
		note: nullableText,
	},
	closed,
);
export type HostCandidate = Static<typeof HostCandidate>;
export const HostCandidates = Type.Object(
	{
		self: Type.Union([Type.Null(), Type.Object({ dnsName: nullableText, os: nullableText }, closed)]),
		phones: Type.Integer({ minimum: 0 }),
		tailscale: Type.Union([
			Type.Literal("ok"),
			Type.Literal("missing"),
			Type.Literal("signed_out"),
			Type.Literal("unavailable"),
			Type.Literal("invalid"),
		]),
		reason: nullableText,
		candidates: Type.Array(HostCandidate),
	},
	closed,
);
export type HostCandidates = Static<typeof HostCandidates>;
