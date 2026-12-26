// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Quantity } from "../../core/telemetry/dto-quantities.js";
import { factRef } from "../../core/telemetry/dto-refs.js";
import { COST_NOT_MEASURED, renderCompactCount } from "../../core/telemetry/render.js";
import type { TelemetryView } from "../../domains/telemetry/contract.js";
import { contributed, sessionTokenQuantity } from "../turn-spend.js";

/**
 * What the footer shows of the session's spend, read from the telemetry read model's live view (#434 §11.3) over every
 * branch and its workers. Each string is the canonical renderer's, and null while nobody measured it.
 */
export interface FooterTelemetry {
	readonly cost: string | null;
	readonly calls: string | null;
	readonly tokens: string | null;
	/** The cached share of the newest main call's prompt, `83%`. */
	readonly cached: string | null;
}

/** Every call behind it reported it. */
const isKnown = ({ fact }: Quantity): boolean =>
	"kind" in fact
		? fact.kind === "measured" || fact.kind === "estimated"
		: fact.unknownCount === 0 && fact.coverage.measured + fact.coverage.estimated > 0;

const UNKNOWN: FooterTelemetry = { cost: null, calls: null, tokens: null, cached: null };
const spends = new WeakMap<TelemetryView, FooterTelemetry>();

/** One mark at most, as /usage and the exit card give the same sum: `≥` while some call reported nothing. */
function figure(quantity: Quantity | null): string | null {
	if (quantity === null || !contributed(quantity)) return null;
	const known = renderCompactCount(quantity.fact)
		.replace(/^(≥?)~/u, "$1")
		.replace(/ \+\?$/u, "");
	return known === "?" || known === "n/a" ? null : known;
}

export function footerTelemetry(view: TelemetryView | null | undefined): FooterTelemetry {
	// The live view is still merging its cold read while it seeds.
	if (!view || view.seeding) return UNKNOWN;
	const read = spends.get(view);
	if (read) return read;
	const session = view.session();
	const { tokens, usd } = session.totals;
	// The call in flight has no usage yet, so the one before it speaks.
	const main = view.calls({ roles: ["main"], limit: 4 }).calls.find(({ usage }) => usage);
	const share =
		main &&
		view.quantity(factRef({ scope: "own", owner: session.sessionId, attemptId: main.attemptId, metric: "cacheShare" }));
	const spend: FooterTelemetry = {
		cost: contributed(usd) && usd.display !== COST_NOT_MEASURED ? usd.display : null,
		calls: figure(sessionTokenQuantity(view, "calls")),
		tokens: figure(tokens),
		cached: share && isKnown(share) ? share.display.replace(/[\d.]+/u, (n) => `${Math.round(Number(n))}`) : null,
	};
	spends.set(view, spend);
	return spend;
}
