// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import type { ReportEnvironment } from "./environment.js";
import type { ReportObservation } from "./observe.js";
import type { LocalIdentity } from "./scrub.js";
import {
	REPORT_TITLE_MAX,
	REPORT_TITLE_MIN,
	type ReportArea,
	type ReportKind,
	type ReportTrigger,
} from "./vocabulary.js";

/**
 * A report before it is sent. What the person said, what the harness recorded and what is not known are separate
 * fields, so the body never mixes them: `observed` comes only from the host's telemetry and has no free text.
 */
export interface ReportDraft {
	/** `rpt_` plus a ULID. */
	id: string;
	createdAt: string;
	kind: ReportKind;
	origin: "operator" | "agent" | "host";
	title: string;
	sections: {
		happened: string;
		/** The operator's own words, quoted as given. */
		operatorWords: string;
		expected: string;
		reproduce: string;
		notKnown: string[];
	};
	observed: ReportObservation[];
	environment: ReportEnvironment;
	/** Whether the environment block names the model. */
	includeModel: boolean;
	area: ReportArea | null;
	trigger: ReportTrigger;
	/** A `FailureCause` value, or null. */
	cause: string | null;
	fingerprint: string | null;
	/** Issue numbers this report refers to. */
	links: number[];
	sessionId: string | null;
	/** Identity mask ids the reporter chose to let through. Secret masks cannot be listed. */
	unmasked: string[];
	/** Set when the dedup step found the fix already shipped in this version. */
	regression?: boolean;
	/** The reporter asked to be credited in the release notes; off unless ticked. */
	credit?: boolean;
	/**
	 * The machine's paths, remotes and names from where the draft was composed and reviewed. Every later render masks
	 * them as well, so resuming the draft from another directory or branch keeps the masks the reporter saw.
	 */
	identity?: Pick<LocalIdentity, "paths" | "remotes" | "names">;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const REPORT_ID = /^rpt_[0-9A-HJKMNP-TV-Z]{26}$/u;

/** A ULID: 48 bits of milliseconds, then 80 random bits, Crockford base32. */
export function newReportId(now = Date.now()): string {
	let time = "";
	let ms = Math.max(0, Math.floor(now));
	for (let i = 0; i < 10; i += 1) {
		time = CROCKFORD[ms % 32] + time;
		ms = Math.floor(ms / 32);
	}
	const bytes = randomBytes(16);
	let random = "";
	for (let i = 0; i < 16; i += 1) random += CROCKFORD[(bytes[i] ?? 0) % 32];
	return `rpt_${time}${random}`;
}

const REPORT_HAPPENED_MIN = 40;
const REPORT_BODY_MAX = 60_000;

// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences are what this removes.
const ESCAPE_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|[\]P_^X][\s\S]*?(?:\u0007|\u001b\\|$)|[ -/]*[0-~])?/gu;
/**
 * C0 but tab and newline, DEL, C1, zero-width, bidi controls and marks, blank fillers, line separators, variation
 * selectors, interlinear annotations and tag characters: a terminal hides them, a send posts them.
 */
const HIDDEN_CHARACTER =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this finds.
	// biome-ignore lint/suspicious/noMisleadingCharacterClass: lone variation selectors are what this finds; the `u` flag matches each one.
	/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e0fff}]/gu;

/** Text the model wrote, without escape sequences or hidden characters, so the review shows all that is sent. */
export function stripHiddenText(text: string): string {
	return text.replace(/\r\n/gu, "\n").replace(ESCAPE_SEQUENCE, "").replace(HIDDEN_CHARACTER, "");
}

function holdsHiddenText(text: string): boolean {
	return text.replace(/\r\n/gu, "\n").search(HIDDEN_CHARACTER) >= 0;
}

/** One-line, trimmed form of a report title, without hidden characters or escape sequences. */
export function normalizeReportTitle(title: string): string {
	return stripHiddenText(title).replace(/\s+/gu, " ").trim();
}

const CONVENTIONAL_PREFIX = /^(?:fix|feat)(?:\([^)\n]{0,40}\))?:\s*/iu;

/** The title without a conventional prefix the writer may already have typed. */
export function titleCore(title: string): string {
	return title.trim().replace(CONVENTIONAL_PREFIX, "").trim();
}

/** Canonical gate failures for a report title; empty when it passes the send gate's title rules. */
export function validateReportTitle(raw: string): string[] {
	const failures: string[] = [];
	const title = normalizeReportTitle(raw);
	if (title.length < REPORT_TITLE_MIN || title.length > REPORT_TITLE_MAX)
		failures.push(`The title needs ${REPORT_TITLE_MIN} to ${REPORT_TITLE_MAX} characters.`);
	if (title.length > 0 && titleCore(title).length === 0) failures.push("The title needs more than its prefix.");
	return failures;
}

/** The gate failures that keep a draft from being sent; empty when it may go. */
export function validateDraft(draft: ReportDraft, rendered?: { body: string }): string[] {
	const failures: string[] = validateReportTitle(draft.title);
	const { happened, operatorWords, expected, reproduce, notKnown } = draft.sections;
	if ([draft.title, happened, operatorWords, expected, reproduce, ...notKnown].some(holdsHiddenText))
		failures.push("The text holds control or hidden characters a terminal does not show; edit them out.");
	if (draft.sections.happened.trim().length < REPORT_HAPPENED_MIN && draft.observed.length === 0)
		failures.push(`"What happened" needs at least ${REPORT_HAPPENED_MIN} characters.`);
	if (rendered !== undefined && rendered.body.length >= REPORT_BODY_MAX)
		failures.push(`The report is ${rendered.body.length} characters; GitHub takes under ${REPORT_BODY_MAX}.`);
	return failures;
}
