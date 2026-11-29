// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { type ReportCliDeps, runReport } from "../../src/cli/report.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import type { ReportCommandRunner } from "../../src/domains/report/index.js";
import { CURRENT_SESSION_FORMAT_VERSION, cwdHash } from "../../src/engine/session.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

const HAPPENED = "The footer flickered on every keystroke while a long turn streamed tool output.";

function scratch() {
	const dir = mkdtempSync(join(tmpdir(), "report-cli-"));
	const bodyFile = join(dir, "p.md");
	writeFileSync(bodyFile, HAPPENED);
	const calls: Array<{ file: string; args: string[] }> = [];
	const run: ReportCommandRunner = async (file, args) => {
		calls.push({ file, args: [...args] });
		const reply = (stdout: string) => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
		if (file === "git") return { exitCode: 1, stdout: "", stderr: "not a repository", timedOut: false };
		if (args[0] === "auth") return reply("");
		if (args.includes("user")) return reply("octo\n");
		if (args.includes("search/issues")) return reply("[]");
		if (args.some((arg) => arg.endsWith("releases/latest"))) return reply("v0.0.1\n");
		if (args[0] === "issue" && args[1] === "create") return reply("https://github.com/PanStudio/pancode/issues/452\n");
		return { exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
	};
	let out = "";
	let err = "";
	const deps: ReportCliDeps = {
		run,
		findGh: () => "/usr/bin/gh",
		browserAvailable: () => false,
		open: () => false,
		env: {},
		interactive: false,
		stdout: (text) => {
			out += text;
		},
		stderr: (text) => {
			err += text;
		},
		cwd: dir,
		stateDir: join(dir, "state"),
		identitySettings: {},
		changelog: null,
	};
	return { bodyFile, calls, deps, output: () => ({ out, err }) };
}

const compose = (bodyFile: string) => ["bug", "--title", "fix: x fails on y", "--body-file", bodyFile];

function assertSentIssue(output: string): void {
	const line = output.split(/\r?\n/u).find((line) => line.startsWith("Sent: "));
	ok(line, output);
	const url = new URL(line.slice("Sent: ".length));
	strictEqual(url.protocol, "https:");
	strictEqual(url.host, "github.com");
	strictEqual(url.pathname, "/PanStudio/pancode/issues/452");
	strictEqual(url.username, "");
	strictEqual(url.password, "");
	strictEqual(url.search, "");
	strictEqual(url.hash, "");
}

test("a dry run prints the whole preview, exits 0 and asks gh nothing", async () => {
	const { bodyFile, calls, deps, output } = scratch();
	strictEqual(await runReport([...compose(bodyFile), "--dry-run"], deps), 0);
	deepStrictEqual(
		calls.filter((call) => call.file !== "git"),
		[],
	);
	const { out } = output();
	ok(out.includes("Public, posted from your gh account to github.com/PanStudio/pancode"));
	ok(out.includes("fix: x fails on y"));
	ok(out.includes(HAPPENED));
	ok(out.includes("Sending will, in this order:"));

	const json = scratch();
	strictEqual(await runReport([...compose(json.bodyFile), "--dry-run", "--json"], json.deps), 0);
	const parsed = JSON.parse(json.output().out) as { rendered: { body: string } };
	const plain = scratch();
	await runReport([...compose(plain.bodyFile), "--dry-run"], plain.deps);
	const body = parsed.rendered.body.replace(/rpt_[0-9A-Z]{26}/u, "<id>");
	ok(
		plain
			.output()
			.out.replace(/rpt_[0-9A-Z]{26}/u, "<id>")
			.includes(body),
	);
});

test("outside a terminal without --yes nothing is sent and the exit names --yes", async () => {
	const { bodyFile, calls, deps, output } = scratch();
	strictEqual(await runReport(compose(bodyFile), deps), 2);
	ok(output().err.includes("--yes"));
	strictEqual(calls.filter((call) => call.args[0] === "issue").length, 0);
});

test("the preview before consent asks gh nothing, not even auth status", async () => {
	const { bodyFile, calls, deps, output } = scratch();
	strictEqual(await runReport(compose(bodyFile), deps), 2);
	ok(output().out.includes("fix: x fails on y"));
	deepStrictEqual(
		calls.filter((call) => call.file !== "git"),
		[],
	);
});

test("--yes with a signed-in gh files the issue once and status lists it", async () => {
	const { bodyFile, calls, deps, output } = scratch();
	strictEqual(await runReport([...compose(bodyFile), "--yes"], deps), 0);
	strictEqual(calls.filter((call) => call.args[0] === "issue" && call.args[1] === "create").length, 1);
	assertSentIssue(output().out);
	strictEqual(await runReport(["status"], deps), 0);
	ok(
		/rpt_[0-9A-Z]{26}\s+sent\s+bug\s+fix: x fails on y\s+https:\/\/github\.com\/PanStudio\/pancode\/issues\/452/u.test(
			output().out,
		),
	);
});

test("report status, show and sweep ask gh nothing; status --refresh does", async () => {
	const { bodyFile, calls, deps, output } = scratch();
	strictEqual(await runReport([...compose(bodyFile), "--yes"], deps), 0);
	const gh = () => calls.filter((call) => call.file !== "git");
	calls.length = 0;

	const before = output().out.length;
	strictEqual(await runReport(["status", "--json"], deps), 0);
	const rows = JSON.parse(output().out.slice(before)) as { reports: Array<{ id: string }> };
	const id = rows.reports[0]?.id ?? "";
	strictEqual(await runReport(["status"], deps), 0);
	ok(output().out.includes("pancode report status --refresh asks GitHub through gh"), output().out);
	strictEqual(await runReport(["show", id], deps), 0);
	const swept = output().out.length;
	strictEqual(await runReport(["sweep", "--json"], deps), 0);
	deepStrictEqual(JSON.parse(output().out.slice(swept)), { version: 1, bundles: [] });
	deepStrictEqual(gh(), []);

	strictEqual(await runReport(["status", "--refresh"], deps), 0);
	ok(
		gh().some((call) => call.args[0] === "issue" && call.args[1] === "view" && call.args[2] === "452"),
		JSON.stringify(gh()),
	);

	strictEqual(await runReport(["sweep", "--bogus"], deps), 2);
	ok(output().err.includes("pancode report sweep: unknown flag: --bogus\nsee: pancode report sweep --help\n"));
});

test("the editor opens the draft inside the reports drafts directory, never the shared temp dir", async () => {
	const { deps, output } = scratch();
	const record = join(deps.cwd ?? "", "editor-path");
	deps.interactive = true;
	deps.env = { EDITOR: `f() { printf %s "$1" > '${record}'; exit 3; }; f` };
	strictEqual(await runReport(["bug", "--title", "fix: x fails on y"], deps), 2);
	ok(output().err.includes("external editor exited with code 3"));
	const opened = readFileSync(record, "utf8");
	strictEqual(dirname(opened), join(deps.stateDir ?? "", "reports", "drafts"));
	strictEqual(existsSync(opened), false);
});

test("report --last ignores a newer unreadable session and picks the latest readable one", async () => {
	const isolated = await isolatePancodeEnv("report-cli-unreadable-");
	try {
		const { bodyFile, deps, output } = scratch();
		const cwd = isolated.dir;
		deps.cwd = cwd;
		deps.stateDir = pancodeStateDir();
		const bucket = join(pancodeStateDir(), "sessions", cwdHash(cwd));
		const goodDir = join(bucket, "good-report-session");
		const badDir = join(bucket, "bad-report-session");
		mkdirSync(goodDir, { recursive: true });
		mkdirSync(badDir, { recursive: true });
		writeFileSync(
			join(goodDir, "meta.json"),
			JSON.stringify({
				id: "good-report-session",
				cwd,
				cwdHash: cwdHash(cwd),
				createdAt: "2026-11-28T10:00:00.000Z",
				endedAt: "2026-11-28T10:05:00.000Z",
				model: "gpt-6-luna",
				connection: "openai-codex",
				pancodeVersion: "0.9.2",
				piMonoVersion: "1.5.2",
				platform: "linux",
				nodeVersion: process.version,
				sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
			}),
		);
		writeFileSync(
			join(goodDir, "current.jsonl"),
			`${JSON.stringify({ type: "session", version: CURRENT_SESSION_FORMAT_VERSION, id: "good-report-session", timestamp: "2026-11-28T10:00:00.000Z", cwd })}\n`,
		);
		writeFileSync(
			join(badDir, "meta.json"),
			JSON.stringify({
				id: "bad-report-session",
				cwd,
				cwdHash: cwdHash(cwd),
				createdAt: "2026-11-28T11:00:00.000Z",
				endedAt: "2026-11-28T11:05:00.000Z",
				model: "bad-model",
				connection: "bad-conn",
				pancodeVersion: "0.9.1",
				piMonoVersion: "1.5.2",
				platform: "linux",
				nodeVersion: process.version,
				sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
			}),
		);
		writeFileSync(
			join(badDir, "current.jsonl"),
			`${JSON.stringify({ kind: "modelChange", turnId: "m1", parentTurnId: null, timestamp: "2026-11-28T11:00:00.000Z", provider: "p", modelId: "m", target: "old" })}\n`,
		);
		strictEqual(await runReport([...compose(bodyFile), "--last", "--dry-run", "--json"], deps), 0, output().err);
		const parsed = JSON.parse(output().out) as { rendered: { body: string } };
		ok(parsed.rendered.body.includes("gpt-6-luna"), parsed.rendered.body);
		strictEqual(parsed.rendered.body.includes("bad-model"), false);
	} finally {
		isolated.restore();
	}
});
