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

	const run = (
		pick: (labels: string[], headings: string[][]) => string,
		extra: Partial<{ text: (opts: TextPromptOptions) => Promise<TextResult>; chdir: (dir: string) => void }> = {},
	) => {
		let dir: string | null = null;
		const headings: string[][] = [];
		return confirmStartupWorkspace(fakeHome, {
			afterSetup: true,
			home: fakeHome,
			canSelect: () => true,
			select: async <T>(options: SelectOptions<T>): Promise<SelectResult<T>> => {
				headings.push(typeof options.heading === "string" ? [options.heading] : [...(options.heading ?? [])]);
				const labels = options.choices.map((c) => c.label);
				const target = pick(labels, headings);
				const match = options.choices.find((c) => c.label.includes(target));
				ok(match, `expected ${target} in ${JSON.stringify(labels)}`);
				return { kind: "selected", value: match.value };
			},
			chdir:
				extra.chdir ??
				((d) => {
					dir = d;
				}),
			...(extra.text ? { text: extra.text } : {}),
		}).then((accepted) => ({ accepted, dir, headings }));
	};

	const picked = await run(() => "~/projects/alpha");
	strictEqual(picked.accepted, true);
	strictEqual(picked.dir, realpathSync(discovered));

	const entered = await run(() => "Enter an existing", {
		text: async (opts) => {
			ok(opts.validate?.("~") !== null, "home itself must be rejected");
			strictEqual(opts.validate?.("~/other-repo"), null);
			return { kind: "value", value: "~/other-repo" };
		},
	});
	strictEqual(entered.accepted, true);
	strictEqual(entered.dir, realpathSync(manual));

	const expectedCreated = path.join(fakeHome, "projects", "fresh-app");
	const created = await run(() => "Create a new", {
		text: async (opts) => {
			ok(opts.validate?.("/etc/pancode-nope") !== null, "system folder must be rejected");
			strictEqual(opts.validate?.("~/projects/fresh-app"), null);
			return { kind: "value", value: "~/projects/fresh-app" };
		},
	});
	strictEqual(created.accepted, true);
	strictEqual(existsSync(expectedCreated), true);
	strictEqual(created.dir, realpathSync(expectedCreated));

	const exited = await run(() => "Exit for now");
	strictEqual(exited.accepted, false);
	strictEqual(exited.dir, null);

	const recovered = await run((_, headings) => (headings.length === 1 ? "~/projects/alpha" : "Exit for now"), {
		chdir: () => {
			throw new Error("EACCES: permission denied");
		},
	});
	strictEqual(recovered.accepted, false);
	strictEqual(recovered.headings.length, 2);
	ok(recovered.headings[1]?.some((line) => line.includes("EACCES: permission denied")));
});
