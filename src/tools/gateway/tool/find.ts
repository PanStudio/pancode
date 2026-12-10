// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { discoveryScore } from "../../../core/harness-discovery.js";
import type { PrecomputedRanking } from "../../../core/precomputed-rank.js";
import { rankByPrecomputedScore } from "../../../core/precomputed-rank.js";
import { type ToolName, ToolNames } from "../../../core/tool-names.js";
import { gatewayCapabilityKind, surfaceSpecPlacement } from "../../../core/tool-surface.js";
import { isRecord } from "../../../core/type-guards.js";
import {
	commitObservationReservation,
	finalizeObservation,
	observationBudgetExhausted,
	releaseObservation,
	reserveObservation,
} from "../../observation.js";
import type { ToolInvokeOptions } from "../../registry/contract.js";
import type { ToolResult } from "../../tool-spec.js";
import { GATEWAY_FIND_SELF_CAP_BYTES } from "../caps.js";
import { capabilityArgumentShape, gatewayExamples } from "../guidance.js";
import type { McpServerListing } from "../mcp-capability-types.js";
import { describedGatewayFromCatalog, describedGatewaySpec } from "./describe.js";
import {
	allowedSet,
	envelopeHint,
	firstSentence,
	GATEWAY_FIND_MAX_ENTRIES,
	GATEWAY_RANK_MIN_LISTING,
	type GatewayCapabilityEntry,
	type GatewayToolContext,
	listAdmitsServer,
	MCP_SERVER_EVENTS_NOTE,
	MCP_SERVER_INSTRUCTIONS_NOTE,
	mcpLaunchOptions,
	queryNamesServer,
	surfaceRefusal,
} from "./helpers.js";

/** Never lets a ranking cost the find: every miss or failure is the listing it already had. */
function rankEntries(
	ctx: GatewayToolContext,
	entries: ReadonlyArray<GatewayCapabilityEntry>,
): PrecomputedRanking | null {
	if (ctx.deps.rankCapabilities === undefined || entries.length === 0) return null;
	try {
		return ctx.deps.rankCapabilities({
			need: "",
			candidates: entries.map((entry) => ({ id: entry.name, summary: entry.description })),
		});
	} catch {
		return null;
	}
}

export async function runGatewayFind(
	ctx: GatewayToolContext,
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	if (args.args !== undefined) {
		return { kind: "error", message: `gateway: op="find" takes no args; ${envelopeHint(args)}` };
	}
	const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
	const query = rawQuery.toLowerCase();
	const server = typeof args.server === "string" ? args.server.trim() : "";
	const refresh = args.refresh === true;
	const limit =
		typeof args.limit === "number" ? Math.max(1, Math.min(GATEWAY_FIND_MAX_ENTRIES, Math.floor(args.limit))) : 12;
	const offset = typeof args.offset === "number" ? Math.max(0, Math.floor(args.offset)) : 0;
	const allowed = allowedSet(options);
	if (refresh && server.length === 0) {
		return {
			kind: "error",
			message: 'gateway: refresh needs the server it applies to; call gateway(op="find", server="<id>", refresh=true)',
		};
	}
	if (server.length > 0 || refresh) {
		if (ctx.deps.mcp === undefined) {
			return { kind: "error", message: "gateway: this session declares no local MCP servers" };
		}
		const declared = ctx.deps.mcp.declaredIds();
		// A restricted surface may discover and launch only a server it was
		// given a capability of. Naming `mcp_<id>__<tool>` already lets a call
		// start that server, so scoped discovery of it widens nothing; any other
		// server stays out, or the tool ceiling would stop bounding what this
		// run can start. Its refusal names only the admitted servers and reads
		// the same for an undeclared id, so probing ids reveals no declaration.
		if (allowed !== null && !ctx.admitsServer(server, allowed)) {
			const admitted = declared.filter((id) => ctx.admitsServer(id, allowed)).sort();
			return {
				kind: "error",
				message: `gateway: MCP server "${server}" is not on this run's admitted tool surface; none of its capabilities are admitted${admitted.length > 0 ? ` (admitted servers: ${admitted.join(", ")})` : ""}.\n${surfaceRefusal(options, (tools) => listAdmitsServer(tools, server, ctx.deps.mcp))}`,
			};
		}
		if (!declared.includes(server)) {
			return {
				kind: "error",
				message: `gateway: no MCP server named "${server}" is declared${declared.length > 0 ? `; declared servers: ${[...declared].sort().join(", ")}` : ""}`,
			};
		}
	}
	const reservation = reserveObservation(GATEWAY_FIND_SELF_CAP_BYTES, options);
	if (reservation.exhausted) {
		return observationBudgetExhausted({
			tool: ToolNames.Gateway,
			unit: "entries",
			reservation,
			subject: query.length > 0 ? `find query=${query}` : "find",
			hint: "Continue in a follow-up turn.",
		});
	}
	commitObservationReservation(reservation);
	try {
		// MCP metadata comes from recorded catalogs, so an ordinary find lists
		// what this session offers without launching a single server. Only an
		// explicit scoped refresh connects, and only to the server it names.
		let servers: McpServerListing[] = [];
		let diagnostics: string[] = [];
		let missing: string[] = [];
		let mcpEntries: GatewayCapabilityEntry[] = [];
		let refreshNote: string | undefined;
		// A named server narrows the whole answer to that server, so the
		// registry's builtins and extensions are not part of it. A restricted
		// surface narrows it again to the capabilities it names, and to the
		// servers that own one of them.
		const scoped = server.length > 0;
		const shownServer = (id: string): boolean => (scoped ? id === server : ctx.admitsServer(id, allowed));
		if (ctx.deps.mcp) {
			if (refresh) {
				const result = await ctx.deps.mcp.refresh(server, mcpLaunchOptions(options));
				if (result.reason !== undefined) refreshNote = result.reason;
			} else {
				// A declared, trusted server with no recorded catalog would answer
				// nothing and cost the model a second find with refresh=true (K10).
				// When this find names it, list it live now; a launch that fails
				// leaves the missing catalog and its remedy as before.
				// A running server that announced a tool change is listed again too,
				// so this find answers with its current tools.
				const mcp = ctx.deps.mcp;
				const known = mcp.catalog();
				const named = [
					...known.missing.filter((id) => (scoped ? id === server : shownServer(id) && queryNamesServer(query, id, mcp))),
					...(known.changed ?? []).filter(shownServer),
				];
				const notes: string[] = [];
				for (const id of named) {
					const result = await mcp.refresh(id, mcpLaunchOptions(options));
					if (result.reason !== undefined) notes.push(result.reason);
				}
				if (notes.length > 0) refreshNote = notes.join("; ");
			}
			const catalog = ctx.deps.mcp.catalog();
			// A restricted surface lists only the servers it names a capability
			// of, projected onto those capabilities, and never a server it may
			// not reach.
			// Instructions and event types are long and only the named server's matter, so only a scoped find carries them.
			servers = catalog.servers
				.filter((entry) => shownServer(entry.id))
				.map((entry) => ctx.admittedListing(entry, allowed))
				.map(({ instructions, events, eventsTruncated, eventsFailure, ...entry }) =>
					scoped
						? {
								...entry,
								...(instructions !== undefined ? { instructions } : {}),
								...(events !== undefined ? { events } : {}),
								...(eventsTruncated !== undefined ? { eventsTruncated } : {}),
								...(eventsFailure !== undefined ? { eventsFailure } : {}),
							}
						: entry,
				);
			diagnostics = allowed === null ? catalog.diagnostics : [];
			missing = catalog.missing.filter(shownServer);
			mcpEntries = catalog.entries
				.filter((entry) => !scoped || ctx.deps.mcp?.ownerIdOf(entry.name) === server)
				.filter((entry) => allowed === null || allowed.has(entry.name))
				.map((entry) => ({
					name: entry.name,
					kind: gatewayCapabilityKind(entry.name),
					description: firstSentence(entry.description),
					actionClass: entry.actionClass,
				}));
		}
		const registryEntries: GatewayCapabilityEntry[] = ctx.registry
			.listAll()
			.filter((spec) => surfaceSpecPlacement(spec, allowed) === "gateway" && spec.available?.() !== false)
			// Scoping asks the source who owns a name rather than testing the
			// `mcp_<id>__` prefix. Server ids may contain `__`, so with
			// declarations `a` and `a__b` the prefix test hands `a__b`'s
			// capabilities to a caller that asked for `a`.
			.filter((spec) => !scoped || ctx.deps.mcp?.ownerIdOf(spec.name) === server)
			.filter((spec) => allowed === null || allowed.has(spec.name))
			.map((spec) => {
				const schema: unknown = spec.parameters;
				const requiredArgs =
					isRecord(schema) && Array.isArray(schema.required)
						? schema.required.filter((name): name is string => typeof name === "string")
						: [];
				const argumentShape = capabilityArgumentShape(spec);
				return {
					name: spec.name,
					kind: gatewayCapabilityKind(spec.name),
					description: firstSentence(spec.description),
					actionClass: spec.baseActionClass,
					...(requiredArgs.length > 0 ? { requiredArgs } : {}),
					...(argumentShape ? { argumentShape } : {}),
				};
			});
		// A registered spec is the live one; a cached descriptor of the same
		// name is the older snapshot of it and must not displace it.
		const byName = new Map(registryEntries.map((entry) => [entry.name, entry]));
		for (const entry of mcpEntries) if (!byName.has(entry.name)) byName.set(entry.name, entry);
		// Discovery states what PanCode knows beyond the enforced class: the
		// server's own read/write annotation, and a refusal the server's policy
		// already gave this session, so an excluded read neither reads as a
		// write nor as callable.
		const catalogEntries = [...byName.values()]
			.map((entry) => (entry.kind === "mcp" ? { ...entry, ...ctx.deps.mcp?.discoveryNote(entry.name) } : entry))
			.sort((left, right) => left.name.localeCompare(right.name));
		const exactName = catalogEntries.find((entry) => entry.name.toLowerCase() === query);
		const discoveryText = (entry: GatewayCapabilityEntry): string => {
			const spec = ctx.registry.get(entry.name as ToolName);
			return spec
				? [
						spec.description,
						spec.metadata?.objective,
						spec.metadata?.discoveryHint,
						...(spec.metadata?.examples ?? []).slice(0, 3).map(({ goal }) => goal),
					]
						.filter(Boolean)
						.join(" ")
				: entry.description;
		};
		// Tokenize each descriptor once, not on every sort comparison for a large catalog.
		let entries = exactName
			? [exactName]
			: query.length === 0
				? catalogEntries
				: catalogEntries
						.map((entry) => ({
							entry,
							score: discoveryScore(query, entry.name, discoveryText(entry)),
						}))
						.filter(({ score }) => score > 0)
						.sort((left, right) => right.score - left.score || left.entry.name.localeCompare(right.entry.name))
						.map(({ entry }) => entry);
		// A ranking only ever reorders an unfiltered listing. Nothing is removed, and a
		// scoped find is the one server the caller named.
		let rankedBy: string | undefined;
		if (!scoped && query.length === 0 && entries.length > GATEWAY_RANK_MIN_LISTING) {
			const ranking = rankEntries(ctx, entries);
			if (ranking !== null) {
				entries = rankByPrecomputedScore(entries, (entry) => entry.name, ranking.scores).map((ranked) => ranked.item);
				rankedBy = ranking.source;
			}
		}
		const total = entries.length;
		const shown = entries.slice(offset, offset + limit);
		const truncated = offset + shown.length < total;
		// An exact name answers with what describe would, so the model can call it without a describe round trip,
		// which resends the whole context once more (OAI-6). A recorded MCP catalog describes without launching.
		const registered = exactName && offset === 0 ? ctx.registry.get(exactName.name as ToolName) : undefined;
		const exactSpec = registered && surfaceSpecPlacement(registered, allowed) === "gateway" ? registered : undefined;
		const fromCatalog =
			exactName && offset === 0 && registered === undefined && exactName.kind === "mcp"
				? describedGatewayFromCatalog(ctx, exactName.name)
				: undefined;
		const described =
			exactSpec !== undefined
				? describedGatewaySpec(ctx, exactSpec, false, allowed)
				: fromCatalog !== undefined && !("message" in fromCatalog)
					? fromCatalog
					: undefined;
		// Guidance follows the already-filtered page: it never reveals an excluded capability.
		const examples =
			query.length > 0 && described === undefined
				? shown.slice(0, 1).flatMap((entry) => {
						const spec = ctx.registry.get(entry.name as ToolName);
						return spec ? gatewayExamples(spec, rawQuery, 1, allowed) : [];
					})
				: [];
		const payload = {
			capabilities: shown,
			count: shown.length,
			total,
			...(described !== undefined ? { described } : {}),
			...(examples.length > 0
				? {
						examples,
						exampleNote:
							'Examples are gateway arguments. Substitute task values; use op="describe", capability="<name>" for other options. This catalog finds capabilities, not workspace content.',
					}
				: {}),
			...(query.length > 0 && total === 0 && !scoped
				? {
						note:
							"No matching capabilities. Search by operation, such as search file contents or inspect structured data; this catalog does not search workspace files.",
					}
				: {}),
			...(truncated ? { nextOffset: offset + shown.length } : {}),
			...(servers.length > 0 ? { servers } : {}),
			...(servers.some((entry) => entry.instructions !== undefined)
				? { instructionsNote: MCP_SERVER_INSTRUCTIONS_NOTE }
				: {}),
			...(servers.some((entry) => entry.events !== undefined) ? { eventsNote: MCP_SERVER_EVENTS_NOTE } : {}),
			...(missing.length > 0
				? {
						missingCatalogs: missing,
						missingCatalogsNote:
							'no recorded tool list for these servers; run gateway(op="find", server="<id>", refresh=true)',
					}
				: {}),
			...(refreshNote !== undefined ? { refresh: refreshNote } : {}),
			...(diagnostics.length > 0 ? { diagnostics } : {}),
			...(truncated ? { note: "more matches; follow nextOffset or narrow query" } : {}),
			...(rankedBy !== undefined
				? { order: `ranked by ${rankedBy} against this turn's task; all capabilities remain available across pages` }
				: {}),
		};
		return finalizeObservation({
			tool: ToolNames.Gateway,
			unit: "entries",
			format: "json",
			output: JSON.stringify(payload),
			shownCount: shown.length,
			totalCount: total,
			truncated,
			...(truncated ? { next: `offset=${offset + shown.length}` } : {}),
			details: { op: "find", count: shown.length, total, servers: servers.length },
			reservation,
			...(options ? { options } : {}),
		});
	} catch (error) {
		releaseObservation(reservation);
		return { kind: "error", message: `gateway: find failed: ${error instanceof Error ? error.message : String(error)}` };
	}
}
