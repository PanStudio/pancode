// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { DISPATCH_INTENT_VERIFICATION_CAP } from "./intent.js";

const SHELL_ARGS =
	/^(?:[ \t]+(?:--?[A-Za-z0-9][\w:./=-]*|"[^"\n]*"|'[^'\n]*'|(?!(?:and|or|then|but|not|if|when|while|before|after|until|pnpm|npm|yarn|bun)(?:[ \t]|$))[A-Za-z0-9_./~][\w:./@~=-]*))*/u;
const SHELL_DOUBLE_DASH = /^[ \t]+--(?:\s|$)/u;
const SHELL_PIPE = /\|(?!\|)[ \t]*&?[ \t]*[^\s|]/u;
const SHELL_REDIRECT = /(?:\d+|&)?>>?[ \t]*(?:&\d+|[^\s<>\n])|<(?!\w+>)[ \t]*[^\s<\n]/u;
const TABLE_SEP = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*\r?$/u;

function inMarkdownTable(text: string, lineStart: number, lineEnd: number, linePrefix: string): boolean {
	if (/^[ \t]*\|/u.test(linePrefix)) return true;
	if (lineEnd !== -1) {
		const nextEnd = text.indexOf("\n", lineEnd + 1);
		if (TABLE_SEP.test(nextEnd === -1 ? text.slice(lineEnd + 1) : text.slice(lineEnd + 1, nextEnd))) return true;
	}
	for (let pos = lineStart; pos > 0; ) {
		const prevStart = pos === 1 ? 0 : text.lastIndexOf("\n", pos - 2) + 1;
		const prev = text.slice(prevStart, pos - 1);
		if (!prev.includes("|")) return false;
		if (TABLE_SEP.test(prev)) return true;
		pos = prevStart;
	}
	return false;
}

function hasTrailingModifier(after: string, inTable: boolean): boolean {
	const head = after.trimStart();
	return (
		SHELL_DOUBLE_DASH.test(after) ||
		(!inTable && SHELL_PIPE.exec(head)?.index === 0) ||
		SHELL_REDIRECT.exec(head)?.index === 0
	);
}

function scriptHasShellModifier(text: string, matchStart: number, matchEnd: number): boolean {
	const lineStart = text.lastIndexOf("\n", matchStart) + 1;
	const lineEnd = text.indexOf("\n", matchEnd);
	const linePrefix = text.slice(lineStart, matchStart);
	const rest = lineEnd === -1 ? text.slice(matchEnd) : text.slice(matchEnd, lineEnd);
	const inTable = inMarkdownTable(text, lineStart, lineEnd, linePrefix);
	if ((linePrefix.match(/`/gu)?.length ?? 0) % 2 === 1) {
		const tickEnd = rest.indexOf("`");
		if (tickEnd !== -1) {
			const inside = rest.slice(0, tickEnd);
			const [tail] = inside.split(/(?:;|&&|\|\|)/u, 1);
			if (SHELL_DOUBLE_DASH.test(tail ?? "") || SHELL_PIPE.test(tail ?? "") || SHELL_REDIRECT.test(tail ?? ""))
				return true;
			return tail === inside && hasTrailingModifier(rest.slice(tickEnd + 1), inTable);
		}
	}
	return hasTrailingModifier(rest.slice(SHELL_ARGS.exec(rest)?.[0].length ?? 0), inTable);
}

/**
 * Checks the operator named in the turn that issued a dispatch. The host
 * attaches them to every request from that turn as intent verification, so
 * the merge gate enforces a "verify by running X" the coordinator did not
 * pass on. Only ids the project declares count; nothing is invented.
 *
 * A name counts in three spellings: a package-manager script run
 * (`pnpm run lint`, `npm test`), a backticked id (`` `check` ``), or a
 * verify call (`verify(check="lint")`). A script run followed by `--`,
 * a pipe, or a redirect is skipped: verification seals the declared argv.
 */
export function operatorNamedChecks(text: string, declared: ReadonlySet<string>): string[] {
	if (text.length === 0 || declared.size === 0) return [];
	const found: Array<{ index: number; id: string }> = [];
	const script = /\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9][\w:.-]*)(?![\w:.-])/gu;
	for (const match of text.matchAll(script)) {
		if (!scriptHasShellModifier(text, match.index, match.index + match[0].length))
			found.push({ index: match.index, id: match[1] as string });
	}
	for (const match of text.matchAll(/`([A-Za-z0-9][\w:./-]*)`/gu))
		found.push({ index: match.index, id: match[1] as string });
	for (const match of text.matchAll(/\bcheck\s*[=:]\s*["']([^"'\s]+)["']/gu))
		found.push({ index: match.index, id: match[1] as string });
	const ids: string[] = [];
	for (const { id } of found.sort((a, b) => a.index - b.index)) {
		if (declared.has(id) && !ids.includes(id)) ids.push(id);
	}
	return ids;
}

/**
 * Add operator-named checks to a raw intent, after what the coordinator
 * declared and without duplicates. A malformed raw intent is returned as is
 * so normalization reports the coordinator's own error.
 */
export function mergeOperatorNamedChecks(rawIntent: unknown, checks: ReadonlyArray<string>): unknown {
	if (checks.length === 0) return rawIntent;
	if (rawIntent !== undefined && (typeof rawIntent !== "object" || rawIntent === null || Array.isArray(rawIntent)))
		return rawIntent;
	const base = (rawIntent ?? {}) as Record<string, unknown>;
	const existing = base.verification;
	if (existing !== undefined && !Array.isArray(existing)) return rawIntent;
	const verification: unknown[] = [...(existing ?? [])];
	const present = new Set(
		verification.flatMap((entry) =>
			typeof entry === "object" && entry !== null && typeof (entry as { check?: unknown }).check === "string"
				? [((entry as { check: string }).check as string).trim()]
				: [],
		),
	);
	for (const check of checks) {
		if (verification.length >= DISPATCH_INTENT_VERIFICATION_CAP) break;
		if (present.has(check)) continue;
		present.add(check);
		verification.push({ check });
	}
	return { ...base, verification };
}
