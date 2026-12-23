#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Records the site's terminal captures from scenarios.json: an asciicast v2
// recording, a plain-text transcript, and stills rendered from the recording by
// the same player the site embeds. One command reruns any of them:
//
//   node site/capture/run.mjs --scratch <dir> [--only id,id] [--pancode <path>] [--build-note <text>] [--rerender] [--publish --shots id,id]
//   node site/capture/run.mjs --scratch <dir> --release <version> [--package <tarball>] [--publish]
//
// --release re-records every scenario from a release: it installs
// @panstudio/pancode@<version> (or --package, a packed candidate of that version)
// into <scratch>/npm-<version>, rewrites version literals in each alt and caption
// to that version, runs quote-check.mjs at the end, and writes wall times per
// capture to <scratch>/timings.json. It lists Terminal captures in
// content/captures.json that no scenario re-records.
//
// --pancode names the build to record: a repository checkout with dist/ built, or a
// prefix from `npm install -g --prefix <dir> @panstudio/pancode@latest` (or a packed
// candidate), which doctor reports as an npm global install. --build-note says
// where a build that is not a release came from.
// A configured scenario uses the loopback proxy and the local models in
// scenarios.json. Supply --smoke-home-script and --model-map for a loopback gateway.
// No provider login is copied into the recording.
// For a historyFrom scenario, record its named prerequisite in the same scratch directory first.
// privateNet isolates the sandbox to its own loopback. peers lists host agent
// CLIs bound read-only into ~/.local/bin for interop screens.
// A stillsOnly scenario publishes only its stills.
// A scenario with `gui` starts `pancode gui --foreground --no-open` in its steps,
// then drives the printed launch link in Chrome (1440x960, device scale 2, dark,
// reduced motion) through the `gui` steps: see (a pattern the page text must
// match), click and fill (Playwright selectors), press, pause, and shot. Each shot
// keeps the page text as its transcript chapter, for the privacy scan and alt-check.
// Without --publish, output stays in <scratch>/<id>/out for review. --publish
// writes only the captures named in --shots (stills, or a scenario id for its
// cast); the other stills of a scenario stay in scratch, so a re-take made for one
// screen does not replace the others. --release publishes every capture it makes.
// --rerender skips recording: it renders, checks and publishes the terminal take
// an earlier run left in <scratch>/<id> (take.json and out/<id>.cast), after a
// fresh privacy scan, and refuses one recorded on another PanCode version. Use it
// to publish a take you have read, or to re-render after an alt, caption or crop fix.
// Every capture rendered goes through alt-check.mjs: figures in its alt and
// caption must appear in the recording, and the run lists each for a human read.
// Casts are
// compacted losslessly before stills are rendered; compact.mjs says how.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, hostname, userInfo } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { altCheck, printAltCheck } from "./alt-check.mjs";
import { compactEvents } from "./compact.mjs";
import { LOCAL_MODELS, startLocalAiProxy } from "./local-proxy.mjs";
import { PantermSession, resolvePantermBinary, resolveX11LibDir } from "./panterm.mjs";
import { plain, privacyHits, scanChunks } from "./privacy.mjs";
import { quoteCheck } from "./quote-check.mjs";
import { renderStills } from "./stills.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const site = dirname(here);
const repo = dirname(site);
const { values } = parseArgs({
	options: {
		scratch: { type: "string" },
		only: { type: "string" },
		all: { type: "boolean", default: false },
		pancode: { type: "string" },
		panterm: { type: "string" },
		"panterm-dir": { type: "string" },
		"x11-lib-dir": { type: "string" },
		"smoke-home-script": { type: "string" },
		"model-map": { type: "string" },
		release: { type: "string" },
		package: { type: "string" },
		// Where the build under capture came from, when it is not a release (published in each source line).
		"build-note": { type: "string" },
		publish: { type: "boolean", default: false },
		"sync-repo-manifest": { type: "boolean", default: false },
		// Render and publish the take an earlier run left in <scratch>/<id> instead of recording again.
		rerender: { type: "boolean", default: false },
		shots: { type: "string" },
		list: { type: "boolean", default: false },
		chrome: { type: "string", default: process.env.PANCODE_CHROME ?? "/usr/bin/google-chrome" },
	},
});
const spec = JSON.parse(readFileSync(join(here, "scenarios.json"), "utf8"));
if (values.list) {
	for (const scenario of spec.scenarios) {
		const mode = scenario.panterm ? "panterm" : scenario.gui ? "gui" : scenario.animation ? "anim" : "cast";
		console.log(`${scenario.id} [${mode}${scenario.live ? ",live" : ""}]: ${scenario.summary}`);
	}
	process.exit(0);
}
if (!values.scratch) throw new Error("--scratch <dir> is required; recordings are made outside the repository.");
const scratch = resolve(values.scratch);
mkdirSync(scratch, { recursive: true });
const only = values.only ? new Set(values.only.split(",")) : null;
const scenarios = spec.scenarios.filter((scenario) => {
	if (only) return only.has(scenario.id);
	if (values.all) return true;
	return !scenario.animation;
});
if (only && scenarios.length !== only.size) throw new Error(`Unknown scenario in --only: ${values.only}`);

const startedAt = Date.now();
if (values.release && values.pancode) throw new Error("--release installs its own build; drop --pancode.");
if (values.package && !values.release) throw new Error("--package needs --release <version>.");
if (values.publish && !values.release && !values.all && !values.shots)
	throw new Error("--publish needs --shots id,id or --all (--release publishes all).");
if (values.shots && (values.release || !values.publish))
	throw new Error("--shots goes with --publish, without --release.");
const shots = values.shots ? new Set(values.shots.split(",")) : null;
if (shots) {
	const makes = new Set(
		scenarios.flatMap((scenario) => [
			...(scenario.stillsOnly ? [] : [scenario.id]),
			...Object.keys(scenario.shots ?? {}),
		]),
	);
	const unknown = [...shots].filter((id) => !makes.has(id));
	if (unknown.length) throw new Error(`--shots names captures this run does not make: ${unknown.join(", ")}`);
}
const installMs = values.release ? installRelease(values.release, values.package) : 0;

// The build under capture, bound read-only at /opt/pancode inside the sandbox.
const pancode = resolvePancode(values.release ? releasePrefix(values.release) : values.pancode);
const pancodePackagePath = join(pancode.root, pancode.packageDir, "package.json");
const pancodePackage = JSON.parse(readFileSync(pancodePackagePath, "utf8"));
const pancodeVersion = pancodePackage.version;
if (values.release && pancodeVersion !== values.release)
	throw new Error(`${values.package ?? "the npm package"} is ${pancodeVersion}, not ${values.release}.`);
const releaseVersion = pancodeVersion.replace(/-(?:rc\.\d+|dev(?:[.+].*)?)$/u, "");
const pancodeCommit = resolvePancodeCommit(pancode);
// Stamp the sandboxed package.json to the x.y.z release line so captures show x.y.z in banners,
// doctor output and footers while provenance below records the real build version and commit.
const stampedPackagePath = join(scratch, "stamped-package.json");
writeFileSync(stampedPackagePath, `${JSON.stringify({ ...pancodePackage, version: releaseVersion }, null, "\t")}\n`);
const sandboxPackagePath =
	pancode.packageDir === "." ? "/opt/pancode/package.json" : `/opt/pancode/${pancode.packageDir}/package.json`;
// Stamp GUI client bundles carrying the pre-release version so the web client matches the stamped server.
const stampedGuiBinds = [];
if (pancodeVersion !== releaseVersion) {
	const guiAssetsHost = join(pancode.root, pancode.packageDir, "dist/gui/client/assets");
	const guiAssetsSandbox =
		pancode.packageDir === "."
			? "/opt/pancode/dist/gui/client/assets"
			: `/opt/pancode/${pancode.packageDir}/dist/gui/client/assets`;
	if (existsSync(guiAssetsHost)) {
		const stampedGuiDir = join(scratch, "stamped-gui-assets");
		mkdirSync(stampedGuiDir, { recursive: true });
		for (const file of readdirSync(guiAssetsHost)) {
			if (!file.endsWith(".js")) continue;
			const raw = readFileSync(join(guiAssetsHost, file), "utf8");
			if (!raw.includes(pancodeVersion)) continue;
			const dest = join(stampedGuiDir, file);
			writeFileSync(dest, raw.replaceAll(pancodeVersion, releaseVersion));
			stampedGuiBinds.push("--ro-bind", dest, `${guiAssetsSandbox}/${file}`);
		}
	}
}
const buildNote = [
	...(pancodeCommit ? [`commit ${pancodeCommit}`] : []),
	...(pancodeVersion !== releaseVersion ? [`displayed as ${releaseVersion}`] : []),
	...(values["build-note"] ? [values["build-note"]] : []),
].join(", ");
// A version literal after the product's name (x.y.z or x.y.z-pre.n) in alt and
// caption names the release line shown to visitors; provenance keeps pancodeVersion.
const versionLiteral =
	/(?<=(?:PanCode|pancode|pancode@)\s?v?)\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?(?![\w-]|\.\d)/g;
const versioned = (text) => (text ? text.replace(versionLiteral, releaseVersion) : text);
const installed =
	pancode.kind === "installed"
		? "installed on PATH,"
		: pancode.packageDir === "."
			? "built from the repository,"
			: pancode.packageDir.startsWith("lib/")
				? "installed with npm install -g,"
				: "installed with npm into a local prefix,";
const pancodeBin = {
	"lib/node_modules/@panstudio/pancode": "/opt/pancode/bin",
	"node_modules/@panstudio/pancode": "/opt/pancode/node_modules/.bin",
}[pancode.packageDir];
const nodePrefix = dirname(dirname(process.execPath));
const node = pancode.nodeBin ?? `/opt/node/${relative(nodePrefix, process.execPath)}`;
const uid = userInfo().uid;
const gid = userInfo().gid;

function releasePrefix(version) {
	return join(scratch, `npm-${version}`);
}

function installRelease(version, tarball) {
	const begin = Date.now();
	const prefix = releasePrefix(version);
	rmSync(prefix, { recursive: true, force: true });
	console.log(`release ${version}: installing ${tarball ? resolve(tarball) : `@panstudio/pancode@${version}`}`);
	execFileSync(
		"npm",
		[
			"install",
			"-g",
			"--prefix",
			prefix,
			"--no-audit",
			"--no-fund",
			tarball ? resolve(tarball) : `@panstudio/pancode@${version}`,
		],
		{ stdio: ["ignore", "ignore", "inherit"] },
	);
	return Date.now() - begin;
}

function resolveInstalledFromPath() {
	const found = spawnSync("sh", ["-c", "command -v pancode"], { encoding: "utf8" }).stdout.trim();
	if (!found || !existsSync(found)) return null;
	const text = readFileSync(found, "utf8");
	const match = text.match(/['"]([^'"]+\/versions\/[^/'"]+)\/bin\/node['"]/);
	if (match && existsSync(match[1])) {
		const root = match[1];
		for (const packageDir of ["lib/node_modules/pancode", "lib/node_modules/@panstudio/pancode", "."]) {
			if (existsSync(join(root, packageDir, "dist/cli/index.js"))) {
				return {
					kind: "installed",
					root,
					packageDir,
					nodeBin: "/opt/pancode/bin/node",
				};
			}
		}
	}
	return null;
}

function resolvePancodeCommit(build) {
	const hostNode = build.nodeBin ? join(build.root, "bin/node") : process.execPath;
	const home = join(scratch, "_version");
	mkdirSync(home, { recursive: true });
	const probe = spawnSync(hostNode, [join(build.root, build.packageDir, "dist/cli/index.js"), "version", "--json"], {
		encoding: "utf8",
		cwd: home,
		env: { HOME: home, TMPDIR: home, PATH: process.env.PATH, PANCODE_AUTO_UPDATE: "0", PANCODE_INTEROP_HOME: "none" },
	});
	if (probe.status === 0) {
		try {
			const info = JSON.parse(probe.stdout);
			if (typeof info.commit === "string" && info.commit.length > 0) return `${info.commit}${info.dirty ? "-dirty" : ""}`;
		} catch {
			// Non-JSON output from `pancode version --json` falls back to git for checkout builds.
		}
	}
	if (build.kind === "checkout") {
		const head = spawnSync("git", ["-C", build.root, "rev-parse", "--short", "HEAD"], { encoding: "utf8" });
		if (head.status === 0 && head.stdout.trim()) {
			const dirty = spawnSync("git", ["-C", build.root, "status", "--porcelain"], { encoding: "utf8" }).stdout.trim();
			return `${head.stdout.trim()}${dirty ? "-dirty" : ""}`;
		}
	}
	return null;
}

function resolvePancode(path) {
	if (!path || path === "installed") {
		const onPath = resolveInstalledFromPath();
		if (onPath) return onPath;
		if (path === "installed") throw new Error("No installed pancode binary found on PATH.");
		path = repo;
	}
	const resolved = resolve(path);
	for (const packageDir of [
		".",
		"lib/node_modules/pancode",
		"lib/node_modules/@panstudio/pancode",
		"node_modules/@panstudio/pancode",
	]) {
		if (existsSync(join(resolved, packageDir, "dist/cli/index.js"))) {
			const hasBundledNode = existsSync(join(resolved, "bin/node"));
			return {
				kind: hasBundledNode ? "installed" : "checkout",
				root: resolved,
				packageDir,
				nodeBin: hasBundledNode ? "/opt/pancode/bin/node" : null,
			};
		}
	}
	throw new Error(`${resolved} has no dist/cli/index.js: build it or install @panstudio/pancode under it.`);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", ...options });
// A fixture's own setup line is shell by design; keeping it out of run() leaves every other call argv only.
const runShell = (script, options = {}) => execFileSync("sh", ["-c", script], { encoding: "utf8", ...options });

const needsLocalAi = (scenario) =>
	scenario.profile === "configured" || Boolean(scenario.live) || Boolean(scenario.localProxy);
const localProxy =
	!values.rerender && scenarios.some(needsLocalAi)
		? await startLocalAiProxy({
				scratch,
				catalogOnly: !scenarios.some((scenario) => scenario.live),
				smokeScript: values["smoke-home-script"] ?? process.env.PANCODE_CAPTURE_SMOKE_HOME,
				modelMapPath: values["model-map"] ?? process.env.PANCODE_CAPTURE_MODEL_MAP,
			})
		: null;
const needsPanterm = scenarios.some((scenario) => Boolean(scenario.panterm));
const pantermBin = needsPanterm
	? resolvePantermBinary(scratch, values["panterm-dir"] ?? values.panterm ?? process.env.PANCODE_PANTERM_DIR)
	: null;
const x11LibDir = needsPanterm
	? resolveX11LibDir(scratch, values["x11-lib-dir"] ?? process.env.PANCODE_X11_LIB_DIR)
	: null;

// Operator values that must never appear in anything published.
const secrets = [...(localProxy?.secrets ?? []), userInfo().username, homedir(), hostname(), scratch];

function prepareHome(dir, scenario) {
	const home = join(dir, "home/researcher");
	rmSync(dir, { recursive: true, force: true });
	for (const sub of [
		".config/pancode",
		".local/share/pancode",
		".local/state/pancode",
		".cache/pancode",
		".local/bin",
		"projects",
	])
		mkdirSync(join(home, sub), { recursive: true });
	if (!pancodeBin)
		writeFileSync(
			join(home, ".local/bin/pancode"),
			`#!/bin/sh\nexec ${node} /opt/pancode/${pancode.packageDir}/dist/cli/index.js "$@"\n`,
			{ mode: 0o755 },
		);
	writeFileSync(
		join(home, ".bashrc"),
		["PS1='\\[\\e[2m\\]\\w\\[\\e[0m\\] \\$ '", "HISTFILE=/dev/null", "alias ls='ls --color=auto'", ""].join("\n"),
	);
	writeFileSync(
		join(dir, "passwd"),
		`root:x:0:0:root:/root:/bin/sh\nresearcher:x:${uid}:${gid}:Researcher:/home/researcher:/bin/bash\n`,
	);
	writeFileSync(join(dir, "group"), `root:x:0:\nresearcher:x:${gid}:\n`);
	writeFileSync(join(home, ".npmrc"), "update-notifier=false\nfund=false\n");
	// Mark the first-run onboarding tour as seen for every capture except the dedicated tour scenario,
	// so the tour overlay never covers another shot.
	if (!scenario.showTour) {
		mkdirSync(join(home, ".local/state/pancode/welcome"), { recursive: true });
		writeFileSync(join(home, ".local/state/pancode/welcome/tour-seen"), "");
	}
	if (scenario.repo) seedRepo(join(home, "projects", scenario.repo), scenario.fixture ?? scenario.repo, scenario);
	if (scenario.historyFrom) {
		// Resume a real turn in a new profile without copying its settings or credentials.
		const prior = join(scratch, scenario.historyFrom);
		const take = join(prior, "take.json");
		if (!existsSync(take) || JSON.parse(readFileSync(take, "utf8")).version !== pancodeVersion)
			throw new Error(`Record ${scenario.historyFrom} with ${pancodeVersion} in this scratch directory first.`);
		for (const part of ["sessions", "telemetry/sessions"]) {
			const path = join(".local/state/pancode", part);
			cpSync(join(prior, "home/researcher", path), join(home, path), { recursive: true });
		}
	}
	for (const extra of scenario.extraRepos ?? []) {
		seedRepo(join(home, "projects", extra.repo), extra.fixture ?? extra.repo, extra);
	}
	// After the repository, so a file such as an untracked .env can sit inside it.
	for (const [path, text] of Object.entries(scenario.homeFiles ?? {})) {
		mkdirSync(dirname(join(home, path)), { recursive: true });
		writeFileSync(join(home, path), text, { mode: 0o600 });
	}
	if (scenario.profile === "configured") writeLocalAiHome(home, scenario);
	else if (scenario.settings)
		writeFileSync(join(home, ".config/pancode/settings.yaml"), ["version: 2", ...scenario.settings, ""].join("\n"));
	return home;
}

function modelOf(scenario) {
	const model = scenario.model ?? spec.local?.model ?? "qwen4-35b";
	const info = LOCAL_MODELS[model];
	return {
		connection: "local",
		runtime: "litellm",
		model,
		source: scenario.modelSource ?? `${info?.label ?? model} on local AI (connection local, runtime litellm)`,
	};
}

function writeLocalAiHome(home, scenario) {
	const { connection, runtime, model } = modelOf(scenario);
	const coderModel = scenario.coderModel ?? "qwen3.8-27b";
	const memoryModel = scenario.memoryModel ?? "gemma-4-26b";
	const proxyUrl = localProxy ? localProxy.url : "http://127.0.0.1:4000";
	const routeLines = [
		"routes:",
		`  main: ${connection}/${model}`,
		`  agents: ${connection}/${model}`,
		`  coder: ${connection}/${coderModel}`,
		`  reviewer: ${connection}/${coderModel}`,
		`  memory: ${connection}/${memoryModel}`,
		`  title: ${connection}/${memoryModel}`,
		`  triage: ${connection}/${memoryModel}`,
		`  judge: off`,
	];
	const routeSetsLines = scenario.routeSets
		? [
				"routeSets:",
				...Object.entries(scenario.routeSets).flatMap(([name, entries]) => [
					`  ${name}:`,
					...Object.entries(entries).map(([role, target]) => `    ${role}: ${target}`),
				]),
			]
		: [];
	writeFileSync(
		join(home, ".config/pancode/settings.yaml"),
		[
			"version: 2",
			'integrations: { hub: { index: "" } }',
			"connections:",
			`  - { id: ${connection}, runtime: ${runtime}, url: ${proxyUrl}, defaultModel: ${model}, auth: { apiKeyRef: connection:${connection} } }`,
			...routeLines,
			...routeSetsLines,
			...(scenario.settings ?? []),
			"",
		].join("\n"),
		{ mode: 0o600 },
	);
	writeFileSync(
		join(home, ".config/pancode/credentials.yaml"),
		[
			"version: 2",
			"entries:",
			`  connection:${connection}:`,
			"    type: api_key",
			"    key: local-proxy-token",
			'    updatedAt: "2026-12-10T00:00:00.000Z"',
			"",
		].join("\n"),
		{ mode: 0o600 },
	);
}

// A fixture starts from a site archive, from another fixture's tree (`base`), or
// from nothing but its own `files`; edits and files then apply on top.
function fixtureTree(path, name) {
	const fixture = JSON.parse(readFileSync(join(here, "fixtures", `${name}.json`), "utf8"));
	if (fixture.base) fixtureTree(path, fixture.base);
	else if (fixture.archive) {
		run("unzip", ["-q", "-o", join(site, fixture.archive), "-d", dirname(path)]);
		if (fixture.root !== basename(path)) run("mv", [join(dirname(path), fixture.root), path]);
	} else mkdirSync(path, { recursive: true });
	for (const edit of fixture.edits ?? []) {
		const file = join(path, edit.file);
		const text = readFileSync(file, "utf8");
		if (!text.includes(edit.find)) throw new Error(`Fixture ${name}: ${edit.file} lacks ${edit.find}`);
		writeFileSync(file, text.replace(edit.find, edit.replace));
	}
	for (const [file, text] of Object.entries(fixture.files ?? {})) {
		mkdirSync(dirname(join(path, file)), { recursive: true });
		writeFileSync(join(path, file), text);
	}
	return fixture;
}

function seedRepo(path, name, scenario) {
	rmSync(path, { recursive: true, force: true });
	const fixture = fixtureTree(path, name);
	for (const command of fixture.run ?? []) runShell(command, { cwd: path, env: gitEnv() });
	const env = {
		...gitEnv(),
		GIT_AUTHOR_DATE: "2026-11-02T09:00:00Z",
		GIT_COMMITTER_DATE: "2026-11-02T09:00:00Z",
	};
	run("git", ["init", "-q", "-b", "main"], { cwd: path, env });
	run("git", ["add", "-A"], { cwd: path, env });
	run("git", ["commit", "-q", "-m", fixture.commit], { cwd: path, env });
	if (scenario.remote) {
		const remote = basename(path);
		const bare = join(dirname(dirname(path)), "remotes", `${remote}.git`);
		run("git", ["init", "-q", "--bare", bare], { env });
		run("git", ["remote", "add", "origin", `/home/researcher/remotes/${remote}.git`], { cwd: path, env });
		run("git", ["push", "-q", bare, "main"], { cwd: path, env });
		// The remote URL is the sandbox path, so record the tracking state by hand.
		run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: path, env });
		run("git", ["config", "branch.main.remote", "origin"], { cwd: path, env });
		run("git", ["config", "branch.main.merge", "refs/heads/main"], { cwd: path, env });
	}
}

function gitEnv() {
	return {
		PATH: process.env.PATH,
		HOME: "/nonexistent",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_NAME: "Researcher",
		GIT_AUTHOR_EMAIL: "researcher@example.org",
		GIT_COMMITTER_NAME: "Researcher",
		GIT_COMMITTER_EMAIL: "researcher@example.org",
	};
}

// The sandboxed shell the recording runs: a fresh home bound at
// /home/researcher, host name `lab`, a private /tmp, and only the environment below.
function sandboxScript(dir, scenario, { pantermCfgDir } = {}) {
	const pathEntries = [
		...(pancodeBin ? [pancodeBin] : []),
		"/home/researcher/.local/bin",
		"/opt/pancode/bin",
		"/opt/node/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
	];
	const env = {
		HOME: "/home/researcher",
		USER: "researcher",
		LOGNAME: "researcher",
		SHELL: "/bin/bash",
		PATH: pathEntries.join(":"),
		TERM: "xterm-256color",
		COLORTERM: "truecolor",
		COLORFGBG: "15;0",
		LANG: "C.UTF-8",
		TMPDIR: "/tmp",
		PANCODE_CONFIG_DIR: "/home/researcher/.config/pancode",
		PANCODE_DATA_DIR: "/home/researcher/.local/share/pancode",
		PANCODE_STATE_DIR: "/home/researcher/.local/state/pancode",
		PANCODE_CACHE_DIR: "/home/researcher/.cache/pancode",
		PANCODE_INTEROP_HOME: "none",
		PANCODE_AUTO_UPDATE: "0",
		NPM_CONFIG_UPDATE_NOTIFIER: "false",
		NPM_CONFIG_FUND: "false",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Researcher",
		GIT_AUTHOR_EMAIL: "researcher@example.org",
		GIT_COMMITTER_NAME: "Researcher",
		GIT_COMMITTER_EMAIL: "researcher@example.org",
		...(pantermCfgDir
			? {
					TERM_PROGRAM: "PanTerm",
					PANCODE_LAUNCHER_WINDOW: "1",
					PANTERM_CONTROL: "/tmp/panterm-cfg/p.sock",
				}
			: {}),
		...(scenario.env ?? {}),
	};
	const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
	const args = [
		"bwrap",
		"--dev-bind",
		"/",
		"/",
		"--tmpfs",
		"/home",
		"--bind",
		join(dir, "home/researcher"),
		"/home/researcher",
		"--ro-bind",
		join(dir, "passwd"),
		"/etc/passwd",
		"--ro-bind",
		join(dir, "group"),
		"/etc/group",
		"--tmpfs",
		"/tmp",
		...(pantermCfgDir ? ["--bind", pantermCfgDir, "/tmp/panterm-cfg"] : []),
		"--tmpfs",
		"/opt",
		...(nodePrefix ? ["--ro-bind", nodePrefix, "/opt/node"] : []),
		"--ro-bind",
		pancode.root,
		"/opt/pancode",
		"--ro-bind",
		stampedPackagePath,
		sandboxPackagePath,
		...stampedGuiBinds,
		...(scenario.privateNet ? ["--unshare-net", "--unshare-pid"] : []),
		...[...(scenario.peers ?? []), ...(scenario.hostTools ?? [])].flatMap((name) => [
			"--ro-bind",
			peerPath(name),
			`/home/researcher/.local/bin/${name}`,
		]),
		"--unshare-uts",
		"--unshare-ipc",
		"--hostname",
		"lab",
		"--die-with-parent",
		"--clearenv",
		...Object.entries(env).flatMap(([key, value]) => ["--setenv", key, value]),
		...(pantermCfgDir ? ["--setenv", "PANTERM_TAB", "$PT_TAB", "--setenv", "PANTERM_PANE", "$PT_PANE"] : []),
		"--chdir",
		scenario.repo ? `/home/researcher/projects/${scenario.repo}` : "/home/researcher",
		...(pantermCfgDir && !scenario.pantermShell
			? ["/home/researcher/.local/bin/pancode", ...(scenario.pancodeArgs ?? [])]
			: ["/bin/bash", "--noprofile", "--rcfile", "/home/researcher/.bashrc", "-i"]),
	];
	const script = join(dir, "sandbox.sh");
	const quoted = args.map((arg) => (arg === "$PT_TAB" || arg === "$PT_PANE" ? `"${arg}"` : quote(arg)));
	const prefix = pantermCfgDir ? `PT_TAB="$` + `{PANTERM_TAB:-1}"\nPT_PANE="$` + `{PANTERM_PANE:-1}"\n` : "";
	writeFileSync(script, `#!/bin/sh\n${prefix}exec ${quoted.join(" ")}\n`, { mode: 0o700 });
	if (pantermCfgDir) {
		// Tab/pane launcher invoked by PanTerm when PanCode opens a project tab or worker lane via control.sock.
		const chdirIdx = args.indexOf("--chdir");
		const baseArgs = args.slice(0, chdirIdx);
		const tabQuoted = baseArgs.map((arg) => (arg === "$PT_TAB" || arg === "$PT_PANE" ? `"${arg}"` : quote(arg)));
		const tabScript = join(dir, "sandbox-tab.sh");
		writeFileSync(
			tabScript,
			[
				"#!/bin/sh",
				prefix.trimEnd(),
				`TARGET_DIR="$` + `{1:-/home/researcher}"`,
				'if [ "$#" -gt 0 ]; then shift; fi',
				`exec ${tabQuoted.join(" ")} --chdir "$TARGET_DIR" /home/researcher/.local/bin/pancode "$@"`,
				"",
			].join("\n"),
			{ mode: 0o700 },
		);
	}
	return script;
}

// A peer agent CLI or host tool from the host's PATH, bound read-only into ~/.local/bin.
function peerPath(name) {
	const found = spawnSync("sh", ["-c", 'command -v "$1"', "sh", name], { encoding: "utf8" }).stdout.trim();
	if (!found) throw new Error(`${name} is not on this host's PATH.`);
	return execFileSync("readlink", ["-f", found], { encoding: "utf8" }).trim();
}

class Session {
	constructor(dir, scenario) {
		this.dir = dir;
		this.id = scenario.id;
		this.cols = scenario.cols ?? spec.cols;
		this.rows = scenario.rows ?? spec.rows;
		this.socket = join(dir, "tmux.sock");
		this.cast = join(dir, "raw.cast");
		this.markers = [];
		this.chapters = [];
	}
	tmux(...args) {
		return run("tmux", ["-S", this.socket, ...args], { env: { ...process.env, TMUX: "" } });
	}
	start(script) {
		const config = join(this.dir, "tmux.conf");
		writeFileSync(config, "set -g status off\nset -g history-limit 2000\nset -g escape-time 0\n");
		const record = [
			"asciinema",
			"rec",
			"--quiet",
			"--overwrite",
			"--output-format",
			"asciicast-v2",
			"--window-size",
			`${this.cols}x${this.rows}`,
			"-c",
			'exec "$PANCODE_CAPTURE_SCRIPT"',
			this.cast,
		];
		this.t0 = Date.now();
		run(
			"tmux",
			[
				"-S",
				this.socket,
				"-f",
				config,
				"new-session",
				"-d",
				"-s",
				"cap",
				"-x",
				String(this.cols),
				"-y",
				String(this.rows),
				...record,
			],
			{
				env: {
					PATH: process.env.PATH,
					HOME: this.dir,
					TERM: "xterm-256color",
					TMPDIR: this.dir,
					LANG: "C.UTF-8",
					PANCODE_CAPTURE_SCRIPT: script,
				},
			},
		);
	}
	screen(joined = false) {
		try {
			return this.tmux("capture-pane", "-p", ...(joined ? ["-J"] : []), "-t", "cap");
		} catch {
			return null;
		}
	}
	alive() {
		return spawnSync("tmux", ["-S", this.socket, "has-session", "-t", "cap"]).status === 0;
	}
	now() {
		return (Date.now() - this.t0) / 1000;
	}
	async step(step) {
		if (step.wait !== undefined) {
			const deadline = Date.now() + (step.timeout ?? 60) * 1000;
			const pattern = new RegExp(step.wait, "m");
			while (!pattern.test(this.screen() ?? "")) {
				if (Date.now() > deadline || !this.alive())
					throw new Error(`${this.id}: timed out waiting for /${step.wait}/; screen:\n${this.screen() ?? "(ended)"}`);
				await sleep(150);
			}
		}
		// A live turn asks for approval as often as the model decides to; `until`
		// waits for the turn to end and allows each call that `approve` matches.
		if (step.until !== undefined) {
			const deadline = Date.now() + (step.timeout ?? 300) * 1000;
			const done = new RegExp(step.until, "m");
			const ask = step.approve && new RegExp(step.approve, "m");
			for (;;) {
				const screen = this.screen() ?? "";
				if (done.test(screen)) break;
				if (Date.now() > deadline || !this.alive())
					throw new Error(`${this.id}: timed out waiting for /${step.until}/; screen:\n${screen || "(ended)"}`);
				if (ask?.test(screen)) {
					await sleep((step.read ?? 1.5) * 1000);
					if (step.approveShot && !this.markers.some((marker) => marker.shot === step.approveShot))
						await this.step({ shot: step.approveShot, rows: step.approveRows });
					const key = !step.answer && /\[y\]\s+allow/.test(screen) ? "y" : (step.answer ?? "Enter");
					this.tmux("send-keys", "-t", "cap", key);
					const left = Date.now() + 10000;
					while (ask.test(this.screen() ?? "") && Date.now() < left) await sleep(150);
				}
				await sleep(150);
			}
		}
		if (step.gone !== undefined) {
			const deadline = Date.now() + (step.timeout ?? 60) * 1000;
			const pattern = new RegExp(step.gone, "m");
			while (pattern.test(this.screen() ?? "")) {
				if (Date.now() > deadline) throw new Error(`${this.id}: /${step.gone}/ stayed on screen`);
				await sleep(150);
			}
		}
		// A list whose order depends on the live turn: press `key` until `seek`
		// shows, at most `max` times.
		if (step.seek !== undefined) {
			const pattern = new RegExp(step.seek, "m");
			for (let presses = 0; !pattern.test(this.screen() ?? ""); presses++) {
				if (presses >= (step.max ?? 30)) throw new Error(`${this.id}: /${step.seek}/ not reached with ${step.key}`);
				this.tmux("send-keys", "-t", "cap", step.key ?? "Down");
				await sleep(step.delay ?? 250);
			}
		}
		if (step.pause) await sleep(step.pause * 1000);
		if (step.type !== undefined)
			for (const char of step.type) {
				this.firstKey ??= { time: this.now(), char };
				this.tmux("send-keys", "-t", "cap", "-l", char === ";" ? "\\;" : char);
				await sleep(step.delay ?? 45);
			}
		if (step.keys)
			for (const key of step.keys) {
				this.tmux("send-keys", "-t", "cap", key);
				await sleep(step.delay ?? 120);
			}
		if (step.marker || step.shot) {
			const label = step.marker ?? step.shot;
			this.markers.push({ time: this.now(), label, shot: step.shot, crop: step.rows, still: step.still });
			this.chapters.push({ label, text: this.screen(true) ?? "" });
		}
	}
	async finish(timeout = 30) {
		const deadline = Date.now() + timeout * 1000;
		while (this.alive() && Date.now() < deadline) await sleep(200);
		if (this.alive()) this.tmux("kill-server");
	}
}

// Fixed header, idle gaps capped, markers placed on the same compressed clock.
// endAt names a marker where the published recording ends; what follows it is dropped.
function finishCast(session, endAt) {
	const [, ...lines] = readFileSync(session.cast, "utf8").trimEnd().split("\n");
	const cap = spec.idleCap;
	const events = lines.map((line) => JSON.parse(line)).filter(([, kind]) => kind === "o" || kind === "r");
	// asciinema starts a little after the harness clock; the echo of the first
	// typed key ties the two together.
	const echo = session.firstKey && events.find(([, , data]) => data === session.firstKey.char);
	const offset = echo ? session.firstKey.time - echo[0] : 0;
	const raw = events.map(([time]) => time);
	let shift = 0;
	let last = 0;
	for (const event of events) {
		const gap = event[0] - last;
		if (gap > cap) shift += gap - cap;
		last = event[0];
		event[0] = Math.round((event[0] - shift) * 1e6) / 1e6;
	}
	let markers = session.markers.map((marker) => {
		// A marker sits just after the last output it waited for, so the frame is
		// complete. Scenarios pause before each marker; the margin absorbs clock skew.
		const at = marker.time - offset - 0.15;
		const index = raw.findLastIndex((time) => time <= at);
		const time = Math.round(((events[index]?.[0] ?? 0) + 0.05) * 1000) / 1000;
		return { ...marker, time, index };
	});
	if (endAt) {
		const end = markers.find((marker) => marker.label === endAt);
		if (!end) throw new Error(`${session.id}: the end marker ${endAt} was not reached`);
		events.splice(end.index + 1);
		markers = markers.slice(0, markers.indexOf(end) + 1);
	}
	const all = compactEvents(
		[...events, ...markers.map((marker) => [marker.time, "m", marker.label])].sort((a, b) => a[0] - b[0]),
	);
	const header = { version: 2, width: session.cols, height: session.rows, theme: spec.theme };
	const text = `${[JSON.stringify(header), ...all.map((event) => JSON.stringify(event))].join("\n")}\n`;
	const duration = endAt ? markers.at(-1).time : (events.at(-1)?.[0] ?? 0);
	return { text, markers, duration, events };
}

function transcript(session, scenario) {
	const end = session.chapters.findIndex((chapter) => chapter.label === scenario.endAt);
	const chapters = session.chapters.slice(0, end < 0 ? undefined : end + 1).map(({ label, text }) => {
		const lines = text.split("\n").map((line) => line.trimEnd());
		while (lines.length && !lines.at(-1)) lines.pop();
		return `== ${label}\n\n${lines.join("\n")}`;
	});
	return `${scenario.title}\nRecorded with PanCode ${releaseVersion}. Each section is the ${scenario.gui ? "page text" : "terminal screen"} at that moment.\n\n${chapters.join("\n\n")}\n`;
}

function pngSize(path) {
	const data = readFileSync(path);
	return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

// Records one scenario and scans it. timing gets recordMs, also when recording fails.
async function record(scenario, timing) {
	const begin = Date.now();
	try {
		const dir = join(scratch, scenario.id);
		const outDir = join(dir, "out");
		if (values.rerender) return reuseTake(scenario, dir, outDir, timing);
		prepareHome(dir, scenario);
		mkdirSync(outDir, { recursive: true });
		if (scenario.panterm) return await recordPanterm(scenario, dir, outDir, timing);
		const session = new Session(dir, scenario);
		console.log(`${scenario.id}: recording`);
		session.start(sandboxScript(dir, scenario));
		try {
			for (const step of scenario.steps) {
				await session.step(step);
				// What follows the end marker is dropped from the cast; a live turn may sit at an approval card, so end the session here.
				if (scenario.stopAtEnd && step.marker === scenario.endAt) break;
			}
			if (scenario.gui) return await browse(session, scenario, outDir, timing);
			await session.finish(scenario.exitTimeout ?? 30);
		} catch (error) {
			if (session.alive()) session.tmux("kill-server");
			throw error;
		}
		// A take's markers are placed later by animation.mjs, which also trims its end.
		const cast = finishCast(session, scenario.animation ? undefined : scenario.endAt);
		const text = transcript(session, scenario);
		// Stills are rendered from this cast alone, so scanning it covers them too.
		// Split multi-row Ink redraw frames on CSI cursor positioning so a wrapped /home/researcher ends its row chunk.
		const ESC = "\u001b";
		const rowSplitRe = new RegExp(`(?=${ESC}\\[\\d+;\\d+H)`);
		const csiRe = new RegExp(`${ESC}\\[[0-9;?<>=!]*[ -/]*[@-~]`, "g");
		const rowSplit = (text) => text.split(rowSplitRe);
		// Strip CSI codes while preserving OSC sequences so streamed words like "mini"+"mal" stay whole
		// while OSC URLs/titles and all secrets remain fully scanned.
		const keepOsc = (text) => text.replace(csiRe, "");
		const hits = [
			...scanChunks(
				cast.events.flatMap(([, , data]) => rowSplit(data).map(plain)),
				secrets,
			),
			...scanChunks(
				cast.events.flatMap(([, , data]) => rowSplit(data).map(keepOsc)),
				secrets,
			),
			// The cast file holds these events (some dropped by compaction), its header, and the markers.
			...privacyHits(
				[cast.text.slice(0, cast.text.indexOf("\n")), ...cast.markers.map((marker) => marker.label)].join("\n"),
				secrets,
			),
			...privacyHits(text, secrets),
		];
		writeFileSync(join(outDir, `${scenario.id}.cast`), cast.text);
		writeFileSync(join(outDir, `${scenario.id}.txt`), text);
		if (hits.length) throw new Error(`${scenario.id}: privacy scan failed: ${[...new Set(hits)].join("; ")}`);
		const take = {
			version: pancodeVersion,
			displayVersion: releaseVersion,
			commit: pancodeCommit,
			cols: session.cols,
			rows: session.rows,
			markers: cast.markers,
		};
		writeFileSync(join(dir, "take.json"), `${JSON.stringify(take)}\n`);
		return { scenario, outDir, session: { cols: session.cols, rows: session.rows }, cast, timing };
	} finally {
		timing.recordMs = Date.now() - begin;
	}
}

async function recordPanterm(scenario, dir, outDir, timing) {
	const cfgDir = join(dirname(dir), "_pt");
	mkdirSync(cfgDir, { recursive: true });
	const script = sandboxScript(dir, scenario, { pantermCfgDir: cfgDir });
	const session = new PantermSession({
		dir,
		scenario,
		pantermBin,
		x11LibDir,
		sandboxScript: script,
		tabLauncher: join(dir, "sandbox-tab.sh"),
		outDir,
	});
	console.log(`${scenario.id}: recording in PanTerm (Xvfb)`);
	await session.start();
	try {
		for (const step of scenario.steps) {
			await session.step(step);
		}
	} finally {
		await session.finish();
	}
	const text = transcript(session, scenario);
	writeFileSync(join(outDir, `${scenario.id}.txt`), text);
	const rawStream = existsSync(session.tapLog) ? plain(readFileSync(session.tapLog, "utf8")) : "";
	const rawSecretHits = secrets
		.filter((value) => value && value.length >= 3 && rawStream.includes(value))
		.map(() => "an operator secret or path in raw stream");
	const hits = [...privacyHits(text, secrets), ...rawSecretHits];
	if (hits.length) throw new Error(`${scenario.id}: privacy scan failed: ${[...new Set(hits)].join("; ")}`);
	return { scenario, outDir, pantermShots: session.shots, timing };
}

// The take a finished terminal recording left behind, checked again for private values.
function reuseTake(scenario, dir, outDir, timing) {
	if (scenario.gui || scenario.animation) throw new Error(`${scenario.id}: --rerender covers terminal takes only.`);
	const path = join(dir, "take.json");
	if (!existsSync(path)) throw new Error(`${scenario.id}: no take in ${dir}; record it first.`);
	const take = JSON.parse(readFileSync(path, "utf8"));
	if (take.version !== pancodeVersion)
		throw new Error(`${scenario.id}: the take was recorded on ${take.version}, not ${pancodeVersion}.`);
	const text = readFileSync(join(outDir, `${scenario.id}.cast`), "utf8");
	const events = text
		.trimEnd()
		.split("\n")
		.slice(1)
		.map((line) => JSON.parse(line))
		.filter(([, kind]) => kind === "o");
	const hits = [
		...scanChunks(
			events.map(([, , data]) => plain(data)),
			secrets,
		),
		...privacyHits(text, secrets),
		...privacyHits(readFileSync(join(outDir, `${scenario.id}.txt`), "utf8"), secrets),
	];
	if (hits.length) throw new Error(`${scenario.id}: privacy scan failed: ${[...new Set(hits)].join("; ")}`);
	console.log(`${scenario.id}: reusing the take in ${dir}`);
	// A crop is the scenario's current one, so a crop fix needs no new take.
	const crops = new Map(
		scenario.steps.flatMap((step) => [
			...(step.shot ? [[step.shot, step.rows]] : []),
			...(step.approveShot ? [[step.approveShot, step.approveRows]] : []),
		]),
	);
	const markers = take.markers.map((marker) => (marker.shot ? { ...marker, crop: crops.get(marker.shot) } : marker));
	const cast = { text, markers, events, duration: events.at(-1)?.[0] ?? 0 };
	return { scenario, outDir, session: { cols: take.cols, rows: take.rows }, cast, timing };
}

// Opens the launch link the sandboxed `pancode gui` printed and runs the scenario's gui steps.
async function browse(session, scenario, outDir, timing) {
	const link = (session.screen(true) ?? "").match(/\[pancode:gui\] (http:\/\/127\.0\.0\.1:\d+\/\S*#ticket=\S+)/)?.[1];
	if (!link) throw new Error(`${scenario.id}: no launch link on screen:\n${session.screen()}`);
	const { chromium } = createRequire(join(repo, "apps/pancode-gui/package.json"))("playwright-core");
	const browser = await chromium.launch({ executablePath: values.chrome, headless: true });
	const shots = [];
	let viewport = scenario.viewport ?? { width: 1440, height: 960 };
	try {
		const context = await browser.newContext({
			viewport,
			deviceScaleFactor: 2,
			colorScheme: "dark",
			reducedMotion: "reduce",
		});
		const origin = new URL(link).origin;
		await context.route("**/*", (route) =>
			new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
		);
		const page = await context.newPage();
		await page.goto(link);
		const text = () => page.locator("body").innerText();
		for (const step of scenario.gui) {
			const timeout = (step.timeout ?? 30) * 1000;
			if (step.see !== undefined) {
				const pattern = new RegExp(step.see, "m");
				const deadline = Date.now() + timeout;
				while (!pattern.test(await text())) {
					if (Date.now() > deadline)
						throw new Error(`${scenario.id}: timed out waiting for /${step.see}/; page:\n${await text()}`);
					if (step.approve) {
						const allow = page.locator(step.approve).first();
						if (await allow.isVisible()) await allow.click();
					}
					await sleep(250);
				}
			}
			if (step.resize !== undefined) {
				viewport = step.resize;
				await page.setViewportSize(viewport);
			}
			if (step.pause) await sleep(step.pause * 1000);
			if (step.click !== undefined) await page.locator(step.click).first().click({ timeout });
			if (step.fill !== undefined) await page.locator(step.fill).first().fill(step.text, { timeout });
			if (step.press !== undefined) await page.keyboard.press(step.press);
			if (step.shot !== undefined) {
				const path = join(outDir, `${step.shot}.png`);
				if (step.selector) await page.locator(step.selector).first().screenshot({ path });
				else await page.screenshot({ path, ...(step.clip ? { clip: step.clip } : {}) });
				shots.push({ id: step.shot, path, viewport: { ...viewport }, ...(step.clip ? { clip: step.clip } : {}) });
				session.chapters.push({ label: step.shot, text: await text() });
			}
		}
	} finally {
		await browser.close();
		session.tmux("send-keys", "-t", "cap", "C-c");
		await sleep(1000);
		session.tmux("send-keys", "-t", "cap", "-l", "exit");
		session.tmux("send-keys", "-t", "cap", "Enter");
		await session.finish(10);
	}
	const text = transcript(session, scenario);
	writeFileSync(join(outDir, `${scenario.id}.txt`), text);
	const hits = privacyHits(text, secrets);
	if (hits.length) throw new Error(`${scenario.id}: privacy scan failed: ${[...new Set(hits)].join("; ")}`);
	return { scenario, outDir, shots, timing };
}

async function render(take) {
	if (take.pantermShots) return renderPanterm(take);
	if (take.shots) return renderGui(take);
	const { scenario, outDir, session, cast } = take;
	const stills = cast.markers
		.filter((marker) => marker.shot)
		.map((marker) => ({ id: marker.shot, time: marker.time, crop: marker.crop, rows: session.rows }));
	// A stills-only scenario publishes its stills; its cast stays in scratch for review.
	const poster = scenario.stillsOnly ? null : cast.markers.find((marker) => marker.label === scenario.poster);
	if (!scenario.stillsOnly && !poster)
		throw new Error(`${scenario.id}: the poster marker ${scenario.poster} was not reached`);
	if (poster) stills.push({ id: scenario.id, time: poster.time, rows: session.rows });
	const rendered = await renderStills(cast.text, stills, outDir, values.chrome);
	for (const still of rendered)
		run("python3", [
			"-c",
			"import sys;from PIL import Image;Image.open(sys.argv[1]).save(sys.argv[2],'WEBP',quality=90,method=6)",
			still.path,
			still.path.replace(/\.png$/, ".webp"),
		]);
	const source = `PanCode ${pancodeVersion}${buildNote ? ` (${buildNote})` : ""} ${installed} recorded by site/capture/run.mjs (scenario ${scenario.id}) in a fresh profile: home /home/researcher, host lab, ${session.cols}x${session.rows} terminal, asciinema v2, idle capped at ${spec.idleCap}s.${
		scenario.env
			? ` Environment: ${Object.entries(scenario.env)
					.map(([key, value]) => `${key}=${value}`)
					.join(", ")}.`
			: ""
	}${scenario.settings ? ` Settings: ${scenario.settings.join("; ")}.` : ""}${scenario.live ? ` Chat: ${modelOf(scenario).source}.` : " No model."}${
		scenario.privateNet ? " The sandbox has its own network namespace with only a loopback interface." : ""
	}${scenario.peers ? ` Peer agent CLIs (${scenario.peers.join(", ")}) bound read-only, with no credentials.` : ""}${
		scenario.hostTools ? ` Host tools (${scenario.hostTools.join(", ")}) bound read-only.` : ""
	}${scenario.sourceNote ? ` ${scenario.sourceNote}` : ""}`;
	const entries = {};
	for (const still of rendered) {
		const isCast = still.id === scenario.id;
		const meta = isCast ? scenario.capture : scenario.shots?.[still.id];
		if (!meta) throw new Error(`${scenario.id}: still ${still.id} has no caption in scenarios.json`);
		entries[still.id] = {
			image: meta.image ?? `assets/guides/${still.id}.webp`,
			original: (meta.image ?? `assets/guides/${still.id}.webp`).replace(/\.webp$/, ".png"),
			...pngSize(still.path),
			label: meta.label,
			alt: versioned(meta.alt),
			caption: versioned(meta.caption),
			interface: "Terminal",
			version: releaseVersion,
			capturedAt: today,
			source: isCast
				? source
				: `${source} Still at the "${still.id}" marker${still.crop ? `, rows ${still.crop[0]}-${still.crop[1]}` : ""}, rendered by the site's player at 2x.`,
			...(isCast
				? {
						cast: `assets/casts/${scenario.id}.cast`,
						transcript: `assets/casts/${scenario.id}.txt`,
						cols: session.cols,
						rows: session.rows,
						duration: Math.round(cast.duration * 10) / 10,
						posterAt: poster.time,
					}
				: {}),
		};
	}
	const registryHits = privacyHits(JSON.stringify(entries), secrets);
	if (registryHits.length)
		throw new Error(`${scenario.id}: privacy scan failed on the registry entry: ${registryHits.join("; ")}`);
	writeFileSync(join(outDir, "captures.json"), `${JSON.stringify(entries, null, "\t")}\n`);
	console.log(
		`${scenario.id}: ${Math.round(cast.duration)}s, ${cast.text.length} B, stills ${rendered.map((still) => still.id).join(", ")}`,
	);
	return entries;
}

function renderPanterm({ scenario, outDir, pantermShots }) {
	const entries = {};
	for (const shot of pantermShots) {
		const meta = scenario.shots?.[shot.id];
		if (!meta) throw new Error(`${scenario.id}: PanTerm shot ${shot.id} has no caption in scenarios.json`);
		const win = shot.window ?? { width: 1360, height: 840, scale: 1.5 };
		const source = `PanCode ${pancodeVersion}${buildNote ? ` (${buildNote})` : ""} ${installed} captured in the Linux PanCode window under Xvfb by site/capture/run.mjs (scenario ${scenario.id}) in a fresh profile inside a bubblewrap sandbox (home /home/researcher, host lab), PanCode window ${win.width}x${win.height} at ${win.scale ?? 1.5}x scale, dark theme and reduced motion.${
			scenario.settings ? ` Settings: ${scenario.settings.join("; ")}.` : ""
		}${scenario.live ? ` Chat: ${modelOf(scenario).source}.` : " No model."}${
			scenario.peers ? ` Peer agent CLIs (${scenario.peers.join(", ")}) bound read-only, with no credentials.` : ""
		}${scenario.sourceNote ? ` ${scenario.sourceNote}` : ""}`;
		const image = meta.image ?? `assets/guides/${shot.id}.webp`;
		entries[shot.id] = {
			image,
			original: image.replace(/\.webp$/, ".png"),
			...pngSize(shot.path),
			label: meta.label,
			alt: versioned(meta.alt),
			caption: versioned(meta.caption),
			interface: "PanCode window",
			version: releaseVersion,
			capturedAt: today,
			source: `${source} Window capture at the "${shot.id}" step.`,
		};
	}
	const registryHits = privacyHits(JSON.stringify(entries), secrets);
	if (registryHits.length)
		throw new Error(`${scenario.id}: privacy scan failed on the registry entry: ${registryHits.join("; ")}`);
	writeFileSync(join(outDir, "captures.json"), `${JSON.stringify(entries, null, "\t")}\n`);
	console.log(`${scenario.id}: PanTerm stills ${pantermShots.map((shot) => shot.id).join(", ")}`);
	return entries;
}

function renderGui({ scenario, outDir, shots }) {
	const entries = {};
	for (const shot of shots) {
		const meta = scenario.shots?.[shot.id];
		if (!meta) throw new Error(`${scenario.id}: shot ${shot.id} has no caption in scenarios.json`);
		const vp = shot.viewport ?? scenario.viewport ?? { width: 1440, height: 960 };
		const source = `PanCode ${pancodeVersion}${buildNote ? ` (${buildNote})` : ""} ${installed} recorded by site/capture/run.mjs (scenario ${scenario.id}): a private pancode gui --foreground --no-open server in a fresh profile inside a bubblewrap sandbox (home /home/researcher, host lab), Chrome at ${vp.width}x${vp.height}, device scale 2, dark theme and reduced motion.${
			scenario.settings ? ` Settings: ${scenario.settings.join("; ")}.` : ""
		}${scenario.live ? ` Chat: ${modelOf(scenario).source}.` : " No model."}${
			scenario.sourceNote ? ` ${scenario.sourceNote}` : ""
		}`;
		run("python3", [
			"-c",
			"import sys;from PIL import Image;Image.open(sys.argv[1]).convert('RGB').save(sys.argv[2],'WEBP',quality=90,method=6)",
			shot.path,
			shot.path.replace(/\.png$/, ".webp"),
		]);
		const image = meta.image ?? `assets/guides/${shot.id}.webp`;
		entries[shot.id] = {
			image,
			original: image.replace(/\.webp$/, ".png"),
			...pngSize(shot.path),
			label: meta.label,
			alt: versioned(meta.alt),
			caption: versioned(meta.caption),
			interface: "Desktop (alpha)",
			version: releaseVersion,
			capturedAt: today,
			source: `${source} Screen at the "${shot.id}" step${shot.clip ? `, cropped to ${shot.clip.width}x${shot.clip.height} CSS px` : ""}.`,
		};
	}
	const registryHits = privacyHits(JSON.stringify(entries), secrets);
	if (registryHits.length)
		throw new Error(`${scenario.id}: privacy scan failed on the registry entry: ${registryHits.join("; ")}`);
	writeFileSync(join(outDir, "captures.json"), `${JSON.stringify(entries, null, "\t")}\n`);
	console.log(`${scenario.id}: stills ${shots.map((shot) => shot.id).join(", ")}`);
	return entries;
}

const today = new Date().toISOString().slice(0, 10);
const recorded = [];
const timings = [];
try {
	for (const scenario of scenarios) {
		const timing = {};
		recorded.push(await record(scenario, timing));
	}
	const rendered = {};
	const scopes = [];
	for (const take of recorded) {
		const begin = Date.now();
		const entries = await render(take);
		const scoped = Object.fromEntries(Object.entries(entries).filter(([id]) => !shots || shots.has(id)));
		Object.assign(rendered, values.publish ? scoped : entries);
		scopes.push([take, scoped]);
		take.timing.renderMs = Date.now() - begin;
		timings.push({ id: take.scenario.id, live: Boolean(take.scenario.live), ...take.timing });
	}
	// Checked before anything is published: a figure the take does not show stops the run.
	const alts = altCheck({ scratch, ids: Object.keys(rendered), entries: rendered });
	printAltCheck(alts);
	if (alts.misses.length) {
		process.exitCode = 1;
		if (values.publish) console.log("alt-check: nothing published; fix the alt or caption in scenarios.json and rerun.");
	} else if (values.publish) {
		for (const [take, scoped] of scopes) publish(take.scenario, take.outDir, scoped);
		if (values.all) {
			execFileSync("python3", [join(site, "image-variants.py")], { stdio: "inherit" });
		}
	}

	const seconds = (ms) => Math.round(ms / 100) / 10;
	const report = {
		version: pancodeVersion,
		displayVersion: releaseVersion,
		commit: pancodeCommit,
		release: values.release ?? null,
		installSeconds: seconds(installMs),
		wallSeconds: seconds(Date.now() - startedAt),
		captures: timings.map((timing) => ({
			id: timing.id,
			live: timing.live,
			recordSeconds: seconds(timing.recordMs),
			renderSeconds: seconds(timing.renderMs),
		})),
	};
	writeFileSync(join(scratch, "timings.json"), `${JSON.stringify(report, null, "\t")}\n`);
	for (const capture of report.captures)
		console.log(`timing ${capture.id}: record ${capture.recordSeconds}s, render ${capture.renderSeconds}s`);
	console.log(`timing total: wall ${report.wallSeconds}s (install ${report.installSeconds}s)`);

	if (values.release || values.all) {
		const registry = JSON.parse(readFileSync(join(site, "content/captures.json"), "utf8")).captures;
		const made = new Set(spec.scenarios.flatMap((scenario) => [scenario.id, ...Object.keys(scenario.shots ?? {})]));
		const left = Object.entries(registry)
			.filter(([id, entry]) => (entry.interface === "Terminal" || entry.interface === "PanCode window") && !made.has(id))
			.map(([id, entry]) => `${id} (${entry.version})`);
		if (left.length) console.log(`coverage: no scenario re-records ${left.join(", ")}`);
		const { checked, misses, notes } = quoteCheck({ scratch: values.publish ? undefined : scratch });
		for (const line of [...notes, ...misses]) console.log(`quote-check: ${line}`);
		console.log(`quote-check: ${checked} quoted lines, ${misses.length} not in their recording`);
		if (misses.length) process.exitCode = 1;
	}
} finally {
	await localProxy?.close();
}

function publish(scenario, outDir, entries) {
	mkdirSync(join(site, "assets/casts"), { recursive: true });
	if (!Object.keys(entries).length) return;
	// Every published take ships its transcript, which quote-check reads for tutorial quotes;
	// only a take with its own player capture ships the cast.
	copyFileSync(join(outDir, `${scenario.id}.txt`), join(site, `assets/casts/${scenario.id}.txt`));
	if (entries[scenario.id] && existsSync(join(outDir, `${scenario.id}.cast`)))
		copyFileSync(join(outDir, `${scenario.id}.cast`), join(site, `assets/casts/${scenario.id}.cast`));
	const registry = JSON.parse(readFileSync(join(site, "content/captures.json"), "utf8"));
	for (const [id, entry] of Object.entries(entries)) {
		mkdirSync(dirname(join(site, entry.image)), { recursive: true });
		copyFileSync(join(outDir, `${id}.png`), join(site, entry.original));
		copyFileSync(join(outDir, `${id}.webp`), join(site, entry.image));
		registry.captures[id] = entry;
		if (values["sync-repo-manifest"]) syncManifest(entry);
	}
	writeFileSync(join(site, "content/captures.json"), `${JSON.stringify(registry, null, "\t")}\n`);
	console.log(`${scenario.id}: published to site/assets and content/captures.json`);
}

// A still the repository also ships (assets/media-manifest.json lists the site
// file as a delivery copy) is written to the canonical file too, byte-identical,
// and its manifest entry takes the new hash, size and version.
function syncManifest(entry) {
	const path = join(repo, "assets/media-manifest.json");
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	let changed = false;
	for (const asset of manifest.assets) {
		const file = [entry.original, entry.image].find((name) => asset.copies?.includes(`site/${name}`));
		if (!file) continue;
		copyFileSync(join(site, file), join(repo, asset.source));
		const data = readFileSync(join(repo, asset.source));
		asset.sha256 = createHash("sha256").update(data).digest("hex");
		if (file.endsWith(".png")) asset.dimensions = pngSize(join(repo, asset.source));
		else asset.dimensions = { width: entry.width, height: entry.height };
		asset.capturedVersion = pancodeVersion;
		asset.provenance = entry.source;
		changed = true;
	}
	if (!changed) return;
	// The layout matches scripts/maint/media-assets.py (json.dumps with a tab indent), the manifest's generator.
	writeFileSync(path, `${JSON.stringify(manifest, null, "\t")}\n`);
}
