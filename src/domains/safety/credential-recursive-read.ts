// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { extractScopedReadWalks } from "./command-path-walks.js";
import { basenameToken, commandTokenIndex } from "./command-token.js";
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
const GREP_TOOLS = set("grep egrep fgrep zgrep bzgrep xzgrep");
const STDIN_CONSUMERS = set("xargs cpio parallel");
const FIND_EXEC = set("-exec -execdir -ok -okdir");
const FIND_PRINT = set("-print -print0 -printf -ls");
const GREP_LONG = set(
	"--regexp --file --max-count --after-context --before-context --context --directories --devices --exclude --exclude-dir --exclude-from --include --label --binary-files",
);
const RG_LONG = set(
	"--regexp --file --glob --iglob --type --type-not --type-add --type-clear --max-count --max-depth --after-context --before-context --context --max-columns --color --colors --encoding --ignore-file --pre --pre-glob --threads --sort --sortr --replace --max-filesize --path-separator --context-separator --field-match-separator --engine",
);
const TAR_LONG = set(
	"--file --directory --files-from --exclude-from --exclude --use-compress-program --blocking-factor --tape-length --transform --xform --owner --group --mtime --format --label --add-file --newer --newer-mtime --listed-incremental --checkpoint-action",
);
const ZIP_LONG = set("--out --include --exclude --temp-path --password --split-size");
const RG_SKIP = set("--files --type-list --version -V --help");

function readWord(token: ShellToken, source: string, prefix = 0): ReadWord {
	const value = prefix > 0 ? token.value.slice(prefix) : token.value;
	if (token.start < 0 || token.end <= token.start || token.end > source.length) return { raw: value, value };
	const raw = source.slice(token.start, token.end);
	if (prefix === 0) return { raw, value };
	if (raw.startsWith(token.value.slice(0, prefix))) return { raw: raw.slice(prefix), value };
	let decoded = 0;
	let q = "";
	let pos = 0;
	for (; pos < raw.length && decoded < prefix; pos += 1) {
		const ch = raw[pos] ?? "";
		if (q === "'") {
			if (ch === "'") q = "";
			else decoded += 1;
		} else if (ch === "\\" && pos + 1 < raw.length && (q !== '"' || '$`"\\\n'.includes(raw[pos + 1] ?? ""))) {
			decoded += raw[++pos] === "\n" ? 0 : 1;
		} else if (ch === q) q = "";
		else if (!q && (ch === "'" || ch === '"')) q = ch;
		else decoded += 1;
	}
	return { raw: q ? `${q}${raw.slice(pos)}` : raw.slice(pos), value };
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
	takesLong: (name: string, arg: string) => boolean,
	onOpt: (
		name: string,
		arg: string,
		val: string | undefined,
		tok: ShellToken | undefined,
		prefix: number,
	) => boolean | undefined,
	onPos?: (tok: ShellToken) => void,
	pairFlags?: ReadonlySet<string>,
): ShellToken[] | null {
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
			const takes = takesLong(name, arg);
			const vt = eq === -1 && takes ? args[++i] : tok;
			const val = eq !== -1 ? arg.slice(eq + 1) : takes ? vt?.value : undefined;
			if (onOpt(name, arg, val, vt, eq !== -1 ? eq + 1 : 0) === false) return null;
		} else {
			for (let at = 1; at < arg.length; at += 1) {
				const ch = arg[at] ?? "";
				const takes = valueShort.includes(ch);
				const attached = takes ? arg.slice(at + 1) : "";
				const vt = takes ? (attached ? tok : args[++i]) : undefined;
				if (onOpt(`-${ch}`, arg, takes ? attached || vt?.value : undefined, vt, attached ? at + 1 : 0) === false)
					return null;
				if (takes) break;
			}
		}
	}
	return pos;
}

function extractCommandReads(
	exe: string,
	args: ReadonlyArray<ShellToken>,
	source: string,
): { immediate: ExtractedRoot[]; pipedFind?: ExtractedRoot[] } {
	const wrap = (list: ReadonlyArray<ShellToken>, followsRoot: boolean, followsInterior: boolean): ExtractedRoot[] =>
		list.map((t) => ({ word: readWord(t, source), chdirs: [], followsRoot, followsInterior }));
	const dot = (followsRoot: boolean, followsInterior: boolean): ExtractedRoot[] => [
		{ word: { raw: ".", value: "." }, chdirs: [], followsRoot, followsInterior },
	];
	if (GREP_TOOLS.has(exe) || exe === "rg") {
		const isRg = exe === "rg";
		let explicit = false;
		let rec = isRg;
		let follow = false;
		const pos = scanOptions(
			args,
			isRg ? "efgtTmdABCMjrE" : "efmABCdD",
			(n, a) => (isRg ? RG_LONG.has(n) : GREP_LONG.has(n) || abbreviatesLongOption(a, "--directories")),
			(n, a, v) => {
				if (isRg && RG_SKIP.has(a)) return false;
				if (
					n === "-e" ||
					n === "-f" ||
					n === "--regexp" ||
					n === "--file" ||
					(!isRg && (abbreviatesLongOption(a, "--regexp") || abbreviatesLongOption(a, "--file")))
				)
					explicit = true;
				if (isRg) {
					if (n === "-L" || n === "--follow") follow = true;
					else if (n === "--no-follow") follow = false;
				} else if (n === "-R" || abbreviatesLongOption(a, "--dereference-recursive")) rec = follow = true;
				else if (
					n === "-r" ||
					abbreviatesLongOption(a, "--recursive") ||
					((n === "-d" || abbreviatesLongOption(a, "--directories")) && v?.startsWith("rec"))
				)
					rec = true;
				return undefined;
			},
		);
		if (pos === null || !rec) return { immediate: [] };
		const roots = explicit ? pos : pos.slice(1);
		return { immediate: roots.length > 0 ? wrap(roots, true, follow) : dot(true, follow) };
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
			(n, _a, _v, tok, p) => {
				if (n === "-c" || n === "-r" || n === "-u" || n === "--create" || n === "--append" || n === "--update")
					creating = true;
				else if (n === "--no-recursion") recurse = false;
				else if (n === "--recursion") recurse = true;
				else if (n === "-h" || n === "--dereference") follow = true;
				else if (n === "--no-dereference") follow = false;
				else if ((n === "-C" || n === "--directory") && tok) chdirs.push(readWord(tok, source, p));
				return undefined;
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
				return undefined;
			},
			undefined,
			isZip ? set("-tt -ws") : undefined,
		);
		if (pos === null || !rec) return { immediate: [] };
		return { immediate: wrap(isZip ? pos.slice(1) : targetDir ? pos : pos.slice(0, -1), fRoot, fInt) };
	}
	if (exe === "find") {
		const vals = args.map((a) => a.value);
		for (let i = 0; i < vals.length - 1; i += 1)
			if (vals[i] === "-maxdepth" && vals[i + 1] === "0") return { immediate: [] };
		let s = 0;
		while (s < vals.length && /^-(?:[HLP]|O\d*|D)$/u.test(vals[s] ?? "")) s += vals[s] === "-D" ? 2 : 1;
		const rToks: ShellToken[] = [];
		for (let i = s; i < args.length; i += 1) {
			const v = vals[i] ?? "";
			if (v === "-delete" || v.startsWith("-") || v === "(" || v === "!" || v === "not") break;
			if (v !== "--") rToks.push(args[i] as ShellToken);
		}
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
	prev: Set<string>;
	dirs: Array<Set<string>>;
	pipeFind: RecursiveReadTarget[];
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
	} else if (!"|()".includes(sep)) {
		frame.ok = new Set(cur);
		addAll(frame.ok, frame.fail);
		addAll(frame.ok, frame.post);
		frame.fail.clear();
		frame.post.clear();
	}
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
		if (bases.size > 0) for (const b of bases) addAll(next, resolveDir(dir, b, physical));
		else if (wordSelfAnchored(dir)) addAll(next, resolveDir(dir, callCwd, physical));
		return next;
	};
	const resolveRoots = (roots: ReadonlyArray<ExtractedRoot>, bases: ReadonlySet<string>): RecursiveReadTarget[] => {
		const out: RecursiveReadTarget[] = [];
		for (const { word, chdirs, followsRoot, followsInterior } of roots) {
			let active: ReadonlySet<string> = bases;
			for (const d of chdirs) active = applyChdir(active, d, true);
			const from = active.size > 0 ? active : wordSelfAnchored(word) ? [callCwd] : [];
			for (const base of from)
				out.push({ word, base, followsRootLink: followsRoot, followsInteriorLinks: followsInterior });
		}
		return out;
	};
	for (const walk of extractScopedReadWalks(command)) {
		const stack: ScopeFrame[] = [
			{ ok: new Set([callCwd]), fail: new Set(), post: new Set(), prev: new Set(), dirs: [], pipeFind: [] },
		];
		for (const ev of walk) {
			const f = stack.at(-1) as ScopeFrame;
			if (ev.kind === "pipe-break") {
				f.pipeFind = [];
				continue;
			}
			if (ev.kind === "subshell") {
				if (ev.open)
					stack.push({
						ok: new Set(f.ok),
						fail: new Set(f.fail),
						post: new Set(f.post),
						prev: new Set(f.prev),
						dirs: f.dirs.map((s) => new Set(s)),
						pipeFind: ev.substitution ? [] : [...f.pipeFind],
					});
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
				if (ev.precededBy !== "|" && ev.followedBy !== "|") {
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
								return undefined;
							},
						)?.[0];
						next = !target
							? applyChdir(prev, { raw: "~", value: "~" }, phys)
							: target.value === "-"
								? new Set(f.prev)
								: applyChdir(prev, readWord(target, ev.source), phys);
					}
					f.prev = prev;
					advanceFrontier(f, ev.followedBy, next);
				}
				continue;
			}
			if (exe) {
				if (STDIN_CONSUMERS.has(exe) && !ev.hasStdinRedirect) for (const item of f.pipeFind) emit(item);
				const { immediate, pipedFind } = extractCommandReads(exe, args, ev.source);
				for (const item of resolveRoots(immediate, f.ok)) emit(item);
				if (pipedFind && ev.followedBy === "|") f.pipeFind.push(...resolveRoots(pipedFind, f.ok));
			}
			advanceFrontier(f, ev.followedBy);
		}
	}
	return targets;
}
