// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { extractScopedReadWalks, findRootTokens } from "./command-path-walks.js";
import { basenameToken, commandTokenIndex } from "./command-token.js";
import { GREP_SEARCH_NAMES, GREP_SEARCH_SYNTAX, parseSearchArgs, RG_SEARCH_SYNTAX } from "./policy-operand-roles.js";
import { abbreviatesLongOption } from "./policy-read-only-inspectors.js";
import type { ShellToken } from "./shell-scan.js";

export interface ReadWord {
	raw: string;
	value: string;
}

export interface RecursiveReadTarget {
	word: ReadWord;
	base: string;
	followsRootLink: boolean;
	followsInteriorLinks: boolean;
}

const set = (text: string): ReadonlySet<string> => new Set(text.split(" "));
const STDIN_CONSUMERS = set("xargs cpio parallel");
const FIND_EXEC = set("-exec -execdir -ok -okdir");
const FIND_PRINT = set("-print -print0 -printf -ls");
const TAR_LONG = set(
	"--file --directory --files-from --exclude-from --exclude --use-compress-program --blocking-factor --tape-length --transform --xform --owner --group --mtime --format --label --add-file --newer --newer-mtime --listed-incremental --checkpoint-action",
);
const ZIP_LONG = set("--out --include --exclude --temp-path --password --split-size");
const RG_SKIP = set("--files --type-list --version -V --help");
const RG_SYNTAX = {
	...RG_SEARCH_SYNTAX,
	valueLetters: `${RG_SEARCH_SYNTAX.valueLetters}d`,
	valueLong: [...RG_SEARCH_SYNTAX.valueLong, "--color"],
};

/**
 * Walk one raw shell word with exact `'`, `"`, and `\` quoting. `onChar` receives each decoded character, its quote
 * state (`"'"`, `'"'`, `"\\"` or `null` when unquoted), and raw index; returning `"stop"` halts after that character
 * and a positive number skips that many additional raw characters.
 */
export function walkQuotedWord(
	raw: string,
	onChar: (ch: string, quote: "'" | '"' | "\\" | null, index: number) => number | "stop" | undefined,
	start = 0,
): { pos: number; quote: "'" | '"' | null } {
	let quote: "'" | '"' | null = null;
	let i = start;
	for (; i < raw.length; i += 1) {
		const ch = raw[i] ?? "";
		if (quote === "'") {
			if (ch === "'") quote = null;
			else if (onChar(ch, "'", i) === "stop") return { pos: i + 1, quote };
			continue;
		}
		if (ch === "\\" && i + 1 < raw.length && (quote !== '"' || '$`"\\\n'.includes(raw[i + 1] ?? ""))) {
			const next = raw[++i] ?? "";
			if (next !== "\n" && onChar(next, "\\", i) === "stop") return { pos: i + 1, quote };
			continue;
		}
		if (ch === quote) {
			quote = null;
			continue;
		}
		if (quote === null && (ch === "'" || ch === '"')) {
			quote = ch;
			continue;
		}
		const res = onChar(ch, quote, i);
		if (res === "stop") return { pos: i + 1, quote };
		if (typeof res === "number" && res > 0) i += res;
	}
	return { pos: i, quote };
}

function readWord(token: ShellToken, source: string, prefix = 0): ReadWord {
	const value = prefix > 0 ? token.value.slice(prefix) : token.value;
	if (token.start < 0 || token.end <= token.start || token.end > source.length) return { raw: value, value };
	const raw = source.slice(token.start, token.end);
	if (prefix === 0) return { raw, value };
	if (raw.startsWith(token.value.slice(0, prefix))) return { raw: raw.slice(prefix), value };
	let decoded = 0;
	const { pos, quote } = walkQuotedWord(raw, () => (++decoded >= prefix ? "stop" : undefined));
	return { raw: quote !== null ? `${quote}${raw.slice(pos)}` : raw.slice(pos), value };
}

interface ExtractedRoot {
	word: ReadWord;
	chdirs: ReadWord[];
	followsRoot: boolean;
	followsInterior: boolean;
}

function scanOptions(
	args: ReadonlyArray<ShellToken>,
	valueShort: string,
	takesLong: (name: string) => boolean,
	onOpt: (name: string, tok: ShellToken | undefined, prefix: number) => void,
	onPos?: (tok: ShellToken) => void,
	pairFlags?: ReadonlySet<string>,
): ShellToken[] {
	const pos: ShellToken[] = [];
	let ended = false;
	for (let i = 0; i < args.length; i += 1) {
		const tok = args[i] as ShellToken;
		const arg = tok.value;
		if (ended || !arg.startsWith("-") || arg === "-") {
			pos.push(tok);
			onPos?.(tok);
		} else if (arg === "--") ended = true;
		else if (pairFlags?.has(arg)) i += 1;
		else if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq === -1 ? arg : arg.slice(0, eq);
			const vt = eq === -1 && takesLong(name) ? args[++i] : tok;
			onOpt(name, vt, eq !== -1 ? eq + 1 : 0);
		} else {
			for (let at = 1; at < arg.length; at += 1) {
				const ch = arg[at] ?? "";
				const takes = valueShort.includes(ch);
				const attached = takes && at + 1 < arg.length;
				const vt = takes ? (attached ? tok : args[++i]) : undefined;
				onOpt(`-${ch}`, vt, attached ? at + 1 : 0);
				if (takes) break;
			}
		}
	}
	return pos;
}

/** Short-flag letters standing before the first value-taking option in a cluster (so `-eR` yields `""`). */
function shortFlagsBeforeValue(flag: string, valueLetters: string): string {
	let out = "";
	for (let i = 1; i < flag.length; i += 1) {
		const ch = flag[i] ?? "";
		if (valueLetters.includes(ch)) break;
		out += ch;
	}
	return out;
}

function extractCommandReads(
	exe: string,
	args: ReadonlyArray<ShellToken>,
	source: string,
	hasStdin: boolean,
): { immediate: ExtractedRoot[]; pipedFind?: ExtractedRoot[] } {
	const wrap = (list: ReadonlyArray<ShellToken>, followsRoot: boolean, followsInterior: boolean): ExtractedRoot[] =>
		list.map((t) => ({ word: readWord(t, source), chdirs: [], followsRoot, followsInterior }));
	const dot = (followsRoot: boolean, followsInterior: boolean): ExtractedRoot[] => [
		{ word: { raw: ".", value: "." }, chdirs: [], followsRoot, followsInterior },
	];
	if (GREP_SEARCH_NAMES.has(exe) || exe === "bzgrep" || exe === "xzgrep" || exe === "rg") {
		const isRg = exe === "rg";
		const syntax = isRg ? RG_SYNTAX : GREP_SEARCH_SYNTAX;
		const parsed = parseSearchArgs(args, syntax, !isRg);
		if (isRg && parsed.flags.some((f) => RG_SKIP.has(f))) return { immediate: [] };
		let rec = isRg;
		let follow = false;
		for (const f of parsed.flags) {
			if (isRg) {
				if (f === "--follow") follow = true;
				else if (f === "--no-follow") follow = false;
				else if (/^-[^-]/u.test(f) && shortFlagsBeforeValue(f, syntax.valueLetters).includes("L")) follow = true;
			} else if (abbreviatesLongOption(f, "--dereference-recursive")) rec = follow = true;
			else if (abbreviatesLongOption(f, "--recursive")) rec = true;
			else if (/^-[^-]/u.test(f)) {
				const opts = shortFlagsBeforeValue(f, syntax.valueLetters);
				if (opts.includes("R")) rec = follow = true;
				else if (opts.includes("r")) rec = true;
			}
		}
		if (
			!isRg &&
			parsed.values.some((v) => (v.option === "-d" || v.option === "--directories") && v.value.startsWith("rec"))
		)
			rec = true;
		if (!rec) return { immediate: [] };
		const operands = parsed.explicitPattern ? parsed.positionals : parsed.positionals.slice(1);
		const explicitStdin = operands.some((t) => t.value === "-");
		const roots = operands.filter((t) => t.value !== "-");
		if (roots.length > 0) return { immediate: wrap(roots, true, follow) };
		return explicitStdin || (isRg && hasStdin) ? { immediate: [] } : { immediate: dot(true, follow) };
	}
	if (exe === "tar" && args.length > 0) {
		let creating = false;
		let recurse = true;
		let follow = false;
		const chdirs: ReadWord[] = [];
		const roots: Array<{ word: ReadWord; chdirs: ReadWord[] }> = [];
		let start = 0;
		const first = args[0]?.value ?? "";
		if (first && !first.startsWith("-") && /^[A-Za-z0-9]+$/u.test(first)) {
			start = 1;
			creating = /[cru]/u.test(first);
			follow = first.includes("h");
			for (const ch of first)
				if ("fCbTXIHLVgN".includes(ch)) {
					const v = args[start++];
					if (ch === "C" && v) chdirs.push(readWord(v, source));
				}
		}
		scanOptions(
			args.slice(start),
			"fCbTXIHLVgN",
			(n) => TAR_LONG.has(n),
			(n, tok, p) => {
				if (n === "-c" || n === "-r" || n === "-u" || n === "--create" || n === "--append" || n === "--update")
					creating = true;
				else if (n === "--no-recursion") recurse = false;
				else if (n === "--recursion") recurse = true;
				else if (n === "-h" || n === "--dereference") follow = true;
				else if (n === "--no-dereference") follow = false;
				else if ((n === "-C" || n === "--directory") && tok) chdirs.push(readWord(tok, source, p));
			},
			(tok) => {
				if (recurse) roots.push({ word: readWord(tok, source), chdirs: [...chdirs] });
			},
		);
		return { immediate: creating ? roots.map((r) => ({ ...r, followsRoot: follow, followsInterior: follow })) : [] };
	}
	if (exe === "zip" || exe === "cp") {
		const isZip = exe === "zip";
		let rec = false;
		let fRoot = isZip;
		let fInt = isZip;
		let targetDir = false;
		const pos = scanOptions(
			args,
			isZip ? "bixntPsO" : "tS",
			(n) => (isZip ? ZIP_LONG.has(n) : n === "--target-directory" || n === "--suffix"),
			(n) => {
				if (isZip) {
					if (n === "-r" || n === "--recurse-paths") rec = true;
					else if (n === "-y" || n === "--symlinks") fRoot = fInt = false;
				} else if (n === "-r" || n === "-R" || n === "--recursive") rec = true;
				else if (n === "-a" || n === "--archive") {
					rec = true;
					fRoot = fInt = false;
				} else if (n === "-L" || n === "--dereference") fRoot = fInt = true;
				else if (n === "-H") {
					fRoot = true;
					fInt = false;
				} else if (n === "-P" || n === "-d" || n === "--no-dereference") fRoot = fInt = false;
				else if (n === "-t" || n === "--target-directory") targetDir = true;
			},
			undefined,
			isZip ? set("-tt -ws") : undefined,
		);
		if (!rec) return { immediate: [] };
		return { immediate: wrap(isZip ? pos.slice(1) : targetDir ? pos : pos.slice(0, -1), fRoot, fInt) };
	}
	if (exe === "find") {
		const vals = args.map((a) => a.value);
		for (let i = 0; i < vals.length - 1; i += 1)
			if (vals[i] === "-maxdepth" && vals[i + 1] === "0") return { immediate: [] };
		const rToks = findRootTokens(args, (t) => t.value);
		const fInt = vals.some((a) => a === "-follow" || /^-[HLP]*L[HLP]*$/u.test(a));
		const fRoot = fInt || vals.some((a) => /^-[HLP]*H[HLP]*$/u.test(a));
		const roots = rToks.length > 0 ? wrap(rToks, fRoot, fInt) : dot(fRoot, fInt);
		const hasExec = vals.some((a) => FIND_EXEC.has(a));
		return {
			immediate: hasExec ? roots : [],
			...(!hasExec || vals.some((a) => FIND_PRINT.has(a)) ? { pipedFind: roots } : {}),
		};
	}
	return { immediate: [] };
}

const wordSelfAnchored = (w: ReadWord): boolean =>
	w.value.startsWith("/") ||
	(!/^['"\\]/u.test(w.raw) && w.raw.startsWith("~")) ||
	(!w.raw.startsWith("'") && /^\s*"?\$\{?(?:HOME|PANCODE_CONFIG_DIR|PANCODE_HOME|XDG_CONFIG_HOME)\b/u.test(w.raw));

interface ScopeFrame {
	ok: Set<string>;
	fail: Set<string>;
	post: Set<string>;
	listStart: Set<string>;
	prev: Set<string>;
	dirs: Array<Set<string>>;
	pipeFind: RecursiveReadTarget[];
	inPipe: boolean;
}

const addAll = (dst: Set<string>, src: Iterable<string>) => {
	for (const x of src) dst.add(x);
};

function advanceFrontier(frame: ScopeFrame, sep: string, nextOk?: Set<string>): void {
	const cur = nextOk ?? frame.ok;
	if (sep === "&&") {
		if (nextOk) frame.ok = nextOk;
		else addAll(frame.fail, cur);
		addAll(frame.ok, frame.post);
	} else if (sep === "||") {
		addAll(frame.post, cur);
		if (!nextOk) addAll(frame.fail, cur);
		frame.ok = new Set(frame.fail);
	} else if (sep === "&") {
		// Backgrounded list runs in a subshell; restore the pre-list cwd.
		frame.ok = new Set(frame.listStart);
		frame.fail.clear();
		frame.post.clear();
	} else if (!"|()".includes(sep)) {
		frame.ok = new Set(cur);
		addAll(frame.ok, frame.fail);
		addAll(frame.ok, frame.post);
		frame.fail.clear();
		frame.post.clear();
		frame.listStart = new Set(frame.ok);
	}
}

function cloneFrame(f: ScopeFrame, substitution: boolean): ScopeFrame {
	return {
		ok: new Set(f.ok),
		fail: new Set(f.fail),
		post: new Set(f.post),
		listStart: new Set(f.ok),
		prev: new Set(f.prev),
		dirs: f.dirs.map((s) => new Set(s)),
		pipeFind: substitution ? [] : [...f.pipeFind],
		inPipe: !substitution && f.inPipe,
	};
}

/** Recursive-read targets across scoped walks (items 229, 230): subshells, conditional `cd`, `|` find pipes, raw tokens. */
export function recursiveReadTargets(
	command: string,
	callCwd: string,
	resolveDir: (word: ReadWord, base: string, physical: boolean) => string[],
): RecursiveReadTarget[] {
	const targets: RecursiveReadTarget[] = [];
	const seen = new Set<string>();
	const emit = (e: RecursiveReadTarget) => {
		const k = `${e.base}\0${e.word.raw}\0${e.followsRootLink ? 1 : 0}${e.followsInteriorLinks ? 1 : 0}`;
		if (!seen.has(k)) {
			seen.add(k);
			targets.push(e);
		}
	};
	const applyChdir = (bases: ReadonlySet<string>, dir: ReadWord, physical: boolean): Set<string> => {
		const next = new Set<string>();
		for (const b of bases.size > 0 ? bases : wordSelfAnchored(dir) ? [callCwd] : [])
			addAll(next, resolveDir(dir, b, physical));
		return next;
	};
	const resolveRoots = (roots: ReadonlyArray<ExtractedRoot>, bases: ReadonlySet<string>): RecursiveReadTarget[] =>
		roots.flatMap(({ word, chdirs, followsRoot, followsInterior }) => {
			let active: ReadonlySet<string> = bases;
			for (const d of chdirs) active = applyChdir(active, d, true);
			return [...(active.size > 0 ? active : wordSelfAnchored(word) ? [callCwd] : [])].map((base) => ({
				word,
				base,
				followsRootLink: followsRoot,
				followsInteriorLinks: followsInterior,
			}));
		});
	for (const walk of extractScopedReadWalks(command)) {
		const stack: ScopeFrame[] = [
			{
				ok: new Set([callCwd]),
				fail: new Set(),
				post: new Set(),
				listStart: new Set([callCwd]),
				prev: new Set(),
				dirs: [],
				pipeFind: [],
				inPipe: false,
			},
		];
		for (const ev of walk) {
			const f = stack.at(-1) as ScopeFrame;
			if (ev.kind === "pipe-break") {
				f.pipeFind = [];
				f.inPipe = false;
				continue;
			}
			if (ev.kind === "subshell") {
				if (ev.open) stack.push(cloneFrame(f, ev.substitution === true));
				else if (stack.length > 1) stack.pop();
				continue;
			}
			for (const ref of ev.envChdirs ?? []) {
				const tok = ev.words[ref.index];
				if (tok) f.ok = applyChdir(f.ok, readWord(tok, ev.source, ref.prefix), true);
			}
			const argv = ev.words.map((w) => w.value);
			const at = commandTokenIndex(argv, ev.envCommandIndex ?? 0) ?? ev.words.length;
			const exe = ev.words[at] ? basenameToken(ev.words[at]?.value) : "";
			const args = ev.words.slice(at + 1);
			if (exe === "cd" || exe === "pushd" || exe === "popd") {
				if (ev.precededBy !== "|" && ev.followedBy !== "|" && ev.followedBy !== "&") {
					const prev = new Set(f.ok);
					addAll(f.fail, prev);
					let next: Set<string>;
					if (exe === "popd") next = f.dirs.pop() ?? new Set();
					else {
						if (exe === "pushd") f.dirs.push(new Set(prev));
						let phys = false;
						const target = scanOptions(
							args,
							"",
							() => false,
							(n) => {
								if (n === "-P") phys = true;
								else if (n === "-L") phys = false;
							},
						)[0];
						next = !target
							? applyChdir(prev, { raw: "~", value: "~" }, phys)
							: target.value === "-"
								? new Set(f.prev)
								: applyChdir(prev, readWord(target, ev.source), phys);
					}
					f.prev = prev;
					advanceFrontier(f, ev.followedBy, next);
				} else if (ev.followedBy === "&") {
					advanceFrontier(f, "&");
				}
				continue;
			}
			const hasStdin = ev.precededBy === "|" || ev.hasStdinRedirect === true || f.inPipe;
			if (exe) {
				if (STDIN_CONSUMERS.has(exe) && !ev.hasStdinRedirect) for (const item of f.pipeFind) emit(item);
				const { immediate, pipedFind } = extractCommandReads(exe, args, ev.source, hasStdin);
				for (const item of resolveRoots(immediate, f.ok)) emit(item);
				if (pipedFind && ev.followedBy === "|") f.pipeFind.push(...resolveRoots(pipedFind, f.ok));
			}
			f.inPipe = ev.followedBy === "|";
			advanceFrontier(f, ev.followedBy);
		}
	}
	return targets;
}
