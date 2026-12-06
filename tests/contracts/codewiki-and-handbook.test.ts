// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, equal, match, notDeepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { brotliCompressSync } from "node:zlib";
import {
	mainToolCalls,
	replayTask,
	scoreHandbook,
	scoreReplay,
	unsafeEnvironment,
} from "../../scripts/evals/handbook-bench.mjs";
import { ToolNames } from "../../src/core/tool-names.js";
import { codemapPath, codewikiNeedsBackfill, readCodewiki } from "../../src/domains/context/codewiki/artifact.js";
import { executeCodewikiBuildOutcome } from "../../src/domains/context/codewiki/build-operation.js";
import { coordinateCodewikiWrite, reconcileNavIndexCandidate } from "../../src/domains/context/codewiki/coordinator.js";
import { fetchedGrammarAsset, missingGrammarNote } from "../../src/domains/context/codewiki/fetched-grammars.js";
import { FETCHED_GRAMMARS } from "../../src/domains/context/codewiki/grammar-assets.js";
import { buildCodewiki, codewikiPathsNeedUpdate, syncCodewiki } from "../../src/domains/context/codewiki/indexer.js";
import { packNavIndex, unpackNavIndex } from "../../src/domains/context/codewiki/nav-index.js";
import { loadProjectPancodeMd } from "../../src/domains/context/pancode-md.js";
import { createCitationGroundingRegistration } from "../../src/domains/safety/citation-grounding.js";
import { createWorkerSafety, createWorkerToolRegistry } from "../../src/engine/worker-tools.js";
import { loadNavIndexForTool } from "../../src/tools/codewiki/shared.js";
import { resolveReadPath } from "../../src/tools/path-utils.js";
import type { ToolInvokeOptions, ToolRegistry } from "../../src/tools/registry/contract.js";
import type { ToolResult, ToolSpec } from "../../src/tools/tool-spec.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

describe("code nav", () => {
	/**
	 * code_nav through a worker registry over a three-file TypeScript workspace
	 * indexed on demand. Each mode is held to the exact files and relationships
	 * the fixture declares, and the workspace must come out unwritten because the
	 * tool builds its index read-only.
	 */

	const FILES: Record<string, string> = {
		"package.json": JSON.stringify({ name: "navfixture", type: "module", main: "src/index.ts" }),
		"src/index.ts":
			'import { parseGrid } from "./grid.js";\nexport function solve(input: string): number {\n\treturn parseGrid(input).length;\n}\n',
		"src/grid.ts":
			'import { readFileSync } from "node:fs";\nexport interface Grid {\n\tcells: number[];\n}\nexport function parseGrid(text: string): number[] {\n\treturn text.split(",").map(Number);\n}\nexport function loadGrid(path: string): number[] {\n\treturn parseGrid(readFileSync(path, "utf8"));\n}\n',
		"src/cli.ts": 'import { solve } from "./index.js";\nconsole.log(solve(process.argv[2] ?? ""));\n',
	};

	describe("code_nav tool", () => {
		let scratch: IsolatedPancodeEnv;
		let registry: ToolRegistry;
		let workspace: string;
		let previousCwd: string;
		beforeEach(async () => {
			scratch = await isolatePancodeEnv("pancode-code-nav-");
			workspace = join(scratch.dir, "workspace");
			for (const [path, text] of Object.entries(FILES)) {
				mkdirSync(join(workspace, path, ".."), { recursive: true });
				writeFileSync(join(workspace, path), text);
			}
			previousCwd = process.cwd();
			process.chdir(workspace);
			registry = createWorkerToolRegistry(undefined, createWorkerSafety({ cwd: workspace }));
		});
		afterEach(() => {
			process.chdir(previousCwd);
			scratch.restore();
		});

		async function call(args: Record<string, unknown>, options?: ToolInvokeOptions): Promise<ToolResult> {
			const verdict = await registry.invoke({ tool: ToolNames.CodeNav, args }, options);
			if (verdict.kind !== "ok") throw new Error(`code_nav was not admitted: ${JSON.stringify(verdict)}`);
			return verdict.result;
		}

		async function payload(args: Record<string, unknown>): Promise<Record<string, unknown>> {
			const result = await call(args);
			if (result.kind !== "ok") throw new Error(`expected ok for ${JSON.stringify(args)}, got ${JSON.stringify(result)}`);
			return JSON.parse(result.output) as Record<string, unknown>;
		}

		const paths = (value: unknown): string[] => (value as Array<{ path: string }>).map((file) => file.path);

		it("answers every mode from the workspace index without writing to the workspace", async () => {
			const symbol = await payload({ mode: "symbol", query: "parseGrid" });
			deepStrictEqual(
				(symbol.symbols as Array<Record<string, unknown>>).map(({ name, kind, line, path }) => ({
					name,
					kind,
					line,
					path,
				})),
				[{ name: "parseGrid", kind: "func", line: 5, path: "src/grid.ts" }],
			);
			deepStrictEqual(paths((await payload({ mode: "path", query: "src/" })).files), [
				"src/cli.ts",
				"src/grid.ts",
				"src/index.ts",
			]);
			deepStrictEqual(paths((await payload({ mode: "entries" })).files), ["src/index.ts", "src/cli.ts"]);
			const outline = await payload({ mode: "outline", query: "src/grid.ts" });
			deepStrictEqual(
				(outline.symbols as Array<{ name: string; kind: string }>).map(({ name, kind }) => [name, kind]),
				[
					["Grid", "iface"],
					["parseGrid", "func"],
					["loadGrid", "func"],
				],
			);
			deepStrictEqual((await payload({ mode: "deps", query: "src/index.ts" })).deps, {
				internal: ["src/grid.ts"],
				external: [],
			});
			deepStrictEqual((await payload({ mode: "dependents", query: "src/grid.ts" })).dependents, ["src/index.ts"]);
			strictEqual(existsSync(join(workspace, ".pancode")), false, "the read-only index leaves no artifact behind");
		});

		it("orders mixed-case dependents with localeCompare rather than code points", async () => {
			writeFileSync(join(workspace, "src/shared.ts"), "export const shared = 1;\n");
			writeFileSync(join(workspace, "src/Zebra.ts"), 'import { shared } from "./shared.js";\nexport const z = shared;\n');
			writeFileSync(join(workspace, "src/apple.ts"), 'import { shared } from "./shared.js";\nexport const a = shared;\n');
			deepStrictEqual((await payload({ mode: "dependents", query: "src/shared.ts" })).dependents, [
				"src/apple.ts",
				"src/Zebra.ts",
			]);
		});

		it("bounds a result by limit and names the continuation, or the next mode to try on a miss", async () => {
			const bounded = await payload({ mode: "path", query: "src/", limit: 1 });
			deepStrictEqual(paths(bounded.files), ["src/cli.ts"]);
			strictEqual(bounded.omitted, 2);
			strictEqual(bounded.next, "limit=2");
			const miss = await payload({ mode: "symbol", query: "noSuchSymbol" });
			deepStrictEqual([miss.symbols, miss.next], [[], "mode=path query=noSuchSymbol"]);
			strictEqual((await payload({ mode: "path", query: "docs/" })).next, "mode=entries");
		});

		it("fits a list over the call cap to the rows that fit instead of an empty oversize stub", async () => {
			// Field F3: 134 same-named definitions overflowed the cap, and the stub showed zero rows and suggested a
			// larger limit that could not fit either.
			for (let i = 0; i < 12; i++) {
				writeFileSync(
					join(workspace, `src/record-guard-${String(i).padStart(2, "0")}.ts`),
					'export function isRecord(value: unknown): value is Record<string, unknown> {\n\treturn typeof value === "object" && value !== null;\n}\n',
				);
			}
			const capBytes = 2048;
			const result = await call(
				{ mode: "symbol", query: "isRecord" },
				{ observationRunPool: { limitBytes: 1024 * 1024, resultCapBytes: capBytes } },
			);
			if (result.kind !== "ok") throw new Error(JSON.stringify(result));
			const observation = (
				result.details as { observation: { shownCount: number; totalCount: number; offloadPath?: string } }
			).observation;
			const fitted = JSON.parse(result.output) as {
				symbols?: unknown[];
				omitted?: number;
				next?: string;
				byteLimited?: boolean;
				offloadPath?: string;
				rest?: string;
			};
			strictEqual(observation.totalCount, 12);
			strictEqual((fitted.symbols ?? []).length > 0, true, result.output);
			strictEqual(Buffer.byteLength(result.output) <= capBytes, true);
			strictEqual(observation.shownCount, fitted.symbols?.length);
			strictEqual((fitted.omitted ?? 0) + observation.shownCount, observation.totalCount);
			// A limit continuation would return the same rows, so the cut names the offloaded full listing instead.
			strictEqual(fitted.byteLimited, true);
			strictEqual(fitted.next, undefined, "no limit continuation that repeats the shown rows");
			match(String(fitted.rest), /offloadPath/);
			if (fitted.offloadPath === undefined) throw new Error(`no offloadPath in ${result.output}`);
			strictEqual(observation.offloadPath, fitted.offloadPath);
			const offloaded = JSON.parse(readFileSync(fitted.offloadPath, "utf8")) as { symbols: unknown[]; omitted: number };
			deepStrictEqual([offloaded.symbols.length, offloaded.omitted], [12, 0]);
		});

		it("says what an empty search covered, that it proves no file absent, and the call that lists them", async () => {
			// M-39: a worker read one empty code_nav search as "the workspace has no src/ tree".
			const miss = await payload({ mode: "path", query: "src grid index" });
			deepStrictEqual(miss.files, []);
			match(String(miss.noMatch), /4 indexed paths for the substring "src grid index"/);
			match(String(miss.noMatch), /matched as one string, spaces included/);
			match(String(miss.noMatch), /not evidence that files are absent.*code_nav mode=path query=src\//);
			match(String((await payload({ mode: "symbol", query: "noSuchSymbol" })).noMatch), /exact name "noSuchSymbol"/);
			strictEqual((await payload({ mode: "path", query: "src/" })).noMatch, undefined);
			for (const [tool, args, searched] of [
				[ToolNames.Grep, { pattern: "noSuchText", path: "." }, /file contents under \. for the pattern sent/],
				[ToolNames.Find, { pattern: "**/*.py", path: "." }, /paths under \. for the glob sent/],
			] as const) {
				const verdict = await registry.invoke({ tool, args });
				if (verdict.kind !== "ok" || verdict.result.kind !== "ok") throw new Error(`${tool}: ${JSON.stringify(verdict)}`);
				match(verdict.result.output, searched);
				match(verdict.result.output, /not evidence that files are absent.*code_nav mode=path query=<dir>\//);
			}
		});

		it("keeps an unchanged private index without a return clone and still detects same-metadata source edits", async () => {
			const initial = await loadNavIndexForTool(workspace);
			if (!initial.ok) throw new Error(initial.message);
			for (const needsBackfill of [false, true]) {
				const outcome = await executeCodewikiBuildOutcome({
					kind: "check",
					cwd: workspace,
					current: { needsBackfill, loc: initial.fingerprint.loc },
					previous: initial.fingerprint,
				});
				strictEqual(outcome.changed, needsBackfill);
				strictEqual(outcome.codewiki, null);
				deepStrictEqual(outcome.fingerprint, initial.fingerprint);
			}
			const unchanged = await loadNavIndexForTool(workspace);
			if (!unchanged.ok) throw new Error(unchanged.message);
			strictEqual(unchanged.navIndex, initial.navIndex);
			const file = join(workspace, "src/grid.ts");
			const stats = statSync(file);
			writeFileSync(file, readFileSync(file, "utf8").replaceAll("parseGrid", "parseCell"));
			utimesSync(file, stats.atime, stats.mtime);
			deepStrictEqual((await payload({ mode: "symbol", query: "parseGrid" })).symbols, []);
			strictEqual(((await payload({ mode: "symbol", query: "parseCell" })).symbols as unknown[]).length, 1);
			strictEqual(existsSync(join(workspace, ".pancode")), false);
		});

		it("reports an absent wiki as operator-only instead of generating one", async () => {
			const wiki = await payload({ mode: "wiki" });
			deepStrictEqual(wiki.pages, []);
			match(String(wiki.message), /wiki generation is operator-only/);
			strictEqual(existsSync(join(workspace, ".pancode")), false);
		});

		it("rejects an invalid mode without reading source", { skip: process.platform === "win32" }, () => {
			// A source FIFO makes an accidental index build hang in a bounded child.
			// Artifact absence alone would not detect a private read-only build.
			// Allow cold TypeScript loading under contention; this is not a boot benchmark.
			execFileSync("mkfifo", [join(workspace, "blocked.ts")]);
			const module = new URL("../../src/tools/codewiki/code-nav.ts", import.meta.url).href;
			const loader = new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).pathname;
			const output = execFileSync(
				process.execPath,
				[
					"--import",
					loader,
					"--input-type=module",
					"-e",
					`import {codeNavTool} from ${JSON.stringify(module)}; console.log(JSON.stringify(await codeNavTool.run({mode:"invalid"})))`,
				],
				{ cwd: workspace, timeout: 30_000, encoding: "utf8" },
			);
			match(output, /mode must be/);
			strictEqual(existsSync(join(workspace, ".pancode")), false);
		});

		it("names the malformed argument for every mode and refuses an arbitrary source root", async () => {
			const cases: Array<[Record<string, unknown>, RegExp]> = [
				[{ source: workspace, mode: "symbol", query: "solve" }, /source must be workspace or pancode; got '/],
				[{ source: "pancode", mode: "wiki" }, /source=pancode does not provide mode=wiki/],
				[
					{ mode: "grep", query: "x" },
					/mode must be symbol, path, entries, outline, deps, dependents, wiki, or project; got 'grep'/,
				],
				[{ mode: "symbol" }, /mode=symbol requires query/],
				[{ mode: "path", query: "  " }, /mode=path requires query/],
				[{ mode: "outline" }, /mode=outline requires query path/],
				[{ mode: "deps" }, /mode=deps requires query path/],
				[{ mode: "dependents" }, /mode=dependents requires query path/],
				[{ mode: "outline", query: "src/missing.ts" }, /path 'src\/missing\.ts' is not an indexed file path/],
				[{ mode: "outline", query: "notebooks/eda.ipynb" }, /'notebooks\/eda\.ipynb' is a Jupyter notebook, .*read it/],
			];
			for (const [args, expected] of cases) {
				const result = await call(args);
				if (result.kind !== "error") throw new Error(`expected error for ${JSON.stringify(args)}`);
				match(result.message, /^code_nav: /);
				match(result.message, expected, JSON.stringify(args));
			}
			// The remedy names pancode_docs only where the run may call it (bt-37).
			const unadmitted = await call(
				{ source: "pancode", mode: "wiki" },
				{ allowedTools: [ToolNames.CodeNav, ToolNames.Gateway] },
			);
			match(unadmitted.kind === "error" ? unadmitted.message : "", /documentation is not available on this run$/);
		});

		it("lazy fast paths match the full map and answer without invoking the full loader", async () => {
			const full = await buildCodewiki({ cwd: workspace, language: "typescript" });
			const grid = full.files.find((file) => file.path === "src/grid.ts");
			if (!grid) throw new Error("missing src/grid.ts");
			deepStrictEqual(
				paths((await payload({ mode: "path", query: "src/" })).files),
				full.files.filter((file) => file.path.includes("src/")).map((file) => file.path),
			);
			const outline = await payload({ mode: "outline", query: "src/grid.ts" });
			deepStrictEqual(
				outline.symbols,
				full.symbols
					.filter((symbol) => symbol.fileId === grid.id)
					.map(({ name, kind, fileId, line, sig }) => ({ name, kind, fileId, line, ...(sig ? { sig } : {}) })),
			);
			deepStrictEqual((await payload({ mode: "deps", query: "src/grid.ts" })).deps, {
				internal: [],
				external: ["node:fs"],
			});
			// A chmod-000 sibling makes the full loader refuse the workspace; fast paths skip it and still answer.
			const blocked = join(workspace, "src/cli.ts");
			chmodSync(blocked, 0);
			try {
				strictEqual((await loadNavIndexForTool(workspace)).ok, false);
				const paged = await payload({ mode: "path", query: "src/", limit: 1 });
				deepStrictEqual(paths(paged.files), ["src/grid.ts"]);
				strictEqual(paged.omitted, 1);
				deepStrictEqual(paths((await payload({ mode: "entries" })).files), ["src/index.ts"]);
				strictEqual(((await payload({ mode: "outline", query: "src/grid.ts" })).symbols as unknown[]).length, 3);
				deepStrictEqual((await payload({ mode: "deps", query: "src/grid.ts" })).deps, {
					internal: [],
					external: ["node:fs"],
				});
			} finally {
				chmodSync(blocked, 0o644);
			}
			strictEqual(existsSync(join(workspace, ".pancode")), false);
		});

		it("emits observedLines for shown definition rows only and grounds citations in unnumbered reads", async () => {
			const gridPath = resolveReadPath("src/grid.ts", workspace);
			const observed = (result: ToolResult): Record<string, number[]> | undefined => {
				if (result.kind !== "ok") throw new Error(JSON.stringify(result));
				return (result.details as { observedLines?: Record<string, number[]> } | undefined)?.observedLines;
			};

			const symbolResult = await call({ mode: "symbol", query: "parseGrid" });
			deepStrictEqual(observed(symbolResult), { [gridPath]: [5] });

			const outlineResult = await call({ mode: "outline", query: "src/grid.ts" });
			deepStrictEqual(observed(outlineResult), { [gridPath]: [2, 5, 8] });

			// Omitted rows must not be credited.
			const limitedOutline = await call({ mode: "outline", query: "src/grid.ts", limit: 1 });
			deepStrictEqual(observed(limitedOutline), { [gridPath]: [2] });

			// Literal indexed paths beginning with "@" must keep their prefix rather than being rewritten as user input.
			mkdirSync(join(workspace, "@scope"), { recursive: true });
			writeFileSync(join(workspace, "@scope/x.ts"), "export function scopedFn(): number {\n\treturn 1;\n}\n");
			const scopedResult = await call({ mode: "symbol", query: "scopedFn" });
			deepStrictEqual(observed(scopedResult), { [resolveReadPath(join(workspace, "@scope/x.ts"), workspace)]: [1] });

			// Oversize JSON stub replaces payload whole (shownCount 0) and must not carry observedLines.
			writeFileSync(join(workspace, "src/dup-a.ts"), "export function dupTarget(): number {\n\treturn 1;\n}\n");
			writeFileSync(join(workspace, "src/dup-b.ts"), "export function dupTarget(): number {\n\treturn 2;\n}\n");
			const stubResult = await call(
				{ mode: "symbol", query: "dupTarget", related: true },
				{ observationRunPool: { limitBytes: 1024 * 1024, resultCapBytes: 64 } },
			);
			if (stubResult.kind !== "ok") throw new Error(JSON.stringify(stubResult));
			strictEqual((stubResult.details as { observation: { shownCount: number } }).observation.shownCount, 0);
			strictEqual(observed(stubResult), undefined);

			// In an unnumbered-read file, citing a code_nav-shown line passes while an unshown line still nudges.
			const grounding = createCitationGroundingRegistration({ cwd: () => workspace });
			const groundedRegistry = createWorkerToolRegistry(undefined, createWorkerSafety({ cwd: workspace }), undefined, [
				grounding,
			]);
			const readVerdict = await groundedRegistry.invoke({ tool: ToolNames.Read, args: { path: "src/grid.ts" } });
			if (readVerdict.kind !== "ok" || readVerdict.result.kind !== "ok") throw new Error(JSON.stringify(readVerdict));
			const navVerdict = await groundedRegistry.invoke({
				tool: ToolNames.CodeNav,
				args: { mode: "symbol", query: "parseGrid" },
			});
			if (navVerdict.kind !== "ok" || navVerdict.result.kind !== "ok") throw new Error(JSON.stringify(navVerdict));

			const backedEffects = grounding.evaluate({
				hook: "turn_end",
				text: "parseGrid is defined at src/grid.ts:5.",
				metadata: { stopReason: "stop", userTurnId: "u1" },
			});
			deepStrictEqual(backedEffects, []);

			const unbackedEffects = grounding.evaluate({
				hook: "turn_end",
				text: "loadGrid is defined at src/grid.ts:8.",
				metadata: { stopReason: "stop", userTurnId: "u2" },
			});
			deepStrictEqual(
				unbackedEffects.map((effect) => effect.kind),
				["request_continuation", "inject_reminder"],
			);
		});
	});

	it("packNavIndex and symbolsForFile preserve exported true, false, and absent", () => {
		const index = unpackNavIndex(
			packNavIndex({
				version: 5,
				language: "typescript",
				files: [
					{
						id: "f_1",
						path: "src/mod.ts",
						lang: "typescript",
						loc: 10,
						role: "module",
						hash: "abc",
						imports: [],
					},
				],
				symbols: [
					{ name: "pub", kind: "func", fileId: "f_1", line: 1, exported: true },
					{ name: "priv", kind: "func", fileId: "f_1", line: 4, exported: false },
					{ name: "legacy", kind: "func", fileId: "f_1", line: 7 },
				],
				edges: [],
			}),
		);
		deepStrictEqual(index.symbolsForFile("f_1"), [
			{ name: "pub", kind: "func", fileId: "f_1", line: 1, exported: true },
			{ name: "priv", kind: "func", fileId: "f_1", line: 4, exported: false },
			{ name: "legacy", kind: "func", fileId: "f_1", line: 7 },
		]);
	});
});

describe("codewiki grammar note", () => {
	// A code map written before files recorded whether their first-use grammar loaded (review-a3-6) has no
	// per-file record. For those files the grammar's cache file is the only evidence left: without it on disk no
	// process could have parsed them, so code_nav must keep saying their symbols came from line patterns.
	let scratch: IsolatedPancodeEnv;
	let project: string;
	before(async () => {
		scratch = await isolatePancodeEnv("pancode-grammar-note-");
		project = join(scratch.dir, "legacy-ruby");
	});
	after(() => scratch?.restore());

	function cacheRubyGrammar(): void {
		const ruby = FETCHED_GRAMMARS.find((grammar) => grammar.lang === "ruby");
		ok(ruby);
		const asset = fetchedGrammarAsset(ruby);
		mkdirSync(dirname(asset.path), { recursive: true });
		writeFileSync(
			asset.path,
			readFileSync(new URL("../../node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-ruby.wasm", import.meta.url)),
		);
	}

	const legacyMap = {
		version: 5,
		language: "unknown",
		files: [
			{
				id: "f_1",
				path: "lib/a.rb",
				lang: "ruby",
				loc: 3,
				bytes: 17,
				role: "module",
				hash: "0123456789abcdef",
				imports: [],
			},
		],
		symbols: [{ name: "one", kind: "func", fileId: "f_1", line: 1 }],
		edges: [],
	};

	describe("code_nav grammar note for a map without per-file grammar records", () => {
		it("warns about a Ruby file while the Ruby grammar is not on disk", () => {
			mkdirSync(dirname(codemapPath(project)), { recursive: true });
			writeFileSync(codemapPath(project), `${JSON.stringify(legacyMap)}\n`);
			const files = readCodewiki(project)?.files;
			ok(files, "the existing map still loads");
			equal(files[0]?.grammarMissing, undefined);
			match(missingGrammarNote(files) ?? "", /^Ruby symbols come from line patterns/);
		});

		it("stops warning once the Ruby grammar is cached", () => {
			cacheRubyGrammar();
			equal(missingGrammarNote(readCodewiki(project)?.files ?? []), undefined);
		});
	});

	describe("a file indexed without its first-use grammar", () => {
		it("is parsed again once the grammar is cached, though its bytes did not change", async () => {
			const ruby = FETCHED_GRAMMARS.find((grammar) => grammar.lang === "ruby");
			ok(ruby);
			rmSync(dirname(fetchedGrammarAsset(ruby).path), { recursive: true, force: true });
			const offlineProject = join(scratch.dir, "offline-ruby");
			mkdirSync(offlineProject, { recursive: true });
			writeFileSync(join(offlineProject, "a.rb"), "class Two\n  def two\n    2\n  end\nend\n");
			const original = globalThis.fetch;
			globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
			let offline: Awaited<ReturnType<typeof buildCodewiki>>;
			try {
				offline = await buildCodewiki({ cwd: offlineProject, language: "unknown" });
			} finally {
				globalThis.fetch = original;
			}
			equal(offline.files[0]?.grammarMissing, true);
			equal(codewikiNeedsBackfill(offline), false, "nothing to reparse while the grammar is absent");

			cacheRubyGrammar();
			equal(codewikiNeedsBackfill(offline), true, "an unchanged fingerprint must not skip the reparse");
			equal(codewikiPathsNeedUpdate(offlineProject, offline, ["a.rb"]), true);
			const synced = await syncCodewiki(offlineProject, offline);
			equal(synced.files[0]?.grammarMissing, false);
			equal(missingGrammarNote(synced.files), undefined);
			equal(codewikiNeedsBackfill(synced), false);
		});
	});
});

describe("codewiki worker identity", () => {
	let isolated: IsolatedPancodeEnv;
	beforeEach(async () => {
		isolated = await isolatePancodeEnv("pancode-codewiki-identity-");
	});
	afterEach(() => isolated.restore());

	it("an unchanged worker reconcile returns the caller's object, and a changed one its replacement", async () => {
		const cwd = isolated.dir;
		writeFileSync(join(cwd, "a.ts"), "export const one = 1;\n");
		const base = { cwd, language: "typescript" as const, diskIdentity: null };
		const initial = await reconcileNavIndexCandidate({ ...base, cached: null, previous: null });
		const cached = { navIndex: initial.navIndex, artifact: initial.artifact, fingerprint: initial.fingerprint };

		const unchanged = await reconcileNavIndexCandidate({ ...base, cached, previous: initial.fingerprint });
		strictEqual(unchanged.changed, false);
		strictEqual(unchanged.navIndex, initial.navIndex);

		writeFileSync(join(cwd, "a.ts"), "export const second = 2;\n");
		const changed = await reconcileNavIndexCandidate({ ...base, cached, previous: unchanged.fingerprint });
		strictEqual(changed.changed, true);
		notStrictEqual(changed.navIndex, initial.navIndex);
		ok(changed.navIndex.fileIdsForSymbol("second").length > 0);
	});

	it("read-only navigation keeps the object it holds when the tree is unchanged", async () => {
		// code_nav caches its nav index per workspace; an unchanged reconcile must
		// return the same object instead of rebuilding or unpacking a copy.
		const cwd = isolated.dir;
		writeFileSync(join(cwd, "a.ts"), "export const one = 1;\n");
		const transient = await loadNavIndexForTool(cwd);
		ok(transient.ok);
		const again = await loadNavIndexForTool(cwd);
		ok(again.ok);
		strictEqual(again.navIndex, transient.navIndex);
		ok(await coordinateCodewikiWrite(cwd, () => ({ kind: "build", cwd, language: "typescript" })));
		const disk = await loadNavIndexForTool(cwd);
		ok(disk.ok);
		const unchanged = await loadNavIndexForTool(cwd);
		ok(unchanged.ok);
		strictEqual(unchanged.navIndex, disk.navIndex);
		writeFileSync(join(cwd, "a.ts"), "export const two = 2;\n");
		const stale = await loadNavIndexForTool(cwd);
		ok(stale.ok);
		ok(stale.navIndex.fileIdsForSymbol("two").length > 0);
	});

	it("concurrent code_nav loads for one workspace share one reconciliation worker", async () => {
		// Parallel code_nav calls each started a 1 GiB-heap worker over the same tree.
		const cwd = isolated.dir;
		writeFileSync(join(cwd, "a.ts"), "export const one = 1;\n");
		let workers = 0;
		const count = (): void => {
			workers += 1;
		};
		subscribe("worker_threads", count);
		try {
			const loads = await Promise.all([loadNavIndexForTool(cwd), loadNavIndexForTool(cwd), loadNavIndexForTool(cwd)]);
			ok(workers <= 1);
			const [first, ...rest] = loads;
			ok(first?.ok);
			for (const load of rest) strictEqual(load.ok && load.navIndex, first.navIndex);
		} finally {
			unsubscribe("worker_threads", count);
		}
	});

	it("a load behind a queued writer reconciles from the artifact that writer committed", async () => {
		// Inputs read before the writer committed were cached under the replaced identity, so the next call missed.
		const cwd = isolated.dir;
		writeFileSync(join(cwd, "a.ts"), "export const one = 1;\n");
		const write = coordinateCodewikiWrite(cwd, () => ({ kind: "build", cwd, language: "typescript" }));
		const load = loadNavIndexForTool(cwd);
		ok(await write);
		const behind = await load;
		ok(behind.ok);
		const next = await loadNavIndexForTool(cwd);
		ok(next.ok);
		strictEqual(next.navIndex, behind.navIndex);
	});
});

describe("handbook bench", () => {
	it("keys a replay task by the commit's files and scores a matching and a straying diff", () => {
		const task = replayTask(
			"abc123456789",
			"feat(tools): add a retry budget to the fetch tool\n\nThe budget lives in `src/tools/fetch.ts`.\n\nFixes: #12\n",
			["src/tools/fetch.ts", "tests/contracts/fetch.test.ts"],
		);
		ok(task);
		strictEqual(task.at, "abc123456789^");
		ok(!task.prompt.includes("src/tools/fetch.ts"), task.prompt);
		ok(!task.prompt.includes("Fixes:"), task.prompt);
		deepStrictEqual(task.key, ["src/tools/fetch.ts", "tests/contracts/fetch.test.ts"]);
		strictEqual(scoreReplay(task.key, ["tests/contracts/fetch.test.ts", "src/tools/fetch.ts"]), 1);
		strictEqual(scoreReplay(task.key, ["src/tools/fetch.ts", "CHANGELOG.md"]), 0.4);
		strictEqual(replayTask("abc", "chore: `a/b.ts` `c/d.ts` `e/f.ts`", ["a/b.ts"]), null);
	});

	it("counts duplicate pairs, invalid citations and tree contradictions in a handbook and refuses the real home", async () => {
		const tree = mkdtempSync(join(process.env.TMPDIR ?? "", "bench-"));
		mkdirSync(join(tree, "src", "widgets"), { recursive: true });
		writeFileSync(join(tree, "src", "widgets", "render.ts"), "export {};\n");
		writeFileSync(join(tree, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
		writeFileSync(join(tree, "pnpm-lock.yaml"), "");
		const handbook = [
			"1. Exported names from `src/widgets/render.ts` stay stable between minor releases.",
			"2. Exported names from `src/widgets/render.ts` must stay stable across minor releases.",
			"3. Widget styles live in `src/widgets/styles.ts`.",
			"4. Retired themes must not return: no `src/themes/` directory.",
			"5. Lint with `yarn lint` before a commit.",
			"",
		].join("\n");
		const result = await scoreHandbook({ handbook, tree });
		strictEqual(result.duplicates.length, 1);
		deepStrictEqual(
			result.invalid.map((entry: { paths: string[] }) => entry.paths),
			[["src/widgets/styles.ts"]],
		);
		deepStrictEqual(
			result.contradicted.map((entry: { facts: string[] }) => entry.facts),
			[["package manager is pnpm, not yarn", "no package script lint"]],
		);
		// These checks validate paths lexically, independent of the actual test scratch root.
		const scratchPath = "/scratch/handbook-bench";
		strictEqual(
			unsafeEnvironment({ TMPDIR: scratchPath, PANCODE_HOME: "/h/.config/pancode" }, "/h"),
			"PANCODE_HOME points at the real PanCode home",
		);
		strictEqual(unsafeEnvironment({ TMPDIR: scratchPath }, "/h"), null);
		ok(unsafeEnvironment({}, "/h"));
	});

	it("counts a v2 main stream's tool calls as the harness does: chains by their steps, cut-off calls as none", () => {
		strictEqual(
			mainToolCalls([
				{ type: "session", schemaVersion: 3, id: "s" },
				{ type: "tool_execution_end", toolCallId: "a" },
				{ type: "tool_execution_end", toolCallId: "chain" },
				{ type: "tool_execution_end", toolCallId: "chain:1", parentToolCallId: "chain" },
				{ type: "tool_execution_end", toolCallId: "chain:2", parentToolCallId: "chain" },
				{ type: "tool_execution_end", toolCallId: "cut", notRun: "output_limit" },
				{ type: "run_end", schemaVersion: 3, result: { text: "done", artifacts: [] } },
			]),
			3,
		);
	});
});

describe("handbook discovery", () => {
	const root = mkdtempSync(join(tmpdir(), "pancode-handbook-discovery-"));
	after(() => rmSync(root, { recursive: true, force: true }));

	function handbook(dir: string, name: string): string {
		mkdirSync(dir, { recursive: true });
		const path = join(dir, "PANCODE.md");
		writeFileSync(path, `# ${name}\n\n${name} guidance.\n`);
		return path;
	}

	describe("handbook discovery", () => {
		it("stops at the repository root, so a handbook for the directory holding many repos stays out of each", () => {
			handbook(root, "Container");
			const repo = join(root, "repo");
			const repoHandbook = handbook(repo, "Repo");
			mkdirSync(join(repo, ".git"));
			const nested = handbook(join(repo, "packages", "app"), "Package");
			deepStrictEqual(
				loadProjectPancodeMd(join(repo, "packages", "app")).files.map((file) => file.path),
				[repoHandbook, nested],
			);
		});

		it("treats a .git file as a root too, as in a worktree or submodule", () => {
			const worktree = join(root, "worktree");
			const own = handbook(worktree, "Worktree");
			writeFileSync(join(worktree, ".git"), "gitdir: /elsewhere/.git/worktrees/w\n");
			deepStrictEqual(
				loadProjectPancodeMd(worktree).files.map((file) => file.path),
				[own],
			);
		});

		it("outside any repository loads only the directory's own handbook", () => {
			handbook(join(root, "plain"), "Plain");
			const child = handbook(join(root, "plain", "child"), "Child");
			deepStrictEqual(
				loadProjectPancodeMd(join(root, "plain", "child")).files.map((file) => file.path),
				[child],
			);
		});

		it("loads PANCODE-DEV.md ahead of PANCODE.md only at the root of PanCode's own checkout", () => {
			const checkout = (dir: string, packageName: string): string => {
				handbook(dir, "Generated");
				for (const marker of [
					"src/entry/orchestrator.ts",
					"src/worker/entry.ts",
					"src/domains/prompts/fragments/identity/pancode.md",
				]) {
					mkdirSync(join(dir, marker, ".."), { recursive: true });
					writeFileSync(join(dir, marker), "");
				}
				mkdirSync(join(dir, ".git"));
				writeFileSync(
					join(dir, "package.json"),
					JSON.stringify({ name: packageName, repository: "https://github.com/PanStudio/pancode" }),
				);
				const own = join(dir, "PANCODE-DEV.md");
				writeFileSync(own, "# Hand-written\n\nHand-written guidance.\n");
				return own;
			};
			const own = checkout(join(root, "pancode-checkout"), "@panstudio/pancode");
			deepStrictEqual(
				loadProjectPancodeMd(join(root, "pancode-checkout")).files.map((file) => file.path),
				[own],
			);
			checkout(join(root, "other-checkout"), "@example/other");
			deepStrictEqual(
				loadProjectPancodeMd(join(root, "other-checkout")).files.map((file) => file.path),
				[join(root, "other-checkout", "PANCODE.md")],
			);
		});
	});
});

describe("packed source directory", () => {
	/** A pack in the layout scripts/build/build-source-pack.ts writes: magic, u32 LE index length, JSON index, brotli members. */
	function writePack(file: string, members: Record<string, string>): void {
		const blobs: Buffer[] = [];
		const files: Array<{ path: string; offset: number; length: number; size: number }> = [];
		let offset = 0;
		for (const path of Object.keys(members).sort()) {
			const bytes = Buffer.from(members[path] ?? "", "utf8");
			const blob = brotliCompressSync(bytes);
			files.push({ path, offset, length: blob.length, size: bytes.length });
			blobs.push(blob);
			offset += blob.length;
		}
		const index = Buffer.from(JSON.stringify({ version: 1, files }), "utf8");
		const header = Buffer.alloc(12);
		header.write("PANSRC01", 0, "latin1");
		header.writeUInt32LE(index.length, 8);
		writeFileSync(file, Buffer.concat([header, index, ...blobs]));
	}

	const pkg = process.env.PANCODE_TEST_PACKED_ROOT;
	if (!pkg) {
		it("checks packed-source behavior in a fresh process with the fixture package root", () => {
			const pkg = realpathSync(mkdtempSync(join(tmpdir(), "pancode-packed-dir-")));
			try {
				writeFileSync(join(pkg, "package.json"), '{"name":"packed-fixture","version":"0.0.0"}\n');
				mkdirSync(join(pkg, "dist", "assets"), { recursive: true });
				writePack(join(pkg, "dist", "assets", "source.pack"), {
					"src/interactive/nested/view.ts": "export const view = 1;\n",
					"src/interactive/index.ts": "export const index = 1;\n",
					"src/vault/a.ts": "export const a = 1;\n",
					"src/vault/b.ts": "export const b = 1;\n",
					"src/vault/c.ts": "export const c = 1;\n",
					"packages/store/src/local.ts": "export const local = 1;\n",
					"packages/store/src/backend/types.ts": "export type Backend = 1;\n",
				});
				mkdirSync(join(pkg, "src", "loose"), { recursive: true });
				writeFileSync(join(pkg, "src", "loose", "kept.ts"), "export const kept = 1;\n");
				// The package root is cached on first resolve, including during other suites' imports.
				execFileSync(
					process.execPath,
					["--import", "tsx", "--test", "--test-name-pattern", "packed source directory", fileURLToPath(import.meta.url)],
					{
						env: { ...process.env, PANCODE_TEST_PACKED_ROOT: pkg, PANCODE_PACKAGE_ROOT: pkg },
						stdio: ["ignore", "pipe", "pipe"],
					},
				);
			} finally {
				rmSync(pkg, { recursive: true, force: true });
			}
		});
		return;
	}

	/**
	 * An installed package serves most of its own `src/` from dist/assets/source.pack,
	 * so a directory such as `src/interactive` exists only inside the pack. Reading
	 * it must answer exactly like reading a loose directory, not "File not found".
	 */
	describe("packed source directory read", () => {
		let readTool: ToolSpec;
		let lsTool: ToolSpec;
		let findTool: ToolSpec;

		before(async () => {
			const packageRoot = await import("../../src/core/package-root.js");
			strictEqual(packageRoot.resolvePackageRoot(), pkg, "another import resolved the package root first");
			({ readTool } = await import("../../src/tools/read.js"));
			({ lsTool } = await import("../../src/tools/ls.js"));
			({ findTool } = await import("../../src/tools/find.js"));
		});

		/** A read's verdict with its own path taken out, so two paths compare by behavior rather than by wording. */
		async function readVerdict(path: string): Promise<{ kind: string; message: string | undefined }> {
			const result = (await readTool.run({ path })) as { kind: string; message?: string };
			return { kind: result.kind, message: result.message?.replaceAll(path, "<dir>") };
		}

		for (const relative of ["src/interactive", "src/interactive/nested"]) {
			it(`answers the pack-only ${relative} as the loose src/loose answers`, async () => {
				const loose = await readVerdict(join(pkg, "src", "loose"));
				strictEqual(loose.kind, "error");
				deepStrictEqual(await readVerdict(join(pkg, ...relative.split("/"))), loose);
			});
		}

		it("still reports a path in neither the pack nor on disk as missing", async () => {
			const missing = await readVerdict(join(pkg, "src", "absent"));
			strictEqual(missing.kind, "error");
			notDeepStrictEqual(missing, await readVerdict(join(pkg, "src", "loose")));
		});

		it("still reads a packed member as a file", async () => {
			const result = (await readTool.run({ path: join(pkg, "src", "interactive", "index.ts") })) as {
				kind: string;
				output?: string;
			};
			strictEqual(result.kind, "ok");
			strictEqual(/export const index = 1;/.test(result.output ?? ""), true, result.output);
		});

		it("reads workspace package source and its pack-only directories from the pack", async () => {
			const result = (await readTool.run({ path: join(pkg, "packages", "store", "src", "local.ts") })) as {
				kind: string;
				output?: string;
			};
			strictEqual(result.kind, "ok");
			strictEqual(/export const local = 1;/.test(result.output ?? ""), true, result.output);
			const loose = await readVerdict(join(pkg, "src", "loose"));
			for (const relative of ["packages", "packages/store", "packages/store/src", "packages/store/src/backend"]) {
				deepStrictEqual(await readVerdict(join(pkg, ...relative.split("/"))), loose, relative);
			}
			notDeepStrictEqual(await readVerdict(join(pkg, "packages", "store", "src", "absent.ts")), loose);
		});

		async function run(
			tool: ToolSpec,
			args: Record<string, unknown>,
			allows: (path: string) => boolean = () => true,
		): Promise<{ output: string; details: Record<string, unknown> }> {
			// The fixture package carries no safety rule pack, so the path policy is supplied.
			const result = (await tool.run(args, { allowsObservationPath: allows })) as {
				kind: string;
				output?: string;
				message?: string;
				details?: Record<string, unknown>;
			};
			strictEqual(result.kind, "ok", result.message);
			return { output: result.output ?? "", details: result.details ?? {} };
		}

		async function output(tool: ToolSpec, args: Record<string, unknown>): Promise<string> {
			return (await run(tool, args)).output;
		}

		it("ls lists a pack-only directory and merges packed entries into src/, marked as packed", async () => {
			const inner = (await output(lsTool, { path: join(pkg, "src", "interactive") })).split("\n");
			deepStrictEqual(inner.slice(0, 2), ["index.ts (packed)", "nested/ (packed)"]);
			const src = (await output(lsTool, { path: join(pkg, "src") })).split("\n");
			deepStrictEqual(src.slice(0, 2), ["interactive/ (packed)", "loose/"]);
		});

		it("find includes packed members beside loose files and searches a pack-only directory", async () => {
			const all = (await output(findTool, { pattern: "*.ts", path: join(pkg, "src") })).split("\n");
			deepStrictEqual(all.slice(0, 3).sort(), ["interactive/index.ts", "interactive/nested/view.ts", "loose/kept.ts"]);
			const inner = (await output(findTool, { pattern: "**/view.ts", path: join(pkg, "src", "interactive") })).split("\n");
			strictEqual(inner[0], "nested/view.ts");
		});

		it("ls and find serve workspace package source from the pack", async () => {
			const packages = (await output(lsTool, { path: join(pkg, "packages") })).split("\n");
			strictEqual(packages[0], "store/ (packed)");
			const store = (await output(lsTool, { path: join(pkg, "packages", "store", "src") })).split("\n");
			deepStrictEqual(store.slice(0, 2), ["backend/ (packed)", "local.ts (packed)"]);
			const found = (await output(findTool, { pattern: "**/*.ts", path: join(pkg, "packages") })).split("\n");
			deepStrictEqual(found.slice(0, 2).sort(), ["store/src/backend/types.ts", "store/src/local.ts"]);
			const root = (await output(lsTool, { path: pkg })).split("\n");
			strictEqual(root.includes("packages/ (packed)"), true, root.join("\n"));
		});

		it("withheld packed members never take a limit slot from a permitted one", async () => {
			const vault = join(pkg, "src", "vault");
			const denyAB = (path: string) => !/[\\/][ab]\.ts$/.test(path);
			const found = await run(findTool, { pattern: "*.ts", path: vault, limit: 1 }, denyAB);
			strictEqual(found.output.split("\n")[0], "c.ts", found.output);
			strictEqual((found.details.search as { complete: boolean }).complete, true);
			const listed = await run(lsTool, { path: vault, limit: 1 }, denyAB);
			strictEqual(listed.output.split("\n")[0], "c.ts (packed)", listed.output);
		});
	});
});
