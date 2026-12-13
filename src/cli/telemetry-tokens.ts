// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { pancodeStateDir } from "../core/xdg.js";
import type {
	TokenSourceInput,
	TokenSourceRole,
	TokenSourceRow,
	TokenSourcesReportV1,
	TokenSourceTurn,
} from "../domains/session/token-sources.js";
import { loadTokenSourcesReport } from "../domains/session/token-sources.js";
import { formatColumns } from "./argv.js";
import { parseCommandFlags } from "./lib/flags.js";
import { writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";
import { leaves as telemetryLeaves } from "./specs/telemetry.js";
import { resolveSessionSelector } from "./telemetry-target.js";

function telemetryLeafUsage(path: string): string {
	const usage = telemetryLeaves.find((leaf) => leaf.path.join(" ") === path)?.usage;
	if (usage === undefined) throw new Error(`missing spec usage for ${path}`);
	return usage;
}

export const TOKENS_HELP = `pancode ${telemetryLeafUsage("telemetry tokens")}

tokens lists each turn of a session with its prompt tokens, split into cache read
and fresh, and its output tokens. --by-source splits each turn's prompt by where
it came from: system prompt, skills, tool schemas, template body, extension
effects (reminders and tool-result annotations), tool results per tool, and
history. Providers report one input total per call, so the totals are measured
and the split is estimated from the session ledger and the journal's context
snapshot; the output header says so. The calls column counts every invoked call
and names those the provider sent no token counts for; their tokens are in no
sum, and a turn with no measured call prints its tokens as unknown. A measured
call that sent no cache-read count has no cache read/fresh split: its tokens are
in the prompt total only, cache read and fresh sum the calls that have one, and
the calls column names the rest as without split. Fresh is uncached input plus
cache write; copilot-sdk reports the whole prompt as cache read plus cache
write, so on its calls fresh is cache write and the output says so. Calls a
side agent made for the session (compaction, memory and the like) are charged to
the turn they ran in, and calls of the workers the session dispatched to the
turn open when each started; both are counted in its totals. The calls column
names them by role, and --by-source gives each role its own row, split into
one row per purpose (memory.bank, compaction.history, judge and so on) for
the calls that journaled the surface they were for. --json emits the report
verbatim.
`;

const count = (value: number | null) => (value === null ? "unknown" : String(value));

interface Coverage {
	/** Measured calls. */
	calls: number;
	unmeasuredCalls: number;
	roles: readonly TokenSourceRole[];
	input: TokenSourceInput;
}

const sideRoles = (roles: readonly TokenSourceRole[]) => roles.filter((role) => role.role !== "main");

/** Invoked calls, naming the unmeasured ones whose tokens no sum below includes and the side agents' share. */
function callsCell({ calls, unmeasuredCalls, roles, input }: Coverage): string {
	const notes = [
		...(unmeasuredCalls > 0 ? [`${unmeasuredCalls} unmeasured`] : []),
		...(input.unsplitCalls ? [`${input.unsplitCalls} without split`] : []),
		...sideRoles(roles).map((role) => `${role.role} ${role.calls + role.unmeasuredCalls}`),
	];
	return notes.length > 0 ? `${calls + unmeasuredCalls} (${notes.join(", ")})` : String(calls);
}

/** The output figure, naming what the side agents wrote within it. */
function outputCell(span: Coverage & { output: number }): string {
	const sides = sideRoles(span.roles).filter((role) => role.calls > 0);
	const share = sides.length > 0 ? ` (${sides.map((role) => `${role.role} ${role.output}`).join(", ")})` : "";
	return `${measuredCount(span, span.output)}${share}`;
}

/** A token figure over a span that invoked calls but measured none is unknown, not zero. */
function measuredCount(coverage: Coverage, value: number | null): string {
	return coverage.calls === 0 && coverage.unmeasuredCalls > 0 ? "unknown" : count(value);
}

function rowCells(row: TokenSourceRow): string[] {
	const unsplit = row.unsplitCalls ? ` (${row.unsplitCalls} call(s) without split)` : "";
	return [`  ${row.label}`, count(row.cached), count(row.fresh), `${row.total}${unsplit}`];
}

function inputCells(label: string, coverage: Coverage, input: TokenSourceInput): string[] {
	return [
		label,
		measuredCount(coverage, input.cached),
		measuredCount(coverage, input.fresh),
		measuredCount(coverage, input.total),
	];
}

function turnHeading(turn: TokenSourceTurn): string {
	const cold = turn.coldReasons.length > 0 ? ` · cold: ${turn.coldReasons.join(", ")}` : "";
	return `turn ${turn.index} ${turn.at} · ${callsCell(turn)} call(s) · output ${outputCell(turn)}${cold}`;
}

function freshNote({ basis, totals }: TokenSourcesReportV1): string[] {
	const calls = basis.freshIsCacheWriteCalls;
	if (calls === 0) return [];
	const share = calls === totals.calls ? `all ${calls}` : `${calls} of ${totals.calls}`;
	return [
		`note: ${share} measured call(s) ran on copilot-sdk, which reports no uncached input; their fresh is cache write`,
	];
}

function renderTokenSources(report: TokenSourcesReportV1, bySource: boolean): string {
	const header = [
		`session ${report.sessionId} · usage from ${report.basis.usage} · system side from ${report.basis.systemSide}`,
		...(bySource ? [`note: ${report.basis.note}`] : []),
		...freshNote(report),
	];
	if (report.turns.length === 0) return `${header.join("\n")}\nno turns\n`;
	if (!bySource) {
		const table = formatColumns([
			["turn", "at", "calls", "cache read", "fresh", "prompt", "output"],
			...[...report.turns, { ...report.totals, index: "all", at: "" }].map((span) => [
				String(span.index),
				span.at,
				callsCell(span),
				measuredCount(span, span.input.cached),
				measuredCount(span, span.input.fresh),
				measuredCount(span, span.input.total),
				measuredCount(span, span.output),
			]),
		]);
		return `${header.join("\n")}\n\n${table}`;
	}
	const sections = report.turns.map(
		(turn) =>
			`${turnHeading(turn)}\n${formatColumns([
				["  source", "cache read", "fresh", "total"],
				...turn.rows.map(rowCells),
				inputCells("  turn input", turn, turn.input),
			]).trimEnd()}`,
	);
	const { totals } = report;
	const session = `session · ${callsCell(totals)} call(s) · output ${outputCell(totals)}\n${formatColumns([
		["  source", "cache read", "fresh", "total"],
		...totals.rows.map(rowCells),
		inputCells("  session input", totals, totals.input),
	]).trimEnd()}`;
	return `${header.join("\n")}\n\n${[...sections, session].join("\n\n")}\n`;
}

export function runTelemetryTokens(argv: ReadonlyArray<string>): number {
	const parsed = parseCommandFlags(argv, {
		session: { kind: "value" },
		"by-source": { kind: "boolean" },
		json: { kind: "boolean" },
	});
	const fail = (slug: ErrorSlug, message: string, code: number): number => {
		writeCliFailure({
			path: ["telemetry", "tokens"],
			slug,
			message,
			json: parsed.ok ? parsed.flags.json === true : argv.includes("--json"),
		});
		return code;
	};
	if (!parsed.ok) return fail(parsed.slug, parsed.message, 2);
	const json = parsed.flags.json === true;
	const bySource = parsed.flags["by-source"] === true;
	const sessionFlag = parsed.flags.session;
	if (parsed.positional.length > (sessionFlag === undefined ? 1 : 0)) {
		return fail(
			"usage",
			sessionFlag === undefined
				? `unexpected argument: ${parsed.positional[1]}`
				: "give the session once: as an argument or as --session",
			2,
		);
	}
	let session = sessionFlag ?? parsed.positional[0];
	if (session === undefined || session.length === 0) return fail("usage", "needs --session <id>", 2);
	const stateDir = pancodeStateDir();
	const selected = resolveSessionSelector(stateDir, session);
	if ("miss" in selected)
		return fail(selected.miss.startsWith("no session") ? "not_found" : "ambiguous", selected.miss, 1);
	session = selected.id;
	let report: TokenSourcesReportV1 | null;
	try {
		report = loadTokenSourcesReport(stateDir, session);
	} catch (error) {
		return fail("io", `cannot read session ${session}: ${error instanceof Error ? error.message : String(error)}`, 1);
	}
	if (report === null) return fail("not_found", `no session ${session} in ${stateDir}`, 1);
	process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : renderTokenSources(report, bySource));
	return 0;
}
