// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import { applyCallRoutes, type CallRouteFlags, mainRoute } from "../../core/route-layers.js";
import { formatRouteTarget, splitThinkingSuffix } from "../../core/routes.js";
import { getCatalogModelForRuntime } from "./catalog.js";
import type { ProvidersContract } from "./contract.js";
import { isOrchestratorEligibleRuntime } from "./eligibility.js";
import { modelCandidatesForStatus } from "./model-discovery.js";
import { modelDateMs, modelFamilyForId } from "./model-recency.js";
import type { ThinkingLevel } from "./types/capability-flags.js";

interface ResolveModelOptions {
	use?: "chat";
	preferConnection?: string;
}

export interface ResolvedModelRef {
	connection: string;
	model: string;
	thinkingLevel?: ThinkingLevel;
}

interface ResolveModelResult {
	ref: ResolvedModelRef | null;
	/** Set when the input was non-empty but no candidate could match. */
	error?: string;
	/** Set when the model that runs is not the id typed, or several matched; names what was typed and what runs. */
	warning?: string;
}

const GLOB_CHARS = /[*?[]/;

/** Convert a `*`/`?`/`[…]` glob into an anchored case-insensitive regex. */
function globToRegExp(glob: string): RegExp {
	let body = "^";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i] ?? "";
		if (ch === "*") {
			body += ".*";
		} else if (ch === "?") {
			body += ".";
		} else if (ch === "[") {
			const close = glob.indexOf("]", i + 1);
			if (close === -1) {
				body += "\\[";
				continue;
			}
			body += `[${glob.slice(i + 1, close)}]`;
			i = close;
		} else if (/[.+^${}()|\\]/.test(ch)) {
			body += `\\${ch}`;
		} else {
			body += ch;
		}
	}
	body += "$";
	return new RegExp(body, "i");
}

interface CandidateRef {
	connection: string;
	model: string;
	full: string;
	chatEligible: boolean;
	dateMs: number | null;
}

function collectCandidates(providers: ProvidersContract): CandidateRef[] {
	const out: CandidateRef[] = [];
	const seen = new Set<string>();
	for (const status of providers.list()) {
		for (const candidate of modelCandidatesForStatus(status)) {
			const model = candidate.id;
			const key = `${status.connection.id}/${model}`;
			if (seen.has(key)) continue;
			seen.add(key);
			// Pi catalogs without a release date retain their existing order (#416).
			const catalog = getCatalogModelForRuntime(
				status.runtime?.id ?? status.connection.runtime,
				model,
				status.connection,
			) as { releaseDate?: string; release_date?: string } | undefined;
			out.push({
				connection: status.connection.id,
				model,
				full: key,
				dateMs: modelDateMs(candidate.createdAt) ?? modelDateMs(catalog?.releaseDate ?? catalog?.release_date),
				chatEligible:
					!!status.runtime &&
					isOrchestratorEligibleRuntime(status.runtime) &&
					status.connection.capabilities?.chat !== false,
			});
		}
	}
	return out;
}

/** Whether the typed text is this model's id, with or without its connection. */
function isTypedId(base: string, candidate: CandidateRef): boolean {
	const lower = base.toLowerCase();
	return candidate.full.toLowerCase() === lower || candidate.model.toLowerCase() === lower;
}

function matchCandidates(base: string, candidates: CandidateRef[]): CandidateRef[] {
	let lower = base.toLowerCase();
	const exactFull = candidates.filter((c) => c.full.toLowerCase() === lower);
	if (exactFull.length > 0) return exactFull;

	// #416: a known connection qualifier scopes both exact ids and family patterns.
	const slash = base.indexOf("/");
	if (slash !== -1) {
		const connectionId = lower.slice(0, slash);
		const scoped = candidates.filter((candidate) => candidate.connection.toLowerCase() === connectionId);
		if (scoped.length > 0) {
			candidates = scoped;
			base = base.slice(slash + 1);
			lower = base.toLowerCase();
		}
	}

	if (GLOB_CHARS.test(base)) {
		const re = globToRegExp(base);
		return candidates.filter((c) => re.test(c.full) || re.test(c.model));
	}

	const exactModel = candidates.filter((c) => c.model.toLowerCase() === lower);
	if (exactModel.length > 0) return exactModel;

	return candidates.filter((c) => c.model.toLowerCase().includes(lower));
}

function buildResult(
	pattern: string,
	candidates: CandidateRef[],
	thinkingLevel: ThinkingLevel | undefined,
	options: ResolveModelOptions,
	familyPattern = false,
): ResolveModelResult {
	if (options.preferConnection !== undefined) {
		candidates = [
			...candidates.filter((candidate) => candidate.connection === options.preferConnection),
			...candidates.filter((candidate) => candidate.connection !== options.preferConnection),
		];
	}
	const first = candidates[0];
	if (!first) {
		return { ref: null, error: `no models match pattern "${pattern}"; run 'pancode models' to list available models` };
	}
	// Preserve the active connection and unrelated-family ordering when ranking dates (#416).
	const preferred = first.connection === options.preferConnection ? options.preferConnection : undefined;
	const family =
		modelFamilyForId(first.model) ??
		(familyPattern
			? (candidates
					.filter((candidate) => preferred === undefined || candidate.connection === preferred)
					.map((candidate) => modelFamilyForId(candidate.model))
					.find((candidate) => candidate !== null) ?? null)
			: null);
	const familyMatches = candidates.filter(
		(candidate) =>
			(preferred === undefined || candidate.connection === preferred) &&
			family !== null &&
			modelFamilyForId(candidate.model) === family,
	);
	const chosen = familyMatches.reduce(
		(best, candidate) => (candidate.dateMs !== null && candidate.dateMs > (best.dateMs ?? -Infinity) ? candidate : best),
		first,
	);
	const newest = familyMatches.length > 1 && chosen.dateMs !== null;
	const ref: ResolvedModelRef = { connection: chosen.connection, model: chosen.model };
	if (thinkingLevel) ref.thinkingLevel = thinkingLevel;
	const result: ResolveModelResult = { ref };
	if (candidates.length === 1 && !isTypedId(pattern, chosen))
		result.warning = `no model is named "${pattern}"; using ${chosen.full}`;
	if (candidates.length > 1) {
		const listed = candidates
			.slice(0, 3)
			.map((candidate) => candidate.full)
			.join(" and ");
		const remaining = candidates.length > 3 ? ` and ${candidates.length - 3} more` : "";
		result.warning =
			options.use === "chat"
				? `pattern "${pattern}" matched ${listed}${remaining}; using ${chosen.full}`
				: `pattern "${pattern}" matched multiple models; using ${chosen.full}`;
		// The listed matches and the ranked family are different sets; name the family so the counts never read as one (#416).
		if (newest) {
			result.warning +=
				familyMatches.length === candidates.length
					? " (newest by release date)"
					: ` (newest of ${familyMatches.length} ${family}-family models${preferred !== undefined ? ` on ${preferred}` : ""})`;
		}
	}
	return result;
}

/**
 * Resolve a user-supplied model pattern against the configured connections.
 * Order of attempts:
 *   1. Exact `connection/model` reference (case-insensitive).
 *   2. Exact model id (case-insensitive).
 *   3. A versioned `connection/model` its connection does not list, as typed, when the provider serves unlisted ids.
 *   4. Glob (`*`, `?`, `[…]`), else case-insensitive substring, within the named connection if there is one.
 *
 * Chat family names (no version token) match eligible connections before ranking, so an exact id on a worker-only
 * connection never shadows them; versioned ids keep the worker-only refusal (#416). A pick that is not the id typed
 * carries a warning.
 * Trailing `:low`/`:medium`/`:high`/`:xhigh`/`:minimal`/`:off` is parsed off
 * before matching and surfaced on the returned ref so callers can apply it
 * to settings.chat.thinkingLevel.
 */
export function resolveModelReference(
	rawPattern: string,
	providers: ProvidersContract,
	options: ResolveModelOptions = {},
): ResolveModelResult {
	const trimmed = rawPattern.trim();
	if (!trimmed) return { ref: null, error: "empty pattern" };

	const { base, thinkingLevel } = splitThinkingSuffix(trimmed);
	const candidates = collectCandidates(providers);
	if (candidates.length === 0) {
		return { ref: null, error: "no connections configured; add one with `pancode configure`" };
	}

	// #416: worker aliases cannot shadow chat families; versioned ids keep explicit refusals.
	const modelPattern = base.slice(base.indexOf("/") + 1);
	const familyPattern = options.use === "chat" && !/\d/u.test(modelPattern);
	const eligible = options.use === "chat" ? candidates.filter((candidate) => candidate.chatEligible) : candidates;
	const allMatches = matchCandidates(base, candidates);
	const matches = familyPattern
		? matchCandidates(base, eligible)
		: allMatches.filter((candidate) => options.use !== "chat" || candidate.chatEligible);
	if (options.use === "chat" && matches.length === 0) {
		const connections = [...new Set(allMatches.map((candidate) => candidate.connection))];
		if (connections.length > 0) {
			return {
				ref: null,
				error: `pattern "${base}" matched ${connections.length === 1 ? "connection" : "connections"} ${connections.join(", ")}, but ${connections.length === 1 ? "it is" : "they are"} not chat-eligible; chat needs a loaded HTTP runtime with chat enabled`,
			};
		}
	}
	// A version makes the text an id. Named on a connection that serves ids it does not list, it goes there as typed: a
	// longer listed id is another model.
	const unlistedId = !familyPattern && base.includes("/") && !matches.some((candidate) => isTypedId(base, candidate));
	if (matches.length === 0 || unlistedId) {
		const unlisted = resolveUnlisted(base, thinkingLevel, providers, options);
		if (unlisted) return unlisted;
	}
	return buildResult(base, matches, thinkingLevel, options, familyPattern);
}

/**
 * An id no listing names, sent as typed to the one connection it was named on (`connection/model`, or a list scoped to
 * one connection) when that connection's provider serves models it does not list; the provider answers an id it does
 * not serve. Named on no connection, the error shows the qualified form instead of picking a connection.
 */
function resolveUnlisted(
	base: string,
	thinkingLevel: ThinkingLevel | undefined,
	providers: ProvidersContract,
	options: ResolveModelOptions,
): ResolveModelResult | null {
	if (GLOB_CHARS.test(base)) return null;
	const statuses = providers.list();
	const slash = base.indexOf("/");
	const qualifier = slash === -1 ? null : base.slice(0, slash).toLowerCase();
	const qualified = statuses.find((status) => status.connection.id.toLowerCase() === qualifier);
	const scoped = qualified ?? (statuses.length === 1 ? statuses[0] : undefined);
	if (scoped) {
		const model = qualified ? base.slice(slash + 1) : base;
		const runtime = scoped.runtime;
		if (!runtime?.servesUnlistedModels || model.length === 0) return null;
		if (
			options.use === "chat" &&
			(!isOrchestratorEligibleRuntime(runtime) || scoped.connection.capabilities?.chat === false)
		)
			return null;
		const ref: ResolvedModelRef = { connection: scoped.connection.id, model };
		if (thinkingLevel) ref.thinkingLevel = thinkingLevel;
		return { ref, warning: `${scoped.connection.id} does not list "${model}"; sending it as typed` };
	}
	const serving = statuses
		.filter((status) => status.runtime?.servesUnlistedModels)
		.map((status) => status.connection.id);
	const first = serving[0];
	if (first === undefined || qualifier !== null) return null;
	return {
		ref: null,
		error: `no models match pattern "${base}"; ${serving.join(", ")} ${serving.length === 1 ? "serves models it does" : "serve models they do"} not list, so name it on a connection, as ${first}/${base}`,
	};
}

/**
 * Probe what `pattern` needs an answer from. A `connection/model` its connection lists matches before anything else in
 * {@link resolveModelReference}, so that one catalog decides it and a start does not wait for the slowest other one.
 */
async function refreshCatalogsFor(pattern: string, providers: ProvidersContract): Promise<void> {
	const full = splitThinkingSuffix(pattern.trim()).base.toLowerCase();
	const named = providers.list().find(({ connection }) => full.startsWith(`${connection.id.toLowerCase()}/`));
	if (named) {
		await providers.probeConnection(named.connection.id);
		if (collectCandidates(providers).some((candidate) => candidate.full.toLowerCase() === full)) return;
	}
	await providers.probeAllLive();
}

/**
 * The settings a start's route flags give, `--model` resolved once against freshly probed catalogs (#416). Boot and
 * `run --dry-run` both resolve here, so a plan names the route its run takes.
 */
export async function resolveCallRoutes(
	saved: Readonly<PancodeSettings>,
	flags: CallRouteFlags | undefined,
	providers: ProvidersContract,
): Promise<{ settings: PancodeSettings; notices: string[]; error?: string }> {
	const settings = applyCallRoutes(saved, flags);
	const notices: string[] = [];
	if (flags?.model === undefined) return { settings, notices };
	try {
		await refreshCatalogsFor(flags.model, providers);
	} catch (err) {
		notices.push(`model refresh failed; resolving cached catalog: ${err instanceof Error ? err.message : String(err)}`);
	}
	const main = mainRoute(settings);
	const selected = resolveModelReference(flags.model, providers, {
		use: "chat",
		...(main?.connection ? { preferConnection: main.connection } : {}),
	});
	if (selected.ref === null) return { settings, notices, error: selected.error ?? `no models match "${flags.model}"` };
	if (selected.warning) notices.push(selected.warning);
	const { connection, model } = selected.ref;
	const thinkingLevel = flags.thinking ?? selected.ref.thinkingLevel ?? main?.thinkingLevel ?? null;
	// Without `model`, which would put the typed text back over the id it resolved to.
	const resolved: CallRouteFlags = {
		routes: { ...flags.routes, main: formatRouteTarget({ connection, model, thinkingLevel }) },
		...(flags.routeSet !== undefined ? { routeSet: flags.routeSet } : {}),
	};
	return { settings: applyCallRoutes(saved, resolved), notices };
}
