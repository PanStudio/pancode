// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Discover coding agents and review safe resource adoption without model calls. */

import { createInterface } from "node:readline/promises";
import { shellJoin } from "../core/shell-quote.js";
import {
	ADOPTION_KINDS,
	type AdoptionKind,
	applyInteropAdoption,
	detectInteropAgents,
	INTEROP_AGENT_KINDS,
	type InteropAdoptionPlan,
	type InteropAgentId,
	interopAgentKind,
	planInteropAdoption,
	renderInteropAdoptionPlan,
	requiresSeparateReview,
} from "../domains/interop/index.js";
import { sanitizeMultilineDisplayText } from "../lib/call-target/call-target.js";
import { redactSecretString, redactUrlCredentials } from "../lib/secrets/redaction.js";
import { runInteropInspect } from "./interop-inspect.js";
import { writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const ADOPT_PATH = ["interop", "adopt"] as const;

type AdoptionEntry = InteropAdoptionPlan["entries"][number];

function safeDisplay(value: string): string {
	return sanitizeMultilineDisplayText(value, true).text.replace(/\n/g, "\\n");
}

/** A plan entry as the CLI prints it: no reviewed bytes, and an MCP server's env and header values as names only. */
function publicEntry({ files: _files, server, hooks, ...entry }: AdoptionEntry) {
	return {
		...entry,
		...(hooks
			? { hooks: hooks.map((hook) => ({ ...hook, argv: hook.argv.map((word) => redactSecretString(word)) })) }
			: {}),
		...(server
			? {
					server:
						server.url !== undefined
							? {
									id: server.id,
									url: redactUrlCredentials(server.url),
									headerNames: Object.keys(server.headerValues).sort(),
								}
							: {
									id: server.id,
									command: redactSecretString(server.command),
									args: server.args.map((word) => redactSecretString(word)),
									envKeys: Object.keys(server.env).sort(),
									...(server.cwd !== undefined ? { cwd: server.cwd } : {}),
								},
				}
			: {}),
	};
}

function separateEntrySummary(entry: AdoptionEntry, index: number): string {
	const head = `[${index}] ${entry.item.kind} ${safeDisplay(entry.id ?? entry.item.name)} (${entry.item.scope})`;
	if (entry.hooks?.[0]) return `${head}: ${safeDisplay(redactSecretString(shellJoin(entry.hooks[0].argv)))}`;
	if (entry.server) {
		const target =
			entry.server.url !== undefined
				? safeDisplay(redactUrlCredentials(entry.server.url))
				: safeDisplay(redactSecretString(shellJoin([entry.server.command, ...entry.server.args])));
		return `${head}: ${target}`;
	}
	return `${head} -> ${safeDisplay(entry.destination ?? entry.item.path)}`;
}

function parseNumberSelection(raw: string, max: number): { indices: number[]; invalid?: string } {
	const trimmed = raw.trim();
	if (!trimmed) return { indices: [] };
	const tokens = trimmed.split(/[\s,]+/u).filter(Boolean);
	const seen = new Set<number>();
	const indices: number[] = [];
	for (const token of tokens) {
		if (!/^\d+$/u.test(token)) return { indices: [], invalid: `invalid selection "${token}"; enter item numbers only` };
		const num = Number(token);
		if (num < 1 || num > max) return { indices: [], invalid: `selection ${num} is out of range 1-${max}` };
		if (!seen.has(num)) {
			seen.add(num);
			indices.push(num - 1);
		}
	}
	return { indices };
}

/**
 * The configure flow's migration step: one reviewed plan per detected host
 * with an inventory, each applied only on an explicit yes. Without a way to
 * answer it prints the plans and writes nothing.
 */
export async function runInteropAdoptionReview(io: {
	rl: { question(query: string): Promise<string> } | null;
}): Promise<number> {
	const report = await detectInteropAgents({ inventory: true });
	let offered = 0;
	let failed = false;
	for (const kind of INTEROP_AGENT_KINDS) {
		const inventory = report.agents.find((agent) => agent.kind === kind.id)?.inventory;
		if (!kind.inventory || !inventory || inventory.items.length === 0) continue;
		const plan = planInteropAdoption({ host: kind.id, inventory });
		if (!plan.entries.some((entry) => entry.action === "install")) continue;
		offered++;
		process.stdout.write(`\n${renderInteropAdoptionPlan(plan)}\n`);
		if (io.rl === null) continue;
		const yes = (await io.rl.question(`Adopt from ${kind.label}? [y/N] `)).trim().toLowerCase() === "y";
		if (!yes) continue;
		const result = applyInteropAdoption(plan, true);
		for (const id of result.installed) process.stdout.write(`Installed ${id}\n`);
		for (const diagnostic of result.diagnostics) process.stderr.write(`${diagnostic}\n`);
		if (result.diagnostics.length > 0) failed = true;
	}
	if (offered === 0) process.stdout.write("Nothing new to adopt from other coding agents.\n");
	else if (io.rl === null)
		process.stdout.write("\nRun `pancode interop adopt <host>` on a terminal to adopt any of these.\n");
	return failed ? 1 : 0;
}

function failure(path: ReadonlyArray<string>, slug: ErrorSlug, message: string, json: boolean, code = 2): number {
	writeCliFailure({ path, slug, message, json });
	return code;
}

const HELP = `pancode interop <subcommand>

Detected external coding agents and how far each one is wired.

Subcommands:
  inspect [--json]              show host inventory and connection state
  adopt <host> [--kind skill|agent|prompt|plugin|mcp|hook|instructions]
               [--project|--user] [--yes|-y] [--dry-run] [--verbose] [--json]
                                review and adopt a host's skills, agents,
                                prompts, plugins, hooks, instructions and
                                stdio or Streamable HTTP MCP servers in one
                                plan; --json prints the plan and its result as
                                one document and asks on stderr; skipped
                                resources fold into one line per plugin
                                unless --verbose

Notes:
  inspect changes no host or project files and starts no agent session. Wiring a detected agent
  as a delegation peer is an explicit review: run \`pancode configure --interop\`.
`;

export async function runInteropCommand(args: ReadonlyArray<string>): Promise<number> {
	const sub = args[0];
	if (sub === undefined) {
		process.stderr.write(HELP);
		return 2;
	}
	if (sub === "--help" || sub === "-h") {
		process.stdout.write(HELP);
		return 0;
	}
	if ((sub === "adopt" || sub === "inspect") && (args.includes("--help") || args.includes("-h"))) {
		process.stdout.write(HELP);
		return 0;
	}
	if (sub === "adopt") return await runAdopt(args.slice(1));
	if (sub === "inspect") return await runInteropInspect(args.slice(1));
	const unknownFlag = sub.startsWith("-");
	return failure(
		["interop"],
		unknownFlag ? "unknown_flag" : "unknown_command",
		unknownFlag ? `unknown flag: ${sub}` : `unknown command: ${sub}`,
		args.includes("--json"),
	);
}

async function runAdopt(args: ReadonlyArray<string>): Promise<number> {
	const json = args.includes("--json");
	const host = args[0] === "claude" ? "claude-code" : args[0] === "agy" ? "antigravity" : args[0];
	const kind = host && !host.startsWith("-") ? interopAgentKind(host as InteropAgentId) : undefined;
	if (!kind?.inventory) {
		const hosts = INTEROP_AGENT_KINDS.filter((entry) => entry.inventory)
			.map((entry) => entry.id)
			.join(", ");
		return failure(ADOPT_PATH, "usage", `name a host: ${hosts}`, json);
	}
	let filter: AdoptionKind | undefined;
	let scope: "user" | "project" | undefined;
	let yes = false;
	let dryRun = false;
	let verbose = false;
	for (let i = 1; i < args.length; i++) {
		const arg = args[i] as string;
		if (arg === "--kind" || arg.startsWith("--kind=")) {
			const next = arg === "--kind" ? args[++i] : arg.slice("--kind=".length);
			if (!next || !(ADOPTION_KINDS as ReadonlyArray<string>).includes(next)) {
				return failure(ADOPT_PATH, "usage", `--kind must be one of ${ADOPTION_KINDS.join(", ")}`, json);
			}
			filter = next as AdoptionKind;
		} else if (arg === "--project" || arg === "--user") {
			if (scope) return failure(ADOPT_PATH, "flag_conflict", "choose one destination scope", json);
			scope = arg === "--project" ? "project" : "user";
		} else if (arg === "--yes" || arg === "-y") yes = true;
		else if (arg === "--dry-run") dryRun = true;
		else if (arg === "--verbose") verbose = true;
		else if (arg === "--json") continue;
		else {
			const unknownFlag = arg.startsWith("-");
			return failure(
				ADOPT_PATH,
				unknownFlag ? "unknown_flag" : "usage",
				unknownFlag ? `unknown flag: ${arg}` : `unexpected argument: ${arg}`,
				json,
			);
		}
	}
	const report = await detectInteropAgents({ inventory: true });
	const inventory = report.agents.find((agent) => agent.kind === kind.id)?.inventory;
	if (!inventory) return failure(ADOPT_PATH, "not_found", "inventory is unknown", json, 1);
	const plan = planInteropAdoption({
		host: kind.id,
		inventory,
		...(scope ? { scope } : {}),
		...(filter ? { kind: filter } : {}),
	});
	const installableEntries = plan.entries.filter((entry) => entry.action === "install" && entry.id);
	const installable = installableEntries.length > 0;
	if (!json) {
		process.stdout.write(`${renderInteropAdoptionPlan(plan, { verbose })}\n`);
		if (inventory.diagnostics.length > 0) process.stdout.write("Not inventoried:\n");
		for (const diagnostic of inventory.diagnostics) process.stdout.write(`  ${diagnostic}\n`);
	}
	const document = (installed: string[], diagnostics: string[]) => ({
		version: 1,
		host: plan.host,
		scope: plan.scope,
		dryRun,
		entries: plan.entries.map(publicEntry),
		unknown: inventory.diagnostics,
		installed,
		diagnostics,
	});
	if (dryRun || !installable) {
		if (json) process.stdout.write(`${JSON.stringify(document([], []))}\n`);
		return 0;
	}
	let result: { installed: string[]; diagnostics: string[] };
	if (yes) {
		result = applyInteropAdoption(plan, true, { allowBulkSeparate: true });
	} else if (process.stdin.isTTY && (json || process.stdout.isTTY)) {
		const promptOut = json ? process.stderr : process.stdout;
		// Under --json stdout is the document, so the review and questions go to stderr.
		if (json) promptOut.write(`${renderInteropAdoptionPlan(plan, { verbose })}\n`);
		const textEntries = installableEntries.filter((entry) => !requiresSeparateReview(entry));
		const separateEntries = installableEntries.filter((entry) => requiresSeparateReview(entry));
		const installed: string[] = [];
		const diagnostics: string[] = [];
		let approvedAny = false;
		const rl = createInterface({ input: process.stdin, output: promptOut });
		try {
			if (textEntries.length > 0) {
				const answer = (
					await rl.question(`Install ${textEntries.length} text resource${textEntries.length === 1 ? "" : "s"}? [y/N] `)
				)
					.trim()
					.toLowerCase();
				if (answer === "y") {
					approvedAny = true;
					const applied = applyInteropAdoption({ ...plan, entries: textEntries }, true);
					installed.push(...applied.installed);
					diagnostics.push(...applied.diagnostics);
				}
			}
			if (separateEntries.length > 0) {
				promptOut.write("\nHooks, MCP servers, and user handbook sections require individual opt-in:\n");
				for (const [index, entry] of separateEntries.entries())
					promptOut.write(`  ${separateEntrySummary(entry, index + 1)}\n`);
				let chosen: AdoptionEntry[] = [];
				if (separateEntries.length === 1) {
					const only = separateEntries[0] as AdoptionEntry;
					const answer = (
						await rl.question(`Approve [1] ${only.item.kind} ${safeDisplay(only.id ?? only.item.name)}? [y/N] `)
					)
						.trim()
						.toLowerCase();
					if (answer === "y") chosen = [only];
				} else {
					const raw = await rl.question("Approve by number (e.g. 1,3; Enter to skip): ");
					const parsed = parseNumberSelection(raw, separateEntries.length);
					if (parsed.invalid) diagnostics.push(parsed.invalid);
					else chosen = parsed.indices.map((index) => separateEntries[index] as AdoptionEntry);
				}
				for (const entry of chosen) {
					approvedAny = true;
					const applied = applyInteropAdoption({ ...plan, entries: [entry] }, true);
					installed.push(...applied.installed);
					diagnostics.push(...applied.diagnostics);
				}
			}
		} finally {
			rl.close();
		}
		if (!approvedAny && diagnostics.length === 0) diagnostics.push("Approval required; nothing installed.");
		result = { installed, diagnostics };
	} else {
		result = applyInteropAdoption(plan, false);
	}
	if (json) process.stdout.write(`${JSON.stringify(document(result.installed, result.diagnostics))}\n`);
	else for (const id of result.installed) process.stdout.write(`Installed ${id}\n`);
	for (const diagnostic of result.diagnostics) process.stderr.write(`${diagnostic}\n`);
	return result.diagnostics.length > 0 ? 1 : 0;
}
