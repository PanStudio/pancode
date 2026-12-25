// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { contextOperationWarning, formatContextOperationResult } from "../core/context-operation.js";
import {
	acceptHandbookProposal,
	proposeHandbookVerification,
	runBootstrap,
	verifyHandbook,
} from "../domains/context/index.js";
import {
	bootstrapInputFromInitOptions,
	CONTEXT_INIT_FLAG_TABLE,
	type ContextInitOptions,
	validateInitOptions,
} from "../domains/context/init-options.js";
import { bootstrapOperationFacts } from "../domains/context/operation-result.js";
import { THINKING_LEVELS, type ThinkingLevel } from "../domains/providers/index.js";
import { modelBootstrapGenerate } from "./bootstrap-generate.js";
import { createContextCliOperation, createContextCliProgress } from "./context-progress.js";
import { connectionFlagProblem } from "./lib/connection-flag.js";
import { type FlagDeclarations, parseCommandFlags } from "./lib/flags.js";
import { helpRequested } from "./lib/help.js";

const HELP = `Usage:
  pancode context init [--preview] [--heuristic] [--json] [--adopt] [--global] [--propose|--apply|--rewrite]
                    [--depth quick|standard|deep] [--connection <id> [--model <id>] [--thinking <level>]]
  pancode context init --verify [--apply] [--json]
  pancode context init --accept [<proposal path or id>] [--json]

Explore the repository and bootstrap the project context in one pass: PANCODE.md,
the codewiki index, and the .pancode state. The configured PanCode
connection drafts PANCODE.md grounded in the existing handbook, codewiki structure, and
sibling agent context. Existing PANCODE.md files are preserved by default; use
--propose for an ignored draft, --apply to update the handbook using it as source,
or --rewrite to replace it with a fresh draft that ignores the current PANCODE.md,
except Hard invariants whose cited paths and symbols still exist.

Options:
  --preview        show the plan without writing any files
  --heuristic      skip model exploration; use the deterministic generator (offline)
  --adopt          refresh only the managed Imported agent context section
  --global, --include-global
                   include global sibling agent context from user home directory
  --propose        write an ignored .pancode/proposals/PANCODE-*.md draft when PANCODE.md exists
  --apply          replace an existing PANCODE.md with a draft grounded in the existing handbook
  --rewrite        replace an existing PANCODE.md with a fresh draft that ignores it as source,
                   keeping Hard invariants whose cited paths and symbols still exist
  --json           emit one machine-readable result object on stdout
  --depth <level>  bounded exploration: quick (8 calls, 2m), standard (16 calls, 4m), deep (32 calls, 8m)
  --connection <id>
                   override the configured bootstrap connection for this noninteractive run
  --model <id>     override the bootstrap wire model (requires --connection)
  --thinking <n>   override bootstrap thinking: ${THINKING_LEVELS.join("|")} (requires --connection)
  --verify         re-check every rule of the effective handbook against the current tree without a model;
                   lists rules as verified, stale, contradicted or unverifiable with file:line, records the
                   verdicts in the handbook ledger, and exits 1 when any rule is stale or contradicted.
                   With --apply, writes a proposal without the flagged rules (correcting renumbered rule ids)
                   and prints its diff; the handbook changes only when --accept writes it
  --accept [<id>]  write a reviewed .pancode/proposals draft (newest when no path or id is given) to the
                   handbook it was drafted for, byte for byte; refuses when that handbook changed since
`;

/** Where the command writes; tests pass their own instead of replacing process.stdout. */
interface InitCommandIo {
	stdout(text: string): void;
	stderr(text: string): void;
}

const PROCESS_IO: InitCommandIo = {
	stdout: (text) => {
		process.stdout.write(text);
	},
	stderr: (text) => {
		process.stderr.write(text);
	},
};

const VERDICT_ORDER = ["verified", "stale", "contradicted", "unverifiable"] as const;

async function runVerifyCommand(args: ReadonlyArray<string>, io: InitCommandIo): Promise<number> {
	const parsed = parseCommandFlags(args, {
		verify: { kind: "boolean" },
		apply: { kind: "boolean" },
		json: { kind: "boolean" },
	});
	if (!parsed.ok) {
		io.stderr(`pancode context init: ${parsed.message}\n`);
		return 2;
	}
	if (parsed.positional.length > 0) {
		io.stderr(`pancode context init: --verify takes only --apply and --json, not ${parsed.positional.join(" ")}\n`);
		return 2;
	}
	const json = parsed.flags.json === true;
	const cwd = process.cwd();
	const verification = await verifyHandbook(cwd);
	const flagged = verification.entries.filter((entry) => entry.verdict === "stale" || entry.verdict === "contradicted");
	const proposals = parsed.flags.apply === true && flagged.length > 0 ? proposeHandbookVerification(verification) : [];
	if (json) {
		io.stdout(
			`${JSON.stringify({
				version: 1,
				files: verification.files,
				commit: verification.commit,
				flagged: flagged.length,
				rules: verification.entries.map((entry) => ({
					verdict: entry.verdict,
					file: entry.source.file,
					line: entry.source.line,
					text: entry.text,
					reason: entry.reason,
					...(entry.ruleIds ? { ruleIds: entry.ruleIds } : {}),
				})),
				proposals: proposals.map(({ file, id, proposalPath, diff }) => ({ file, id, proposalPath, diff })),
			})}\n`,
		);
	} else if (verification.files.length === 0) {
		io.stdout("No project handbook to verify.\n");
	} else {
		const lines = [`Verified ${verification.files.join(", ")} at ${verification.commit?.slice(0, 12) ?? "uncommitted"}`];
		for (const verdict of VERDICT_ORDER) {
			const rows = verification.entries.filter((entry) => entry.verdict === verdict);
			if (rows.length === 0) continue;
			lines.push("", `${verdict} (${rows.length}):`);
			for (const entry of rows) {
				const text = entry.text.length > 100 ? `${entry.text.slice(0, 97)}...` : entry.text;
				const reason = verdict === "verified" ? "" : ` [${entry.reason}]`;
				lines.push(`  ${entry.source.file}:${entry.source.line}  ${text}${reason}`);
			}
		}
		for (const proposal of proposals) lines.push("", proposal.diff);
		const from = verification.root === cwd ? "" : ` from ${verification.root}`;
		for (const proposal of proposals)
			lines.push(
				"",
				`Proposed ${proposal.file} without the flagged rules; review the diff, then run \`pancode context init --accept ${proposal.id}\`${from}.`,
			);
		if (flagged.length > 0 && proposals.length === 0)
			lines.push(
				"",
				`${flagged.length} rule${flagged.length === 1 ? "" : "s"} need attention; rerun with --apply to propose removing or correcting them.`,
			);
		io.stdout(`${lines.join("\n")}\n`);
	}
	return flagged.length > 0 ? 1 : 0;
}

function runAcceptCommand(args: ReadonlyArray<string>, io: InitCommandIo): number {
	const parsed = parseCommandFlags(args, {
		accept: { kind: "boolean" },
		json: { kind: "boolean" },
	});
	if (!parsed.ok) {
		io.stderr(`pancode context init: ${parsed.message}\n`);
		return 2;
	}
	if (parsed.positional.length > 1) {
		io.stderr(
			`pancode context init: --accept takes one proposal path or id and --json, not ${parsed.positional.join(" ")}\n`,
		);
		return 2;
	}
	const json = parsed.flags.json === true;
	const result = acceptHandbookProposal(process.cwd(), parsed.positional[0]);
	if (json) io.stdout(`${JSON.stringify({ version: 1, ...result })}\n`);
	else if (result.ok) io.stdout(`Wrote ${result.handbookPath} from ${result.proposalPath}\n`);
	else
		io.stderr(
			`pancode context init --accept refused${result.proposalPath ? ` ${result.proposalPath}` : ""}: ${result.reason}\n`,
		);
	return result.ok ? 0 : 1;
}

const CONTEXT_INIT_FLAGS: FlagDeclarations = {
	help: { kind: "boolean", short: "h" },
	json: { kind: "boolean" },
	connection: { kind: "value" },
	model: { kind: "value" },
	thinking: { kind: "value" },
	depth: { kind: "value" },
	...Object.fromEntries(
		CONTEXT_INIT_FLAG_TABLE.flatMap((row) =>
			[row.flag, ...(row.aliases ?? [])].map((flag) => [flag.slice(2), { kind: "boolean" }] as const),
		),
	),
};

function parseContextInitArgs(args: ReadonlyArray<string>): {
	options: ContextInitOptions;
	json: boolean;
	connection?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	error: string | null;
} {
	const options: ContextInitOptions = {};
	const parsed = parseCommandFlags(args, CONTEXT_INIT_FLAGS);
	if (!parsed.ok) return { options, json: args.includes("--json"), error: parsed.message };
	const json = parsed.flags.json === true;
	if (parsed.positional.length > 0) {
		return { options, json, error: `unexpected argument: ${parsed.positional[0]}` };
	}
	for (const row of CONTEXT_INIT_FLAG_TABLE) {
		const names = [row.flag, ...(row.aliases ?? [])].map((flag) => flag.slice(2));
		if (names.some((name) => parsed.flags[name] === true)) options[row.field] = true;
	}
	const connection = typeof parsed.flags.connection === "string" ? parsed.flags.connection : undefined;
	const model = typeof parsed.flags.model === "string" ? parsed.flags.model : undefined;
	const rawDepth = typeof parsed.flags.depth === "string" ? parsed.flags.depth : undefined;
	const rawThinking = typeof parsed.flags.thinking === "string" ? parsed.flags.thinking : undefined;
	if (connection !== undefined && connection.length === 0) {
		return { options, json, error: "--connection requires a value" };
	}
	if (model !== undefined && model.length === 0) {
		return { options, json, error: "--model requires a value" };
	}
	if (rawDepth !== undefined) {
		if (rawDepth !== "quick" && rawDepth !== "standard" && rawDepth !== "deep") {
			return { options, json, error: "--depth must be quick, standard, or deep" };
		}
		options.depth = rawDepth;
	}
	let thinkingLevel: ThinkingLevel | undefined;
	if (rawThinking !== undefined) {
		const thinkingLevels = new Set<ThinkingLevel>(THINKING_LEVELS);
		if (!thinkingLevels.has(rawThinking as ThinkingLevel)) {
			return { options, json, error: `--thinking must be one of: ${[...thinkingLevels].join("|")}` };
		}
		thinkingLevel = rawThinking as ThinkingLevel;
	}
	if (!connection && (model || thinkingLevel)) {
		return { options, json, error: "--model and --thinking require --connection" };
	}
	return {
		options,
		json,
		...(connection ? { connection } : {}),
		...(model ? { model } : {}),
		...(thinkingLevel ? { thinkingLevel } : {}),
		error: null,
	};
}

interface InitPhaseTiming {
	startedAt: number;
	completedMs?: number;
}

export async function runInitCommand(args: string[], io: InitCommandIo = PROCESS_IO): Promise<number> {
	if (helpRequested(args)) {
		io.stdout(HELP);
		return 0;
	}
	const end = args.indexOf("--");
	const flagArgs = end === -1 ? args : args.slice(0, end);
	if (flagArgs.some((arg) => arg === "--verify" || arg.startsWith("--verify="))) return runVerifyCommand(args, io);
	if (flagArgs.some((arg) => arg === "--accept" || arg.startsWith("--accept="))) return runAcceptCommand(args, io);
	const parsed = parseContextInitArgs(args);
	if (parsed.error) {
		io.stderr(`pancode context init: ${parsed.error}\n`);
		io.stderr(HELP);
		return 2;
	}
	const validationError = validateInitOptions(parsed.options);
	if (validationError) {
		io.stderr(`${validationError}\n`);
		io.stderr(HELP);
		return 2;
	}
	const problem = await connectionFlagProblem(parsed.connection);
	if (problem !== null) {
		io.stderr(`pancode context init: ${problem}\n`);
		return 2;
	}
	const bootstrapOptions = bootstrapInputFromInitOptions(parsed.options);
	// Model-driven exploration is the default. --heuristic
	// forces the deterministic generator; preview never spawns a model.
	const useModel = parsed.options.heuristic !== true && parsed.options.preview !== true;
	const startedAt = performance.now();
	const phaseTimings = new Map<string, InitPhaseTiming>();
	const progress = createContextCliProgress("init");
	const operation = createContextCliOperation("context-init", progress.update);
	const warnings: string[] = [];
	try {
		const result = await runBootstrap({
			cwd: process.cwd(),
			io: {
				stdout: (s) => {
					if (!parsed.json) io.stdout(s);
				},
				stderr: (s) => {
					warnings.push(contextOperationWarning(s));
					io.stderr(s);
				},
			},
			onProgress: (event) => {
				if (event.phase !== "done") operation.progress(event);
				const now = performance.now();
				const timing = phaseTimings.get(event.phase);
				if (event.status === "started") phaseTimings.set(event.phase, { startedAt: now });
				else if (event.status === "completed" && timing) timing.completedMs = Math.max(0, now - timing.startedAt);
			},
			...bootstrapOptions,
			...(useModel
				? {
						generate: modelBootstrapGenerate({
							...(parsed.connection
								? {
										route: {
											connection: parsed.connection,
											...(parsed.model ? { model: parsed.model } : {}),
											...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
										},
									}
								: {}),
							onFallback: (err, mode) =>
								io.stderr(
									`pancode context init: model exploration unavailable, using ${mode === "existing" ? "existing PANCODE.md" : "heuristic"} (${err.message})\n`,
								),
						}),
						modelId: "configured-pancode-connection",
					}
				: {}),
		});
		const conclusion = operation.finish(
			result.summary.action === "previewed" ? "previewed" : "completed",
			"Context init finished",
			{ facts: bootstrapOperationFacts(result), warnings: warnings.slice(0, 8) },
		);
		if (!parsed.json) io.stdout(`${formatContextOperationResult(conclusion)}\n`);
		if (parsed.json) {
			io.stdout(
				`${JSON.stringify({
					version: 1,
					operation: conclusion,
					action: result.summary.action,
					projectType: result.projectType,
					codewikiEntries: result.summary.codewikiEntries,
					pancodeMdPath: result.pancodeMdPath,
					statePath: result.statePath,
					preload: result.preload,
					adoption: result.summary.adoption,
					...(result.summary.absorb ? { absorb: result.summary.absorb } : {}),
					generation: result.telemetry.generation,
					timings: {
						wallMs: Math.max(0, performance.now() - startedAt),
						...(phaseTimings.get("codewiki")?.completedMs !== undefined
							? { codewikiMs: phaseTimings.get("codewiki")?.completedMs }
							: {}),
						...(phaseTimings.get("generate")?.completedMs !== undefined
							? { generationMs: phaseTimings.get("generate")?.completedMs }
							: {}),
					},
				})}\n`,
			);
		}
		// `--rewrite` asks for a draft that ignores the current PANCODE.md. When the
		// model pass fails, preserve the original bytes and make a scripted caller
		// aware that the requested rewrite did not happen. The plain heuristic
		// fallback still exits 0: it is a legitimate degraded mode, and the
		// warning line above already names it.
		// A model failure late in a long run used to scroll its one fallback line
		// away under progress output, and a heuristic handbook then read as the
		// model's. Close with the verdict, naming the file and the reason.
		const generation = result.telemetry.generation;
		const written = result.summary.action === "wrote" || result.summary.action === "refreshed";
		if (useModel && generation.mode === "heuristic" && (written || result.summary.action === "proposed")) {
			const reason = (generation.fallbackReason ?? "the model draft was unusable").split("\n")[0]?.slice(0, 300) ?? "";
			const file = written ? result.pancodeMdPath : "the PANCODE.md proposal";
			io.stderr(
				`pancode context init: warning: ${file} is a heuristic draft, not a model draft (${reason}).\n` +
					"  review it before committing, or rerun `pancode context init --rewrite` once the bootstrap connection answers.\n",
			);
		}
		if (parsed.options.rewritePancodeMd === true && result.telemetry.generation.mode === "existing") {
			io.stderr(
				"pancode context init: --rewrite did not rewrite PANCODE.md; the model draft failed and the existing file was preserved.\n" +
					"  rerun `pancode context init --rewrite` once the bootstrap connection answers, or `pancode context init --rewrite --heuristic` to replace it with the deterministic draft.\n",
			);
			return 1;
		}
		return 0;
	} catch (err) {
		operation.finish(
			err instanceof Error && err.name === "AbortError" ? "cancelled" : "failed",
			err instanceof Error ? err.message : String(err),
		);
		io.stderr(`pancode context init failed: ${err instanceof Error ? err.message : String(err)}\n`);
		return 1;
	} finally {
		progress.stop();
	}
}
