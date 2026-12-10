// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Static, type TLiteral, Type } from "typebox";
import { SETTINGS_ORIGINS } from "../../../src/core/views/settings-origins.js";
import { TrustSurface } from "./review.js";

const closed = { additionalProperties: false };
type LiteralTuple<T extends readonly string[]> = { -readonly [K in keyof T]: TLiteral<T[K]> };
export const SettingsOrigin = Type.Union(
	SETTINGS_ORIGINS.map((origin) => Type.Literal(origin)) as LiteralTuple<typeof SETTINGS_ORIGINS>,
);
export const SettingRow = Type.Object(
	{
		key: Type.String(),
		source: SettingsOrigin,
		value: Type.Union([
			Type.String(),
			Type.Number(),
			Type.Boolean(),
			Type.Null(),
			Type.Array(Type.Unknown(), { maxItems: 0 }),
			Type.Object({}, closed),
		]),
		redacted: Type.Boolean(),
	},
	closed,
);
const PortableKeyOverride = Type.Object(
	{
		keys: Type.Array(Type.String({ pattern: "^alt\\+[a-z]$" }), { maxItems: 26 }),
		omitted: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 32 }),
	},
	closed,
);
/**
 * The user layer's `interface.keybindings` for the actions both surfaces bind, as the app can bind
 * them, and `interface.optionAsAlt`. `unread` when the user file or either key did not validate: the
 * app then binds no shared chord rather than defaults the operator may have replaced.
 */
export const KeyboardSettingsProjection = Type.Union([
	Type.Object(
		{
			status: Type.Literal("ready"),
			projection: Type.Object(
				{
					// The values of OPTION_AS_ALT_VALUES and the keys of SHARED_KEYBOARD_ACTIONS
					// (src/core/views/keyboard-actions.ts); the server checks each report against this closed shape.
					optionAsAlt: Type.Union([Type.Literal("auto"), Type.Literal("both"), Type.Literal("left")]),
					overrides: Type.Object(
						{
							model: Type.Optional(PortableKeyOverride),
							outputDetail: Type.Optional(PortableKeyOverride),
							hub: Type.Optional(PortableKeyOverride),
							details: Type.Optional(PortableKeyOverride),
							workers: Type.Optional(PortableKeyOverride),
							queue: Type.Optional(PortableKeyOverride),
							sendNow: Type.Optional(PortableKeyOverride),
						},
						closed,
					),
				},
				closed,
			),
		},
		closed,
	),
	Type.Object({ status: Type.Literal("unread"), reason: Type.String({ maxLength: 512 }) }, closed),
]);
export const SettingsReport = Type.Object(
	{
		/** Optional on the wire type only so an embedded or older report still checks; the server always sends it. */
		keyboard: Type.Optional(KeyboardSettingsProjection),
		rows: Type.Array(SettingRow),
		layers: Type.Array(Type.Object({ origin: SettingsOrigin, path: Type.String(), present: Type.Boolean() }, closed)),
		issues: Type.Array(
			Type.Object(
				{
					origin: SettingsOrigin,
					path: Type.String(),
					kind: Type.String(),
					message: Type.String(),
					/** Set on a `trust` issue: the project surface whose review would apply the ignored file. */
					surface: Type.Optional(TrustSurface),
				},
				closed,
			),
		),
	},
	closed,
);
const ConfigCategory = Type.Union([
	Type.Literal("settings"),
	Type.Literal("pancode-md"),
	Type.Literal("rule"),
	Type.Literal("operator-profile"),
	Type.Literal("hook"),
	Type.Literal("extension"),
	Type.Literal("skill-root"),
	Type.Literal("prompt-root"),
	Type.Literal("agent-root"),
	Type.Literal("playbook-root"),
	Type.Literal("safety"),
	Type.Literal("memory"),
]);
const ConfigEntry = Type.Object(
	{
		category: ConfigCategory,
		id: Type.String(),
		scope: Type.String(),
		sourcePath: Type.Optional(Type.String()),
		hash: Type.Optional(Type.String()),
		trust: Type.Optional(Type.Union([Type.Literal("trusted"), Type.Literal("untrusted"), Type.Literal("n/a")])),
		precedence: Type.Optional(
			Type.Union([Type.Literal("winner"), Type.Literal("loser"), Type.Literal("single"), Type.Literal("layer")]),
		),
		reloadClass: Type.Union([
			Type.Literal("hot"),
			Type.Literal("next-turn"),
			Type.Literal("reload"),
			Type.Literal("restart"),
			Type.Literal("n/a"),
		]),
		contextCostTokens: Type.Optional(Type.Number()),
		facts: Type.Record(Type.String(), Type.Union([Type.Number(), Type.Boolean()])),
	},
	closed,
);
export const ConfigGraph = Type.Object(
	{
		categories: Type.Array(ConfigCategory),
		entries: Type.Array(ConfigEntry),
		issues: Type.Array(
			Type.Object({ category: Type.String(), count: Type.Integer({ minimum: 1 }), message: Type.String() }, closed),
		),
	},
	closed,
);
export type SettingRow = Static<typeof SettingRow>;
export type SettingsReport = Static<typeof SettingsReport>;
export type ConfigGraph = Static<typeof ConfigGraph>;
