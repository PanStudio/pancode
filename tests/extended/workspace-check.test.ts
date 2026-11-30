// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { SelectOptions, SelectResult, TextPromptOptions, TextResult } from "../../src/cli/select.js";
import { confirmStartupWorkspace, workspaceConcern } from "../../src/cli/workspace-check.js";

test("home and system scope require confirmation; project and scratch folders open directly", () => {
	const home = "/home/researcher";
	strictEqual(workspaceConcern(home, home), "home");
	for (const cwd of ["/", "/home", "/etc", "/etc/ssh", "/usr/bin", "/var/log", "/proc", "/tmp", "/System/Library"])
		strictEqual(workspaceConcern(cwd, home), "system", cwd);
	for (const cwd of [
		"/home/researcher/project",
		"/tmp/project",
		"/var/tmp/project",
		"/var/folders/ab/project",
		"/opt/project",
		"/srv/project",
		"/usr/local/src/project",
		"/etc-project",
	])
		strictEqual(workspaceConcern(cwd, home), null, cwd);
});

test("macOS names /etc, /tmp and /var by their canonical /private paths, and they keep their concern", () => {
	const home = "/Users/researcher";
	for (const cwd of [
		"/private",
		"/private/etc",
		"/private/etc/ssh",
		"/private/var/log",
		"/private/tmp",
		"/private/var/tmp",
	])
		strictEqual(workspaceConcern(cwd, home), "system", cwd);
	for (const cwd of [
		"/private/tmp/project",
		"/private/var/tmp/project",
		"/private/var/folders/ab/T/project",
		"/private/etcetera",
	])
		strictEqual(workspaceConcern(cwd, home), null, cwd);
});

test("noninteractive home startup exits before the orchestrator, including through a symlink", (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "pancode-workspace-check-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const alias = path.join(root, "home-link");
	symlinkSync(homedir(), alias);
	const moduleUrl = new URL("../../src/cli/pancode.ts", import.meta.url).href;
	for (const cwd of [homedir(), alias]) {
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"--input-type=module",
				"-e",
				`
			const { runPancodeCommand } = await import(${JSON.stringify(moduleUrl)});
			process.chdir(${JSON.stringify(cwd)});
			const code = await runPancodeCommand({}, { bootOrchestrator: async () => { throw new Error("BOOT MUST NOT RUN"); } });
			process.exitCode = code;
		`,
			],
			{ cwd: process.cwd(), encoding: "utf8", env: { ...process.env, PANCODE_INTERACTIVE: "0" } },
		);
		strictEqual(result.status, 1, result.stderr);
		strictEqual(result.stderr.includes("This is your home folder"), true, result.stderr);
		strictEqual(result.stderr.includes("BOOT MUST NOT RUN"), false, result.stderr);
	}
});

test("after setup from home, offers discovered projects, path entry and folder creation instead of forcing exit", async (t) => {
	const fakeHome = realpathSync(mkdtempSync(path.join(tmpdir(), "pancode-after-setup-home-")));
	t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
	const discovered = path.join(fakeHome, "projects", "alpha");
	mkdirSync(path.join(discovered, ".git"), { recursive: true });
	const manual = path.join(fakeHome, "other-repo");
	mkdirSync(manual, { recursive: true });
	writeFileSync(path.join(manual, "package.json"), "{}");

	// 1. Picking a discovered project folder switches cwd to it and continues startup.
	let pickedDir: string | null = null;
	const seenChoices: string[] = [];
	const okPicked = await confirmStartupWorkspace(fakeHome, {
		afterSetup: true,
		home: fakeHome,
		canSelect: () => true,
		select: async <T>(options: SelectOptions<T>): Promise<SelectResult<T>> => {
			for (const choice of options.choices) seenChoices.push(choice.label);
			const match = options.choices.find((choice) => choice.label === "~/projects/alpha");
			ok(match, `expected ~/projects/alpha in ${JSON.stringify(seenChoices)}`);
			return { kind: "selected", value: match.value };
		},
		chdir: (dir) => {
			pickedDir = dir;
		},
	});
	strictEqual(okPicked, true);
	strictEqual(pickedDir, realpathSync(discovered));

	// 2. Entering an existing path rejects home itself, then accepts a valid folder and chdirs to it.
	let enteredDir: string | null = null;
	const okEntered = await confirmStartupWorkspace(fakeHome, {
		afterSetup: true,
		home: fakeHome,
		canSelect: () => true,
		select: async <T>(options: SelectOptions<T>): Promise<SelectResult<T>> => {
			const choice = options.choices.find((c) => c.label.includes("Enter an existing"));
			ok(choice);
			return { kind: "selected", value: choice.value };
		},
		text: async (options: TextPromptOptions): Promise<TextResult> => {
			ok(options.validate?.("~") !== null, "home itself must be rejected");
			strictEqual(options.validate?.("~/other-repo"), null);
			return { kind: "value", value: "~/other-repo" };
		},
		chdir: (dir) => {
			enteredDir = dir;
		},
	});
	strictEqual(okEntered, true);
	strictEqual(enteredDir, realpathSync(manual));

	// 3. Creating a new project folder makes it on disk, rejects system paths, and chdirs into it.
	let createdDir: string | null = null;
	const expectedCreated = path.join(fakeHome, "projects", "fresh-app");
	const okCreated = await confirmStartupWorkspace(fakeHome, {
		afterSetup: true,
		home: fakeHome,
		canSelect: () => true,
		select: async <T>(options: SelectOptions<T>): Promise<SelectResult<T>> => {
			const choice = options.choices.find((c) => c.label.includes("Create a new"));
			ok(choice);
			return { kind: "selected", value: choice.value };
		},
		text: async (options: TextPromptOptions): Promise<TextResult> => {
			ok(options.validate?.("/etc/pancode-nope") !== null, "system folder must be rejected");
			strictEqual(options.validate?.("~/projects/fresh-app"), null);
			return { kind: "value", value: "~/projects/fresh-app" };
		},
		chdir: (dir) => {
			createdDir = dir;
		},
	});
	strictEqual(okCreated, true);
	strictEqual(existsSync(expectedCreated), true);
	strictEqual(createdDir, realpathSync(expectedCreated));

	// 4. Choosing Exit for now returns false without changing cwd.
	let exitChdir = false;
	const exited = await confirmStartupWorkspace(fakeHome, {
		afterSetup: true,
		home: fakeHome,
		canSelect: () => true,
		select: async <T>(options: SelectOptions<T>): Promise<SelectResult<T>> => {
			const choice = options.choices.find((c) => c.label === "Exit for now");
			ok(choice);
			return { kind: "selected", value: choice.value };
		},
		chdir: () => {
			exitChdir = true;
		},
	});
	strictEqual(exited, false);
	strictEqual(exitChdir, false);

	// 5. A chdir error returns to the picker with the error message instead of crashing setup.
	const headings: string[][] = [];
	let attempts = 0;
	const recovered = await confirmStartupWorkspace(fakeHome, {
		afterSetup: true,
		home: fakeHome,
		canSelect: () => true,
		select: async <T>(options: SelectOptions<T>): Promise<SelectResult<T>> => {
			headings.push(typeof options.heading === "string" ? [options.heading] : [...(options.heading ?? [])]);
			attempts += 1;
			const choice = options.choices.find((c) =>
				attempts === 1 ? c.label === "~/projects/alpha" : c.label === "Exit for now",
			);
			ok(choice);
			return { kind: "selected", value: choice.value };
		},
		chdir: () => {
			throw new Error("EACCES: permission denied");
		},
	});
	strictEqual(recovered, false);
	strictEqual(attempts, 2);
	ok(
		headings[1]?.some((line) => line.includes("EACCES: permission denied")),
		JSON.stringify(headings[1]),
	);
});
