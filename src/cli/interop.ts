// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createInterface } from "node:readline/promises";
import {
	ADOPTION_KINDS,
	type AdoptionKind,
	applyInteropAdoption,
	detectInteropAgents,
	INTEROP_AGENT_KINDS,
	type InteropAdoptionPlan,
	interopContext,
	isAdoptableKind,
	planInteropAdoption,
	renderInteropAdoptionPlan,
	requiresSeparateReview,
} from "../domains/interop/index.js";
import { sanitizeMultilineDisplayText } from "../lib/call-target/call-target.js";
import { isSecretArgKey, redactSecretString, redactUrlCredentials } from "../lib/secrets/redaction.js";
import { askYesNo } from "./ask.js";
import { runInteropInspect } from "./interop-inspect.js";
import { writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const HELP = `pancode interop <subcommand>

  inspect [--json]              show host inventory and connection state
  adopt <host> [--kind skill|agent|prompt|plugin|mcp|hook|instructions]
               [--project|--user] [--yes|-y] [--dry-run] [--verbose] [--json]

Review one agent's resources. --verbose lists each skip. --json asks on stderr.
Hooks, MCP servers and handbooks have separate prompts. --yes approves the whole plan.
To connect a delegation peer, run pancode configure --interop.
`;

type Entry = InteropAdoptionPlan["entries"][number];
const safe = (text: string) => sanitizeMultilineDisplayText(text, true).text;

function publicEntry({ files: _files, alternatives: _alternatives, hooks, server, ...entry }: Entry) {
	const args = (argv: string[]) =>
		argv.map((word, i) => (i && isSecretArgKey(argv[i - 1] ?? "") ? "[redacted]" : redactSecretString(word)));
	if (hooks) return { ...entry, hooks: hooks.map((h) => ({ ...h, argv: args(h.argv) })) };
	if (!server) return entry;
	if (server.url !== undefined)
		return {
			...entry,
			server: {
				id: server.id,
				url: redactUrlCredentials(server.url),
				headerNames: Object.keys(server.headerValues).sort(),
			},
		};
	return {
		...entry,
		server: {
			id: server.id,
			command: redactSecretString(server.command),
			args: args(server.args),
			envKeys: Object.keys(server.env).sort(),
			cwd: server.cwd,
		},
	};
}

export async function runInteropCommand(args: readonly string[]): Promise<number> {
	const [sub, source, ...options] = args;
	const json = args.includes("--json");
	const failure = (slug: ErrorSlug, message: string, code = 2) => {
		writeCliFailure({ path: sub === "adopt" ? ["interop", "adopt"] : ["interop"], slug, message, json });
		return code;
	};
	if (
		!sub ||
		sub === "--help" ||
		sub === "-h" ||
		((sub === "adopt" || sub === "inspect") && (args.includes("--help") || args.includes("-h")))
	) {
		(sub ? process.stdout : process.stderr).write(HELP);
		return sub ? 0 : 2;
	}
	if (sub === "inspect") return runInteropInspect(args.slice(1));
	if (sub !== "adopt")
		return sub.startsWith("-")
			? failure("unknown_flag", `unknown flag: ${sub}`)
			: failure("unknown_command", `unknown command: ${sub}`);
	const host = source === "claude" ? "claude-code" : source === "agy" ? "antigravity" : source;
	const hosts = INTEROP_AGENT_KINDS.filter((kind) => kind.inventory);
	const kind = hosts.find((h) => h.id === host);
	if (!kind) return failure("usage", `name a host: ${hosts.map((h) => h.id).join(", ")}`);
	let filter: AdoptionKind | undefined;
	let scope: "user" | "project" | undefined;
	let yes = false;
	let dryRun = false;
	let verbose = false;
	for (let i = 0; i < options.length; i++) {
		const arg = options[i] ?? "";
		if (arg === "--kind" || arg.startsWith("--kind=")) {
			const next = arg === "--kind" ? options[++i] : arg.slice("--kind=".length);
			if (!next || !isAdoptableKind(next)) return failure("usage", `--kind must be one of ${ADOPTION_KINDS.join(", ")}`);
			filter = next;
		} else if (arg === "--project" || arg === "--user") {
			if (scope) return failure("flag_conflict", "choose one destination scope");
			scope = arg === "--project" ? "project" : "user";
		} else if (arg === "--yes" || arg === "-y") yes = true;
		else if (arg === "--dry-run") dryRun = true;
		else if (arg === "--verbose") verbose = true;
		else if (arg !== "--json")
			return arg.startsWith("-")
				? failure("unknown_flag", `unknown flag: ${arg}`)
				: failure("usage", `unexpected argument: ${arg}`);
	}
	const report = await detectInteropAgents({ inventory: true });
	const inventory = report.agents.find((a) => a.kind === kind.id)?.inventory;
	if (!inventory) return failure("not_found", "inventory is unknown", 1);
	const plan = planInteropAdoption({
		host: kind.id,
		inventory,
		...(scope ? { scope } : {}),
		...(filter ? { kind: filter } : {}),
	});
	const offered = plan.entries.filter((e) => e.action === "install");
	const context = interopContext(offered);
	const interactive = !dryRun && !yes && offered.length && process.stdin.isTTY && (json || process.stdout.isTTY);
	const output = json ? process.stderr : process.stdout;
	if (!json || interactive) {
		if (context) output.write(`Estimated context: ${context}.\n`);
		output.write(`${safe(renderInteropAdoptionPlan(plan, { verbose }))}\n`);
		if (inventory.diagnostics.length) output.write(`Not inventoried:\n${inventory.diagnostics.map(safe).join("\n")}\n`);
	}
	const approved: Entry[] = [];
	if (interactive) {
		const rl = createInterface({ input: process.stdin, output });
		try {
			const text = offered.filter((e) => !requiresSeparateReview(e));
			if (text.length && (await askYesNo(rl, `Install text resources (${text.length})?`, false))) approved.push(...text);
			for (const entry of offered.filter(requiresSeparateReview)) {
				output.write(`${safe(renderInteropAdoptionPlan({ ...plan, entries: [entry] }))}\n`);
				if (await askYesNo(rl, "Install this item?", false)) approved.push(entry);
			}
		} finally {
			rl.close();
		}
	}
	const installed: string[] = [];
	const diagnostics: string[] = [];
	if (!dryRun && offered.length) {
		if (!yes && !approved.length) diagnostics.push("Approval required; nothing installed.");
		for (const entry of yes ? offered : approved) {
			const result = applyInteropAdoption({ ...plan, entries: [entry] }, true);
			installed.push(...result.installed);
			diagnostics.push(...result.diagnostics);
		}
	}
	if (json)
		process.stdout.write(
			`${JSON.stringify({ version: 1, host: plan.host, scope: plan.scope, dryRun, entries: plan.entries.map(publicEntry), context, unknown: inventory.diagnostics, installed, diagnostics })}\n`,
		);
	else for (const id of installed) process.stdout.write(`Installed ${safe(id)}\n`);
	for (const message of diagnostics) process.stderr.write(`${safe(message)}\n`);
	return diagnostics.length ? 1 : 0;
}
