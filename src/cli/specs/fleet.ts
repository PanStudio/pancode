// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["fleet"],
	summary: "run playbooks on the fleet; inspect, verify, land, stop, or cancel runs; admission control",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["fleet", "admission"],
		summary: "show the dispatch admission gate, or drain or open it",
		hidden: false,
		usage: "fleet admission [status|drain|open] [--json]",
	}),
	defineCommandSpec({
		path: ["fleet", "cancel"],
		summary: "cancel one running worker run, or a whole fleet root, from any terminal",
		hidden: false,
		usage: "fleet cancel <runId|fleetRootId> [--json] [--reason <text>]",
		exit: { codes: [0, 1, 2, 75] },
	}),
	defineCommandSpec({
		path: ["fleet", "capacity"],
		summary: "say from cached observations whether a workload would fit, without starting it",
		hidden: false,
		usage:
			"fleet capacity [--workers <n>] [--disk <size>] [--memory <size>] [--cpus <n>] [--gpus <n>] [--vram <size>] [--path <dir>] [--host <id>] [--route <connection/model>] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["fleet", "code-steps"],
		summary: "list the deterministic code steps one fleet root ran",
		hidden: false,
		usage: "fleet code-steps <rootId> [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["fleet", "decisions"],
		summary: "emit a bounded window of sealed review and compete gate verdicts",
		hidden: false,
		usage: "fleet decisions --json [--all]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["fleet", "events"],
		summary: "print a fleet run's live event journal",
		hidden: false,
		usage: "fleet events <fleetRootId> [--follow] [--json] [--all]",
		effects: ["read"],
		longRunning: true,
	}),
	defineCommandSpec({
		path: ["fleet", "land"],
		summary: "list, preview or land task branches finished runs kept",
		hidden: false,
		usage: "fleet land [<run>] [options]",
	}),
	defineCommandSpec({
		path: ["fleet", "list"],
		summary: "list this project's fleet roots, newest first, with each one's state",
		hidden: false,
		usage: "fleet list [--all-projects] [--limit N] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["fleet", "hosts"],
		summary: "manage SSH worker hosts and project verification",
		hidden: false,
		usage: "fleet hosts setup|add|discover|install|programs|list|remove|test",
	}),
	defineCommandSpec({
		path: ["fleet", "hosts", "add"],
		summary: "",
		hidden: false,
		usage:
			"fleet hosts add <id> --host <SSH alias or address> [--user <name>] [--port <number>] [--identity-file <path>] [--entry <worker command>] [--version-command <command>] [--labels <comma-separated labels>] [--max-workers <number>] [--test] [--record]",
	}),
	defineCommandSpec({
		path: ["fleet", "hosts", "discover"],
		summary: "list your own computers from Tailscale and SSH config",
		hidden: false,
		usage: "fleet hosts discover [--json]",
	}),
	defineCommandSpec({
		path: ["fleet", "hosts", "install"],
		summary: "preview a user-level install of this exact client; --yes executes",
		hidden: false,
		usage: "fleet hosts install <id> [--yes]",
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["fleet", "hosts", "list"],
		summary: "show recorded readiness for this project and check age",
		hidden: false,
		usage: "fleet hosts list [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["fleet", "hosts", "remove"],
		summary: "remove a host without deleting remote files",
		hidden: false,
		usage: "fleet hosts remove <id>",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["fleet", "hosts", "setup"],
		summary:
			"add the host when --host is given, install this exact build when the host lacks it (preview without --yes), and record the check",
		hidden: false,
		usage: "fleet hosts setup <id> | --all [--host <SSH alias or address> [add flags]] [--yes]",
	}),
	defineCommandSpec({
		path: ["fleet", "hosts", "test"],
		summary: "probe without remote writes; --record updates local eligibility",
		hidden: false,
		usage: "fleet hosts test <id> [--record] [--json]",
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["fleet", "hosts", "programs", "install"],
		summary:
			"preview a user-level remote install of asciinema, copilot-sdk or claude-sdk pinned by the host's PanCode; --yes executes",
		hidden: false,
		usage: "fleet hosts programs install <id> <program> [--yes]",
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["fleet", "run"],
		summary: "preflight and execute a playbook",
		hidden: false,
		usage:
			"fleet run <playbook> [task] [--var k=v ...] [--resume <runId>] [--output-format text|json|stream-json] [--cwd <dir>] [--timeout <duration>] [--max-cost-usd <usd>] [--route <role=target> ...] [--detach]",
		effects: ["read", "write-local", "network", "model"],
		outputs: [
			{ format: "text" },
			{ format: "json", schema: "fleet-result" },
			{ format: "stream-json", schema: "fleet-result" },
		],
		exit: { codes: [0, 1, 2, 4, 124, 129, 130, 141, 143] },
		longRunning: true,
		successMeans: "allChildrenPassed",
	}),
	defineCommandSpec({
		path: ["fleet", "status"],
		summary: "show running, retrying, and total dispatch state",
		hidden: false,
		usage: "fleet status [--json] [--all]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["fleet", "stop"],
		summary: "stop a fleet root so it stays resumable with fleet run --resume",
		hidden: false,
		usage: "fleet stop <fleetRootId> [--json] [--reason <text>]",
		exit: { codes: [0, 1, 2, 75] },
	}),
	defineCommandSpec({
		path: ["fleet", "transfer"],
		summary: "copy a file or directory between this machine and a host, or host to host directly",
		hidden: false,
		usage: "fleet transfer <from> <to> [--json]",
	}),
	defineCommandSpec({
		path: ["fleet", "verify"],
		summary: "re-verify one run's sealed scope now and print its trust state",
		hidden: false,
		usage: "fleet verify <runId|fleetRootId> [--json] [--exit-code]",
		exit: { codes: [0, 1, 2, 75], exitCodeMap: { verified: 0, failed: 1, unavailable: 1, pending: 75 } },
	}),
	defineCommandSpec({
		path: ["fleet", "view"],
		summary: "read one run's ledger entry, event journal, and run record, or list a fleet root's steps",
		hidden: false,
		usage:
			"fleet view <runId|fleetRootId|ledgerId[:collectiveId]> [--collective [<collectiveId>]] [--follow | --json] [--all]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["fleet", "wait"],
		summary: "wait for a fleet root to seal and print its fleet result",
		hidden: false,
		usage: "fleet wait <fleetRootId> [--timeout <duration>] [--json]",
		effects: ["read"],
		outputs: [{ format: "text" }, { format: "json", schema: "fleet-result" }],
		exit: { codes: [0, 1, 2, 4, 75, 124, 129, 130, 141, 143] },
		longRunning: true,
		successMeans: "allChildrenPassed",
	}),
] as const;

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{
		path: ["fleet", "land"],
		flags: [
			{ name: "--yes", value: "boolean" },
			{ name: "--squash", value: "boolean", conflicts: ["--discard"] },
			{ name: "--message", value: "string", conflicts: ["--discard"] },
			{ name: "--keep", value: "boolean", conflicts: ["--discard"] },
			{ name: "--discard", value: "boolean", conflicts: ["--squash", "--message", "--keep", "--json"] },
			{ name: "--plan", value: "string" },
			{ name: "--json", value: "boolean", conflicts: ["--discard"] },
		],
	},
];
