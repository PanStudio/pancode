// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { workspaceCapabilitySignals } from "../store/index.js";

export type CapabilityKind = "skills" | "capabilities" | "agents";

export interface CapabilityCandidate {
	readonly id: string;
	readonly description: string;
	readonly triggers?: ReadonlyArray<string>;
}

export interface CapabilityRequest {
	readonly kind: CapabilityKind;
	readonly task: string;
	readonly workspace?: string;
	readonly candidates: ReadonlyArray<CapabilityCandidate>;
	/**
	 * Candidates that shape the corpus statistics and the coverage ceiling but are
	 * never returned: the tools already attached. Coverage stays measured against
	 * the best tool the session has, not only the ones a hint may name, so moving
	 * a tool onto the attached surface does not inflate the rest.
	 */
	readonly background?: ReadonlyArray<CapabilityCandidate>;
	readonly limit?: number;
	/** Candidate ids the workspace itself points at; they are kept and named whatever the task's words. */
	readonly signalled?: ReadonlyArray<string>;
}

/** The session's tools split into those a hint may name and the attached ones that only shape coverage. */
export function capabilityCorpus<Spec extends { name: string; description: string }>(
	specs: ReadonlyArray<Spec>,
	nameable: (spec: Spec) => boolean,
): Required<Pick<CapabilityRequest, "candidates" | "background">> {
	const entry = (spec: Spec): CapabilityCandidate => ({ id: spec.name, description: spec.description });
	return {
		candidates: specs.filter((spec) => nameable(spec)).map(entry),
		background: specs.filter((spec) => !nameable(spec)).map(entry),
	};
}

export interface CapabilityMatch extends CapabilityCandidate {
	readonly score: number;
	/** Task score as a fraction of the best any candidate could reach for this query, 0..1. */
	readonly coverage?: number;
	/** Kept because the workspace points at it, not for the task's words. */
	readonly workspaceSignal?: true;
}

export interface CapabilityGate {
	rank(request: CapabilityRequest): ReadonlyArray<CapabilityMatch>;
	used(kind: CapabilityKind, id: string): void;
}

// Calibrated on gateway rankings: unrelated workspace tasks top out near 0.51, a
// PanCode connection question reaches 0.58 for pancode_docs, a parquet summary 0.87 for data.
const REMINDER_MIN_COVERAGE = 0.55;
const PANCODE_SCOPED_CAPABILITIES = new Set(["pancode_docs", "pancode_hub", "configure_pancode", "report"]);
const PANCODE_SCOPE = /\b(?:pancode(?:[\s-]coder)?|settings?|connections?|fleet|skills?|playbooks?)\b/iu;

/**
 * A ranked capability earns a per-turn hint only on a strong match, and PanCode's own
 * capabilities only when the message is about PanCode, its settings, connections,
 * fleet, skills or playbooks; a workspace question never routes to them.
 */
export function capabilityWorthNaming(match: CapabilityMatch, task: string): boolean {
	if (match.workspaceSignal && !PANCODE_SCOPED_CAPABILITIES.has(match.id)) return true;
	if ((match.coverage ?? 0) < REMINDER_MIN_COVERAGE) return false;
	return !PANCODE_SCOPED_CAPABILITIES.has(match.id) || PANCODE_SCOPE.test(task);
}

interface FoldedToken {
	readonly raw: string;
	readonly stem: string;
}

const LETTERS_ONLY = /^[\p{L}]+$/u;

/**
 * Damerau edit distance at most 1 (insert, delete, substitute, or adjacent transposition)
 * on alphabetic tokens of at least 5 letters; 5-letter equal-length pairs allow only
 * adjacent transpositions (tabel/table, chekc/check) so short common words (chat/chart,
 * model/modal, order/older, table/cable, watch/match) stay distinct.
 */
function withinOneEdit(a: string, b: string): boolean {
	if (a === b) return true;
	if (!LETTERS_ONLY.test(a) || !LETTERS_ONLY.test(b)) return false;
	const u = [...a];
	const v = [...b];
	if (u.length < 5 || v.length < 5 || Math.abs(u.length - v.length) > 1) return false;
	if (u.length === v.length) {
		let i = 0;
		while (i < u.length && u[i] === v[i]) i += 1;
		if (i === u.length) return true;
		if (i + 1 < u.length && u[i] === v[i + 1] && u[i + 1] === v[i]) {
			for (let j = i + 2; j < u.length; j += 1) if (u[j] !== v[j]) return false;
			return true;
		}
		if (u.length < 6) return false;
		for (let j = i + 1; j < u.length; j += 1) if (u[j] !== v[j]) return false;
		return true;
	}
	const short = u.length < v.length ? u : v;
	const long = u.length < v.length ? v : u;
	let i = 0;
	while (i < short.length && short[i] === long[i]) i += 1;
	for (let j = i; j < short.length; j += 1) if (short[j] !== long[j + 1]) return false;
	return true;
}

function uniqueByStem(tokens: ReadonlyArray<FoldedToken>): FoldedToken[] {
	const seen = new Set<string>();
	const unique: FoldedToken[] = [];
	for (const token of tokens) {
		if (seen.has(token.stem)) continue;
		seen.add(token.stem);
		unique.push(token);
	}
	return unique;
}

function createSkillGateMatcher(task: string): (candidate: Pick<CapabilityCandidate, "id" | "triggers">) => boolean {
	const seenRaw = new Set<string>();
	const said: FoldedToken[] = [];
	for (const raw of foldedWords(task.slice(0, 8000))) {
		if (seenRaw.has(raw)) continue;
		seenRaw.add(raw);
		said.push({ raw, stem: skillStem(raw) });
	}
	const saidStems = new Set(said.map((token) => token.stem));
	const reaches = (target: FoldedToken): boolean =>
		saidStems.has(target.stem) ||
		said.some((token) => withinOneEdit(token.stem, target.stem) || withinOneEdit(token.raw, target.raw));
	return (candidate) => {
		const named = skillTokens(candidate.id);
		if (named.length > 0 && named.every(reaches)) return true;
		const triggers = candidate.triggers ?? [];
		return triggers.some((trigger) => {
			const words = uniqueByStem(skillTokens(trigger));
			const reached = words.filter(reaches).length;
			return words.length > 0 && reached >= Math.ceil((words.length * 2) / 3);
		});
	};
}

/**
 * A ready skill is offered on its own declared purpose, not on a shared word: candidate-relative coverage is 1.0 for a
 * lone installed skill, so `tdd` was offered for any edit that mentioned a test, the model loaded it, and its tool list
 * narrowed an ordinary change (R2-F11). An offer needs the operator's words to name the skill or reach two thirds of
 * the terms of one of its triggers. A skill that declares no triggers keeps the lexical ranking alone: `triggers` is
 * PanCode's field, so a skill in the plain Agent Skills format would otherwise be offered only when the operator already
 * spelled its id, and every hub skill declares triggers.
 */
export function skillWorthOffering(match: CapabilityCandidate, task: string): boolean {
	if (createSkillGateMatcher(task)(match)) return true;
	return (match.triggers ?? []).length === 0;
}

const STOP = new Set(
	"a an the and or to of in on for from with by at as is are was be been being it its this that these those i me my we our you your can could would should please help want need use using skill skills task work do does not only when then than into about through have has had will some any how what".split(
		" ",
	),
);

function dedupeConsonant(word: string): string {
	return word.length >= 5 && /([bcdfghjkmnpqrtvwxy])\1$/u.test(word) ? word.slice(0, -1) : word;
}

/** Modest English suffix folding for the skill gate; leaves Greek and other non-Latin scripts untouched. */
function skillStem(word: string): string {
	if (word.length >= 5 && /(?:ies|ied)$/u.test(word)) return `${word.slice(0, -3)}y`;
	if (word.length >= 6 && /ing$/u.test(word)) return dedupeConsonant(word.slice(0, -3));
	if (word.length >= 6 && /ed$/u.test(word)) return dedupeConsonant(word.slice(0, -2));
	let base = word;
	if (base.length >= 5 && /(?:ss|sh|ch|x|z)es$/u.test(base)) base = base.slice(0, -2);
	else if (base.length >= 4 && /(?<![sui])s$/u.test(base)) base = base.slice(0, -1);
	if (base.length >= 10 && /ation$/u.test(base)) return dedupeConsonant(base.slice(0, -5));
	if (base.length >= 10 && /age$/u.test(base)) return base.slice(0, -3);
	if (base.length >= 6 && /(?:ate|ize|ise)$/u.test(base)) return base.slice(0, -1);
	return base;
}

/**
 * Accents, case and the Greek final sigma fold away, so a Greek request typed
 * without tonos or in capitals reaches an accented trigger; NFC recomposes the
 * rest, so a Hangul syllable stays one letter.
 */
function foldedWords(text: string): string[] {
	const folded = text.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC").toLowerCase().replace(/ς/gu, "σ");
	return (folded.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length > 1 && !STOP.has(word));
}

function skillTokens(text: string): FoldedToken[] {
	return foldedWords(text).map((raw) => ({ raw, stem: skillStem(raw) }));
}

function terms(text: string, forSkills = false): string[] {
	const words = foldedWords(text);
	if (forSkills) return words.map(skillStem);
	return words.map((word) => (word.length > 5 ? word.replace(/(?:ing|ed|es|s)$/u, "") : word));
}

/** BM25 with weighted name/trigger fields and a bounded usage prior. No task-specific routing rules. */
function rankCapabilitiesLexically(
	request: CapabilityRequest,
	history: ReadonlyMap<string, number> = new Map(),
): CapabilityMatch[] {
	const forSkills = request.kind === "skills";
	const tokenize = (text: string): string[] => terms(text, forSkills);
	const query = [...new Set(tokenize(request.task.slice(0, 8000)))];
	if (query.length === 0) return [];
	const facts = new Set(tokenize(request.workspace?.slice(0, 2000) ?? ""));
	const docs = [...request.candidates, ...(request.background ?? [])].map((candidate) => {
		const words = tokenize(`${candidate.id} ${candidate.description} ${(candidate.triggers ?? []).join(" ")}`);
		const weights = new Map<string, number>();
		for (const [text, weight] of [
			[candidate.description, 1],
			[(candidate.triggers ?? []).join(" "), 2],
			[candidate.id, 3],
		] as const) {
			for (const term of tokenize(text)) weights.set(term, (weights.get(term) ?? 0) + weight);
		}
		return { candidate, words, weights };
	});
	const df = new Map<string, number>();
	for (const doc of docs) for (const term of doc.weights.keys()) df.set(term, (df.get(term) ?? 0) + 1);
	const average = docs.reduce((sum, doc) => sum + doc.words.length, 0) / Math.max(1, docs.length);
	const idf = (term: string): number =>
		Math.log(1 + (docs.length - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
	const scorers = docs.map(({ words, weights }) => (term: string): number => {
		const tf = weights.get(term) ?? 0;
		return (idf(term) * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * words.length) / Math.max(1, average)));
	});
	// The best possible task score: every query term at its strongest match in any candidate.
	const ceiling = query.reduce((sum, term) => sum + Math.max(0, ...scorers.map((bm25) => bm25(term))), 0);
	return docs
		.flatMap(({ candidate }, index) => {
			if (index >= request.candidates.length) return [];
			const bm25 = scorers[index] as (term: string) => number;
			const taskScore = query.reduce((sum, term) => sum + bm25(term), 0);
			if (taskScore <= 0) return [];
			const workspaceScore = [...facts].reduce((sum, term) => sum + bm25(term), 0);
			const prior = Math.min(0.1, Math.log1p(history.get(candidate.id) ?? 0) * 0.025);
			const score = taskScore * (1 + prior) + Math.min(taskScore * 0.15, workspaceScore * 0.1);
			return [{ ...candidate, score, coverage: taskScore / Math.max(Number.EPSILON, ceiling) }];
		})
		.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

export interface CapabilityGateOptions {
	/** The workspace whose project store a capability ranking consults; the process cwd by default. */
	readonly cwd?: () => string;
}

/**
 * One session-owned gate: synchronous lexical advice with a bounded usage prior.
 * A capability ranking keeps what the workspace itself points at (a project store
 * holding a tag keeps store and data) unless the request names its own signals.
 */
export function createCapabilityGate(options: CapabilityGateOptions = {}): CapabilityGate {
	const history = new Map<CapabilityKind, Map<string, number>>();
	const cwd = options.cwd ?? (() => process.cwd());
	return {
		used(kind, id) {
			const counts = history.get(kind) ?? new Map<string, number>();
			counts.set(id, Math.min(100, (counts.get(id) ?? 0) + 1));
			history.set(kind, counts);
		},
		rank(request) {
			const lexical = rankCapabilitiesLexically(request, history.get(request.kind));
			const limit = Math.max(0, Math.min(10, request.limit ?? 5));
			const lexicalBest = lexical[0]?.score ?? 0;
			let ranked: CapabilityMatch[];
			if (request.kind === "skills") {
				const explicit = createSkillGateMatcher(request.task);
				const evaluated = lexical
					.map((hit) => ({ hit, matched: explicit(hit) }))
					.filter(({ hit, matched }) => matched || (hit.triggers ?? []).length === 0);
				const seen = new Set(evaluated.map(({ hit }) => hit.id));
				// A typo-only match on a skill's name or trigger can miss exact BM25 scoring; keep it behind lexical hits.
				const matchedByGate = request.candidates
					.filter((candidate) => !seen.has(candidate.id) && explicit(candidate))
					.map((candidate): CapabilityMatch => ({ ...candidate, score: 0, coverage: 0 }));
				const best = evaluated[0]?.hit.score ?? 0;
				ranked = [
					...evaluated
						.filter(({ hit, matched }) => matched || hit.score >= lexicalBest * 0.22)
						.map(({ hit }) => ({ ...hit, score: hit.score / Math.max(1, best) })),
					...matchedByGate,
				].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
			} else {
				ranked = lexical
					.filter((hit) => hit.score >= lexicalBest * 0.22)
					.map((hit) => ({ ...hit, score: hit.score / Math.max(1, lexicalBest) }))
					.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
			}
			const signalled = new Set(
				request.signalled ?? (request.kind === "capabilities" ? workspaceCapabilitySignals(cwd()) : []),
			);
			if (signalled.size === 0) return ranked.slice(0, limit);
			// A signalled candidate keeps its own rank when the task reached it and holds a place within the limit when not.
			const kept = request.candidates
				.filter((candidate) => signalled.has(candidate.id))
				.slice(0, limit)
				.map((candidate): CapabilityMatch => {
					const hit = ranked.find((match) => match.id === candidate.id);
					return { ...(hit ?? { ...candidate, score: 0, coverage: 0 }), workspaceSignal: true };
				});
			return [...ranked.filter((hit) => !signalled.has(hit.id)).slice(0, limit - kept.length), ...kept].sort(
				(a, b) => b.score - a.score || a.id.localeCompare(b.id),
			);
		},
	};
}
