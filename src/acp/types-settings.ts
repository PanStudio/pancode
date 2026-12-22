// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Safe settings and connections: the `_pancode/settings` read and patch shapes,
 * the connection list and probe result, and the model-to-connection setting paths.
 */

import type { Static } from "typebox";
import { Type } from "typebox";
import { DATA_CLASSES } from "../core/data-class.js";
import { literalUnion } from "../core/telemetry/enums.js";
import { THINKING_LEVELS } from "../core/views/thinking-levels.js";
import {
	ACP_CONNECTION_MODEL_LIMIT,
	ACP_MAX_CONNECTION_ID_BYTES,
	ACP_MAX_CONNECTIONS,
	ACP_MAX_MODEL_ID_BYTES,
	ACP_MAX_MODEL_PICKER_ROWS,
	ACP_TRUNCATED_META_KEY,
	AcpRuntimeComponent,
	closed,
	noControls,
} from "./types.js";

const settingConnection = Type.Union([
	Type.String({ minLength: 1, maxLength: ACP_MAX_CONNECTION_ID_BYTES, pattern: noControls }),
	Type.Null(),
]);
const settingModel = Type.Union([
	Type.String({ minLength: 1, maxLength: ACP_MAX_MODEL_ID_BYTES, pattern: noControls }),
	Type.Null(),
]);
const AcpThinkingLevelSchema = literalUnion(THINKING_LEVELS);
export const AcpAutonomyLevelSchema = Type.Union([Type.Literal("default"), Type.Literal("yolo")]);
export const ACP_SAFE_SETTINGS_KEYS = ["safety.autonomy"] as const;
/** `params.patch` of `_pancode/settings/patch_safe`. Routing edits go through `_pancode/routes/set`. */
export const AcpSafeSettingsPatchSchema = Type.Object(
	{
		"safety.autonomy": Type.Optional(AcpAutonomyLevelSchema),
	},
	closed,
);
export type AcpSafeSettingsPatch = Static<typeof AcpSafeSettingsPatchSchema>;
/** The result of `_pancode/settings/get_safe` and `_pancode/settings/patch_safe`. */
export const AcpSafeSettings = Type.Object(
	{
		settings: Type.Object(
			{
				chat: Type.Object(
					{ connection: settingConnection, model: settingModel, thinkingLevel: AcpThinkingLevelSchema },
					closed,
				),
				safety: Type.Object({ autonomy: AcpAutonomyLevelSchema }, closed),
			},
			closed,
		),
		editable: Type.Array(Type.Literal("safety.autonomy"), { maxItems: 1, minItems: 1, uniqueItems: true }),
	},
	closed,
);
export type AcpSafeSettings = Static<typeof AcpSafeSettings>;

export const ACP_ROUTE_SCOPES = ["session", "team", "thread", "project.local", "user"] as const;
export const AcpRouteScopeSchema = literalUnion(ACP_ROUTE_SCOPES);
export type AcpRouteScope = Static<typeof AcpRouteScopeSchema>;

const routeString = Type.String({ minLength: 1, maxLength: 512, pattern: noControls });
const AcpRouteOrderSchema = Type.Union([Type.Literal("listed"), Type.Literal("measured")]);
export const AcpRouteEntryValueSchema = Type.Union([
	routeString,
	Type.Array(routeString, { minItems: 1, maxItems: 16 }),
	Type.Object(
		{
			to: Type.Optional(Type.Union([routeString, Type.Array(routeString, { minItems: 1, maxItems: 16 })])),
			host: Type.Optional(Type.Union([routeString, Type.Array(routeString, { minItems: 1, maxItems: 16 })])),
			order: Type.Optional(AcpRouteOrderSchema),
		},
		closed,
	),
	Type.Null(),
]);
export type AcpRouteEntryValue = Static<typeof AcpRouteEntryValueSchema>;

export const AcpRouteOriginSchema = Type.Object(
	{
		scope: Type.String({ maxLength: 32 }),
		key: Type.String({ maxLength: 128 }),
		set: Type.Optional(Type.String({ maxLength: 128 })),
	},
	closed,
);

export const AcpRouteTargetSchema = Type.Object(
	{
		connection: Type.String({ maxLength: ACP_MAX_CONNECTION_ID_BYTES }),
		model: Type.Union([Type.String({ maxLength: ACP_MAX_MODEL_ID_BYTES }), Type.Null()]),
		thinkingLevel: Type.Union([AcpThinkingLevelSchema, Type.Null()]),
	},
	closed,
);

export const AcpDataClassFactSchema = Type.Object(
	{
		class: literalUnion(DATA_CLASSES),
		source: Type.Union([Type.Literal("runtime"), Type.Literal("declared"), Type.Literal("default")]),
	},
	closed,
);

export const AcpRouteRowSchema = Type.Object(
	{
		role: Type.String({ maxLength: 128 }),
		group: Type.Union([Type.Literal("main"), Type.Literal("side"), Type.Literal("agents")]),
		wants: Type.Union([Type.Literal("fast"), Type.Literal("balanced"), Type.Literal("deep")]),
		status: Type.Union([Type.Literal("routed"), Type.Literal("off"), Type.Literal("unrouted")]),
		target: Type.Union([AcpRouteTargetSchema, Type.Null()]),
		targetText: Type.String({ maxLength: 512 }),
		dataClass: Type.Optional(AcpDataClassFactSchema),
		origin: Type.Union([AcpRouteOriginSchema, Type.Null()]),
		originText: Type.String({ maxLength: 256 }),
		fallbacks: Type.Array(Type.String({ maxLength: 512 }), { maxItems: 16 }),
		hosts: Type.Array(Type.String({ maxLength: 128 }), { maxItems: 16 }),
		placedBy: Type.Union([AcpRouteOriginSchema, Type.Null()]),
		order: AcpRouteOrderSchema,
		state: Type.Union([
			Type.Literal("resident"),
			Type.Literal("cold"),
			Type.Literal("cooling"),
			Type.Literal("quota"),
			Type.Literal("unavailable"),
			Type.Null(),
		]),
		explanation: Type.Array(Type.String({ maxLength: 512 }), { maxItems: 32 }),
	},
	closed,
);
export type AcpRouteRow = Static<typeof AcpRouteRowSchema>;

const jobText = Type.String({ maxLength: 512 });
const AcpJobLevelSchema = Type.Union([Type.Literal("session"), Type.Literal("project.local"), Type.Literal("user")]);
const routeKeys = Type.Array(Type.String({ maxLength: 128 }), { maxItems: 256 });
const jobViewFields = {
	id: Type.String({ maxLength: 128 }),
	label: jobText,
	/** The entry of `rows` the job shows. */
	role: Type.String({ maxLength: 128 }),
	/** A group's own resolution, which no entry of `rows` is. */
	row: Type.Optional(AcpRouteRowSchema),
	pins: Type.Union([jobText, Type.Null()]),
	origin: jobText,
	differ: Type.Union([jobText, Type.Null()]),
	/** Route keys pinned at each level a choice can land at, a group's members included. */
	pinned: Type.Object(
		{
			session: Type.Optional(routeKeys),
			"project.local": Type.Optional(routeKeys),
			user: Type.Optional(routeKeys),
		},
		closed,
	),
};
export const AcpRouteJobMemberSchema = Type.Object({ ...jobViewFields, members: Type.Array(Type.Never()) }, closed);
/** One job, or a group of jobs with its members, in the words of `src/core/route-jobs.ts`. */
export const AcpRouteJobSchema = Type.Object(
	{ ...jobViewFields, members: Type.Array(AcpRouteJobMemberSchema, { maxItems: 256 }) },
	closed,
);
export type AcpRouteJob = Static<typeof AcpRouteJobSchema>;

export const AcpRoutesGetResult = Type.Object(
	{
		summary: jobText,
		sections: Type.Array(Type.Object({ label: jobText, jobs: Type.Array(AcpRouteJobSchema, { maxItems: 32 }) }, closed), {
			maxItems: 8,
		}),
		/** Where a choice can land, with the Setup each level names. */
		levels: Type.Array(
			Type.Object(
				{
					scope: AcpJobLevelSchema,
					label: jobText,
					words: jobText,
					setup: Type.Union([Type.String({ maxLength: 128 }), Type.Null()]),
				},
				closed,
			),
			{ maxItems: 3 },
		),
		/** What a write for `jobs` did; absent on a read. */
		saved: Type.Optional(Type.Object({ text: Type.String({ maxLength: 4096 }), shadowed: Type.Boolean() }, closed)),
		activeSet: Type.Union([Type.String({ maxLength: 128 }), Type.Null()]),
		routeSets: Type.Array(Type.String({ maxLength: 128 }), { maxItems: 64 }),
		hasSessionRoute: Type.Boolean(),
		rows: Type.Array(AcpRouteRowSchema, { maxItems: 256 }),
	},
	closed,
);
export type AcpRoutesGetResult = Static<typeof AcpRoutesGetResult>;

const routeKey = Type.String({ minLength: 1, maxLength: 128, pattern: noControls });
export const AcpRoutesSetParams = Type.Union([
	Type.Object({ role: routeKey, entry: AcpRouteEntryValueSchema, scope: AcpRouteScopeSchema }, closed),
	/** One model for several jobs or groups, or null to drop their pins at the level: all of it in one write or none. */
	Type.Object(
		{
			jobs: Type.Array(routeKey, { minItems: 1, maxItems: 256 }),
			entry: Type.Union([routeString, Type.Null()]),
			scope: AcpJobLevelSchema,
		},
		closed,
	),
]);
export type AcpRoutesSetParams = Static<typeof AcpRoutesSetParams>;

/** One configured connection in `_pancode/connections/list`. */
export const AcpConnection = Type.Object(
	{
		id: Type.String({ maxLength: ACP_MAX_CONNECTION_ID_BYTES }),
		runtime: Type.String({ maxLength: 64 }),
		/** Default, declared and discovered model ids, deduplicated, at most {@link ACP_CONNECTION_MODEL_LIMIT}. */
		models: Type.Array(Type.String({ maxLength: ACP_MAX_MODEL_ID_BYTES }), { maxItems: ACP_CONNECTION_MODEL_LIMIT }),
		/** True when the connection knows more model ids than `models` carries. */
		modelsTruncated: Type.Optional(Type.Boolean()),
		thinkingLevels: Type.Optional(
			Type.Record(
				Type.String({ maxLength: ACP_MAX_MODEL_ID_BYTES }),
				Type.Array(Type.String({ maxLength: 16 }), { maxItems: THINKING_LEVELS.length }),
			),
		),
		isOrchestrator: Type.Boolean(),
		/** The endpoint with credentials, query and fragment removed; null when the connection has none. */
		url: Type.Optional(Type.Union([Type.String({ maxLength: 2048 }), Type.Null()])),
		defaultModel: Type.Optional(Type.Union([Type.String({ maxLength: ACP_MAX_MODEL_ID_BYTES }), Type.Null()])),
		available: Type.Optional(Type.Boolean()),
		/** The provider domain's health status as this process last observed it. */
		health: Type.Optional(Type.String({ maxLength: 64 })),
		tier: Type.Optional(Type.String({ maxLength: 64 })),
		data: Type.Optional(AcpDataClassFactSchema),
		contextWindow: Type.Optional(Type.Union([Type.Number({ exclusiveMinimum: 0 }), Type.Null()])),
	},
	closed,
);
export type AcpConnection = Static<typeof AcpConnection>;
/** The result of `_pancode/connections/list`. `_meta["pancode/truncated"]` marks a list cut at the line budget. */
export const AcpConnectionList = Type.Object(
	{
		connections: Type.Array(AcpConnection, { maxItems: ACP_MAX_CONNECTIONS }),
		_meta: Type.Optional(Type.Object({ [ACP_TRUNCATED_META_KEY]: Type.Optional(Type.Boolean()) }, closed)),
	},
	closed,
);
export type AcpConnectionList = Static<typeof AcpConnectionList>;

/** The result of `_pancode/connections/probe`. */
export const AcpConnectionProbe = Type.Object(
	{
		connectionId: Type.String({ maxLength: ACP_MAX_CONNECTION_ID_BYTES }),
		healthy: Type.Boolean(),
		latencyMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
		reason: Type.Union([
			Type.Null(),
			Type.Literal("not-configured"),
			Type.Literal("unreachable"),
			Type.Literal("unsupported"),
			Type.Literal("probe-failed"),
			Type.Literal("component-missing"),
		]),
		/** With `component-missing`: the `pancode programs install` id the connection's runtime needs. */
		component: Type.Optional(AcpRuntimeComponent),
	},
	closed,
);
export type AcpConnectionProbe = Static<typeof AcpConnectionProbe>;

const AcpPickerMarkSchema = Type.Union([
	Type.Literal("active"),
	Type.Literal("favorite"),
	Type.Literal("recent"),
	Type.Literal("default"),
]);
const AcpPickerFundingSchema = Type.Union([
	Type.Literal("subscription"),
	Type.Literal("rates"),
	Type.Literal("no charge"),
	Type.Literal("unpriced"),
]);

/** One ordered model picker row in `_pancode/models/list`, mirroring `PickerRow` (#61). */
export const AcpPickerRowSchema = Type.Object(
	{
		value: Type.String({ minLength: 1, maxLength: ACP_MAX_CONNECTION_ID_BYTES + 1 + ACP_MAX_MODEL_ID_BYTES }),
		connection: Type.String({ minLength: 1, maxLength: ACP_MAX_CONNECTION_ID_BYTES }),
		model: Type.String({ maxLength: ACP_MAX_MODEL_ID_BYTES }),
		label: Type.Optional(Type.String({ maxLength: 256 })),
		runtime: Type.String({ maxLength: 128 }),
		mark: Type.Union([AcpPickerMarkSchema, Type.Null()]),
		rank: Type.Integer({ minimum: 0 }),
		short: Type.Boolean(),
		connectionActive: Type.Boolean(),
		price: Type.String({ maxLength: 128 }),
		funding: AcpPickerFundingSchema,
		dataClass: AcpDataClassFactSchema,
		contextWindow: Type.Union([Type.Number({ exclusiveMinimum: 0 }), Type.Null()]),
		caps: Type.Object(
			{
				tools: Type.Boolean(),
				images: Type.Boolean(),
				reasoning: Type.Boolean(),
			},
			closed,
		),
		thinkingLevels: Type.Array(AcpThinkingLevelSchema, { maxItems: THINKING_LEVELS.length }),
		selectable: Type.Boolean(),
		refusal: Type.Optional(Type.String({ maxLength: 256 })),
	},
	closed,
);
export type AcpPickerRow = Static<typeof AcpPickerRowSchema>;

/** Request params of `_pancode/models/list` (#61): none, matching `_pancode/connections/list`. */
export const AcpModelsListParams = Type.Object(
	{
		/** List every model whatever runs it, with how it suits each job of `_pancode/routes/get`. */
		jobs: Type.Optional(Type.Literal(true)),
	},
	closed,
);
export type AcpModelsListParams = Static<typeof AcpModelsListParams>;

/** Result of `_pancode/models/list` (#61): ordered picker rows cut at the JSON-RPC line budget. */
export const AcpModelsListResult = Type.Object(
	{
		rows: Type.Array(AcpPickerRowSchema, { maxItems: ACP_MAX_MODEL_PICKER_ROWS }),
		truncated: Type.Boolean(),
		/** Only with `jobs`: each different fit once. `rank` is lower for a better fit and null for a model that cannot do it. */
		fits: Type.Optional(
			Type.Array(
				Type.Object({ reason: Type.String({ maxLength: 512 }), rank: Type.Union([Type.Number(), Type.Null()]) }, closed),
			),
		),
		/** Only with `jobs`: per job id, the entry of `fits` for each of `rows`. */
		jobFits: Type.Optional(
			Type.Record(
				Type.String({ maxLength: 128 }),
				Type.Array(Type.Integer({ minimum: 0 }), { maxItems: ACP_MAX_MODEL_PICKER_ROWS }),
			),
		),
	},
	closed,
);
export type AcpModelsListResult = Static<typeof AcpModelsListResult>;
