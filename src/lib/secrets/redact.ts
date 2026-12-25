// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Secret redaction by value shape. An evidence bundle applies it at the export
 * boundary, where previews, transcript text, and receipt payloads are scrubbed
 * before serialization and the overview records how much was filtered. Raw
 * session files stay untouched. It also runs synchronously during live turns:
 * memory-route text, System One state and session-start facts pass through it, so
 * every pattern here has to stay linear in its input.
 */

import {
	AUTHORIZATION_SHAPE,
	CREDENTIAL_SHAPES,
	type CredentialShape,
	passesSkDigitRule,
	SECRET_KEY_WORDS,
	SK_KEY_SHAPE,
} from "../../core/secret-shapes.js";
import {
	DISPLAY_TOKEN_SHAPES,
	isSecretUrlParamName,
	redactQuotedSecrets,
	redactSecretString,
	redactSubshellAssignments,
	replaceSecretUrlParams,
	secretUrlParamValues,
	subshellAssignmentRanges,
	URL_USERINFO_PATTERNS,
	URL_USERNAME_TOKEN_RE,
	urlUserinfoHoldsSecret,
} from "./redaction.js";

export interface RedactionTally {
	count: number;
}

export function createRedactionTally(): RedactionTally {
	return { count: 0 };
}

/**
 * Value-shaped secrets, matched on content alone. Deliberately conservative:
 * each pattern targets a documented credential format, plus one generic
 * key/token/secret/password assignment shape. Audit rows already get
 * key-name-based redaction at write time; this pass catches values that
 * escaped into free text, command output, or tool arguments. Key names come from {@link SECRET_KEY_WORDS}, which display
 * redaction shares.
 */
const AWS_SECRET_KEY_PATTERN: CredentialShape = {
	kind: "aws-secret-key",
	// Exactly 40 base64 characters holding upper case, lower case and a digit; awsSecretKeyHolds then
	// requires it to read as random, so a 40-character name or path stays.
	re: /(?<![A-Za-z0-9/+=])(?=[A-Za-z0-9/+]*[A-Z])(?=[A-Za-z0-9/+]*[a-z])(?=[A-Za-z0-9/+]*\d)[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g,
};

const ASSIGNMENT_PATTERN: CredentialShape = {
	kind: "assignment",
	// KEY=value / key: value / "api_key": "value" shapes where the key name
	// is secret-flavored and the value is long enough to be a credential.
	// A value that opens a call with no argument, a literal or a line break
	// is code, not a credential: source constants such as
	// `BASE_TOKENS = frozenset({` were redacted on every read (DF-12). A
	// password like `Summer2024(!)` still reads as a value.
	//
	// A key spans one run of name characters and always reaches the run's end, so only the run's first word can
	// start a match and the secret word need only be found once. Two stars around the word took 7.6 s on 8 KB of
	// `token-`, and `\\s*["']?\\s*` split a run of spaces every possible way.
	//
	re: new RegExp(
		String.raw`\b(?<=(?:^|[^A-Za-z0-9_-])-*)(?=[A-Za-z0-9_-]*?(?:${SECRET_KEY_WORDS}))([A-Za-z0-9_-]*\s*(?:["']\s*)?[:=]\s*["']?)(?![A-Za-z_][\w.]*\((?:[\s"'{[)]|$))([^\s"'\x60;,&|<>]{8,})`,
		"g",
	),
};

const SECRET_PATTERNS: ReadonlyArray<CredentialShape> = [
	// Shares its patterns with display redaction so the two hide the same text (#446, #448). They run first because the
	// assignment value below would swallow the `@` and host of `https://u:token=abcdefgh@h`.
	...URL_USERINFO_PATTERNS.map((re) => ({ kind: "url-userinfo", re })),
	{ kind: "url-username", re: URL_USERNAME_TOKEN_RE },
	{
		kind: "pem",
		re: /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|PRIVATE KEY BLOCK)-----[\s\S]*?(?:-----END [A-Z0-9 ]*(?:PRIVATE KEY|PRIVATE KEY BLOCK)-----|$)/g,
	},
	...CREDENTIAL_SHAPES,
	SK_KEY_SHAPE,
	{ kind: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
	{
		kind: "discord-webhook",
		re: /\b(?:https?:\/\/)?(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]{20,}/gi,
	},
	// Bot API URLs carry the token as `/bot<id>:<secret>/`; the lookbehind lets the id start right after `bot`.
	{
		kind: "telegram-bot-token",
		re: /(?:(?<=\/bot)|(?<![A-Za-z0-9_:-]))\d{5,12}:[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-])/g,
	},
	AWS_SECRET_KEY_PATTERN,
	{
		kind: "jwt",
		// Group 1 is the run ahead of the token and stays in the text. The first `eyJ` of a run is the only start that can
		// win, so testing the shape once from the run's start keeps `eyJaaaaaaaa-` repeated from rescanning at each one.
		re: /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b)([A-Za-z0-9_-]*?)\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
	},
	AUTHORIZATION_SHAPE,
	ASSIGNMENT_PATTERN,
];

/**
 * How often adjacent letters and digits switch between upper case, lower case
 * and digit, per letter or digit. Random base64 or base62 switches on most
 * characters, hex on about half; words, dates and camel-case names rarely do.
 */
export function characterClassSwitchRate(text: string): number {
	let prev = 0;
	let count = 0;
	let switches = 0;
	for (let i = 0; i < text.length; i += 1) {
		const c = text.charCodeAt(i);
		const k = c >= 65 && c <= 90 ? 1 : c >= 97 && c <= 122 ? 2 : c >= 48 && c <= 57 ? 3 : 0;
		if (k === 0) continue;
		count += 1;
		if (prev !== 0 && k !== prev) switches += 1;
		prev = k;
	}
	return count === 0 ? 0 : switches / count;
}

/** A path of 40 characters has several `/` and few class switches; an AWS secret key has neither. */
function awsSecretKeyHolds(value: string): boolean {
	return value.split("/").length <= 4 && characterClassSwitchRate(value) >= 0.3;
}

const METRIC_KEYS: ReadonlySet<string> = new Set(["firstToken", "firstTokenMs", "firstTokenAt"]);

/** Whether a match of `kind` is the credential its pattern describes, for the patterns whose shape alone is not enough. */
function secretShapeHolds(kind: string, value: string, head = ""): boolean {
	if (kind === "assignment" && METRIC_KEYS.has(head.replace(/\s*(?:["']\s*)?[:=]\s*["']?$/u, ""))) return false;
	return kind !== "aws-secret-key" || awsSecretKeyHolds(value);
}

/** The assignment pattern's key half, for a key that arrives as a JSON property name. */
const SECRET_PROPERTY_NAME = new RegExp(`(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*$)[A-Za-z0-9_-]*?(?:${SECRET_KEY_WORDS})`);

/**
 * A known value shorter than this is too likely to be ordinary text (a word,
 * a port, a short flag) to mask everywhere it appears.
 */
const KNOWN_SECRET_MIN_LENGTH = 8;

let knownSecretPattern: { key: string; re: RegExp | null } | null = null;

/** One alternation over the maskable values, longest first, rebuilt only when the set changes. */
function knownSecretRegExp(values: Iterable<string>): RegExp | null {
	const usable = [...new Set(values)]
		.filter((v) => v.length >= KNOWN_SECRET_MIN_LENGTH)
		.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
	const key = usable.join("\0");
	if (knownSecretPattern?.key === key) return knownSecretPattern.re;
	const re =
		usable.length === 0 ? null : new RegExp(usable.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
	knownSecretPattern = { key, re };
	return re;
}

/**
 * Replace each occurrence of a known credential value (a resolved key, a
 * credential variable's value) with `[redacted:known]`. Unlike the patterns
 * above this matches exact values, so it also catches a credential with no
 * recognizable shape.
 */
export function redactKnownSecrets(text: string, values: Iterable<string>, tally?: RedactionTally): string {
	if (text.length < KNOWN_SECRET_MIN_LENGTH) return text;
	const re = knownSecretRegExp(values);
	if (re === null) return text;
	return text.replace(re, () => {
		if (tally) tally.count += 1;
		return "[redacted:known]";
	});
}

/**
 * The head of text about to be redacted synchronously, for text of no fixed size such as a pasted prompt. A token the
 * bound lands inside goes whole, since what is left of it could be a partial secret no pattern recognizes.
 */
export function headForRedaction(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	let end = maxChars;
	if (!/\s/u.test(text.charAt(end))) while (end > 0 && !/\s/u.test(text.charAt(end - 1))) end -= 1;
	return text.slice(0, end).trimEnd();
}

// Command output reaches the model and the operator as a program printed it, so it masks only the shapes that are almost
// never anything but a credential. The assignment and aws-secret-key shapes stay out by pattern identity so provider-key
// shapes stay masked.
const COMMAND_OUTPUT_SECRET_PATTERNS = SECRET_PATTERNS.filter(
	(pattern) => pattern !== AWS_SECRET_KEY_PATTERN && pattern !== ASSIGNMENT_PATTERN,
);
// A query value in printed source is often code, as in `"?token=" + value`, whose quote the URL rule would take. Only a
// plain value long enough to be a credential is masked in output.
const COMMAND_OUTPUT_URL_PARAM_VALUE_RE = /^[A-Za-z0-9._~%+/=-]{8,}$/u;

/**
 * Mask the credential shapes trusted on command output: URL userinfo and username tokens, plain secret query values, PEM
 * private keys, AWS access keys, GitHub, GitLab, `sk-`, Slack and Google API keys, Slack and Discord webhooks, Telegram
 * bot tokens, JWTs and Authorization headers.
 */
export function redactCommandOutputSecrets(text: string, tally?: RedactionTally): string {
	let out = redactWholeQuotedSecrets(text, tally);
	for (const { kind, re } of COMMAND_OUTPUT_SECRET_PATTERNS) {
		out = out.replace(re, (...m: unknown[]) =>
			!passesSkDigitRule(kind, String(m[0])) ? String(m[0]) : replaceSecretMatch(kind, m, tally),
		);
	}
	return replaceSecretUrlParams(out, (secret) => {
		if (!COMMAND_OUTPUT_URL_PARAM_VALUE_RE.test(secret)) return null;
		if (tally) tally.count += 1;
		return "[redacted:url-param]";
	});
}

const OUTPUT_ONLY_PATTERNS = COMMAND_OUTPUT_SECRET_PATTERNS.filter(
	(pattern) =>
		!DISPLAY_TOKEN_SHAPES.includes(pattern) &&
		!URL_USERINFO_PATTERNS.includes(pattern.re) &&
		pattern.re !== URL_USERNAME_TOKEN_RE,
);

/** Mask what either `redactSecretString` or {@link redactCommandOutputSecrets} does. The rules they share run once. */
export function redactAllSecrets(text: string): string {
	const shown = redactSecretString(text);
	// Between terminal escapes the first pass reads only the visible text.
	if (text.includes("\u001b")) return redactCommandOutputSecrets(shown);
	return OUTPUT_ONLY_PATTERNS.reduce(
		(out, { kind, re }) => out.replace(re, (...m) => replaceSecretMatch(kind, m)),
		shown,
	);
}

/** Whether a name gives its value away as a secret, as `DB_PASSWORD` and `apiKey` do and `maxTokens` does not. */
export function isSecretName(name: string): boolean {
	return !METRIC_KEYS.has(name) && isSecretUrlParamName(name);
}

const QUOTED_MARKER = "[redacted]";
const WHOLE_MARKER_RE = /^\[redacted(?::[a-z-]+)?\]$/u;
const QUOTED_ASSIGNMENT_MARKER = "[redacted:assignment]";

/**
 * Replace a quoted credential value (`TOKEN="a b"`, `--password 'a b'`) whole, before the value-shaped patterns run:
 * they stop at whitespace, so a space inside the quotes left the rest of the secret in the text.
 */
function redactWholeQuotedSecrets(text: string, tally?: RedactionTally): string {
	const quoted = redactQuotedSecrets(text, isSecretName);
	if (quoted === text) return text;
	const parts = quoted.split(QUOTED_MARKER);
	const added = parts.length - text.split(QUOTED_MARKER).length;
	if (tally && added > 0) tally.count += added;
	// A marker already in the text is not ours to rename.
	return added === parts.length - 1 ? parts.join(QUOTED_ASSIGNMENT_MARKER) : quoted;
}

const HEAD_KEEPING_KINDS: ReadonlySet<string> = new Set([
	"assignment",
	"authorization",
	"jwt",
	...CREDENTIAL_SHAPES.filter((shape) => shape.keepsHead).map((shape) => shape.kind),
]);

/** The replacement for one {@link SECRET_PATTERNS} match: the head a pattern keeps, then its marker. */
function replaceSecretMatch(kind: string, match: unknown[], tally?: RedactionTally): string {
	if (kind === "url-userinfo") {
		if (!urlUserinfoHoldsSecret(String(match[2]))) return String(match[0]);
		if (tally) tally.count += 1;
		return `${String(match[1])}[redacted:url-userinfo]`;
	}
	if (tally) tally.count += 1;
	return HEAD_KEEPING_KINDS.has(kind) ? `${String(match[1])}[redacted:${kind}]` : `[redacted:${kind}]`;
}

/** Replace every secret-shaped value in `text`, tallying replacements. */
export function redactSecretsText(
	text: string,
	tally: RedactionTally,
	options?: {
		/**
		 * A caller that knows more about its text may keep an assignment value this rule would hide. `before` is the text
		 * ahead of the value, which is what says whether the value sits inside a URL.
		 */
		keepAssignmentValue?: (value: string, before: string) => boolean;
	},
): string {
	let out = redactWholeQuotedSecrets(
		redactSubshellAssignments(text, "[redacted:assignment]", () => {
			tally.count += 1;
		}),
		tally,
	);
	for (const pattern of SECRET_PATTERNS) {
		out = out.replace(pattern.re, (...match: unknown[]) => {
			if (!secretShapeHolds(pattern.kind, String(match[0]), String(match[1] ?? ""))) return String(match[0]);
			// The quoted pass already hid and counted this value; matching its marker again counted one secret twice (SF-6).
			// It keeps the assignment kind on a bare marker, uncounted, so readers still see what was hidden.
			if (pattern.kind === "assignment" && WHOLE_MARKER_RE.test(String(match[2]))) {
				const value = String(match[2]);
				return value === QUOTED_MARKER ? String(match[0]).replace(value, QUOTED_ASSIGNMENT_MARKER) : String(match[0]);
			}
			if (pattern.kind === "assignment" && options?.keepAssignmentValue) {
				const key = String(match[1]);
				const before = String(match[4]).slice(0, Number(match[3]) + key.length);
				if (options.keepAssignmentValue(String(match[2]), before)) return String(match[0]);
			}
			return replaceSecretMatch(pattern.kind, match, tally);
		});
	}
	// The display rule's query values, which the assignment pattern misses when they are short or hold a `;`. They go
	// last, so a value that pattern already hid keeps its marker, and a journal never shows what a screen hides (#446).
	return replaceSecretUrlParams(out, (secret) => {
		if (!urlUserinfoHoldsSecret(secret)) return null;
		tally.count += 1;
		return "[redacted:url-param]";
	});
}

const EXISTING_MARKER_RE = /\[redacted:[a-z-]+\]/gu;
const RESTORE_MARKER_RE = /\uE000([\uE100-\uF8FF])/gu;
/** Distinct markers one `\uE000` plus `\uE100`..`\uF8FF` placeholder can name. */
const MARKER_PLACEHOLDERS_MAX = 0xf8ff - 0xe100 + 1;

/**
 * {@link redactSecretsText} for text that may already hold `[redacted:…]` markers, which it keeps byte for byte instead of
 * re-redacting `TOKEN=[redacted:sk-key]` as `[redacted:assignment]` and counting it twice. Each distinct marker is masked as
 * `\uE000` plus one private-use codepoint from `\uE100`, the shape `REDACTED_USERINFO_RE` in `lib/secrets/redaction.ts` accepts.
 * A marker past the last codepoint stays in the text as written, where it may be redacted again but never lost.
 */
export function redactSecretsPreservingMarkers(text: string, tally: RedactionTally): string {
	const markers: string[] = [];
	const byMarker = new Map<string, string>();
	const masked = text.replace(EXISTING_MARKER_RE, (m) => {
		let p = byMarker.get(m);
		if (p === undefined) {
			if (markers.length === MARKER_PLACEHOLDERS_MAX) return m;
			p = `\uE000${String.fromCharCode(0xe100 + markers.length)}`;
			markers.push(m);
			byMarker.set(m, p);
		}
		return p;
	});
	const out = redactSecretsText(masked, tally);
	return markers.length === 0
		? out
		: out.replace(RESTORE_MARKER_RE, (w, ch: string) => markers[ch.charCodeAt(0) - 0xe100] ?? w);
}

const CLEAN_LEAF_MAX_CHARS = 128;
const CLEAN_LEAVES_MAX = 8192;

/**
 * Deep-redact every string in a JSON-shaped value. Arrays and plain objects
 * are walked; other object types (dates, buffers) pass through untouched.
 * `clean` is the caller's memo of short strings found to hold no secret. A hit returns the string itself, and only the
 * fixed patterns above decide what a secret is, so no entry goes stale.
 */
export function redactSecretsDeep<T>(value: T, tally: RedactionTally, clean?: Set<string>): T {
	if (typeof value === "string") {
		if (clean?.has(value)) return value;
		const before = tally.count;
		const out = redactSecretsText(value, tally);
		if (clean && out === value && tally.count === before && value.length <= CLEAN_LEAF_MAX_CHARS) {
			if (clean.size >= CLEAN_LEAVES_MAX) clean.clear();
			clean.add(value);
		}
		return out as unknown as T;
	}
	if (Array.isArray(value)) return value.map((item) => redactSecretsDeep(item, tally, clean)) as unknown as T;
	if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactSecretsDeep(v, tally, clean)]),
		) as unknown as T;
	}
	return value;
}

/**
 * A `JSON.stringify` replacer or `JSON.parse` reviver that redacts string
 * leaves one at a time. Redacting the serialized text instead let the
 * assignment value swallow the backslash of an escaped quote, which left an
 * unescaped quote in the durable trace and an undecodable payload (DF-12).
 * Leaf by leaf the assignment pattern never sees a property name, so a
 * credential-named property has its whole value redacted, whatever its shape.
 * This is the one key-aware redaction evidence and telemetry objects share.
 */
export function secretRedactingReplacer(tally: RedactionTally): (key: string, value: unknown) => unknown {
	return (key, value) => {
		if (typeof value !== "string") return value;
		if (value !== "" && !METRIC_KEYS.has(key) && SECRET_PROPERTY_NAME.test(key)) {
			tally.count += 1;
			return "[redacted:assignment]";
		}
		return redactSecretsText(value, tally);
	};
}

/** Redact across display frame boundaries while retaining each frame's timestamp. */
export function redactSecretSegments(segments: string[], tally: RedactionTally): string[] {
	const joined = segments.join("");
	const ranges: { start: number; end: number; kind: string }[] = [];
	for (const { kind, re } of SECRET_PATTERNS) {
		for (const m of joined.matchAll(new RegExp(re.source, re.flags))) {
			if (!secretShapeHolds(kind, m[0], m[1] ?? "")) continue;
			const userinfo = kind === "url-userinfo";
			if (userinfo && !urlUserinfoHoldsSecret(m[2] ?? "")) continue;
			const start = m.index + (userinfo || HEAD_KEEPING_KINDS.has(kind) ? (m[1]?.length ?? 0) : 0);
			ranges.push({ start, end: m.index + m[0].length, kind });
			tally.count += 1;
		}
	}
	for (const { start, end } of subshellAssignmentRanges(joined)) {
		ranges.push({ start, end, kind: "assignment" });
		tally.count += 1;
	}
	for (const { start, end } of secretUrlParamValues(joined)) {
		if (!urlUserinfoHoldsSecret(joined.slice(start, end))) continue;
		ranges.push({ start, end, kind: "url-param" });
		tally.count += 1;
	}
	ranges.sort((a, b) => a.start - b.start || b.end - a.end);
	let off = 0;
	let idx = 0;
	return segments.map((seg) => {
		const start = off;
		off += seg.length;
		while (idx < ranges.length && (ranges[idx]?.end ?? 0) <= start) idx += 1;
		let cur = start;
		let res = "";
		for (let i = idx; i < ranges.length; i += 1) {
			const r = ranges[i];
			if (r === undefined || r.start >= off) break;
			if (r.end <= cur) continue;
			res += `${joined.slice(cur, Math.max(cur, r.start))}[redacted:${r.kind}]`;
			cur = Math.min(off, r.end);
		}
		return res + joined.slice(cur, off);
	});
}
