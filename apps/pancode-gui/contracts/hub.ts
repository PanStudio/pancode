// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { Id, PlanId } from "./common.js";

const closed = { additionalProperties: false };
const record = Type.Record(Type.String(), Type.Unknown());
const strings = Type.Array(Type.String());
const nullable = Type.Union([Type.String(), Type.Null()]);
const entryKind = Type.Union([Type.Literal("skill"), Type.Literal("plugin"), Type.Literal("extension")]);
const hubDomain = Type.Union([
	Type.Literal("developer-tools"),
	Type.Literal("planning-and-teamwork"),
	Type.Literal("science-and-data"),
	Type.Literal("documents-and-knowledge"),
	Type.Literal("papers-and-writing"),
	Type.Literal("communications"),
]);
const hubTier = Type.Union([Type.Literal("core"), Type.Literal("verified"), Type.Literal("listed")]);
export const HubLineage = Type.Union([
	Type.Object({ kind: Type.Literal("native") }, closed),
	Type.Object(
		{
			kind: Type.Literal("curated"),
			upstream: Type.String(),
			revision: Type.String(),
			license: Type.String(),
			adaptation: Type.String(),
		},
		closed,
	),
	Type.Object(
		{
			kind: Type.Literal("synthesized"),
			upstreams: strings,
			contribution: Type.String(),
		},
		closed,
	),
	Type.Object(
		{
			kind: Type.Literal("community"),
			publisher: Type.String(),
			source: Type.String(),
		},
		closed,
	),
]);
const scope = Type.Union([Type.Literal("user"), Type.Literal("project")]);
const hubCopyUpdate = Type.Object({ version: Type.String(), reason: Type.String() }, closed);
export const HubCopy = Type.Object(
	{
		ref: Type.String(),
		kind: entryKind,
		name: Type.String(),
		scope,
		root: Type.String(),
		version: Type.String(),
		state: Type.String(),
		enabled: Type.Boolean(),
		valid: Type.Boolean(),
		compatible: Type.Boolean(),
		effective: Type.Boolean(),
		loadable: Type.Boolean(),
		trust: Type.Union([Type.Literal("trusted"), Type.Literal("foreign")]),
		overriddenBy: Type.Optional(scope),
		origin: record,
		format: Type.Optional(Type.String()),
		recordedDigest: Type.Optional(Type.String()),
		observedDigest: Type.Optional(Type.String()),
		installedAt: Type.Optional(Type.String()),
		update: Type.Optional(hubCopyUpdate),
		diagnostics: strings,
	},
	closed,
);
export const HubComponent = Type.Object(
	{
		key: Type.String(),
		kind: Type.Union([Type.Literal("agent"), Type.Literal("skill"), Type.Literal("prompt"), Type.Literal("playbook")]),
		name: Type.String(),
		description: Type.String(),
		invocation: Type.Optional(Type.String()),
		path: Type.String(),
		source: Type.Object({ class: Type.String(), id: Type.String(), scope: Type.String() }, closed),
		owner: Type.Optional(record),
		origin: record,
		format: Type.Optional(Type.String()),
		availability: Type.String(),
		reason: Type.Optional(Type.String()),
		trusted: Type.Boolean(),
		modelInvocable: Type.Optional(Type.Boolean()),
		audience: Type.Optional(Type.String()),
		diagnostics: strings,
	},
	closed,
);
export const HubInventory = Type.Object(
	{
		version: Type.Literal(1),
		generatedAt: Type.String(),
		cwd: Type.String(),
		audience: Type.String(),
		packages: Type.Array(
			Type.Object(
				{
					ref: Type.String(),
					kind: entryKind,
					name: Type.String(),
					description: Type.String(),
					category: Type.Optional(hubDomain),
					lineage: Type.Optional(HubLineage),
					tier: Type.Optional(hubTier),
					publisher: Type.Optional(Type.String()),
					license: Type.Optional(Type.String()),
					plugin: Type.Optional(Type.String()),
					version: Type.Optional(Type.String()),
					sha256: Type.Optional(Type.String()),
					sourceUrl: Type.String(),
					requires: Type.Optional(strings),
					origin: record,
					format: Type.Optional(Type.String()),
					provides: Type.Optional(Type.Array(record)),
					catalogOrigin: Type.String(),
					copies: Type.Array(record),
					refusal: Type.Optional(Type.String()),
				},
				closed,
			),
		),
		copies: Type.Array(HubCopy),
		resources: Type.Array(HubComponent),
		/** First prompts of installed skills and plugins, already chosen and cleaned. */
		starters: Type.Array(Type.Object({ text: Type.String(), from: Type.String() }, closed)),
		diagnostics: strings,
		truncated: Type.Object({ packages: Type.Boolean(), copies: Type.Boolean(), resources: Type.Boolean() }, closed),
	},
	closed,
);
export const HubExtensions = Type.Object(
	{
		extensions: Type.Array(
			Type.Object(
				{
					id: Type.String(),
					name: Type.String(),
					version: Type.String(),
					description: Type.String(),
					scope: Type.String(),
					enabled: Type.Boolean(),
					valid: Type.Boolean(),
					compatible: Type.Boolean(),
					effective: Type.Boolean(),
					loadable: Type.Boolean(),
					capabilities: Type.Union([record, Type.Null()]),
					runtime: Type.Union([record, Type.Null()]),
					provenance: Type.Union([record, Type.Null()]),
					diagnostics: Type.Array(
						Type.Object({ type: Type.String(), message: Type.String(), path: Type.Optional(Type.String()) }, closed),
					),
				},
				closed,
			),
		),
	},
	closed,
);
export const HubAgents = Type.Object(
	{
		agents: Type.Array(
			Type.Object(
				{
					id: Type.String(),
					name: Type.String(),
					description: Type.String(),
					source: Type.String(),
					audience: Type.String(),
					category: Type.String(),
					skills: strings,
					tools: strings,
					configuration: record,
				},
				closed,
			),
		),
	},
	closed,
);
export const HubVerifiers = Type.Object(
	{
		version: Type.Literal(1),
		generatedAt: Type.String(),
		catalogPresent: Type.Boolean(),
		catalogValid: Type.Union([Type.Boolean(), Type.Null()]),
		rejection: nullable,
		rejectedAt: nullable,
		discovery: Type.Union([Type.Literal("complete"), Type.Literal("blocked")]),
		blockedBy: nullable,
		checks: Type.Array(
			Type.Object(
				{
					id: Type.String(),
					description: Type.String(),
					origin: Type.String(),
					signal: Type.String(),
					authority: Type.String(),
					runner: Type.String(),
					argumentCount: Type.Integer(),
					runsAtRepositoryRoot: Type.Boolean(),
					argvFixed: Type.Boolean(),
					timeoutMs: Type.Number(),
					tags: strings,
				},
				closed,
			),
		),
		checksTruncated: Type.Boolean(),
		diagnosticCount: Type.Integer(),
	},
	closed,
);

const operation = Type.Union([
	Type.Literal("install"),
	Type.Literal("update"),
	Type.Literal("enable"),
	Type.Literal("disable"),
	Type.Literal("remove"),
]);
/** Catalog refs only. Paths and URLs stay terminal operations, so the browser can never name a source. */
const packageRef = Type.String({ pattern: "^(skill|plugin):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" });
const identity = Type.Object({ ref: Type.String(), kind: Type.String(), name: Type.String(), scope }, closed);
const copyState = Type.Object({ scope, loadable: Type.Boolean(), state: Type.String() }, closed);
const dependentBreak = Type.Object({ ref: Type.String(), scope, missing: strings }, closed);
export const HubPlanRequest = Type.Object(
	{
		operation,
		ref: packageRef,
		scope: Type.Optional(scope),
		force: Type.Optional(Type.Boolean()),
	},
	closed,
);
export const HubPlan = Type.Object(
	{
		id: PlanId,
		createdAt: Type.String(),
		expiresAt: Type.String(),
		operation,
		applicable: Type.Boolean(),
		steps: Type.Array(
			Type.Object(
				{
					operation,
					identity,
					destination: Type.String(),
					versions: Type.Optional(
						Type.Object({ from: Type.Optional(Type.String()), to: Type.Optional(Type.String()) }, closed),
					),
					source: Type.Optional(
						Type.Object(
							{
								sourceUrl: Type.String(),
								sha256: Type.String(),
								staged: Type.Boolean(),
								publisher: Type.Optional(Type.String()),
								tier: Type.Optional(hubTier),
								license: Type.Optional(Type.String()),
								commit: Type.Optional(Type.String()),
							},
							closed,
						),
					),
					content: Type.Optional(
						Type.Object(
							{
								valid: Type.Boolean(),
								resources: Type.Array(Type.Object({ kind: Type.String(), name: Type.String(), valid: Type.Boolean() }, closed)),
								diagnostics: strings,
							},
							closed,
						),
					),
					dependencies: Type.Object({ requires: strings, missing: strings, inactive: strings }, closed),
					requiredBy: Type.Optional(strings),
					dependents: Type.Object(
						{ newlyBroken: Type.Array(dependentBreak), preexisting: Type.Array(dependentBreak) },
						closed,
					),
					effectiveAfter: Type.Optional(copyState),
					fallbackNote: Type.String(),
					recovery: Type.String(),
					refusal: Type.Optional(Type.String()),
				},
				closed,
			),
		),
		diagnostics: strings,
	},
	closed,
);
export const HubPlanParams = Type.Object({ id: Id, planId: PlanId }, closed);
export const InstallationHubPlanParams = Type.Object({ planId: PlanId }, closed);
export const HubApplyResult = Type.Object(
	{
		planId: Type.String(),
		committed: Type.Integer(),
		failed: Type.Integer(),
		unattempted: Type.Integer(),
		outcomes: Type.Array(
			Type.Object(
				{
					status: Type.Union([Type.Literal("committed"), Type.Literal("failed"), Type.Literal("unattempted")]),
					operation,
					identity,
					destination: Type.Optional(Type.String()),
					verification: Type.Optional(
						Type.Object(
							{
								evidence: Type.Union([Type.Literal("pre-refresh"), Type.Literal("post-refresh")]),
								tree: Type.Union([Type.Literal("present"), Type.Literal("absent"), Type.Literal("changed")]),
								record: Type.Union([Type.Literal("recorded"), Type.Literal("absent"), Type.Literal("unreadable")]),
								copy: Type.Optional(Type.String()),
								resources: Type.Array(
									Type.Object(
										{
											kind: Type.String(),
											name: Type.String(),
											available: Type.Boolean(),
											reason: Type.Optional(Type.String()),
										},
										closed,
									),
								),
								effective: Type.Union([Type.Object({ scope, loadable: Type.Boolean() }, closed), Type.Null()]),
							},
							closed,
						),
					),
					recovery: Type.Optional(
						Type.Object({ packageBackup: Type.Optional(Type.String()), stateBackup: Type.Optional(Type.String()) }, closed),
					),
					diagnostics: strings,
					error: Type.Optional(Type.Object({ code: Type.String(), message: Type.String(), next: Type.String() }, closed)),
				},
				closed,
			),
		),
		/**
		 * Whether the project's open conversations picked the change up. The server asks each to reload its
		 * packs; it is refreshed only when every one did, and failed when any could not.
		 */
		refresh: Type.Union([
			Type.Object({ status: Type.Literal("not-applicable"), reason: Type.String() }, closed),
			Type.Object(
				{
					status: Type.Literal("refreshed"),
					sessions: Type.Integer({ minimum: 1 }),
					generation: Type.Integer({ minimum: 0 }),
					changed: Type.Boolean(),
				},
				closed,
			),
			Type.Object(
				{
					status: Type.Literal("failed"),
					sessions: Type.Integer({ minimum: 1 }),
					failedSessions: Type.Integer({ minimum: 1 }),
					error: Type.String({ maxLength: 1100 }),
				},
				closed,
			),
		]),
	},
	closed,
);
export const HubPlanReleased = Type.Object({ released: Type.Boolean() }, closed);
