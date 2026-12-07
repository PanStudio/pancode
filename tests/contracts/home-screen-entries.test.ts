// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildHomeEntries,
	type HomeEntry,
	type HomeScreenEligibilityInput,
	type HomeSection,
	homeScreenEligible,
} from "../../src/cli/home-entries.js";
import { runHomeScreen } from "../../src/cli/home-screen.js";
import {
	promptSelect,
	type SelectChoice,
	type SelectOptions,
	type SelectResult,
	type TextPromptOptions,
	type TextResult,
} from "../../src/cli/select.js";
import { expandFolderInput, validateFolderPath, workspaceConcern } from "../../src/cli/workspace-check.js";
import { cwdHash } from "../../src/core/cwd-hash.js";
import {
	APPROVED_WORKSPACE_ENV,
	consumeApprovedWorkspaceToken,
	issueApprovedWorkspaceToken,
} from "../../src/core/pane-host-socket.js";
import { isLauncherWindow } from "../../src/core/terminal-host.js";
import type { SessionMeta } from "../../src/domains/session/contract.js";
import {
	listRecentSessionWorkspaces,
	listSessionMetasForCwd,
	sessionForRealCwd,
} from "../../src/domains/session/history.js";
import { CURRENT_SESSION_FORMAT_VERSION } from "../../src/engine/session.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

const HOME = "/home/ada";
const PROJECT = "/home/ada/work/site";
const LAUNCHER_ENV = { TERM_PROGRAM: "PanTerm" };

function eligibility(overrides: Partial<HomeScreenEligibilityInput> = {}): HomeScreenEligibilityInput {
	return {
		headless: false,
		acp: false,
		terminalLease: true,
		canSelect: true,
		resume: false,
		setting: "auto",
		env: {},
		cwd: PROJECT,
		home: HOME,
		...overrides,
	};
}

test("isLauncherWindow: only PanCode's own window, never inside the pane host, editor terminals, or over SSH", () => {
	strictEqual(isLauncherWindow({}), false);
	strictEqual(isLauncherWindow({ TERM_PROGRAM: "PanTerm" }), true);
	strictEqual(isLauncherWindow({ TERM_PROGRAM: "WezTerm" }), false);
	strictEqual(isLauncherWindow({ TERM_PROGRAM: "PanTerm", SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" }), false);
	strictEqual(isLauncherWindow({ TERM_PROGRAM: "PanTerm", SSH_TTY: "/dev/pts/3" }), false);
	strictEqual(isLauncherWindow({ TERM_PROGRAM: "PanTerm", SSH_CLIENT: "10.0.0.1 5000 22" }), false);
	strictEqual(isLauncherWindow({ TERM_PROGRAM: "herdr", PANCODE_OUTER_TERMINAL: "PanTerm" }), false);
	strictEqual(isLauncherWindow({ TERM_PROGRAM: "PanTerm", HERDR_ENV: "1" }), false);
	strictEqual(isLauncherWindow({ TERM_PROGRAM: "PanTerm", ZED_TERM: "1" }), false);
	strictEqual(isLauncherWindow({ TERM_PROGRAM: "PanTerm", TERMINAL_EMULATOR: "JetBrains-JediTerm" }), false);
	strictEqual(isLauncherWindow({ TERM_PROGRAM: "vscode" }), false);
});

test("homeScreenEligible: a launcher window opens on it from any folder", () => {
	strictEqual(homeScreenEligible(eligibility({ env: LAUNCHER_ENV })), true);
	strictEqual(homeScreenEligible(eligibility({ env: LAUNCHER_ENV, cwd: HOME })), true);
});

test("homeScreenEligible: a plain terminal opens on it only in the home or a system folder", () => {
	strictEqual(homeScreenEligible(eligibility()), false);
	strictEqual(homeScreenEligible(eligibility({ cwd: HOME })), true);
	strictEqual(homeScreenEligible(eligibility({ cwd: "/etc" })), true);
	strictEqual(homeScreenEligible(eligibility({ cwd: "/" })), true);
});

test("homeScreenEligible: SSH counts as a plain terminal", () => {
	const env = { ...LAUNCHER_ENV, SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" };
	strictEqual(homeScreenEligible(eligibility({ env })), false);
	strictEqual(homeScreenEligible(eligibility({ env, cwd: HOME })), true);
});

test("homeScreenEligible: never inside PanCode's pane host, on resume, with the setting off, or without a terminal", () => {
	const paneEnv = { HERDR_ENV: "1", HERDR_SOCKET_PATH: `/run/user/1000/pancode-${"a".repeat(12)}.sock` };
	strictEqual(homeScreenEligible(eligibility({ env: paneEnv, cwd: HOME })), false);
	strictEqual(homeScreenEligible(eligibility({ env: LAUNCHER_ENV, resume: true })), false);
	strictEqual(homeScreenEligible(eligibility({ env: LAUNCHER_ENV, setting: "off" })), false);
	strictEqual(homeScreenEligible(eligibility({ cwd: HOME, setting: "off" })), false);
	strictEqual(homeScreenEligible(eligibility({ env: LAUNCHER_ENV, headless: true })), false);
	strictEqual(homeScreenEligible(eligibility({ env: LAUNCHER_ENV, acp: true })), false);
	strictEqual(homeScreenEligible(eligibility({ env: LAUNCHER_ENV, terminalLease: false })), false);
	strictEqual(homeScreenEligible(eligibility({ env: LAUNCHER_ENV, canSelect: false })), false);
});

function section(sections: HomeSection[], id: HomeSection["id"]): HomeEntry[] {
	return sections.find((item) => item.id === id)?.entries ?? [];
}

function meta(id: string, cwd: string, name?: string): SessionMeta {
	return {
		id,
		cwd,
		createdAt: "2026-12-01T00:00:00.000Z",
		...(name !== undefined ? { name } : {}),
	} as unknown as SessionMeta;
}

test("buildHomeEntries: six recent projects, gone and broad folders dropped, two sessions from each of the first three", () => {
	const gone = "/home/ada/gone";
	const dirs = Array.from({ length: 9 }, (_, index) => `/home/ada/p${index}`);
	const workspaces = [
		{ cwd: gone, sessions: 1, lastActivityAt: "2026-12-07T10:00:00.000Z" },
		{ cwd: HOME, sessions: 4, lastActivityAt: "2026-12-07T09:00:00.000Z" },
		{ cwd: "/etc", sessions: 1, lastActivityAt: "2026-12-07T08:30:00.000Z" },
		...dirs.map((cwd, index) => ({ cwd, sessions: index + 1, lastActivityAt: `2026-12-0${6 - (index % 5)}T00:00:00Z` })),
	];
	const asked: string[] = [];
	const sections = buildHomeEntries({
		cwd: HOME,
		home: HOME,
		sources: {
			workspaces: () => workspaces,
			folder: (dir) => (dir === gone ? null : dir),
			discover: () => {
				throw new Error("discovery runs only when no project was recorded");
			},
			sessionsForCwd: (cwd) => {
				asked.push(cwd);
				const tag = cwd.slice(-1);
				return [meta(`a1b2c3${tag}-named`, cwd, "fix sidebar"), meta(`f6a7b8${tag}-blank`, cwd, "  "), meta("x", cwd)];
			},
		},
	});
	deepStrictEqual(
		sections.map((item) => item.id),
		["projects", "resume", "start"],
	);
	const projects = section(sections, "projects");
	deepStrictEqual(
		projects.map((entry) => (entry.kind === "project" ? entry.dir : entry.kind)),
		dirs.slice(0, 6),
	);
	const first = projects[0];
	ok(first?.kind === "project");
	strictEqual(first.label, "p0");
	strictEqual(first.display, "~/p0");
	strictEqual(first.sessions, 1);
	deepStrictEqual(asked, dirs.slice(0, 3));
	const resume = section(sections, "resume");
	strictEqual(resume.length, 6);
	const [named, unnamed] = resume;
	ok(named?.kind === "resume" && unnamed?.kind === "resume");
	strictEqual(named.label, "fix sidebar");
	strictEqual(named.project, "p0");
	strictEqual(unnamed.label, "f6a7b80");
	strictEqual(unnamed.id, "f6a7b80-blank");
	ok(resume.every((entry) => entry.kind === "resume" && entry.id !== "x"));
});

test("buildHomeEntries: with no recorded project it offers discovered project folders and no resume section", () => {
	const sections = buildHomeEntries({
		cwd: HOME,
		home: HOME,
		sources: {
			workspaces: () => [],
			sessionsForCwd: () => [],
			discover: () =>
				Array.from({ length: 8 }, (_, index) => ({
					dir: `/home/ada/code/r${index}`,
					label: `~/code/r${index}`,
					hint: "git repository",
				})),
		},
	});
	deepStrictEqual(
		sections.map((item) => [item.id, item.title]),
		[
			["projects", "Projects"],
			["start", "Start"],
		],
	);
	const projects = section(sections, "projects");
	strictEqual(projects.length, 6);
	ok(projects[0]?.kind === "project");
	strictEqual(projects[0].sessions, null);
	strictEqual(projects[0].display, "~/code/r0");
	strictEqual(projects[0].hint, "git repository");
});

test("buildHomeEntries: the start actions, with the warning when starting in a broad folder", () => {
	const empty = { workspaces: () => [], discover: () => [], sessionsForCwd: () => [] };
	const atHome = section(buildHomeEntries({ cwd: HOME, home: HOME, sources: empty }), "start");
	deepStrictEqual(
		atHome.map((entry) => entry.kind),
		["open-folder", "new-project", "start-here"],
	);
	const here = atHome[2];
	ok(here?.kind === "start-here");
	strictEqual(here.dir, HOME);
	ok(here.hint.includes("your home folder"));
	ok(here.hint.includes("PanCode can read files"));
	const inProject = section(buildHomeEntries({ cwd: PROJECT, home: HOME, sources: empty }), "start")[2];
	ok(inProject?.kind === "start-here");
	strictEqual(inProject.hint, "new session in ~/work/site");
});

test("buildHomeEntries: reads recorded workspaces, symlink aliases, and resume metadata in one meta.json pass", async () => {
	const isolated = await isolatePancodeEnv("pancode-home-entries-");
	const root = mkdtempSync(join(tmpdir(), "pancode-home-entries-fs-"));
	try {
		const home = realpathSync(root);
		const project = join(home, "proj");
		mkdirSync(project);
		const linkTarget = join(home, "real-linked");
		mkdirSync(linkTarget);
		const linkAlias = join(home, "alias-linked");
		symlinkSync(linkTarget, linkAlias);
		const vanished = join(home, "vanished");
		for (const [cwd, id, name, endedAt] of [
			[project, "11111111-aaaa", "work on home", "2026-12-07T01:00:00.000Z"],
			[linkAlias, "44444444-dddd", "via symlink", null],
			[vanished, "22222222-bbbb", undefined, "2026-12-07T02:00:00.000Z"],
			[home, "33333333-cccc", undefined, "2026-12-07T03:00:00.000Z"],
		] as const) {
			const hash = cwdHash(cwd);
			const dir = join(isolated.dir, "state", "sessions", hash, id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "meta.json"),
				JSON.stringify({
					id,
					cwd,
					cwdHash: hash,
					createdAt: "2026-12-07T00:00:00.000Z",
					endedAt,
					pancodeVersion: "0.9.9-dev",
					sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
					...(name !== undefined ? { name } : {}),
				}),
			);
			// A corrupt transcript proves listing reads meta.json only and never parses current.jsonl.
			if (endedAt !== null) writeFileSync(join(dir, "current.jsonl"), "{not valid json\n");
		}
		// Empty subdir without meta.json is skipped cleanly without throwing.
		mkdirSync(join(isolated.dir, "state", "sessions", cwdHash(project), "no-meta-dir"), { recursive: true });

		const sections = buildHomeEntries({ cwd: home, home, sources: { discover: () => [] } });
		const projects = section(sections, "projects");
		deepStrictEqual(
			projects.map((entry) => (entry.kind === "project" ? [entry.dir, entry.display, entry.sessions] : entry.kind)),
			[
				[project, "~/proj", 1],
				[linkTarget, "~/real-linked", 1],
			],
		);
		const resume = section(sections, "resume");
		deepStrictEqual(
			resume.map((entry) => (entry.kind === "resume" ? [entry.id, entry.dir, entry.label, entry.project] : entry.kind)),
			[
				["11111111-aaaa", project, "work on home", "proj"],
				["44444444-dddd", linkTarget, "via symlink", "real-linked"],
			],
		);
		// Recorded symlink spelling lookup works when sources.workspaces is injected without preread sessions.
		const viaCustomWorkspaces = buildHomeEntries({
			cwd: home,
			home,
			sources: {
				workspaces: () => [{ cwd: linkAlias, sessions: 1, lastActivityAt: "2026-12-07T00:00:00.000Z" }],
				discover: () => [],
			},
		});
		deepStrictEqual(
			section(viaCustomWorkspaces, "resume").map((entry) =>
				entry.kind === "resume" ? [entry.id, entry.label] : entry.kind,
			),
			[["44444444-dddd", "via symlink"]],
		);
		// Direct meta-only lister uses createdAt for unended sessions (no current.jsonl) and skips missing meta.json.
		strictEqual(listSessionMetasForCwd(linkAlias)[0]?.lastActivityAt, "2026-12-07T00:00:00.000Z");
		strictEqual(listSessionMetasForCwd(project).length, 1);
		// Canonical resume helper matches the symlink-recorded session from its canonical path.
		strictEqual(sessionForRealCwd("44444444-dddd", linkTarget)?.id, "44444444-dddd");
		strictEqual(sessionForRealCwd("44444444-dddd", project), null);

		// Early bucket cap skips buckets older than the cutoff window without scanning them.
		const oldProj = join(home, "old-proj");
		mkdirSync(oldProj);
		const oldHash = cwdHash(oldProj);
		const oldBucket = join(isolated.dir, "state", "sessions", oldHash);
		mkdirSync(join(oldBucket, "55555555-eeee"), { recursive: true });
		writeFileSync(
			join(oldBucket, "55555555-eeee", "meta.json"),
			JSON.stringify({
				id: "55555555-eeee",
				cwd: oldProj,
				cwdHash: oldHash,
				createdAt: "2026-12-07T04:00:00.000Z",
				endedAt: "2026-12-07T05:00:00.000Z",
				pancodeVersion: "0.9.9-dev",
				sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
			}),
		);
		const past = new Date("2026-01-01T00:00:00.000Z");
		utimesSync(oldBucket, past, past);
		const visited: string[] = [];
		const capped = listRecentSessionWorkspaces({
			limit: 2,
			accept: (cwd) => {
				visited.push(cwd);
				const real = existsSync(cwd) ? realpathSync(cwd) : null;
				return real !== null && workspaceConcern(real, home) === null ? real : null;
			},
			sessionsPerWorkspace: 2,
		});
		strictEqual(capped.length, 2);
		ok(!visited.includes(oldProj), "bucket older than the cutoff window must not be scanned once limit is reached");
	} finally {
		rmSync(root, { recursive: true, force: true });
		isolated.restore();
	}
});

test("workspace-check exports: folder input and validation the home screen reuses", () => {
	const root = mkdtempSync(join(tmpdir(), "pancode-home-validate-"));
	try {
		const home = realpathSync(root);
		const project = join(home, "work", "site");
		strictEqual(workspaceConcern(home, home), "home");
		strictEqual(workspaceConcern(project, home), null);
		strictEqual(expandFolderInput("~/work/site", join(home, "elsewhere"), home), project);
		strictEqual(expandFolderInput("site", join(home, "work"), home), project);
		strictEqual(validateFolderPath("  ", home, home, true), "Enter a folder path.");
		strictEqual(validateFolderPath("~", home, home, false), "Choose a subfolder inside home rather than home itself.");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function stubOutput(columns = 100, rows = 30, isTTY = true) {
	const chunks: string[] = [];
	return {
		chunks,
		output: {
			columns,
			rows,
			isTTY,
			write(text: string): boolean {
				chunks.push(text);
				return true;
			},
		},
	};
}

test("runHomeScreen: supports project pick, resume pick, open-folder, new-project, start-here, exit, and narrow degradation", async () => {
	const root = mkdtempSync(join(tmpdir(), "pancode-home-screen-"));
	try {
		const home = realpathSync(root);
		const existingProj = join(home, "alpha");
		mkdirSync(existingProj);
		const sources = {
			workspaces: () => [{ cwd: existingProj, sessions: 3, lastActivityAt: "2026-12-07T12:00:00.000Z" }],
			sessionsForCwd: () => [meta("7f3a2c1-full-id", existingProj, "fix sidebar")],
			discover: () => [],
		};

		// 1. Project pick chdirs, sets OSC title, prints handover, carries section headers, never mentions PanTerm/herdr/rio
		const chdirs: string[] = [];
		let capturedChoices: ReadonlyArray<SelectChoice<HomeEntry>> = [];
		let capturedHeading: unknown;
		const out1 = stubOutput(100, 30, true);
		const resProject = await runHomeScreen({
			cwd: home,
			home,
			env: { TERM_PROGRAM: "PanTerm", NO_COLOR: "1" },
			sources,
			output: out1.output,
			now: Date.parse("2026-12-07T14:00:00.000Z"),
			chdir: (dir) => chdirs.push(dir),
			select: async <T>(opts: SelectOptions<T>): Promise<SelectResult<T>> => {
				capturedChoices = opts.choices as unknown as ReadonlyArray<SelectChoice<HomeEntry>>;
				capturedHeading = opts.heading;
				const first = opts.choices[0];
				ok(first);
				return { kind: "selected", value: first.value };
			},
		});
		deepStrictEqual(resProject, { kind: "open", dir: existingProj });
		deepStrictEqual(chdirs, [existingProj]);
		ok(out1.chunks.some((c) => c.includes("\u001B]0;PanCode\u0007")));
		ok(out1.chunks.some((c) => c.includes("Opening ~/alpha")));
		strictEqual(capturedChoices[0]?.section, "Recent projects");
		ok(capturedChoices.some((c) => c.section === "Resume a session"));
		ok(capturedChoices.some((c) => c.section === "Start"));
		const renderedAll = JSON.stringify({ capturedHeading, capturedChoices, chunks: out1.chunks });
		ok(!/\b(panterm|herdr|rio)\b/iu.test(renderedAll));

		// 2. Resume pick chdirs and returns full session id
		const out2 = stubOutput();
		let resumedDir = "";
		const resResume = await runHomeScreen({
			cwd: home,
			home,
			env: { NO_COLOR: "1" },
			sources,
			output: out2.output,
			chdir: (dir) => {
				resumedDir = dir;
			},
			select: async <T>(opts: SelectOptions<T>): Promise<SelectResult<T>> => {
				const found = opts.choices.find((c) => (c.value as unknown as HomeEntry).kind === "resume");
				ok(found);
				return { kind: "selected", value: found.value };
			},
		});
		deepStrictEqual(resResume, { kind: "resume", dir: existingProj, id: "7f3a2c1-full-id" });
		strictEqual(resumedDir, existingProj);

		// 3. New project creates directory (without .git) and chdirs into it
		const createdPath = join(home, "brand-new");
		const out3 = stubOutput();
		let newProjDir = "";
		const resNew = await runHomeScreen({
			cwd: home,
			home,
			env: { NO_COLOR: "1" },
			sources,
			output: out3.output,
			chdir: (dir) => {
				newProjDir = dir;
			},
			select: async <T>(opts: SelectOptions<T>): Promise<SelectResult<T>> => {
				const found = opts.choices.find((c) => (c.value as unknown as HomeEntry).kind === "new-project");
				ok(found);
				return { kind: "selected", value: found.value };
			},
			text: async (opts: TextPromptOptions): Promise<TextResult> => {
				strictEqual(opts.validate?.("~/brand-new"), null);
				return { kind: "value", value: "~/brand-new" };
			},
		});
		deepStrictEqual(resNew, { kind: "open", dir: createdPath });
		strictEqual(newProjDir, createdPath);
		ok(existsSync(createdPath));
		ok(!existsSync(join(createdPath, ".git")));

		// 4. Open a folder picks an existing folder
		const out4 = stubOutput();
		let openedDir = "";
		const resOpen = await runHomeScreen({
			cwd: home,
			home,
			env: { NO_COLOR: "1" },
			sources,
			output: out4.output,
			chdir: (dir) => {
				openedDir = dir;
			},
			select: async <T>(opts: SelectOptions<T>): Promise<SelectResult<T>> => {
				const found = opts.choices.find((c) => (c.value as unknown as HomeEntry).kind === "open-folder");
				ok(found);
				return { kind: "selected", value: found.value };
			},
			text: async (opts: TextPromptOptions): Promise<TextResult> => {
				strictEqual(opts.validate?.("~/alpha"), null);
				ok(opts.validate?.("~/missing-folder") !== null);
				return { kind: "value", value: "~/alpha" };
			},
		});
		deepStrictEqual(resOpen, { kind: "open", dir: existingProj });
		strictEqual(openedDir, existingProj);

		// 5. Start here in home asks an explicit confirmation carrying the broad-folder warning on its own heading lines
		const out5 = stubOutput();
		let startChdirCalled = false;
		let startSelectStep = 0;
		let confirmHeadingLines: string[] = [];
		const resHere = await runHomeScreen({
			cwd: home,
			home,
			env: { NO_COLOR: "1" },
			sources,
			output: out5.output,
			chdir: () => {
				startChdirCalled = true;
			},
			select: async <T>(opts: SelectOptions<T>): Promise<SelectResult<T>> => {
				startSelectStep += 1;
				if (startSelectStep === 1 || startSelectStep === 3) {
					const found = opts.choices.find((c) => (c.value as unknown as HomeEntry).kind === "start-here");
					ok(found);
					return { kind: "selected", value: found.value };
				}
				// Step 2: decline once (returns to home screen); Step 4: confirm
				confirmHeadingLines = Array.isArray(opts.heading) ? [...opts.heading] : [opts.heading ?? ""];
				strictEqual(opts.initialIndex, 0);
				strictEqual(opts.choices[0]?.value as unknown, false);
				return { kind: "selected", value: (startSelectStep === 4) as unknown as T };
			},
		});
		deepStrictEqual(resHere, { kind: "start-here", dir: home });
		strictEqual(startSelectStep, 4);
		strictEqual(startChdirCalled, false);
		ok(confirmHeadingLines.some((line) => line.includes("home folder")));
		ok(confirmHeadingLines.some((line) => line.includes("edit files and run commands")));

		// 5b. Start here in a normal project folder (launcher window) opens without an extra broad-folder confirm
		let projectStartSteps = 0;
		const resProjectHere = await runHomeScreen({
			cwd: existingProj,
			home,
			env: { NO_COLOR: "1", TERM_PROGRAM: "PanTerm" },
			sources,
			output: stubOutput().output,
			select: async <T>(opts: SelectOptions<T>): Promise<SelectResult<T>> => {
				projectStartSteps += 1;
				const found = opts.choices.find((c) => (c.value as unknown as HomeEntry).kind === "start-here");
				ok(found);
				return { kind: "selected", value: found.value };
			},
		});
		deepStrictEqual(resProjectHere, { kind: "start-here", dir: existingProj });
		strictEqual(projectStartSteps, 1);

		// 6. Narrow screen (<60x16) drops section headers, Esc exits 0 ({kind:"exit"}), Ctrl+C/EOF cancels ({kind:"cancel"})
		let narrowChoices: ReadonlyArray<SelectChoice<HomeEntry>> = [];
		const out6 = stubOutput(50, 14, false);
		const resExit = await runHomeScreen({
			cwd: home,
			home,
			env: { NO_COLOR: "1" },
			sources,
			output: out6.output,
			select: async <T>(opts: SelectOptions<T>): Promise<SelectResult<T>> => {
				narrowChoices = opts.choices as unknown as ReadonlyArray<SelectChoice<HomeEntry>>;
				return { kind: "back" };
			},
		});
		deepStrictEqual(resExit, { kind: "exit" });
		ok(narrowChoices.every((c) => c.section === undefined));

		const resCancelTop = await runHomeScreen({
			cwd: home,
			home,
			env: { NO_COLOR: "1" },
			sources,
			output: stubOutput().output,
			select: async <T>(): Promise<SelectResult<T>> => ({ kind: "quit", cancelled: true }),
		});
		deepStrictEqual(resCancelTop, { kind: "cancel" });

		const resCancelText = await runHomeScreen({
			cwd: home,
			home,
			env: { NO_COLOR: "1" },
			sources,
			output: stubOutput().output,
			select: async <T>(opts: SelectOptions<T>): Promise<SelectResult<T>> => {
				const found = opts.choices.find((c) => (c.value as unknown as HomeEntry).kind === "open-folder");
				ok(found);
				return { kind: "selected", value: found.value };
			},
			text: async (): Promise<TextResult> => ({ kind: "quit", cancelled: true }),
		});
		deepStrictEqual(resCancelText, { kind: "cancel" });

		// 7. Start-here hint sanitizes control characters embedded in cwd
		const trickyDir = join(home, "proj\x1b[31m-evil\rname");
		const trickySections = buildHomeEntries({
			cwd: trickyDir,
			home,
			sources: { workspaces: () => [], discover: () => [], folder: () => null },
		});
		const startEntry = trickySections.find((s) => s.id === "start")?.entries.find((e) => e.kind === "start-here");
		ok(startEntry && startEntry.kind === "start-here");
		ok(!startEntry.hint.includes("\x1b"), "Start here hint must strip ANSI escape sequences");
		ok(!startEntry.hint.includes("\r"), "Start here hint must strip carriage returns");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("approved workspace token is strictly one-shot, bound to exact canonical cwd, and requires pane host + terminal lease", () => {
	const stateDir = mkdtempSync(join(tmpdir(), "pancode-approved-ws-"));
	try {
		const issued = issueApprovedWorkspaceToken("/home/ada", stateDir);
		const env1: NodeJS.ProcessEnv = { [APPROVED_WORKSPACE_ENV]: issued.token };
		strictEqual(
			consumeApprovedWorkspaceToken("/home/ada", { insidePaneHost: true, terminalLease: true, stateDir }, env1),
			true,
		);
		strictEqual(env1[APPROVED_WORKSPACE_ENV], undefined, "must delete env after consumption");
		// Replay of the same token (e.g. persistent Windows PowerShell env) is rejected.
		const envReplay: NodeJS.ProcessEnv = { [APPROVED_WORKSPACE_ENV]: issued.token };
		strictEqual(
			consumeApprovedWorkspaceToken("/home/ada", { insidePaneHost: true, terminalLease: true, stateDir }, envReplay),
			false,
		);
		strictEqual(envReplay[APPROVED_WORKSPACE_ENV], undefined);

		// Wrong cwd fails and still consumes/deletes the token.
		const issuedWrong = issueApprovedWorkspaceToken("/home/ada", stateDir);
		const envWrong: NodeJS.ProcessEnv = { [APPROVED_WORKSPACE_ENV]: issuedWrong.token };
		strictEqual(
			consumeApprovedWorkspaceToken("/etc", { insidePaneHost: true, terminalLease: true, stateDir }, envWrong),
			false,
		);
		strictEqual(envWrong[APPROVED_WORKSPACE_ENV], undefined);

		// Forged plain path or outside pane host / non-TTY are rejected and cleared.
		const envForged: NodeJS.ProcessEnv = { [APPROVED_WORKSPACE_ENV]: "/home/ada" };
		strictEqual(
			consumeApprovedWorkspaceToken("/home/ada", { insidePaneHost: true, terminalLease: true, stateDir }, envForged),
			false,
		);
		strictEqual(envForged[APPROVED_WORKSPACE_ENV], undefined);

		const issuedOutside = issueApprovedWorkspaceToken("/home/ada", stateDir);
		try {
			const envOutside: NodeJS.ProcessEnv = { [APPROVED_WORKSPACE_ENV]: issuedOutside.token };
			strictEqual(
				consumeApprovedWorkspaceToken("/home/ada", { insidePaneHost: false, terminalLease: true, stateDir }, envOutside),
				false,
			);
			strictEqual(envOutside[APPROVED_WORKSPACE_ENV], undefined);

			const envNonTty: NodeJS.ProcessEnv = { [APPROVED_WORKSPACE_ENV]: issuedOutside.token };
			strictEqual(
				consumeApprovedWorkspaceToken("/home/ada", { insidePaneHost: true, terminalLease: false, stateDir }, envNonTty),
				false,
			);
			strictEqual(envNonTty[APPROVED_WORKSPACE_ENV], undefined);
		} finally {
			issuedOutside.cleanup();
		}
	} finally {
		rmSync(stateDir, { recursive: true, force: true });
	}
});

test("promptSelect budgets every line on 40x12 across top, middle, and bottom viewports and distinguishes Ctrl+C/EOF cancel", async () => {
	const ESC_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "gu");
	const makeTty = (columns: number, rows: number) => {
		const input = Object.assign(new EventEmitter(), {
			isTTY: true,
			isRaw: false,
			setRawMode(mode: boolean) {
				this.isRaw = mode;
			},
			resume() {},
			pause() {},
		});
		const frames: string[][] = [];
		const output = {
			isTTY: true,
			columns,
			rows,
			write(chunk: string): boolean {
				// Ignore cursor visibility and clear-up control chunks; capture every drawn frame body.
				const stripped = chunk.replace(ESC_RE, "");
				if (stripped.includes("\n")) {
					const lines = stripped.split("\n");
					if (lines.at(-1) === "") lines.pop();
					if (lines.length > 0) frames.push(lines);
				}
				return true;
			},
		};
		return {
			input: input as unknown as NodeJS.ReadStream,
			output: output as unknown as NodeJS.WriteStream,
			frames,
			press(name: string, opts: { ctrl?: boolean } = {}) {
				input.emit("keypress", opts.ctrl ? "" : name, { name, ctrl: opts.ctrl === true });
			},
			eof() {
				input.emit("end");
			},
		};
	};

	const choices: SelectChoice<number>[] = Array.from({ length: 12 }, (_, i) => ({
		value: i,
		label: `project-item-${i + 1}`,
		hint: `~/work/project-item-${i + 1}  2 h ago · 4 sessions`,
		section: i < 6 ? "Recent projects" : i < 9 ? "Resume a session" : "Start",
	}));

	// Scroll from top (0) -> middle (5,6) -> bottom (11) at 40x12; every drawn frame must stay <= rows - 1 = 11 lines.
	const tty1 = makeTty(40, 12);
	const promise1 = promptSelect({
		heading: ["", "PanCode"],
		choices,
		backLabel: "close window",
		clearOnExit: true,
		input: tty1.input,
		output: tty1.output,
	});
	for (let step = 0; step < 11; step += 1) tty1.press("down");
	tty1.press("c", { ctrl: true });
	const resCtrlC = await promise1;
	deepStrictEqual(resCtrlC, { kind: "quit", cancelled: true });
	ok(tty1.frames.length >= 12, `expected at least 12 frames, saw ${tty1.frames.length}`);
	for (const frame of tty1.frames) {
		ok(frame.length <= 11, `40x12 frame overflowed (${frame.length} lines > 11):\n${frame.join("\n")}`);
		for (const line of frame) {
			ok(line.length <= 40, `40x12 line wrapped (${line.length} cols > 40): ${JSON.stringify(line)}`);
		}
	}

	// Searchable promptSelect at 40x12 (adds Filter line and longer legend) also stays <= 11 lines on middle viewport.
	const tty2 = makeTty(40, 12);
	const promise2 = promptSelect({
		heading: ["", "Choose model"],
		choices,
		searchable: true,
		backLabel: "back",
		input: tty2.input,
		output: tty2.output,
	});
	for (let step = 0; step < 6; step += 1) tty2.press("down");
	tty2.eof();
	const resEof = await promise2;
	deepStrictEqual(resEof, { kind: "quit", cancelled: true });
	for (const frame of tty2.frames) {
		ok(frame.length <= 11, `40x12 searchable frame overflowed (${frame.length} lines > 11):\n${frame.join("\n")}`);
		for (const line of frame) {
			ok(line.length <= 40, `40x12 searchable line wrapped (${line.length} cols > 40): ${JSON.stringify(line)}`);
		}
	}

	// Pressing `q` yields `{ kind: "quit" }` without `cancelled: true` (clean exit, distinct from Ctrl+C/EOF).
	const tty3 = makeTty(80, 24);
	const promise3 = promptSelect({
		heading: ["", "PanCode"],
		choices,
		backLabel: "close window",
		input: tty3.input,
		output: tty3.output,
	});
	tty3.press("q");
	const resQ = await promise3;
	deepStrictEqual(resQ, { kind: "quit" });
});
