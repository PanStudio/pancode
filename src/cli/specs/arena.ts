// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["arena"],
	summary: "give 2 to 4 models one task, vote blind on what each built and keep the best on a branch",
	hidden: false,
	usage:
		'arena "<task>" --coder <connection/model> ... [--rounds <n>] [--pick vote|judge|check|none] [--without <unit>] [--check <id> --metric <key> --direction min|max] [--gate <id> ...] [--max-time <duration>] [--max-cost-usd <usd>] [--json]',
	effects: ["model", "write-local"],
	exit: { codes: [0, 1, 2, 4, 124, 129, 130, 143] },
	longRunning: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["arena", "vote"],
		summary: "pick a round's winner before you know who built what",
		hidden: false,
		usage: "arena vote <id> A|B|C|D|tie|none [--round <n>] [--json]",
	}),
	defineCommandSpec({
		path: ["arena", "standings"],
		summary: "rank the coders by the rounds they won in this repository",
		hidden: false,
		usage: "arena standings [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["arena", "list"],
		summary: "list this repository's arenas",
		hidden: false,
		usage: "arena list [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["arena", "show"],
		summary: "show an arena's rounds, what was kept and where the result is",
		hidden: false,
		usage: "arena show <id> [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["arena", "resume"],
		summary: "go on with an arena that stopped early",
		hidden: false,
		usage: "arena resume <id> [--max-time <duration>] [--max-cost-usd <usd>] [--json]",
		effects: ["model", "write-local"],
		longRunning: true,
	}),
] as const;

export const notes = `Every coder starts from your last commit and works in its own copy; your checkout is never touched.
You see the changes as A, B, C and D, and who built which only after your vote. The winner is a branch you can merge.

  --coder         a model that takes part; give it 2 to 4 times
  --pick          who picks the winner: you (vote, the default), a judge model, or a check that prints a number;
                  none only compares how often each coder passed its --gate, and what a run took
  --without       find out whether a rule or a skill helps: each of 8 rounds runs one coder with it and one without it.
                  Name a section (PANCODE.md#tests), a rule file without paths (.pancode/rules/style.md) or skill:<name>,
                  and a --gate; --coder is given once, or left out for the coder agent's own model
  --check, --metric, --direction
                  with --pick check: the check to run, the key of its number, and which way is better
  --gate          a check every change must pass to win; checks are declared in .pancode/verifiers.yaml
  --max-time, --max-cost-usd
                  stop the arena at a time (exit 124) or an amount spent (exit 4); resume goes on

example:
  pancode arena "Speed up the CSV parser" --coder openai/gpt-5.5 --coder anthropic/claude-opus-5-6 --gate tests
  pancode arena "Add a --json flag to the export command" --without PANCODE.md#tests --gate tests --max-cost-usd 10
`;
