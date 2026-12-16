// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/// <reference path="./prism-components.d.ts" />
/**
 * Lazy syntax highlighting. Prism's core and each grammar arrive as separate
 * chunks the first time a settled code block with that language scrolls near
 * the viewport. Only the token tree is used; Prism never writes HTML here.
 */

export interface HighlightToken {
	readonly type: string | null;
	readonly content: string | readonly HighlightToken[];
}

interface PrismToken {
	readonly type: string;
	readonly alias?: string | readonly string[];
	readonly content: string | ReadonlyArray<string | PrismToken>;
}

interface PrismLike {
	readonly languages: Record<string, unknown> & {
		extend(id: string, redef: Record<string, unknown>): Record<string, unknown>;
		insertBefore(inside: string, before: string, insert: Record<string, unknown>): unknown;
	};
	tokenize(text: string, grammar: unknown): ReadonlyArray<string | PrismToken>;
}

const GRAMMAR_LOADERS: Readonly<Record<string, () => Promise<unknown>>> = {
	clike: () => import("prismjs/components/prism-clike.js"),
	javascript: () => import("prismjs/components/prism-javascript.js"),
	typescript: () => import("prismjs/components/prism-typescript.js"),
	markup: () => import("prismjs/components/prism-markup.js"),
	jsx: () => import("prismjs/components/prism-jsx.js"),
	tsx: () => import("prismjs/components/prism-tsx.js"),
	python: () => import("prismjs/components/prism-python.js"),
	bash: () => import("prismjs/components/prism-bash.js"),
	"shell-session": () => import("prismjs/components/prism-shell-session.js"),
	yaml: () => import("prismjs/components/prism-yaml.js"),
	markdown: () => import("prismjs/components/prism-markdown.js"),
	c: () => import("prismjs/components/prism-c.js"),
	cpp: () => import("prismjs/components/prism-cpp.js"),
	rust: () => import("prismjs/components/prism-rust.js"),
	go: () => import("prismjs/components/prism-go.js"),
	sql: () => import("prismjs/components/prism-sql.js"),
	diff: () => import("prismjs/components/prism-diff.js"),
	json: () => import("prismjs/components/prism-json.js"),
	toml: () => import("prismjs/components/prism-toml.js"),
	css: () => import("prismjs/components/prism-css.js"),
	docker: () => import("prismjs/components/prism-docker.js"),
	makefile: () => import("prismjs/components/prism-makefile.js"),
	latex: () => import("prismjs/components/prism-latex.js"),
	ini: () => import("prismjs/components/prism-ini.js"),
	r: () => import("prismjs/components/prism-r.js"),
	julia: () => import("prismjs/components/prism-julia.js"),
	matlab: () => import("prismjs/components/prism-matlab.js"),
	fortran: () => import("prismjs/components/prism-fortran.js"),
	cmake: () => import("prismjs/components/prism-cmake.js"),
	log: () => import("prismjs/components/prism-log.js"),
	slurm: async () => defineSlurm(await loadCore()),
};

/**
 * A batch script is a shell script whose leading `#SBATCH`, `#PBS`, `#BSUB`, `#$` (Grid Engine) and
 * `#COBALT`/`# flux:` lines are scheduler directives, not comments, so they read as directives.
 */
function defineSlurm(prism: PrismLike): void {
	if (prism.languages.slurm !== undefined) return;
	prism.languages.slurm = prism.languages.extend("bash", {});
	prism.languages.insertBefore("slurm", "comment", {
		directive: {
			pattern: /^[ \t]*#(?:SBATCH|PBS|BSUB|COBALT|\$|[ \t]*flux:)(?=[ \t]).*$/im,
			inside: {
				keyword: /^[ \t]*#[^ \t]+/,
				property: /(?:^|[ \t])--?[\w-]+/,
				operator: /=/,
			},
		},
	});
}

const GRAMMAR_DEPENDENCIES: Readonly<Record<string, readonly string[]>> = {
	javascript: ["clike"],
	typescript: ["javascript"],
	jsx: ["markup", "javascript"],
	tsx: ["jsx", "typescript"],
	c: ["clike"],
	cpp: ["c"],
	go: ["clike"],
	markdown: ["markup"],
	"shell-session": ["bash"],
	slurm: ["bash"],
};

let core: Promise<PrismLike> | null = null;
const grammars = new Map<string, Promise<boolean>>();

function loadCore(): Promise<PrismLike> {
	if (core === null) {
		// Read by prism-core before it decides whether to scan the document.
		(globalThis as { Prism?: unknown }).Prism = { manual: true };
		core = import("prismjs/components/prism-core.js").then((module) => {
			const candidate = (module as { default?: unknown }).default ?? (globalThis as { Prism?: unknown }).Prism;
			if (typeof candidate !== "object" || candidate === null || !("tokenize" in candidate)) {
				throw new Error("Prism core did not load.");
			}
			return candidate as PrismLike;
		});
		core.catch(() => {
			core = null;
		});
	}
	return core;
}

function loadGrammar(language: string): Promise<boolean> {
	const cached = grammars.get(language);
	if (cached !== undefined) return cached;
	const loader = GRAMMAR_LOADERS[language];
	if (loader === undefined) return Promise.resolve(false);
	const loading = (async () => {
		await loadCore();
		for (const dependency of GRAMMAR_DEPENDENCIES[language] ?? []) {
			if (!(await loadGrammar(dependency))) return false;
		}
		await loader();
		return true;
	})().catch(() => false);
	grammars.set(language, loading);
	void loading.then((ok) => {
		if (!ok && grammars.get(language) === loading) grammars.delete(language);
	});
	return loading;
}

function normalize(tokens: ReadonlyArray<string | PrismToken>): HighlightToken[] {
	return tokens.map((token) => {
		if (typeof token === "string") return { type: null, content: token };
		const aliases = token.alias === undefined ? [] : typeof token.alias === "string" ? [token.alias] : token.alias;
		const type = [token.type, ...aliases].join(" ");
		return {
			type,
			content: typeof token.content === "string" ? token.content : normalize(token.content),
		};
	});
}

const LANGUAGE_HINT_MAP: Readonly<Record<string, string>> = {
	js: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	javascript: "javascript",
	ts: "typescript",
	mts: "typescript",
	cts: "typescript",
	typescript: "typescript",
	jsx: "jsx",
	tsx: "tsx",
	html: "markup",
	htm: "markup",
	xml: "markup",
	svg: "markup",
	markup: "markup",
	py: "python",
	py3: "python",
	pyi: "python",
	pyx: "python",
	python: "python",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	shell: "bash",
	"shell-session": "shell-session",
	terminal: "shell-session",
	yml: "yaml",
	yaml: "yaml",
	md: "markdown",
	mdx: "markdown",
	markdown: "markdown",
	c: "c",
	h: "cpp",
	cc: "cpp",
	cpp: "cpp",
	cxx: "cpp",
	"c++": "cpp",
	hh: "cpp",
	hpp: "cpp",
	hxx: "cpp",
	cu: "cpp",
	cuh: "cpp",
	cuda: "cpp",
	rs: "rust",
	rust: "rust",
	go: "go",
	golang: "go",
	sql: "sql",
	diff: "diff",
	patch: "diff",
	json: "json",
	jsonc: "json",
	json5: "json",
	jsonl: "json",
	ndjson: "json",
	geojson: "json",
	ipynb: "json",
	toml: "toml",
	css: "css",
	docker: "docker",
	dockerfile: "docker",
	make: "makefile",
	makefile: "makefile",
	mk: "makefile",
	tex: "latex",
	latex: "latex",
	ini: "ini",
	cfg: "ini",
	conf: "ini",
	r: "r",
	rscript: "r",
	jl: "julia",
	julia: "julia",
	m: "matlab",
	matlab: "matlab",
	octave: "matlab",
	f: "fortran",
	for: "fortran",
	ftn: "fortran",
	f77: "fortran",
	f90: "fortran",
	f95: "fortran",
	f03: "fortran",
	f08: "fortran",
	f18: "fortran",
	fortran: "fortran",
	fortran90: "fortran",
	cmake: "cmake",
	cmakelists: "cmake",
	log: "log",
	logs: "log",
	slurm: "slurm",
	sbatch: "slurm",
	pbs: "slurm",
	qsub: "slurm",
	lsf: "slurm",
	bsub: "slurm",
	clike: "clike",
};

/**
 * Resolve a Prism grammar key from `GRAMMAR_LOADERS` given a file path and/or
 * an explicit language hint. Returns `null` when no bundled grammar matches.
 */
export function languageForPath(path: string | null | undefined, hint?: string | null): string | null {
	if (typeof hint === "string") {
		const norm = hint.trim().toLowerCase();
		if (norm.length > 0) {
			const mapped = LANGUAGE_HINT_MAP[norm] ?? norm;
			if (GRAMMAR_LOADERS[mapped] !== undefined) return mapped;
		}
	}
	if (typeof path !== "string") return null;
	const trimmed = path.trim().replace(/[/\\]+$/, "");
	if (trimmed.length === 0) return null;
	const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	const base = (slash < 0 ? trimmed : trimmed.slice(slash + 1)).toLowerCase();
	if (base === "dockerfile" || base.startsWith("dockerfile.")) return "docker";
	if (base === "makefile" || base === "gnumakefile") return "makefile";
	if (base === "cmakelists.txt") return "cmake";
	const dot = base.lastIndexOf(".");
	if (dot < 0 || dot === base.length - 1) return null;
	const ext = base.slice(dot + 1);
	const mapped = LANGUAGE_HINT_MAP[ext];
	return mapped !== undefined && GRAMMAR_LOADERS[mapped] !== undefined ? mapped : null;
}

/** Highlighted tokens for `code`, or null when the grammar is unavailable or failed. */
export async function highlightCode(code: string, language: string): Promise<readonly HighlightToken[] | null> {
	if (!(await loadGrammar(language))) return null;
	const prism = await loadCore();
	const grammar = prism.languages[language];
	if (grammar === undefined) return null;
	try {
		return normalize(prism.tokenize(code, grammar));
	} catch {
		return null;
	}
}
