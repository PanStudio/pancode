// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { basenameToken, commandTokenIndex } from "../../core/command-token.js";
import type { ShellToken, ShellWordSpan } from "../../core/shell-scan.js";
import { extractScopedReadWalks, findRootTokens } from "./command-path-walks.js";
import { GREP_SEARCH_NAMES, GREP_SEARCH_SYNTAX, parseSearchArgs, RG_SEARCH_SYNTAX } from "./policy-operand-roles.js";
import { abbreviatesLongOption } from "./policy-read-only-inspectors.js";

export interface ReadWord {
	value: string;
	spans: ReadonlyArray<ShellWordSpan>;
}

interface RecursiveReadTarget {
	word: ReadWord;
	base: string;
	followsRootLink: boolean;
	followsInteriorLinks: boolean;
}

const set = (text: string): ReadonlySet<string> => new Set(text.split(" "));
const STDIN_CONSUMERS = set("xargs cpio parallel");
const FIND_EXEC = set("-exec -execdir -ok -okdir");
const FIND_PRINT = set("-print -print0 -printf -ls");
const RG_SKIP = set("--files --type-list --version -V --help");
const TAR_VALUE_SHORT = "fCbTXIHLVgNK";
const TAR_LONG = set(
	"--file --directory --files-from --exclude-from --exclude --use-compress-program --blocking-factor --tape-length --transform --xform --owner --group --mtime --format --label --add-file --newer --newer-mtime --listed-incremental --checkpoint-action",
);
const RG_SYNTAX = {
	...RG_SEARCH_SYNTAX,
	valueLetters: `${RG_SEARCH_SYNTAX.valueLetters}d`,
	valueLong: [...RG_SEARCH_SYNTAX.valueLong, "--color"],
};
const ZIP_SYNTAX = {
	valueLetters: "bixntPsO",
	valueLong: ["--out", "--include", "--exclude", "--temp-path", "--password", "--split-size"],
	pairFlags: set("-tt -ws"),
};
const CP_SYNTAX = { valueLetters: "tS", valueLong: ["--target-directory", "--suffix"] };
const CD_SYNTAX = { valueLetters: "", valueLong: [] as ReadonlyArray<string> };

function readWord(token: ShellToken, prefix = 0): ReadWord {
	const baseSpans: ReadonlyArray<ShellWordSpan> = token.spans ?? [{ text: token.value, kind: "plain" }];
	if (prefix === 0) return { value: token.value, spans: baseSpans };
	let drop = prefix;
	const spans: ShellWordSpan[] = [];
	for (const s of baseSpans) {
		if (drop >= s.text.length) drop -= s.text.length;
		else if (drop > 0) {
			spans.push({ text: s.text.slice(drop), kind: s.kind });
			drop = 0;
		} else spans.push(s);
	}
	return { value: token.value.slice(prefix), spans };
}

const plainWord = (value: string): ReadWord => ({ value, spans: [{ text: value, kind: "plain" }] });

interface ExtractedRoot {
	word: ReadWord;
	chdirs: ReadWord[];
	followsRoot: boolean;
	followsInterior: boolean;
}

function extractCommandReads(
	exe: string,
	args: ReadonlyArray<ShellToken>,
	hasStdin: boolean,
): { immediate: ExtractedRoot[]; pipedFind?: ExtractedRoot[] } {
	const wrap = (list: ReadonlyArray<ShellToken>, followsRoot: boolean, followsInterior: boolean): ExtractedRoot[] =>
		list.map((t) => ({ word: readWord(t), chdirs: [], followsRoot, followsInterior }));
	const dot = (followsRoot: boolean, followsInterior: boolean): ExtractedRoot[] => [
		{ word: plainWord("."), chdirs: [], followsRoot, followsInterior },
	];
	if (GREP_SEARCH_NAMES.has(exe) || exe === "bzgrep" || exe === "xzgrep" || exe === "rg") {
		const isRg = exe === "rg";
		const parsed = parseSearchArgs(args, isRg ? RG_SYNTAX : GREP_SEARCH_SYNTAX, !isRg);
		if (isRg && parsed.flags.some((f) => RG_SKIP.has(f))) return { immediate: [] };
		let rec = isRg;
		let follow = false;
		for (const e of parsed.decoded) {
			if (isRg) {
				if (e.option === "-L" || e.option === "--follow") follow = true;
				else if (e.option === "--no-follow") follow = false;
			} else if (e.option === "-R" || abbreviatesLongOption(e.arg, "--dereference-recursive")) rec = follow = true;
			else if (
				e.option === "-r" ||
				abbreviatesLongOption(e.arg, "--recursive") ||
				((e.option === "-d" || e.option === "--directories") && e.value?.startsWith("rec"))
			)
				rec = true;
		}
		if (!rec) return { immediate: [] };
		const operands = parsed.explicitPattern ? parsed.positionals : parsed.positionals.slice(1);
		const roots = operands.filter((t) => t.value !== "-");
		if (roots.length > 0) return { immediate: wrap(roots, true, follow) };
		return operands.some((t) => t.value === "-") || (isRg && hasStdin)
			? { immediate: [] }
			: { immediate: dot(true, follow) };
	}
	if (exe === "tar" && args.length > 0) {
		let creating = false;
		let recurse = true;
		let follows = false;
		const chdirs: ReadWord[] = [];
		const roots: Array<{ word: ReadWord; chdirs: ReadWord[] }> = [];
		let i = 0;
		const first = args[0]?.value ?? "";
		if (first && !first.startsWith("-") && /^[A-Za-z0-9]+$/u.test(first)) {
			i = 1;
			creating = /[cru]/u.test(first);
			follows = first.includes("h");
			for (const ch of first)
				if (TAR_VALUE_SHORT.includes(ch)) {
					const tok = args[i++];
					if (ch === "C" && tok) chdirs.push(readWord(tok));
				}
		}
		let ended = false;
		for (; i < args.length; i += 1) {
			const tok = args[i] as ShellToken;
			const arg = tok.value;
			if (ended || !arg.startsWith("-") || arg === "-") {
				if (recurse) roots.push({ word: readWord(tok), chdirs: [...chdirs] });
			} else if (arg === "--") ended = true;
			else if (arg.startsWith("--")) {
				const eq = arg.indexOf("=");
				const name = eq === -1 ? arg : arg.slice(0, eq);
				if (name === "--create" || name === "--append" || name === "--update") creating = true;
				else if (name === "--no-recursion") recurse = false;
				else if (name === "--recursion") recurse = true;
				else if (name === "--dereference") follows = true;
				else if (name === "--no-dereference") follows = false;
				else if (name === "--directory") {
					const valTok = eq !== -1 ? tok : args[++i];
					if (valTok) chdirs.push(readWord(valTok, eq !== -1 ? eq + 1 : 0));
				} else if (eq === -1 && TAR_LONG.has(name)) i += 1;
			} else {
				for (let at = 1; at < arg.length; at += 1) {
					const ch = arg[at] ?? "";
					if ("cru".includes(ch)) creating = true;
					else if (ch === "h") follows = true;
					if (!TAR_VALUE_SHORT.includes(ch)) continue;
					const attached = at + 1 < arg.length;
					const valTok = attached ? tok : args[++i];
					if (ch === "C" && valTok) chdirs.push(readWord(valTok, attached ? at + 1 : 0));
					break;
				}
			}
		}
		return { immediate: creating ? roots.map((r) => ({ ...r, followsRoot: follows, followsInterior: follows })) : [] };
	}
	if (exe === "zip" || exe === "cp") {
		const isZip = exe === "zip";
		const parsed = parseSearchArgs(args, isZip ? ZIP_SYNTAX : CP_SYNTAX);
		let rec = false;
		let fRoot = isZip;
		let fInt = isZip;
		let targetDir = false;
		for (const { option: n } of parsed.decoded) {
			if (isZip) {
				if (n === "-r" || n === "--recurse-paths") rec = true;
				else if (n === "-y" || n === "--symlinks") fRoot = fInt = false;
			} else if (n === "-r" || n === "-R" || n === "--recursive") rec = true;
			else if (n === "-a" || n === "--archive") [rec, fRoot, fInt] = [true, false, false];
			else if (n === "-L" || n === "--dereference") fRoot = fInt = true;
			else if (n === "-H") [fRoot, fInt] = [true, false];
			else if (n === "-P" || n === "-d" || n === "--no-dereference") fRoot = fInt = false;
			else if (n === "-t" || n === "--target-directory") targetDir = true;
		}
		const pos = parsed.positionals;
		return { immediate: rec ? wrap(isZip ? pos.slice(1) : targetDir ? pos : pos.slice(0, -1), fRoot, fInt) : [] };
	}
	if (exe === "find") {
		const vals = args.map((a) => a.value);
		if (vals.some((v, i) => v === "-maxdepth" && vals[i + 1] === "0")) return { immediate: [] };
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

function wordSelfAnchored(w: ReadWord): boolean {
	if (w.value.startsWith("/")) return true;
	const first = w.spans[0];
	return (
		(first?.kind === "plain" && first.text.startsWith("~")) ||
		(first !== undefined &&
			first.kind !== "literal" &&
			/^\$\{?(?:HOME|PANCODE_CONFIG_DIR|PANCODE_HOME|XDG_CONFIG_HOME)\b/u.test(first.text))
	);
}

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

function advanceFrontier(f: ScopeFrame, sep: string, nextOk?: Set<string>): void {
	const cur = nextOk ?? f.ok;
	if (sep === "&&") {
		if (nextOk) f.ok = nextOk;
		else addAll(f.fail, cur);
		addAll(f.ok, f.post);
	} else if (sep === "||") {
		addAll(f.post, cur);
		if (!nextOk) addAll(f.fail, cur);
		f.ok = new Set(f.fail);
	} else if (sep === "&") {
		f.ok = new Set(f.listStart);
		f.fail.clear();
		f.post.clear();
	} else if (!"|()".includes(sep)) {
		f.ok = new Set(cur);
		addAll(f.ok, f.fail);
		addAll(f.ok, f.post);
		f.fail.clear();
		f.post.clear();
		f.listStart = new Set(f.ok);
	}
}

/** Recursive-read targets across scoped walks (items 229, 230): subshells, conditional `cd`, `|` find pipes, lexer spans. */
export function recursiveReadTargets(
	command: string,
	callCwd: string,
	resolveDir: (word: ReadWord, base: string, physical: boolean) => string[],
): RecursiveReadTarget[] {
	const targets: RecursiveReadTarget[] = [];
	const seen = new Set<string>();
	const emit = (e: RecursiveReadTarget) => {
		const k = `${e.base}\0${e.word.spans.map((s) => `${s.kind[0]}:${s.text}`).join("\0")}\0${e.followsRootLink ? 1 : 0}${e.followsInteriorLinks ? 1 : 0}`;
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
				if (ev.open) {
					const sub = ev.substitution === true;
					stack.push({
						ok: new Set(f.ok),
						fail: new Set(f.fail),
						post: new Set(f.post),
						listStart: new Set(f.ok),
						prev: new Set(f.prev),
						dirs: f.dirs.map((s) => new Set(s)),
						pipeFind: sub ? [] : [...f.pipeFind],
						inPipe: !sub && f.inPipe,
					});
				} else if (stack.length > 1) stack.pop();
				continue;
			}
			for (const ref of ev.envChdirs ?? []) {
				const tok = ev.words[ref.index];
				if (tok) f.ok = applyChdir(f.ok, readWord(tok, ref.prefix), true);
			}
			const at =
				commandTokenIndex(
					ev.words.map((w) => w.value),
					ev.envCommandIndex ?? 0,
				) ?? ev.words.length;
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
						const parsed = parseSearchArgs(args, CD_SYNTAX);
						let phys = false;
						for (const { option } of parsed.decoded) phys = option === "-P" ? true : option === "-L" ? false : phys;
						const target = parsed.positionals[0];
						next = !target
							? applyChdir(prev, plainWord("~"), phys)
							: target.value === "-"
								? new Set(f.prev)
								: applyChdir(prev, readWord(target), phys);
					}
					f.prev = prev;
					advanceFrontier(f, ev.followedBy, next);
				} else if (ev.followedBy === "&") advanceFrontier(f, "&");
				continue;
			}
			if (exe) {
				if (STDIN_CONSUMERS.has(exe) && !ev.hasStdinRedirect) for (const item of f.pipeFind) emit(item);
				const { immediate, pipedFind } = extractCommandReads(
					exe,
					args,
					ev.precededBy === "|" || ev.hasStdinRedirect === true || f.inPipe,
				);
				for (const item of resolveRoots(immediate, f.ok)) emit(item);
				if (pipedFind && ev.followedBy === "|") f.pipeFind.push(...resolveRoots(pipedFind, f.ok));
			}
			f.inPipe = ev.followedBy === "|";
			advanceFrontier(f, ev.followedBy);
		}
	}
	return targets;
}
