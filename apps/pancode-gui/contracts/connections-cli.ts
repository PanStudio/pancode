// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Static, Type } from "typebox";
import { Id } from "./common.js";
import { SettingsOrigin, SettingsReport } from "./settings.js";
import { AcpConnectionProbe as ConnectionProbe } from "./wire.js";

const closed = { additionalProperties: false };
const text = Type.String({ maxLength: 256 });
const nullable = Type.Union([text, Type.Null()]);
export const CliConnections = Type.Object(
	{
		connections: Type.Array(
			Type.Object(
				{
					id: text,
					runtime: text,
					url: Type.Union([Type.String({ maxLength: 2048 }), Type.Null()]),
					/** The runtime supplies its own endpoint, so no URL is configured. False when a configured URL is not reportable. */
					builtIn: Type.Boolean(),
					defaultModel: nullable,
					available: Type.Boolean(),
					health: text,
					tier: text,
					models: Type.Array(text, { maxItems: 200 }),
					modelsTruncated: Type.Boolean(),
					contextWindow: Type.Union([Type.Number(), Type.Null()]),
				},
				closed,
			),
			{ maxItems: 200 },
		),
		truncated: Type.Boolean(),
	},
	closed,
);
export const ConnectionOperationResult = Type.Object(
	{
		kind: Type.Literal("connections"),
		id: Id,
		message: Type.String(),
		exitCode: Type.Literal(0),
		connections: CliConnections,
		/** What a connection check found, so the panel names a missing component rather than a reachability verdict. */
		probe: Type.Optional(ConnectionProbe),
		settings: Type.Optional(SettingsReport),
	},
	closed,
);
export const Routing = Type.Object(
	{
		models: Type.Array(
			Type.Object(
				{
					connection: text,
					runtime: text,
					id: nullable,
					capabilities: text,
					context: Type.Union([Type.Number(), Type.Null()]),
					maxOutputTokens: Type.Union([Type.Number(), Type.Null()]),
					state: nullable,
				},
				closed,
			),
			{ maxItems: 2000 },
		),
		/** The active preset, null when none is chosen. */
		preset: nullable,
		/** The active preset's routed slots. */
		slots: Type.Array(
			Type.Object(
				{ slot: text, connection: text, runtime: nullable, model: nullable, thinkingLevel: text },
				closed,
			),
			{ maxItems: 2000 },
		),
		/** The fleet default an agent whose slot is unset uses; null when no default connection is set. */
		default: Type.Union([
			Type.Object(
				{
					connection: text,
					runtime: nullable,
					model: nullable,
					thinkingLevel: text,
					source: Type.Optional(SettingsOrigin),
				},
				closed,
			),
			Type.Null(),
		]),
		bindings: Type.Array(
			Type.Object(
				{ agentId: text, slot: text, connection: nullable, model: nullable, resolved: Type.Boolean() },
				closed,
			),
			{ maxItems: 2000 },
		),
		truncated: Type.Boolean(),
	},
	closed,
);
export type CliConnections = Static<typeof CliConnections>;
export type ConnectionOperationResult = Static<typeof ConnectionOperationResult>;
export type Routing = Static<typeof Routing>;
