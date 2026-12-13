// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createInterface } from "node:readline/promises";
import {
	ADOPTION_KINDS,
	adoptionSuccess,
	applyInteropAdoption,
	detectInteropAgents,
	INTEROP_AGENT_KINDS,
	type InteropAdoptionPlan,
	interopContext,
	isAdoptableKind,
	planInteropAdoption,
	publicMcpServer,
	renderInteropAdoptionPlan,
	requiresSeparateReview,
} from "../domains/interop/index.js";
import { sanitizeMultilineDisplayText } from "../lib/call-target/call-target.js";
import { askYesNo } from "./ask.js";
import { runInteropInspect } from "./interop-inspect.js";
import { parseCommandFlags } from "./lib/flags.js";
import { writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";
import { leaves as interopLeaves } from "./specs/interop.js";

const inspectLeaf = interopLeaves.find((leaf) => leaf.path.join(" ") === "interop inspect");
const inspectSub = (inspectLeaf?.usage ?? "interop inspect").replace(/^interop /u, "");
const inspectLine = `  ${inspectSub.padEnd(30)}${inspectLeaf?.summary ?? ""}`;

const HELP = `pancode interop <subcommand>

${inspectLine}
  adopt <host> [--kind skill|agent|prompt|plugin|mcp|hook|instructions]
               [--project|--user] [--yes|-y] [--dry-run] [--verbose] [--json]

Review one agent's resources. --verbose lists each skip. --json asks on stderr.
Hooks, MCP servers, handbooks and repository content need individual approval or an explicit --kind with --yes.
To connect a delegation peer, run pancode configure --interop.
`;

type Entry = InteropAdoptionPlan["entries"][number];
const safe = (text: string) => sanitizeMultilineDisplayText(text, true).text;

function publicEntry(value: Entry) {
	const { files: _files, alternatives: _alternatives, replacement: _replacement, server, ...entry } = value;
	return server ? { ...entry, server: publicMcpServer(server) } : entry;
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
	const flag = { kind: "boolean" } as const;
	const parsed = parseCommandFlags(options, {
		kind: { kind: "value" },
		user: flag,
		project: flag,
		yes: { ...flag, short: "y" },
		"dry-run": flag,
		verbose: flag,
		json: flag,
	});
	if (!parsed.ok) return failure(parsed.slug, parsed.message);
	if (parsed.positional.length) return failure("usage", `unexpected argument: ${parsed.positional[0]}`);
	const { kind: filter, user, project, yes, verbose = false, "dry-run": dryRun = false } = parsed.flags;
	if (user && project) return failure("flag_conflict", "choose one destination scope");
	if (filter !== undefined && !isAdoptableKind(filter))
		return failure("usage", `--kind must be one of ${ADOPTION_KINDS.join(", ")}`);
	const scope = project ? "project" : "user";
	const report = await detectInteropAgents({ inventory: true });
	const inventory = report.agents.find((a) => a.kind === kind.id)?.inventory;
	if (!inventory) return failure("not_found", "inventory is unknown", 1);
	const plan = planInteropAdoption({
		host: kind.id,
		inventory,
		scope,
		...(filter ? { kind: filter } : {}),
	});
	if (yes && !filter) {
		for (const entry of plan.entries) {
			// Repository content is someone else's writing: like hooks and servers it needs its own yes.
			if (entry.action !== "install" || (!requiresSeparateReview(entry) && entry.item.scope !== "project")) continue;
			entry.action = "skip";
			entry.reason = `Needs its own yes. Review with pancode interop adopt ${kind.id} --kind ${entry.item.kind}${project ? " --project" : ""}.`;
		}
	}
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
			if (!json && result.installed.length) output.write(`${adoptionSuccess(kind.id, entry)}\n`);
			installed.push(...result.installed);
			diagnostics.push(...result.diagnostics);
		}
	}
	if (json)
		process.stdout.write(
			`${JSON.stringify({ version: 1, host: plan.host, scope: plan.scope, dryRun, entries: plan.entries.map(publicEntry), context, unknown: inventory.diagnostics, installed, diagnostics })}\n`,
		);
	for (const message of diagnostics) process.stderr.write(`${safe(message)}\n`);
	return diagnostics.length ? 1 : 0;
}
