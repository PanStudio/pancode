// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure derivation classification for host-authored ledger submissions (P3).
 *
 * Computes discovery provenance from ledger fields alone (`tree`, `patch`, `hunks`, `builtOn`, `end`, `seen`) with zero
 * I/O, so replaying a ledger always reproduces the same classes without Git access. Delivery (`exposureSeq(e) <= s.seen`,
 * where `exposureSeq` is `e.seq` for mid-run submissions and `seq(e.end)` for settlement submissions) records cursor
 * exposure, never proof that the member read the entry. When `seen` is absent, no exposure or discovery class is claimed.
 */
import { sha256Hex } from "../../core/hash.js";
import { type BodyOf, SUBMISSION_MAX_HUNKS } from "../../lib/worker-wire/agentives.js";

export type SubmissionRecord = Omit<BodyOf<"submission">, "kind"> & {
	id: string;
	seq: number;
};

export type DerivationClass = "reuse" | "derived" | "independent reproduction" | "distinct";
export type DerivationBasis = "claimed builtOn" | "measured shared hunk";

export interface DerivationSource {
	id: string;
	member: string;
	seq: number;
}

export interface ClassifiedSubmission {
	submission: SubmissionRecord;
	/** Omitted when `submission.seen` is absent so no exposure or discovery class is claimed. */
	classification?: DerivationClass;
	/** Present when `classification === "derived"`: distinguishes claimed `builtOn` from a measured shared hunk. */
	basis?: DerivationBasis;
	/** Earliest verified submission that established `reuse`, `derived` or `independent reproduction`. */
	source?: DerivationSource;
}

export interface BestSubmission {
	id: string;
	member: string;
	check: string;
	metric?: string;
	direction: "min" | "max";
	value: number;
}

export interface DerivationSummary {
	total: number;
	discoveries: number;
	items: ClassifiedSubmission[];
	/** Best verified submission when measured submissions carry a finite value and direction (`min` or `max`). */
	best?: BestSubmission;
}

/** A submission is verified when its declared check passed, or when no check was declared. */
function isVerifiedSubmission(submission: Pick<SubmissionRecord, "check">): boolean {
	return submission.check === undefined || submission.check.status === "passed";
}

function sameArtifact(candidate: SubmissionRecord, earlier: SubmissionRecord): boolean {
	return candidate.tree === earlier.tree || (candidate.patch.length > 0 && candidate.patch === earlier.patch);
}

function sharesHunk(candidate: SubmissionRecord, earlierHunks: ReadonlySet<string>): boolean {
	if (earlierHunks.size === 0 || candidate.hunks.length === 0) return false;
	return candidate.hunks.some((digest) => earlierHunks.has(digest));
}

/**
 * Sequence at which peers could first observe `submission`: for mid-run submissions, the host `submission` entry's own
 * sequence (`submit` proposals are not shown on the board); for settlement submissions, the `attempt.end` sequence.
 */
function exposureSeq(submission: Pick<SubmissionRecord, "end" | "seq" | "midRun">): number {
	return submission.midRun === true ? submission.seq : Number(submission.end.slice(1));
}

function toSource(entry: SubmissionRecord): DerivationSource {
	return { id: entry.id, member: entry.member, seq: exposureSeq(entry) };
}

/**
 * Classify submissions in exposure order against every earlier verified submission.
 *
 * Precedence when `s.seen` is present and multiple earlier verified submissions match:
 * 1. `reuse` (same tree or non-empty patch id, delivered: `exposureSeq(e) <= s.seen`)
 * 2. `derived` (names `e.id` in `builtOn` or shares a hunk digest, delivered: `exposureSeq(e) <= s.seen`)
 * 3. `independent reproduction` (same tree or non-empty patch id, not delivered: `exposureSeq(e) > s.seen`)
 * 4. `distinct` (none of the above)
 *
 * When `s.seen` is absent, `classification` is omitted and the submission does not count as a discovery,
 * though if verified it can still serve as an earlier source for later members.
 */
export function classifySubmissions(submissions: ReadonlyArray<SubmissionRecord>): DerivationSummary {
	const ordered = [...submissions].sort((left, right) => exposureSeq(left) - exposureSeq(right) || left.seq - right.seq);
	const earlierVerified: Array<{ record: SubmissionRecord; endSeq: number; hunks: ReadonlySet<string> }> = [];
	const items: ClassifiedSubmission[] = [];
	let discoveries = 0;
	let best: BestSubmission | undefined;

	for (const candidate of ordered) {
		const verified = isVerifiedSubmission(candidate);
		const candidateEndSeq = exposureSeq(candidate);
		let classification: DerivationClass | undefined;
		let basis: DerivationBasis | undefined;
		let source: DerivationSource | undefined;

		if (candidate.seen !== undefined) {
			let reuseMatch: SubmissionRecord | undefined;
			let derivedMatch: { record: SubmissionRecord; basis: DerivationBasis } | undefined;
			let independentMatch: SubmissionRecord | undefined;
			for (const { record: earlier, endSeq: earlierEndSeq, hunks: earlierHunks } of earlierVerified) {
				if (earlierEndSeq >= candidateEndSeq) continue;
				if (earlier.member === candidate.member) continue;
				const exposed = earlierEndSeq <= candidate.seen;
				const same = sameArtifact(candidate, earlier);
				if (same && exposed) {
					reuseMatch ??= earlier;
					break;
				}
				if (exposed) {
					const shared = sharesHunk(candidate, earlierHunks);
					if (shared || candidate.builtOn?.includes(earlier.id) === true) {
						derivedMatch ??= { record: earlier, basis: shared ? "measured shared hunk" : "claimed builtOn" };
					}
				}
				if (same && !exposed) {
					independentMatch ??= earlier;
				}
			}
			if (reuseMatch !== undefined) {
				classification = "reuse";
				source = toSource(reuseMatch);
			} else if (derivedMatch !== undefined) {
				classification = "derived";
				basis = derivedMatch.basis;
				source = toSource(derivedMatch.record);
			} else if (independentMatch !== undefined) {
				classification = "independent reproduction";
				source = toSource(independentMatch);
			} else {
				classification = "distinct";
				if (verified) discoveries += 1;
			}
		}

		items.push({
			submission: candidate,
			...(classification === undefined ? {} : { classification }),
			...(basis === undefined ? {} : { basis }),
			...(source === undefined ? {} : { source }),
		});
		if (verified) {
			earlierVerified.push({ record: candidate, endSeq: candidateEndSeq, hunks: new Set(candidate.hunks) });
			const check = candidate.check;
			if (check?.direction !== undefined && check.value !== undefined && Number.isFinite(check.value)) {
				const better =
					best === undefined || (check.direction === "min" ? check.value < best.value : check.value > best.value);
				if (better) {
					best = {
						id: candidate.id,
						member: candidate.member,
						check: check.id,
						...(check.metric === undefined ? {} : { metric: check.metric }),
						direction: check.direction,
						value: check.value,
					};
				}
			}
		}
	}

	return { total: items.length, discoveries, items, ...(best === undefined ? {} : { best }) };
}

const DIFF_META_PREFIXES = [
	"rename from ",
	"rename to ",
	"copy from ",
	"copy to ",
	"old mode ",
	"new mode ",
	"new file mode ",
	"deleted file mode ",
	"Binary files ",
	"GIT binary patch",
];

/**
 * Compute a whitespace-preserving patch id (sha256 over file paths, rename/mode/binary headers, and verbatim `+/-`
 * lines in order, ignoring `@@` line numbers) and bounded position-independent hunk digests from a `git diff -U0`.
 */
export function digestSubmissionDiff(
	diffText: string,
	maxHunks = SUBMISSION_MAX_HUNKS,
): { patch: string; hunks: string[] } {
	const digests: string[] = [];
	const seen = new Set<string>();
	const patchParts: string[] = [];
	let currentFile = "";
	let sectionIndex = "";
	let sectionMeta: string[] = [];
	let sectionBinary = false;
	let sectionBody: string[] = [];
	let hunkLines: string[] = [];
	let inHunk = false;

	const flushHunk = (): void => {
		if (hunkLines.length === 0 || digests.length >= maxHunks) {
			hunkLines = [];
			return;
		}
		const digest = sha256Hex(`${currentFile}\0${hunkLines.join("\n")}`).slice(0, 32);
		hunkLines = [];
		if (seen.has(digest)) return;
		seen.add(digest);
		digests.push(digest);
	};

	const flushSection = (): void => {
		flushHunk();
		if (currentFile.length === 0) return;
		if (sectionMeta.length === 0 && sectionBody.length === 0) return;
		patchParts.push(
			[
				`file\0${currentFile}`,
				...(sectionBinary && sectionIndex.length > 0 ? [sectionIndex] : []),
				...sectionMeta,
				...sectionBody,
			].join("\n"),
		);
		sectionIndex = "";
		sectionMeta = [];
		sectionBinary = false;
		sectionBody = [];
	};

	for (const line of diffText.split(/\r?\n/u)) {
		if (line.startsWith("diff --git ")) {
			flushSection();
			inHunk = false;
			const match = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
			currentFile = match?.[2] ?? line;
		} else if (line.startsWith("@@ ")) {
			flushHunk();
			inHunk = true;
		} else if (!inHunk) {
			if (line.startsWith("index ")) {
				sectionIndex = line;
			} else if (DIFF_META_PREFIXES.some((prefix) => line.startsWith(prefix))) {
				if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) sectionBinary = true;
				sectionMeta.push(line);
			}
		} else if (line.startsWith("+") || line.startsWith("-") || line === "\\ No newline at end of file") {
			hunkLines.push(line);
			sectionBody.push(line);
		}
	}
	flushSection();
	return {
		patch: patchParts.length === 0 ? "" : sha256Hex(patchParts.join("\0")),
		hunks: digests,
	};
}
