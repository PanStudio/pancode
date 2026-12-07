// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * On-disk research campaign reader, journal folder, trajectory builder, and
 * deterministic bootstrap regrader for `/research`.
 *
 * Reads `.pancode/data/research/<id>/` (schema version 1) written by
 * `extension:research`, computes the hill-climb trajectory (kept baseline curve
 * and rejected/kept candidate points), and reproduces the exact seeded mulberry32
 * bootstrap 95% confidence intervals from `samples/*.json`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeExistingPath } from "../../core/path-canonical.js";
import { repositoryRoot } from "../../core/project-root.js";
import {
	RESEARCH_CAMPAIGN_VERSION,
	type ResearchCampaign,
	type ResearchCampaignView,
	type ResearchCost,
	type ResearchDirection,
	type ResearchGrade,
	type ResearchIterationView,
	type ResearchJournalEvent,
	type ResearchRecomputedGrade,
	type ResearchRegradeReport,
	type ResearchSamples,
	type ResearchSpendTotal,
	type ResearchTrajectoryPoint,
} from "./types.js";

const RESEARCH_DATA_REL = join(".pancode", "data", "research");
const CAMPAIGN_ID = /^r[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/u;
const STALE_LOCK_MS = 60_000;
const CI_LOW = 0.025;
const CI_HIGH = 0.975;

const JOURNAL_TYPES = new Set<ResearchJournalEvent["type"]>([
	"opened",
	"aa",
	"iteration-started",
	"agent-finished",
	"committed",
	"measured",
	"graded",
	"ratcheted",
	"archived",
	"recorded",
	"stopped",
	"resumed",
]);

export function researchDataDir(workspace: string): string {
	const home = canonicalizeExistingPath(workspace);
	const root = repositoryRoot(home) ?? home;
	return join(root, RESEARCH_DATA_REL);
}

export function isResearchCampaignId(id: string): boolean {
	return CAMPAIGN_ID.test(id);
}

function campaignDir(root: string, id: string): string {
	if (!isResearchCampaignId(id)) throw new Error(`invalid research campaign id '${id}'`);
	return join(root, id);
}

function isCampaignLockLive(root: string, id: string, now: number = Date.now()): boolean {
	const lockPath = join(campaignDir(root, id), "run.lock");
	const stat = statSync(lockPath, { throwIfNoEntry: false });
	if (!stat) return false;
	return now - stat.mtimeMs < STALE_LOCK_MS;
}

function sumResearchSpend(costs: ReadonlyArray<ResearchCost>): ResearchSpendTotal {
	let usd = 0;
	let estimated = false;
	let unpriced = 0;
	for (const cost of costs) {
		if (cost.kind === "measured") {
			usd += cost.usd;
		} else if (cost.kind === "estimated") {
			usd += cost.usd;
			estimated = true;
		} else if (cost.kind === "unknown") {
			unpriced += 1;
		}
	}
	return { usd, estimated, unpriced };
}

function relativeDelta(base: number, candidate: number): number | null {
	if (base === 0) return candidate === 0 ? 0 : null;
	return (candidate - base) / Math.abs(base);
}

function percentile(sorted: ReadonlyArray<number>, q: number): number {
	const rank = (sorted.length - 1) * q;
	const low = Math.floor(rank);
	const fraction = rank - low;
	const at = sorted[low] as number;
	if (fraction === 0 || low + 1 >= sorted.length) return at;
	return at + fraction * ((sorted[low + 1] as number) - at);
}

function median(values: ReadonlyArray<number>): number | null {
	if (values.length === 0) return null;
	return percentile(
		[...values].sort((a, b) => a - b),
		0.5,
	);
}

function classify(
	direction: ResearchDirection,
	minImprovement: number,
	base: number,
	candidate: number,
): "improved" | "unchanged" | "regressed" {
	const delta = relativeDelta(base, candidate);
	if (delta === null) {
		const better = direction === "min" ? candidate < base : candidate > base;
		return better ? "improved" : "regressed";
	}
	const gain = direction === "min" ? -delta : delta;
	if (gain >= minImprovement) return "improved";
	if (gain <= -minImprovement) return "regressed";
	return "unchanged";
}

function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function bootstrapInterval(
	base: ReadonlyArray<number>,
	candidate: ReadonlyArray<number>,
	seed: number,
	resamples: number,
): { low: number; high: number } | null {
	if (base.length === 0 || candidate.length === 0) return null;
	const draw = seededRandom(seed);
	const resample = (pool: ReadonlyArray<number>): number => {
		const drawn: number[] = [];
		for (let i = 0; i < pool.length; i++) drawn.push(pool[Math.floor(draw() * pool.length)] as number);
		return median(drawn) as number;
	};
	const deltas: number[] = [];
	for (let i = 0; i < resamples; i++) {
		const d = relativeDelta(resample(base), resample(candidate));
		if (d === null) return null;
		deltas.push(d);
	}
	deltas.sort((a, b) => a - b);
	return { low: percentile(deltas, CI_LOW), high: percentile(deltas, CI_HIGH) };
}

function intervalSupports(direction: ResearchDirection, ci: { low: number; high: number }): boolean {
	return direction === "min" ? ci.high < 0 : ci.low > 0;
}

export function gradeResearchSamples(input: {
	direction: ResearchDirection;
	minImprovement: number;
	base: ReadonlyArray<number>;
	candidate: ReadonlyArray<number>;
	seed: number;
	resamples: number;
}): ResearchGrade {
	const baseMedian = median(input.base);
	const candidateMedian = median(input.candidate);
	const common = { seed: input.seed, resamples: input.resamples };
	if (baseMedian === null || candidateMedian === null) {
		return {
			verdict: "inconclusive",
			classification: "undefined",
			baseMedian,
			candidateMedian,
			delta: null,
			ci: null,
			...common,
		};
	}
	const classification = classify(input.direction, input.minImprovement, baseMedian, candidateMedian);
	const ci = bootstrapInterval(input.base, input.candidate, input.seed, input.resamples);
	const delta = relativeDelta(baseMedian, candidateMedian);
	let verdict: ResearchGrade["verdict"] = classification === "unchanged" ? "unchanged" : "inconclusive";
	if (classification === "improved" && ci !== null && intervalSupports(input.direction, ci)) verdict = "improved";
	if (classification === "regressed" && ci !== null && intervalSupports(input.direction === "min" ? "max" : "min", ci)) {
		verdict = "regressed";
	}
	return { verdict, classification, baseMedian, candidateMedian, delta, ci, ...common };
}

export function aaNoiseStatus(aa: ResearchGrade): "noisy" | "quiet" | "inconclusive" {
	const excludesZero = aa.ci !== null && (aa.ci.high < 0 || aa.ci.low > 0);
	if (aa.classification !== "unchanged" && excludesZero) return "noisy";
	return aa.classification === "unchanged" ? "quiet" : "inconclusive";
}

function parseJournal(text: string): { events: ResearchJournalEvent[]; unreadable: number } {
	const events: ResearchJournalEvent[] = [];
	let unreadable = 0;
	for (const line of text.split("\n")) {
		if (line.trim().length === 0) continue;
		try {
			const value = JSON.parse(line) as unknown;
			if (
				value !== null &&
				typeof value === "object" &&
				JOURNAL_TYPES.has((value as { type?: unknown }).type as ResearchJournalEvent["type"])
			) {
				events.push(value as ResearchJournalEvent);
			} else {
				unreadable += 1;
			}
		} catch {
			unreadable += 1;
		}
	}
	return { events, unreadable };
}

function buildTrajectory(
	aa: ResearchCampaignView["aa"],
	iterations: ReadonlyArray<ResearchIterationView>,
): {
	trajectory: ResearchTrajectoryPoint[];
	initialBaseline: number | null;
	currentBestValue: number | null;
	cumulativeDelta: number | null;
} {
	const trajectory: ResearchTrajectoryPoint[] = [];
	let initialBaseline: number | null = aa?.grade.baseMedian ?? null;
	let currentBest: number | null = initialBaseline;

	if (initialBaseline !== null) {
		trajectory.push({
			step: 0,
			label: "base",
			value: initialBaseline,
			bestAfter: initialBaseline,
			kept: true,
			outcome: "baseline",
			delta: 0,
		});
	}

	for (const iter of iterations) {
		const g = iter.grade;
		if (g === null) continue;
		if (initialBaseline === null && g.baseMedian !== null) {
			initialBaseline = g.baseMedian;
			currentBest = g.baseMedian;
			trajectory.push({
				step: 0,
				label: "base",
				value: g.baseMedian,
				bestAfter: g.baseMedian,
				kept: true,
				outcome: "baseline",
				delta: 0,
			});
		}
		if (g.candidateMedian === null) continue;
		const kept = iter.outcome === "ratcheted";
		if (kept) currentBest = g.candidateMedian;
		else if (currentBest === null && g.baseMedian !== null) currentBest = g.baseMedian;
		trajectory.push({
			step: iter.iteration,
			label: `it-${iter.iteration}`,
			value: g.candidateMedian,
			bestAfter: currentBest ?? g.candidateMedian,
			kept,
			outcome: iter.outcome,
			delta: g.delta,
		});
	}

	const cumulativeDelta =
		initialBaseline !== null && currentBest !== null ? relativeDelta(initialBaseline, currentBest) : null;
	return { trajectory, initialBaseline, currentBestValue: currentBest, cumulativeDelta };
}

export function foldResearchJournal(
	campaign: ResearchCampaign,
	events: ReadonlyArray<ResearchJournalEvent>,
	unreadable = 0,
	lockLive = false,
): ResearchCampaignView {
	const iterations = new Map<number, ResearchIterationView>();
	let aa: ResearchCampaignView["aa"] = null;
	let stop: ResearchCampaignView["stop"] = null;
	let best = campaign.base;
	let ratchets = 0;

	const at = (iteration: number): ResearchIterationView | undefined => iterations.get(iteration);
	for (const event of events) {
		switch (event.type) {
			case "aa":
				aa = { grade: event.grade, noisy: event.noisy, allowed: event.allowed, samples: event.samples };
				break;
			case "iteration-started":
				iterations.set(event.iteration, {
					iteration: event.iteration,
					startedAt: event.at,
					parent: event.parent,
					commit: null,
					changed: [],
					agent: null,
					autonomy: null,
					cost: null,
					samples: null,
					grade: null,
					gates: [],
					outcome: "running",
					detail: "",
					hypothesis: null,
					hypothesisVerdict: null,
					claims: [],
				});
				break;
			case "agent-finished": {
				const view = at(event.iteration);
				if (!view) break;
				view.agent = {
					exitCode: event.exitCode,
					sessionId: event.sessionId,
					outcome: event.outcome,
					summary: event.summary,
				};
				view.cost = event.cost;
				view.autonomy = event.autonomy ?? null;
				break;
			}
			case "committed": {
				const view = at(event.iteration);
				if (!view) break;
				view.commit = event.commit;
				view.changed = event.changed;
				break;
			}
			case "measured": {
				const view = at(event.iteration);
				if (view) view.samples = event.samples;
				break;
			}
			case "graded": {
				const view = at(event.iteration);
				if (!view) break;
				view.grade = event.grade;
				view.gates = event.gates;
				break;
			}
			case "recorded": {
				const view = at(event.iteration);
				if (!view) break;
				view.hypothesis = event.hypothesis;
				view.hypothesisVerdict = event.verdict ?? null;
				view.claims = event.claims;
				break;
			}
			case "ratcheted": {
				const view = at(event.iteration);
				best = event.to;
				ratchets += 1;
				if (!view) break;
				view.outcome = "ratcheted";
				view.detail = `${event.from.slice(0, 12)} -> ${event.to.slice(0, 12)}`;
				break;
			}
			case "archived": {
				const view = at(event.iteration);
				if (!view) break;
				view.outcome = event.reason;
				view.detail = event.detail;
				break;
			}
			case "stopped":
				stop = { reason: event.reason, detail: event.detail, at: event.at };
				best = event.best;
				break;
			case "resumed":
				stop = null;
				best = event.best;
				break;
			case "opened":
				break;
		}
	}

	const list = [...iterations.values()].sort((a, b) => a.iteration - b.iteration);
	const countedIterations = list.filter((it) => it.outcome !== "interrupted" && it.outcome !== "running").length;
	const { trajectory, initialBaseline, currentBestValue, cumulativeDelta } = buildTrajectory(aa, list);
	return {
		campaign,
		state: stop === null ? "running" : "stopped",
		lockLive,
		stop,
		best,
		aa,
		iterations: list,
		countedIterations,
		spend: sumResearchSpend(list.flatMap((it) => (it.cost === null ? [] : [it.cost]))),
		ratchets,
		unreadableJournalLines: unreadable,
		trajectory,
		initialBaseline,
		currentBestValue,
		cumulativeDelta,
	};
}

export function readResearchCampaign(root: string, id: string): ResearchCampaignView | null {
	if (!isResearchCampaignId(id)) return null;
	const dir = campaignDir(root, id);
	const specPath = join(dir, "campaign.json");
	if (!existsSync(specPath)) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(specPath, "utf8"));
	} catch {
		return null;
	}
	if (
		parsed === null ||
		typeof parsed !== "object" ||
		(parsed as { version?: unknown }).version !== RESEARCH_CAMPAIGN_VERSION ||
		(parsed as { id?: unknown }).id !== id
	) {
		return null;
	}
	const journalPath = join(dir, "journal.jsonl");
	const journal = existsSync(journalPath)
		? parseJournal(readFileSync(journalPath, "utf8"))
		: { events: [], unreadable: 0 };
	return foldResearchJournal(
		parsed as ResearchCampaign,
		journal.events,
		journal.unreadable,
		isCampaignLockLive(root, id),
	);
}

export function readResearchSamples(root: string, id: string, relPath: string): ResearchSamples | null {
	if (!isResearchCampaignId(id)) return null;
	if (!/^samples\/(aa|it-[0-9]{4,})\.json$/u.test(relPath)) return null;
	const full = join(campaignDir(root, id), relPath);
	if (!existsSync(full)) return null;
	try {
		return JSON.parse(readFileSync(full, "utf8")) as ResearchSamples;
	} catch {
		return null;
	}
}

/** List all readable research campaigns under `root`, newest first. */
export function listResearchCampaigns(root: string): ResearchCampaignView[] {
	if (!existsSync(root)) return [];
	let ids: string[];
	try {
		ids = readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && isResearchCampaignId(entry.name))
			.map((entry) => entry.name)
			.sort()
			.reverse();
	} catch {
		return [];
	}
	const views: ResearchCampaignView[] = [];
	for (const id of ids) {
		const view = readResearchCampaign(root, id);
		if (view) views.push(view);
	}
	return views;
}

function sameGrade(a: ResearchGrade | null, b: ResearchGrade): boolean {
	if (a === null) return false;
	const close = (x: number | null, y: number | null): boolean =>
		x === null || y === null ? x === y : Math.abs(x - y) <= 1e-12 * Math.max(1, Math.abs(x), Math.abs(y));
	return (
		a.verdict === b.verdict &&
		a.classification === b.classification &&
		close(a.baseMedian, b.baseMedian) &&
		close(a.candidateMedian, b.candidateMedian) &&
		close(a.delta, b.delta) &&
		(a.ci === null || b.ci === null ? a.ci === b.ci : close(a.ci.low, b.ci.low) && close(a.ci.high, b.ci.high))
	);
}

/** Regrade the A/A check and every measured iteration from raw `samples/*.json` with the recorded seed. */
export function recomputeResearchCampaign(root: string, id: string): ResearchRegradeReport | null {
	const view = readResearchCampaign(root, id);
	if (!view) return null;
	const { campaign } = view;
	const grades: ResearchRecomputedGrade[] = [];
	const regrade = (relPath: string, seed: number): ResearchGrade | null => {
		const samples = readResearchSamples(root, id, relPath);
		if (!samples) return null;
		return gradeResearchSamples({
			direction: campaign.objective.direction,
			minImprovement: campaign.objective.minImprovement,
			base: samples.pairs.map((pair) => pair.base),
			candidate: samples.pairs.map((pair) => pair.candidate),
			seed,
			resamples: campaign.resamples,
		});
	};
	if (view.aa !== null) {
		const recomputed = regrade(view.aa.samples, campaign.seed);
		if (recomputed) {
			grades.push({
				of: "aa",
				samples: view.aa.samples,
				journal: view.aa.grade,
				recomputed,
				agrees: sameGrade(view.aa.grade, recomputed),
			});
		}
	}
	for (const iter of view.iterations) {
		if (iter.samples === null) continue;
		const recomputed = regrade(iter.samples, campaign.seed + iter.iteration);
		if (recomputed) {
			grades.push({
				of: iter.iteration,
				samples: iter.samples,
				journal: iter.grade,
				recomputed,
				agrees: sameGrade(iter.grade, recomputed),
			});
		}
	}
	return { id, grades, agrees: grades.every((item) => item.agrees) };
}
