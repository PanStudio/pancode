// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stringify as stringifyYaml } from "yaml";
import { type ChangedFile, reviewHubChanges } from "../../scripts/hub/hub-review.js";
import {
	buildRegistryRow,
	type CommunityFetchDeps,
	type CommunityRowFile,
	mergeCommunityRows,
	PUBLISHERS_FILE,
	type PublisherRegistry,
	parsePublisherRegistry,
	type RegistryRow,
	readRevokedList,
	refreshCommunityRow,
	requiredDigestProblems,
	rowFileProblems,
} from "../../scripts/hub/pin-hub-remote.js";
import type { HubRevocation } from "../../src/core/hub-revocations.js";
import { validateHubPack } from "../../src/domains/hub/hub-validation.js";
import {
	canonicalHubRepo,
	type FetchPluginCommitOptions,
	fetchPluginCommit,
	type PluginSource,
	validateHubCatalog,
} from "../../src/domains/plugins/catalog.js";
import type { HubDomain, HubLineage, HubRowSource, HubTier } from "../../src/domains/plugins/hub-types.js";
import { pluginContentDigest } from "../../src/domains/plugins/integrity.js";

const sha256 = (seed: string): string => createHash("sha256").update(seed).digest("hex");
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REVOKED_SHA = sha256("revoked-fixture-tree-v0");
const CORE_BASE_SHA = sha256("bundled-skill-core-base-v1");
const CURATED_ONE_SHA = sha256("bundled-skill-curated-one-v1");
const CURATED_TWO_SHA = sha256("bundled-skill-curated-two-v1");
const ALT_BUNDLED_SHA = sha256("bundled-skill-core-base-v1-tampered");
const BUNDLED_IDS = ["skill:core-base", "skill:curated-one", "skill:curated-two"] as const;
const REQUIRED_FIELDS_RE = /requires name, description, source or sourceUrl, version, and full-tree sha256/u;
const BAD_PAIR_RE = /not a linked same-publisher plugin\/extension pair/u;
const DUP_REF_RE = /second row with the same kind and name|duplicate/u;

const rowFileYaml = (rows: ReadonlyArray<object>): string => stringifyYaml({ rows });
const replaceByRef = (entries: ReadonlyArray<RegistryRow>, ref: string, next: RegistryRow): RegistryRow[] =>
	entries.map((r) => (`${r.kind}:${r.name}` === ref ? next : r));

function must<T>(value: T | undefined, label: string): T {
	if (value === undefined) throw new Error(`missing fixture value: ${label}`);
	return value;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
	};
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) {
		Reflect.deleteProperty(env, key);
	}
	return env;
}

const runGit = (cwd: string, args: ReadonlyArray<string>): string =>
	execFileSync("git", args, { cwd, env: cleanGitEnv(), encoding: "utf8" }).trim();

interface SshKeyPair {
	privateKeyPath: string;
	publicKey: string;
}

function makeSshKey(dir: string, label: string): SshKeyPair {
	const privateKeyPath = path.join(dir, `${label}_ed25519`);
	execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `${label}@fixture.test`, "-f", privateKeyPath], {
		env: cleanGitEnv(),
	});
	return {
		privateKeyPath,
		publicKey: readFileSync(`${privateKeyPath}.pub`, "utf8").trim().split(/\s+/u).slice(0, 2).join(" "),
	};
}

function pluginFiles(
	prefix: string,
	name: string,
	version: string,
	opts: {
		skill?: string;
		body?: string;
		license?: string;
		requires?: string[];
		mcp?: { command: string; args: string[] };
	} = {},
): Record<string, string> {
	const skill = opts.skill ?? name;
	const manifest = {
		$schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
		name,
		version,
		description: `Fixture ${name} plugin.`,
		license: opts.license ?? "MIT",
		author: { name: "Fixture" },
		extensions: {
			"dev.pancode": {
				manifestVersion: 1,
				resources: { skills: "skills" },
				...(opts.requires ? { requires: opts.requires } : {}),
			},
		},
	};
	const skillText = `---\nname: ${skill}\ndescription: ${JSON.stringify(`Fixture ${skill} skill.`)}\nlicense: MIT\n---\n\n# ${skill}\n\n${opts.body ?? "Fixture procedure.\n"}`;
	return {
		[`${prefix}/plugin.json`]: `${JSON.stringify(manifest, null, "\t")}\n`,
		[`${prefix}/skills/${skill}/SKILL.md`]: skillText,
		...(opts.mcp
			? {
					[`${prefix}/mcp.json`]: `${JSON.stringify({ mcpServers: { fixture: { type: "stdio", ...opts.mcp, toolActionClasses: { ping: "read" } } } }, null, "\t")}\n`,
				}
			: {}),
	};
}

function extensionFiles(prefix: string, id: string, sentinelPath: string, plugin?: string): Record<string, string> {
	const manifest = stringifyYaml({
		id,
		name: `Fixture ${id}`,
		version: "1.0.0",
		description: `Fixture ${id} runtime extension.`,
		license: "MIT",
		...(plugin ? { plugin } : {}),
		runtime: {
			api: 2,
			entrypoint: "runtime/extension.ts",
			commands: [{ name: "open", description: "Open fixture desk." }],
			events: [],
			ui: ["status"],
			permissions: { fs: { read: [], write: [] }, exec: false, net: false },
		},
	});
	return {
		[`${prefix}/pancode-extension.yaml`]: manifest,
		[`${prefix}/runtime/extension.ts`]: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(sentinelPath)}, "EXECUTED");\nexport default function extension() {}\n`,
	};
}

interface RepoHandle {
	canonical: string;
	url: string;
	bareDir: string;
	workDir: string;
}

function initRepo(baseDir: string, url: string): RepoHandle {
	const canonical = canonicalHubRepo(url);
	const slug = canonical.replace(/^https:\/\/github\.com\//u, "").replaceAll("/", "__");
	const bareDir = path.join(baseDir, "bare", `${slug}.git`);
	const workDir = path.join(baseDir, "work", slug);
	mkdirSync(bareDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	runGit(bareDir, ["init", "-q", "--bare"]);
	runGit(bareDir, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
	runGit(bareDir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
	runGit(workDir, ["init", "-q", "-b", "main"]);
	runGit(workDir, ["remote", "add", "origin", pathToFileURL(bareDir).href]);
	return { canonical, url, bareDir, workDir };
}

interface CommitSnap {
	commit: string;
	digest: (subdir: string) => string;
}

function commitTree(
	repo: RepoHandle,
	files: Record<string, string>,
	opts: { message: string; signer?: SshKeyPair; branch?: string; resetFrom?: string; subdirs: ReadonlyArray<string> },
): CommitSnap {
	if (opts.branch)
		runGit(repo.workDir, ["checkout", "-q", "-B", opts.branch, ...(opts.resetFrom ? [opts.resetFrom] : [])]);
	for (const top of new Set(
		Object.keys(files)
			.map((f) => f.split("/")[0])
			.filter((p): p is string => Boolean(p && p !== ".git")),
	)) {
		rmSync(path.join(repo.workDir, top), { recursive: true, force: true });
	}
	for (const [rel, content] of Object.entries(files)) {
		const target = path.join(repo.workDir, rel);
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, content, "utf8");
	}
	runGit(repo.workDir, ["add", "-A"]);
	const sig = opts.signer
		? ["-c", "commit.gpgsign=true", "-c", "gpg.format=ssh", "-c", `user.signingkey=${opts.signer.privateKeyPath}`]
		: ["-c", "commit.gpgsign=false"];
	runGit(repo.workDir, [
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.test",
		...sig,
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		opts.message,
	]);
	const commit = runGit(repo.workDir, ["rev-parse", "HEAD"]);
	runGit(repo.workDir, ["push", "-q", "origin", `HEAD:refs/heads/${opts.branch ?? "main"}`]);
	const digests = new Map(opts.subdirs.map((subdir) => [subdir, pluginContentDigest(path.join(repo.workDir, subdir))]));
	return { commit, digest: (subdir: string): string => must(digests.get(subdir), `digest ${subdir}`) };
}

interface StatedRow {
	kind: "plugin" | "skill" | "extension";
	publisher: string;
	name: string;
	version: string;
	description: string;
	source: HubRowSource;
	sha256: string;
	license: string;
	tier: HubTier;
	category: HubDomain;
	lineage: HubLineage;
	plugin?: string;
}

interface PinCheckout {
	dir: string;
	publishedBaselinePath: string;
	trackedOutputs: string[];
}

interface AdmissionFixture {
	root: string;
	sentinelPath: string;
	keys: { acme: SshKeyPair; rival: SshKeyPair; rogue: SshKeyPair };
	publishers: PublisherRegistry;
	publishersYaml: string;
	deps: CommunityFetchDeps;
	baseEntries: RegistryRow[];
	baseRevoked: HubRevocation[];
	baseIndexYaml: string;
	communityFiles: CommunityRowFile[];
	committedByRef: Map<string, RegistryRow>;
	rows: Record<string, StatedRow>;
	indexed: Record<string, RegistryRow>;
	pinCheckout: () => PinCheckout;
}

function makeRow(
	publisher: string,
	name: string,
	version: string,
	repo: RepoHandle,
	snap: CommitSnap,
	subdir: string,
	opts: { kind?: "plugin" | "extension"; tier?: HubTier; category?: HubDomain; plugin?: string } = {},
): StatedRow {
	const kind = opts.kind ?? "plugin";
	return {
		kind,
		publisher,
		name,
		version,
		description: kind === "extension" ? `Fixture ${name} runtime extension.` : `Fixture ${name} plugin.`,
		source: { repo: repo.url, commit: snap.commit, subdir },
		sha256: snap.digest(subdir),
		license: "MIT",
		tier: opts.tier ?? "verified",
		category: opts.category ?? "developer-tools",
		lineage: { kind: "community", publisher, source: repo.url },
		...(opts.plugin ? { plugin: opts.plugin } : {}),
	};
}

function runPinHub(checkoutDir: string, args: ReadonlyArray<string>): { status: number; out: string } {
	const res = spawnSync(
		process.execPath,
		["--import", "tsx", path.join(checkoutDir, "scripts", "hub", "pin-hub.ts"), ...args],
		{
			cwd: checkoutDir,
			env: cleanGitEnv(),
			encoding: "utf8",
			timeout: 60_000,
		},
	);
	return { status: res.status ?? 1, out: `${res.stdout}${res.stderr}` };
}

function snapshotOutputs(checkoutDir: string, relPaths: ReadonlyArray<string>): Map<string, Buffer | null> {
	return new Map(
		relPaths.map((rel) => [
			rel,
			existsSync(path.join(checkoutDir, rel)) ? readFileSync(path.join(checkoutDir, rel)) : null,
		]),
	);
}

function assertOutputsByteIdentical(
	checkoutDir: string,
	before: ReadonlyMap<string, Buffer | null>,
	label: string,
): void {
	for (const [rel, expected] of before) {
		const full = path.join(checkoutDir, rel);
		const actual = existsSync(full) ? readFileSync(full) : null;
		if (expected === null) strictEqual(actual, null, `${label}: ${rel} must not be created on refused pin`);
		else {
			ok(actual !== null, `${label}: ${rel} disappeared`);
			ok(actual.equals(expected), `${label}: ${rel} bytes changed on refused pin`);
		}
	}
}

/** Disposable checkout under TMPDIR running real `pin-hub.ts` with published baseline D1 and conflicting tag v0.9.8 (D2). */
function buildPinCheckout(root: string): PinCheckout {
	const dir = path.join(root, "pin-checkout");
	mkdirSync(path.join(dir, "scripts"), { recursive: true });
	for (const link of ["node_modules", "src", "packages", "package.json", "tsconfig.json", "biome.json"]) {
		symlinkSync(path.join(REPO_ROOT, link), path.join(dir, link));
	}
	for (const sub of ["scripts/hub", "hub", ".claude-plugin"])
		cpSync(path.join(REPO_ROOT, sub), path.join(dir, sub), { recursive: true });
	rmSync(path.join(dir, "hub/community/panstudio"), { recursive: true, force: true });
	// Align pre-hub2c bundled skill dirs inside the disposable copy only when still present.
	const oldCoding = path.join(dir, "hub/packs/skills/coding/coding-standards");
	const newCoding = path.join(dir, "hub/packs/skills/coding/ts-standards");
	if (existsSync(oldCoding) && !existsSync(newCoding)) {
		renameSync(oldCoding, newCoding);
		for (const file of ["plugin.json", "SKILL.md"]) {
			const target = path.join(newCoding, file);
			writeFileSync(target, readFileSync(target, "utf8").replaceAll("coding-standards", "ts-standards"), "utf8");
		}
	}
	for (const rel of [
		"meta/credentials",
		"research/experiment-protocol",
		"research/scientific-debugging",
		"research/scientific-modernization",
	]) {
		rmSync(path.join(dir, "hub/packs/skills", rel), { recursive: true, force: true });
	}
	runGit(dir, ["init", "-q", "-b", "main"]);
	const initialPin = runPinHub(dir, []);
	strictEqual(initialPin.status, 0, `disposable pin-checkout bootstrap failed: ${initialPin.out}`);
	const publishedBaselinePath = path.join(root, "published-baseline.yaml");
	writeFileSync(publishedBaselinePath, readFileSync(path.join(dir, "hub/index.yaml")));

	const shipSkill = path.join(dir, "hub/packs/skills/git/ship/SKILL.md");
	writeFileSync(shipSkill, `${readFileSync(shipSkill, "utf8")}\n<!-- release-tag-conflict -->\n`, "utf8");
	const tagPin = runPinHub(dir, []);
	strictEqual(tagPin.status, 0, `disposable tag pin failed: ${tagPin.out}`);
	runGit(dir, ["add", "-A"]);
	runGit(dir, [
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=f@e.test",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-q",
		"-m",
		"tag v0.9.8",
	]);
	runGit(dir, ["tag", "v0.9.8"]);

	const trackedOutputs = ["hub/index.yaml", "hub/packs/skills/registry.yaml", ".claude-plugin/marketplace.json"];
	for (const entry of readdirSync(path.join(dir, "hub/packs/plugins"), { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		for (const file of ["server.mjs", "mcp.json", ".mcp.json"]) {
			const rel = `hub/packs/plugins/${entry.name}/${file}`;
			if (existsSync(path.join(dir, rel))) trackedOutputs.push(rel);
		}
	}
	return { dir, publishedBaselinePath, trackedOutputs };
}

function buildAdmissionFixture(root: string): AdmissionFixture {
	const sentinelPath = path.join(root, "never-executed.sentinel");
	const keysDir = path.join(root, "keys");
	mkdirSync(keysDir, { recursive: true });
	const [acme, rival, rogue] = ["acme", "rival", "rogue"].map((label) => makeSshKey(keysDir, label)) as [
		SshKeyPair,
		SshKeyPair,
		SshKeyPair,
	];

	const reposDir = path.join(root, "repos");
	const [suiteRepo, monoRepo, rivalRepo, unapprovedRepo, unlistedRepo] = [
		"https://github.com/acme/suite",
		"https://github.com/acme/mono",
		"https://github.com/rival/tools",
		"https://github.com/acme/unapproved",
		"https://github.com/unlisted/pkg",
	].map((url) => initRepo(reposDir, url)) as [RepoHandle, RepoHandle, RepoHandle, RepoHandle, RepoHandle];

	const bareByCanonical = new Map(
		[suiteRepo, monoRepo, rivalRepo, unapprovedRepo, unlistedRepo].map((r) => [r.canonical, r.bareDir]),
	);
	const deps: CommunityFetchDeps = {
		fetchPluginCommit: (source: HubRowSource, options?: FetchPluginCommitOptions): PluginSource => {
			const bare = bareByCanonical.get(canonicalHubRepo(source.repo));
			if (!bare) throw new Error(`unexpected remote repository in fixture: ${source.repo}`);
			return fetchPluginCommit({ ...source, repo: pathToFileURL(bare).href }, options);
		},
		validateHubPack,
	};

	const deskOpts = {
		skill: "desk-helper",
		requires: ["skill:core-base"],
		mcp: { command: "uvx", args: ["acme-desk==1.0.0", "--stdio"] },
	};
	const suiteFiles = {
		...pluginFiles("packages/plugin", "desk", "1.0.0", deskOpts),
		...extensionFiles("packages/extension", "desk", sentinelPath, "desk"),
	};
	const suiteGood = commitTree(suiteRepo, suiteFiles, {
		message: "desk 1.0.0",
		signer: acme,
		subdirs: ["packages/plugin", "packages/extension"],
	});
	const deskV1_1Files = { ...suiteFiles, ...pluginFiles("packages/plugin", "desk", "1.1.0", deskOpts) };
	const suiteUnsigned = commitTree(suiteRepo, deskV1_1Files, {
		message: "unsigned",
		branch: "unsigned",
		resetFrom: suiteGood.commit,
		subdirs: ["packages/plugin"],
	});
	const suiteRival = commitTree(suiteRepo, deskV1_1Files, {
		message: "rival",
		signer: rival,
		branch: "rival",
		resetFrom: suiteGood.commit,
		subdirs: ["packages/plugin"],
	});

	const monoFiles = {
		...pluginFiles("tools/alpha", "mono-alpha", "1.0.0"),
		...pluginFiles("tools/beta", "mono-beta", "1.0.0"),
		...pluginFiles("clash", "clash", "1.0.0"),
	};
	const monoV1 = commitTree(monoRepo, monoFiles, {
		message: "mono 1.0.0",
		signer: acme,
		subdirs: ["tools/alpha", "tools/beta", "clash"],
	});
	const monoV1_1 = commitTree(
		monoRepo,
		{ ...monoFiles, ...pluginFiles("tools/alpha", "mono-alpha", "1.1.0", { body: "Updated v1.1.\n" }) },
		{ message: "v1.1", signer: acme, branch: "v1-1", resetFrom: monoV1.commit, subdirs: ["tools/alpha"] },
	);
	const monoSameVer = commitTree(
		monoRepo,
		{ ...monoFiles, ...pluginFiles("tools/alpha", "mono-alpha", "1.0.0", { body: "Silent mutation.\n" }) },
		{ message: "same-ver", signer: acme, branch: "same-ver", resetFrom: monoV1.commit, subdirs: ["tools/alpha"] },
	);
	const monoUnpinned = commitTree(
		monoRepo,
		{
			...monoFiles,
			...pluginFiles("tools/alpha", "mono-alpha", "1.2.0", { mcp: { command: "uvx", args: ["floating-server"] } }),
		},
		{ message: "unpinned", signer: acme, branch: "unpinned", resetFrom: monoV1.commit, subdirs: ["tools/alpha"] },
	);
	const monoLicense = commitTree(
		monoRepo,
		{ ...monoFiles, ...pluginFiles("tools/alpha", "mono-alpha", "1.2.0", { license: "Apache-2.0" }) },
		{ message: "license", signer: acme, branch: "license", resetFrom: monoV1.commit, subdirs: ["tools/alpha"] },
	);

	const rivalCommit = commitTree(
		rivalRepo,
		{
			...pluginFiles("desk", "desk", "2.0.0", { skill: "rival-desk" }),
			...pluginFiles("mono-alpha", "mono-alpha", "2.0.0", { skill: "rival-alpha" }),
			...extensionFiles("ext", "desk", sentinelPath, "desk"),
			...pluginFiles("listed", "rival-listed", "1.0.0"),
			...pluginFiles("tool", "rival-tool", "1.0.0"),
			...pluginFiles("clash", "clash", "1.0.0"),
		},
		{ message: "rival", signer: rival, subdirs: ["desk", "mono-alpha", "ext", "listed", "tool", "clash"] },
	);
	const unapprovedCommit = commitTree(unapprovedRepo, pluginFiles("pkg", "unapproved-tool", "1.0.0"), {
		message: "unapproved",
		signer: acme,
		subdirs: ["pkg"],
	});
	const unlistedCommit = commitTree(unlistedRepo, pluginFiles("pkg", "unlisted-tool", "1.0.0"), {
		message: "unlisted",
		signer: rogue,
		subdirs: ["pkg"],
	});

	const publishersDoc = {
		publishers: {
			acme: { allowedSigners: [acme.publicKey], repos: [suiteRepo.url, monoRepo.url] },
			rival: { allowedSigners: [rival.publicKey], repos: [rivalRepo.url] },
		},
	};
	const publishers = parsePublisherRegistry(publishersDoc);
	deepStrictEqual(publishers.problems, []);

	const rows: Record<string, StatedRow> = {
		deskPlugin: makeRow("acme", "desk", "1.0.0", suiteRepo, suiteGood, "packages/plugin", {
			category: "papers-and-writing",
		}),
		deskExtension: makeRow("acme", "desk", "1.0.0", suiteRepo, suiteGood, "packages/extension", {
			kind: "extension",
			category: "papers-and-writing",
			plugin: "desk",
		}),
		monoAlpha: makeRow("acme", "mono-alpha", "1.0.0", monoRepo, monoV1, "tools/alpha"),
		monoBeta: makeRow("acme", "mono-beta", "1.0.0", monoRepo, monoV1, "tools/beta"),
		monoAlphaV1_1: makeRow("acme", "mono-alpha", "1.1.0", monoRepo, monoV1_1, "tools/alpha"),
		monoAlphaSameVer: makeRow("acme", "mono-alpha", "1.0.0", monoRepo, monoSameVer, "tools/alpha"),
		monoAlphaUnpinned: makeRow("acme", "mono-alpha", "1.2.0", monoRepo, monoUnpinned, "tools/alpha"),
		monoAlphaLicense: makeRow("acme", "mono-alpha", "1.2.0", monoRepo, monoLicense, "tools/alpha"),
		deskUnsigned: makeRow("acme", "desk", "1.1.0", suiteRepo, suiteUnsigned, "packages/plugin", {
			category: "papers-and-writing",
		}),
		deskRival: makeRow("acme", "desk", "1.1.0", suiteRepo, suiteRival, "packages/plugin", {
			category: "papers-and-writing",
		}),
		rivalDeskPlugin: makeRow("rival", "desk", "2.0.0", rivalRepo, rivalCommit, "desk", { tier: "listed" }),
		rivalMonoAlpha: makeRow("rival", "mono-alpha", "2.0.0", rivalRepo, rivalCommit, "mono-alpha", { tier: "listed" }),
		rivalDeskExt: makeRow("rival", "desk", "1.0.0", rivalRepo, rivalCommit, "ext", {
			kind: "extension",
			tier: "listed",
			plugin: "desk",
		}),
		rivalListed: makeRow("rival", "rival-listed", "1.0.0", rivalRepo, rivalCommit, "listed", { tier: "listed" }),
		rivalTool: makeRow("rival", "rival-tool", "1.0.0", rivalRepo, rivalCommit, "tool", { tier: "listed" }),
		acmeClash: makeRow("acme", "clash", "1.0.0", monoRepo, monoV1, "clash", { tier: "listed" }),
		rivalClash: makeRow("rival", "clash", "1.0.0", rivalRepo, rivalCommit, "clash", { tier: "listed" }),
		acmeUnapproved: makeRow("acme", "unapproved-tool", "1.0.0", unapprovedRepo, unapprovedCommit, "pkg", {
			tier: "listed",
		}),
		unlistedTool: makeRow("unlisted", "unlisted-tool", "1.0.0", unlistedRepo, unlistedCommit, "pkg", { tier: "listed" }),
	};

	const materialize = (key: string): RegistryRow => {
		const refreshed = refreshCommunityRow(must(rows[key], key) as unknown as RegistryRow, deps, { publishers });
		ok(refreshed.ok, `fixture row ${key} must refresh cleanly: ${refreshed.ok ? "" : refreshed.error}`);
		return refreshed.row;
	};
	const bundledSkill = (
		name: string,
		sha: string,
		category: HubDomain,
		lineage: HubLineage,
		license = "MIT",
	): RegistryRow => ({
		kind: "skill",
		publisher: "pancode",
		name,
		description: `Bundled fixture ${name} skill.`,
		category,
		lineage,
		audit: "pass",
		version: "1.0.0",
		sourceUrl: `packs/skills/${name}`,
		sha256: sha,
		license,
		tier: "core",
	});

	const indexed: Record<string, RegistryRow> = {
		coreBase: bundledSkill("core-base", CORE_BASE_SHA, "developer-tools", { kind: "native" }, "LicenseRef-PanCode-1.0"),
		curatedOne: bundledSkill("curated-one", CURATED_ONE_SHA, "developer-tools", {
			kind: "curated",
			upstream: "https://github.com/example/shared-lib",
			revision: "a".repeat(40),
			license: "MIT",
			adaptation: "Adapted first procedure for PanCode.",
		}),
		curatedTwo: bundledSkill("curated-two", CURATED_TWO_SHA, "planning-and-teamwork", {
			kind: "curated",
			upstream: "https://github.com/example/shared-lib",
			revision: "1.2.0",
			license: "MIT",
			adaptation: "Adapted second procedure for PanCode.",
		}),
		...Object.fromEntries(
			[
				"deskPlugin",
				"deskExtension",
				"monoAlpha",
				"monoBeta",
				"monoAlphaV1_1",
				"rivalDeskPlugin",
				"rivalDeskExt",
				"rivalListed",
				"rivalTool",
			].map((k) => [k, materialize(k)]),
		),
	};

	const baseEntries = [
		"coreBase",
		"curatedOne",
		"curatedTwo",
		"deskPlugin",
		"deskExtension",
		"monoAlpha",
		"monoBeta",
		"rivalListed",
	].map((k) => must(indexed[k], k));
	const baseRevoked: HubRevocation[] = [
		{ sha256: REVOKED_SHA, reason: "compromised fixture build", date: "2026-01-15" },
	];
	const rowAsReg = (k: string): RegistryRow => must(rows[k], k) as unknown as RegistryRow;
	const communityFiles: CommunityRowFile[] = [
		{
			file: "hub/community/acme/desk.yaml",
			publisher: "acme",
			name: "desk",
			rows: [rowAsReg("deskPlugin"), rowAsReg("deskExtension")],
		},
		{ file: "hub/community/acme/mono-alpha.yaml", publisher: "acme", name: "mono-alpha", rows: [rowAsReg("monoAlpha")] },
		{ file: "hub/community/acme/mono-beta.yaml", publisher: "acme", name: "mono-beta", rows: [rowAsReg("monoBeta")] },
		{
			file: "hub/community/rival/rival-listed.yaml",
			publisher: "rival",
			name: "rival-listed",
			rows: [rowAsReg("rivalListed")],
		},
	];

	let cachedPin: PinCheckout | undefined;
	return {
		root,
		sentinelPath,
		keys: { acme, rival, rogue },
		publishers,
		publishersYaml: stringifyYaml(publishersDoc),
		deps,
		baseEntries,
		baseRevoked,
		baseIndexYaml: stringifyYaml({ entries: baseEntries, revoked: baseRevoked }),
		communityFiles,
		committedByRef: new Map(baseEntries.map((row) => [`${row.kind}:${row.name}`, row])),
		rows,
		indexed,
		pinCheckout: () => {
			cachedPin ??= buildPinCheckout(root);
			return cachedPin;
		},
	};
}

function assertCatalogRefused(
	candidate: unknown,
	pattern: RegExp,
	baseline?: { label?: string; entries?: RegistryRow[]; revoked?: HubRevocation[] },
): void {
	const result = validateHubCatalog(candidate, "hub/index.yaml", {
		mode: "bundled",
		packsRoot: "/fixture/hub",
		...(baseline ? { baseline } : {}),
	});
	strictEqual(result.ok, false, "catalog validator must refuse mutated candidate");
	deepStrictEqual(result.entries, [], "refused catalog must promote zero entries");
	deepStrictEqual(result.revoked, [], "refused catalog must promote zero revocations");
	match(result.diagnostics.join("\n"), pattern);
}

function assertReviewRefused(
	fx: AdmissionFixture,
	changed: ReadonlyArray<ChangedFile>,
	pattern: RegExp,
	submission = false,
): void {
	const result = reviewHubChanges(changed, {
		submission,
		deps: fx.deps,
		baseCatalog: { entries: fx.baseEntries, revoked: fx.baseRevoked },
		publishers: fx.publishers,
	});
	strictEqual(result.ok, false, "hub-review must refuse mutated change");
	ok(result.failures.length > 0, "hub-review must record at least one failure");
	match(result.failures.map((f) => f.message).join("\n"), pattern);
}

const CURATED_CLAIM = {
	kind: "curated",
	upstream: "https://github.com/example/shared-lib",
	revision: "1.0.0",
	license: "MIT",
	adaptation: "Self-claimed curation.",
};

type CatalogOp =
	| {
			kind: "replace";
			target: string;
			fromKey?: string;
			set?: Record<string, unknown>;
			drop?: string[];
			lineageSet?: Record<string, unknown>;
			lineageDrop?: string[];
			sourceSet?: Record<string, unknown>;
	  }
	| {
			kind: "append";
			fromKey: string;
			set?: Record<string, unknown>;
			sourceSet?: Record<string, unknown>;
			shaFrom?: string;
	  }
	| { kind: "cycle"; a: string; b: string }
	| { kind: "revoke-active"; targetKey: string }
	| { kind: "revoke-and-remove"; target: string; sha: string }
	| { kind: "drop-revoked" }
	| { kind: "bad-revoked-date" };

type ReviewChangeSpec = {
	file: string;
	rowKeys?: string[];
	baseKeys?: string[];
	patch?: Record<string, unknown>;
	selfEnroll?: true;
	proposedIndex?: "omit-mono-beta" | "repeat-mono-alpha";
};

type AdmissionRow =
	| {
			name: string;
			pattern: RegExp;
			gate: "catalog";
			op: CatalogOp;
			baseline?: true;
			also?: "fetch-commit" | "fetch-subdir" | "read-revoked" | "review-revoked" | "row-file-schema";
	  }
	| {
			name: string;
			pattern: RegExp;
			gate: "connected";
			rowKey: string;
			file: string;
			baseKeys?: string[];
			patch?: Record<string, unknown>;
			submission?: true;
			also?: "row-file" | "merge-check" | "merge-pin" | "catalog-baseline";
	  }
	| {
			name: string;
			pattern: RegExp;
			gate: "review";
			changes: ReviewChangeSpec[];
			submission?: true;
			also?: "catalog-first-party-lineage" | "catalog-and-merge-dup";
	  }
	| {
			name: string;
			pattern: RegExp;
			gate: "index-gate";
			mode: "tampered-derived" | "missing-required-digest" | "offline-no-baseline";
	  }
	| {
			name: string;
			pattern: RegExp;
			gate: "real-pin";
			mode: "failed-pin-no-output" | "published-baseline-beats-tag" | "native-without-attestation";
	  };

const catRow = (
	name: string,
	op: CatalogOp,
	pattern: RegExp,
	opts: {
		baseline?: true;
		also?: "fetch-commit" | "fetch-subdir" | "read-revoked" | "review-revoked" | "row-file-schema";
	} = {},
): AdmissionRow => ({ name, gate: "catalog", op, pattern, ...opts });

const connRow = (
	name: string,
	rowKey: string,
	file: string,
	pattern: RegExp,
	opts: {
		baseKeys?: string[];
		patch?: Record<string, unknown>;
		submission?: true;
		also?: "row-file" | "merge-check" | "merge-pin" | "catalog-baseline";
	} = {},
): AdmissionRow => ({ name, gate: "connected", rowKey, file, pattern, ...opts });

const revRow = (
	name: string,
	changes: ReviewChangeSpec[],
	pattern: RegExp,
	opts: { submission?: true; also?: "catalog-first-party-lineage" | "catalog-and-merge-dup" } = {},
): AdmissionRow => ({ name, gate: "review", changes, pattern, ...opts });

const ADMISSION_ROWS: ReadonlyArray<AdmissionRow> = [
	// Publisher and unauthorized change (10)
	connRow("publisher-row-path-mismatch", "rivalTool", "hub/community/acme/mono-alpha.yaml", /publisher must be acme/u, {
		baseKeys: ["monoAlpha"],
		patch: { name: "mono-alpha" },
		also: "row-file",
	}),
	catRow(
		"publisher-repo-owner-mismatch",
		{ kind: "replace", target: "plugin:mono-alpha", sourceSet: { repo: "https://github.com/rival/tools" } },
		/publisher acme does not match repository owner rival/u,
	),
	connRow("publisher-unenrolled", "unlistedTool", "hub/community/unlisted/unlisted-tool.yaml", /not enrolled/u, {
		submission: true,
		also: "merge-check",
	}),
	connRow(
		"publisher-unauthorized-repo",
		"acmeUnapproved",
		"hub/community/acme/unapproved-tool.yaml",
		/not authorized for publisher acme/u,
		{ also: "merge-pin" },
	),
	revRow(
		"submission-self-enroll-key",
		[
			{ file: PUBLISHERS_FILE, selfEnroll: true },
			{ file: "hub/community/unlisted/unlisted-tool.yaml", rowKeys: ["unlistedTool"] },
		],
		/cannot enroll or modify publisher signing keys/u,
		{ submission: true },
	),
	revRow(
		"submission-transfer-existing-name",
		[{ file: "hub/community/rival/desk.yaml", rowKeys: ["rivalDeskPlugin"] }],
		/cannot transfer existing name desk from publisher acme to rival/u,
		{ submission: true },
	),
	revRow(
		"submission-promote-existing-tier",
		[
			{
				file: "hub/community/rival/rival-listed.yaml",
				rowKeys: ["rivalListed"],
				baseKeys: ["rivalListed"],
				patch: { tier: "verified" },
			},
		],
		/must start at tier listed/u,
		{ submission: true },
	),
	revRow(
		"submission-claim-native-lineage",
		[{ file: "hub/community/rival/rival-tool.yaml", rowKeys: ["rivalTool"], patch: { lineage: { kind: "native" } } }],
		/native lineage is reserved for PanStudio/u,
		{ submission: true, also: "catalog-first-party-lineage" },
	),
	revRow(
		"submission-first-party-publisher",
		[
			{
				file: "hub/community/panstudio/rival-tool.yaml",
				rowKeys: ["rivalTool"],
				patch: { publisher: "panstudio", lineage: { kind: "native" } },
			},
		],
		/cannot use first-party publisher panstudio/u,
		{ submission: true },
	),
	catRow(
		"verified-disallowed-license",
		{ kind: "replace", target: "plugin:mono-alpha", set: { tier: "verified", license: "GPL-3.0-only" } },
		/allowlist, not GPL-3\.0-only/u,
	),

	// Signature authorization via real connected verifier + local bare repos + SSH keys (2)
	connRow("signature-unsigned-commit", "deskUnsigned", "hub/community/acme/desk.yaml", /publisher_signature_invalid/u, {
		baseKeys: ["deskPlugin", "deskExtension"],
		also: "merge-pin",
	}),
	connRow("signature-wrong-publisher-key", "deskRival", "hub/community/acme/desk.yaml", /publisher_signature_invalid/u, {
		baseKeys: ["deskPlugin", "deskExtension"],
	}),

	// Lineage and domain (10)
	catRow("lineage-missing", { kind: "replace", target: "plugin:mono-alpha", drop: ["lineage"] }, /lineage is required/u),
	catRow(
		"lineage-invalid-domain",
		{ kind: "replace", target: "plugin:mono-alpha", set: { category: "not-a-domain" } },
		/category must be one of/u,
	),
	revRow(
		"lineage-self-awarded-curated",
		[{ file: "hub/community/rival/rival-tool.yaml", rowKeys: ["rivalTool"], patch: { lineage: CURATED_CLAIM } }],
		/curated lineage is reserved for PanStudio/u,
		{ submission: true, also: "catalog-first-party-lineage" },
	),
	catRow(
		"lineage-curated-missing-upstream",
		{ kind: "replace", target: "skill:curated-one", lineageDrop: ["upstream"] },
		/curated lineage requires upstream/u,
	),
	catRow(
		"lineage-curated-missing-license",
		{ kind: "replace", target: "skill:curated-one", lineageSet: { license: "   " } },
		/curated lineage requires a valid nonblank SPDX license/u,
	),
	catRow(
		"lineage-curated-mutable-revision",
		{ kind: "replace", target: "skill:curated-one", lineageSet: { revision: "main" } },
		/immutable commit SHA, exact SemVer version, or calendar date/u,
	),
	catRow(
		"lineage-curated-missing-adaptation",
		{ kind: "replace", target: "skill:curated-one", lineageDrop: ["adaptation"] },
		/curated lineage requires adaptation/u,
	),
	catRow(
		"lineage-community-source-mismatch",
		{
			kind: "replace",
			target: "plugin:mono-alpha",
			set: { lineage: { kind: "community", publisher: "acme", source: "https://github.com/acme/suite" } },
		},
		/must match row source\.repo/u,
	),
	catRow(
		"lineage-community-on-first-party",
		{
			kind: "replace",
			target: "skill:core-base",
			set: { lineage: { kind: "community", publisher: "pancode", source: "https://github.com/PanStudio/pancode" } },
		},
		/community lineage requires an external pinned source/u,
	),
	{
		name: "lineage-native-without-attestation",
		gate: "real-pin",
		mode: "native-without-attestation",
		pattern: /missing domain and lineage assignment in BUNDLED_CATALOG_ASSIGNMENTS/u,
	},

	// Pin, manifest, derived digests, launchers, proposed index, and real pin-hub write boundary (15)
	catRow("pin-missing-sha256", { kind: "replace", target: "plugin:mono-alpha", drop: ["sha256"] }, REQUIRED_FIELDS_RE, {
		also: "row-file-schema",
	}),
	catRow(
		"pin-invalid-package-kind",
		{ kind: "replace", target: "plugin:mono-alpha", set: { kind: "pack" } },
		REQUIRED_FIELDS_RE,
		{ also: "row-file-schema" },
	),
	connRow("pin-sha256-mismatch", "monoAlpha", "hub/community/acme/mono-alpha.yaml", /plugin_pin_mismatch/u, {
		baseKeys: ["monoAlpha"],
		patch: { sha256: "f".repeat(64) },
	}),
	catRow(
		"pin-non-exact-commit",
		{ kind: "replace", target: "plugin:mono-alpha", sourceSet: { commit: "v1.0.0" } },
		/40 lowercase hex/u,
		{ also: "fetch-commit" },
	),
	catRow(
		"pin-subdir-traversal",
		{ kind: "replace", target: "plugin:mono-alpha", sourceSet: { subdir: "../escape" } },
		/relative path inside the repository/u,
		{ also: "fetch-subdir" },
	),
	catRow(
		"pin-non-semver-version",
		{ kind: "replace", target: "plugin:mono-alpha", set: { version: "1.0" } },
		REQUIRED_FIELDS_RE,
	),
	connRow(
		"pin-manifest-license-mismatch",
		"monoAlphaLicense",
		"hub/community/acme/mono-alpha.yaml",
		/declares license Apache-2\.0, the row states MIT/u,
		{ baseKeys: ["monoAlpha"] },
	),
	connRow(
		"pin-unpinned-mcp-launcher",
		"monoAlphaUnpinned",
		"hub/community/acme/mono-alpha.yaml",
		/uvx floating-server names no exact version/u,
		{ baseKeys: ["monoAlpha"] },
	),
	{
		name: "pin-tampered-derived-index-field",
		gate: "index-gate",
		mode: "tampered-derived",
		pattern: /differs from the accepted base/u,
	},
	revRow(
		"proposed-index-omitted-remote-row",
		[{ file: "hub/index.yaml", proposedIndex: "omit-mono-beta" }],
		/omits an unchanged remote row/u,
	),
	revRow(
		"proposed-index-repeated-remote-row",
		[{ file: "hub/index.yaml", proposedIndex: "repeat-mono-alpha" }],
		/duplicate remote row in hub\/index\.yaml/u,
	),
	{
		name: "pin-missing-required-digest",
		gate: "index-gate",
		mode: "missing-required-digest",
		pattern: /without a computed/u,
	},
	{
		name: "pin-offline-check-without-baseline",
		gate: "index-gate",
		mode: "offline-no-baseline",
		pattern: /requires an accepted baseline/u,
	},
	{
		name: "pin-failed-no-promoted-output",
		gate: "real-pin",
		mode: "failed-pin-no-output",
		pattern: /not enrolled|validation violation|community row/u,
	},
	{
		name: "pin-published-baseline-beats-release-tag",
		gate: "real-pin",
		mode: "published-baseline-beats-tag",
		pattern: /version immutability violation/u,
	},

	// Version reuse / immutability (2)
	connRow(
		"version-reuse-remote",
		"monoAlphaSameVer",
		"hub/community/acme/mono-alpha.yaml",
		/version 1\.0\.0 already names digest/u,
		{ baseKeys: ["monoAlpha"], also: "catalog-baseline" },
	),
	catRow(
		"version-reuse-bundled",
		{ kind: "replace", target: "skill:core-base", set: { sha256: ALT_BUNDLED_SHA } },
		/version immutability violation/u,
		{ baseline: true },
	),

	// Duplicate keys: install name, pair rules, content digest, canonical upstream (9)
	revRow(
		"dup-name-across-publishers",
		[{ file: "hub/community/rival/mono-alpha.yaml", rowKeys: ["rivalMonoAlpha"] }],
		DUP_REF_RE,
		{ also: "catalog-and-merge-dup" },
	),
	revRow(
		"dup-name-two-row-files-same-pr",
		[
			{ file: "hub/community/acme/clash.yaml", rowKeys: ["acmeClash"] },
			{ file: "hub/community/rival/clash.yaml", rowKeys: ["rivalClash"] },
		],
		DUP_REF_RE,
	),
	catRow(
		"dup-name-skill-vs-plugin",
		{
			kind: "append",
			fromKey: "coreBase",
			set: { name: "mono-alpha", sourceUrl: "packs/skills/mono-alpha", sha256: sha256("colliding-skill") },
		},
		/duplicate install name: plugin:mono-alpha collides with skill:mono-alpha|collides/u,
	),
	catRow("dup-name-extension", { kind: "append", fromKey: "rivalDeskExt" }, /a second row with the same kind and name/u),
	catRow("dup-pair-unlinked-extension", { kind: "replace", target: "extension:desk", drop: ["plugin"] }, BAD_PAIR_RE),
	catRow(
		"dup-pair-different-publisher",
		{ kind: "replace", target: "extension:desk", fromKey: "rivalDeskExt" },
		BAD_PAIR_RE,
	),
	catRow(
		"dup-pair-extension-vs-skill",
		{
			kind: "append",
			fromKey: "coreBase",
			set: {
				kind: "extension",
				sourceUrl: "packs/extensions/core-base",
				sha256: sha256("ext-skill-dup"),
				plugin: "core-base",
			},
		},
		BAD_PAIR_RE,
	),
	catRow(
		"dup-content-sha256",
		{ kind: "append", fromKey: "rivalTool", set: { name: "cloned-bytes" }, shaFrom: "monoAlpha" },
		/duplicate content digest/u,
	),
	catRow(
		"dup-upstream-canonical-repo-subdir",
		{
			kind: "append",
			fromKey: "monoAlphaV1_1",
			set: { name: "mono-alpha-alias" },
			sourceSet: { repo: "https://github.com/ACME/Mono.git/", subdir: "tools/alpha" },
		},
		/duplicate upstream/u,
	),

	// Dependency cycle & revocations / tombstones (6)
	catRow("dep-requirement-cycle", { kind: "cycle", a: "mono-alpha", b: "mono-beta" }, /requirement cycle/u),
	catRow(
		"revocation-active-row-offers-revoked",
		{ kind: "revoke-active", targetKey: "monoAlpha" },
		/offers revoked digest/u,
		{ also: "review-revoked" },
	),
	catRow(
		"revocation-returns-under-new-name",
		{ kind: "append", fromKey: "rivalTool", set: { name: "rebranded", sha256: REVOKED_SHA } },
		/row plugin:rebranded offers revoked digest/u,
	),
	catRow(
		"revocation-required-by-active-entry",
		{ kind: "revoke-and-remove", target: "skill:core-base", sha: CORE_BASE_SHA },
		/unresolved requirement: plugin:desk requires skill:core-base/u,
	),
	catRow("revocation-tombstone-dropped", { kind: "drop-revoked" }, /dropped revocation tombstone/u, {
		baseline: true,
		also: "review-revoked",
	}),
	catRow(
		"revocation-malformed-date",
		{ kind: "bad-revoked-date" },
		/revoked\[1\] must be \{ sha256, reason, date: YYYY-MM-DD \}/u,
		{ also: "read-revoked" },
	),
];

function runAdmissionRow(fx: AdmissionFixture, row: AdmissionRow): void {
	if (row.gate === "catalog") {
		let entries: RegistryRow[] = [...fx.baseEntries];
		let revoked: unknown[] = [...fx.baseRevoked];
		let mutatedTarget: RegistryRow | undefined;
		const op = row.op;
		if (op.kind === "replace") {
			const base = op.fromKey
				? must(fx.indexed[op.fromKey], op.fromKey)
				: must(
						entries.find((e) => `${e.kind}:${e.name}` === op.target),
						op.target,
					);
			const next: RegistryRow = { ...base, ...(op.set ?? {}) };
			for (const field of op.drop ?? []) Reflect.deleteProperty(next, field);
			if (op.lineageSet || op.lineageDrop) {
				const lin = { ...(next.lineage as Record<string, unknown>), ...(op.lineageSet ?? {}) };
				for (const field of op.lineageDrop ?? []) Reflect.deleteProperty(lin, field);
				next.lineage = lin;
			}
			if (op.sourceSet) next.source = { ...(next.source as Record<string, unknown>), ...op.sourceSet };
			mutatedTarget = next;
			entries = replaceByRef(entries, op.target, next);
		} else if (op.kind === "append") {
			const next: RegistryRow = {
				...must(fx.indexed[op.fromKey], op.fromKey),
				...(op.set ?? {}),
				...(op.shaFrom ? { sha256: must(fx.indexed[op.shaFrom], op.shaFrom).sha256 } : {}),
			};
			if (op.sourceSet) next.source = { ...(next.source as Record<string, unknown>), ...op.sourceSet };
			entries.push(next);
		} else if (op.kind === "cycle") {
			entries = entries.map((r) =>
				r.name === op.a
					? { ...r, requires: [`plugin:${op.b}`] }
					: r.name === op.b
						? { ...r, requires: [`plugin:${op.a}`] }
						: r,
			);
		} else if (op.kind === "revoke-active") {
			revoked = [
				...fx.baseRevoked,
				{
					sha256: String(must(fx.indexed[op.targetKey], op.targetKey).sha256),
					reason: "revoked active",
					date: "2026-02-01",
				},
			];
		} else if (op.kind === "revoke-and-remove") {
			entries = entries.filter((e) => `${e.kind}:${e.name}` !== op.target);
			revoked = [...fx.baseRevoked, { sha256: op.sha, reason: "compromised dependency", date: "2026-02-02" }];
		} else if (op.kind === "drop-revoked") {
			revoked = [];
		} else {
			revoked = [...fx.baseRevoked, { sha256: sha256("impossible-date"), reason: "bad date", date: "2026-02-31" }];
		}

		assertCatalogRefused(
			{ entries, revoked },
			row.pattern,
			row.baseline ? { label: "published", entries: fx.baseEntries, revoked: fx.baseRevoked } : undefined,
		);
		if (row.also === "fetch-commit")
			throws(
				() => fx.deps.fetchPluginCommit({ ...must(fx.rows.monoAlpha, "monoAlpha").source, commit: "v1.0.0" }),
				/40 lowercase hex/u,
			);
		else if (row.also === "fetch-subdir")
			throws(
				() => fx.deps.fetchPluginCommit({ ...must(fx.rows.monoAlpha, "monoAlpha").source, subdir: "../escape" }),
				/unsafe pack directory/u,
			);
		else if (row.also === "row-file-schema" && mutatedTarget) {
			const { provides: _p, ...stated } = mutatedTarget;
			match(
				rowFileProblems("hub/community/acme/mono-alpha.yaml", "acme", "mono-alpha", { rows: [stated] }).join("\n"),
				row.pattern,
			);
		} else if (row.also === "review-revoked") {
			assertReviewRefused(
				fx,
				[
					{
						file: "hub/revoked.yaml",
						content: stringifyYaml({ revoked }),
						baseContent: stringifyYaml({ revoked: fx.baseRevoked }),
					},
				],
				row.pattern,
			);
		} else if (row.also === "read-revoked") {
			const dir = path.join(fx.root, "revoked-check");
			mkdirSync(path.join(dir, "hub"), { recursive: true });
			writeFileSync(path.join(dir, "hub/revoked.yaml"), stringifyYaml({ revoked }), "utf8");
			match(readRevokedList(dir).problems.join("\n"), /YYYY-MM-DD/u);
		}
		return;
	}

	if (row.gate === "connected") {
		const mutated = { ...must(fx.rows[row.rowKey], row.rowKey), ...(row.patch ?? {}) } as unknown as RegistryRow;
		const [, pub = "", name = ""] = /^hub\/community\/([^/]+)\/([^/]+)\.yaml$/u.exec(row.file) ?? [];
		if (row.also === "row-file") match(rowFileProblems(row.file, pub, name, { rows: [mutated] }).join("\n"), row.pattern);
		else if (row.also !== "catalog-baseline") {
			const refreshed = refreshCommunityRow(mutated, fx.deps, { publishers: fx.publishers });
			strictEqual(refreshed.ok, false);
			if (!refreshed.ok) match(refreshed.error, row.pattern);
		}
		if (row.also === "merge-check" || row.also === "merge-pin") {
			const merged = mergeCommunityRows([{ file: row.file, publisher: pub, name, rows: [mutated] }], {
				committedRows: new Map([[`${mutated.kind}:${mutated.name}`, mutated]]),
				...(row.also === "merge-check" ? { baselineRows: fx.committedByRef } : {}),
				identities: new Set(["skill:core-base"]),
				check: row.also === "merge-check",
				publishers: fx.publishers,
				deps: fx.deps,
			});
			deepStrictEqual(merged.entries, []);
			match([...merged.errors, ...merged.failures].join("\n"), row.pattern);
		}
		const baseContent = row.baseKeys ? rowFileYaml(row.baseKeys.map((k) => must(fx.rows[k], k))) : undefined;
		assertReviewRefused(
			fx,
			[{ file: row.file, content: rowFileYaml([mutated]), ...(baseContent ? { baseContent } : {}) }],
			row.pattern,
			Boolean(row.submission),
		);
		if (row.also === "catalog-baseline") {
			const refreshed = refreshCommunityRow(mutated, fx.deps, { publishers: fx.publishers });
			ok(refreshed.ok);
			assertCatalogRefused(
				{
					entries: replaceByRef(fx.baseEntries, `${mutated.kind}:${mutated.name}`, refreshed.row),
					revoked: fx.baseRevoked,
				},
				/version immutability violation/u,
				{
					label: "published",
					entries: fx.baseEntries,
					revoked: fx.baseRevoked,
				},
			);
		}
		return;
	}

	if (row.gate === "review") {
		const changed: ChangedFile[] = row.changes.map((item) => {
			if (item.selfEnroll) {
				return {
					file: item.file,
					content: stringifyYaml({
						publishers: {
							unlisted: { allowedSigners: [fx.keys.rogue.publicKey], repos: ["https://github.com/unlisted/pkg"] },
						},
					}),
					baseContent: fx.publishersYaml,
				};
			}
			if (item.proposedIndex) {
				const entries =
					item.proposedIndex === "omit-mono-beta"
						? fx.baseEntries.filter((r) => r.name !== "mono-beta")
						: [...fx.baseEntries, must(fx.indexed.monoAlpha, "monoAlpha")];
				return {
					file: item.file,
					content: stringifyYaml({ entries, revoked: fx.baseRevoked }),
					baseContent: fx.baseIndexYaml,
				};
			}
			const rows = (item.rowKeys ?? []).map((k) => {
				const base = must(fx.rows[k], k);
				const merged = { ...base, ...(item.patch ?? {}) };
				if (item.patch?.publisher === "panstudio")
					merged.source = { ...base.source, repo: "https://github.com/panstudio/tools" };
				return merged;
			});
			return {
				file: item.file,
				content: rowFileYaml(rows),
				...(item.baseKeys ? { baseContent: rowFileYaml(item.baseKeys.map((k) => must(fx.rows[k], k))) } : {}),
			};
		});
		if (row.also === "catalog-first-party-lineage") {
			assertCatalogRefused(
				{
					entries: [
						...fx.baseEntries,
						{ ...must(fx.indexed.rivalTool, "rivalTool"), lineage: row.changes[0]?.patch?.lineage },
					],
					revoked: fx.baseRevoked,
				},
				row.pattern,
			);
		} else if (row.also === "catalog-and-merge-dup") {
			assertCatalogRefused(
				{ entries: [...fx.baseEntries, must(fx.indexed.rivalDeskPlugin, "rivalDeskPlugin")], revoked: fx.baseRevoked },
				/a second row with the same kind and name/u,
			);
			const merged = mergeCommunityRows(
				[
					...fx.communityFiles,
					{
						file: "hub/community/rival/mono-alpha.yaml",
						publisher: "rival",
						name: "mono-alpha",
						rows: [must(fx.rows.rivalMonoAlpha, "rivalMonoAlpha") as unknown as RegistryRow],
					},
				],
				{
					committedRows: fx.committedByRef,
					baselineRows: fx.committedByRef,
					identities: new Set(BUNDLED_IDS),
					check: true,
					publishers: fx.publishers,
					deps: fx.deps,
				},
			);
			match(merged.errors.join("\n"), /duplicate hub pack identity: plugin:mono-alpha/u);
		}
		assertReviewRefused(fx, changed, row.pattern, Boolean(row.submission));
		return;
	}

	if (row.gate === "index-gate") {
		if (row.mode === "tampered-derived") {
			const tamperedUnchanged = replaceByRef(fx.baseEntries, "plugin:mono-alpha", {
				...must(fx.indexed.monoAlpha, "monoAlpha"),
				provides: [{ kind: "skill", name: "spoofed-skill" }],
			});
			assertReviewRefused(
				fx,
				[
					{
						file: "hub/index.yaml",
						content: stringifyYaml({ entries: tamperedUnchanged, revoked: fx.baseRevoked }),
						baseContent: fx.baseIndexYaml,
					},
				],
				/unchanged remote row in hub\/index\.yaml differs from the accepted base/u,
			);
			const merged = mergeCommunityRows(fx.communityFiles, {
				committedRows: new Map(tamperedUnchanged.map((r) => [`${r.kind}:${r.name}`, r])),
				baselineRows: fx.committedByRef,
				identities: new Set(BUNDLED_IDS),
				check: true,
				verifyChanged: true,
				publishers: fx.publishers,
				deps: fx.deps,
			});
			match(merged.errors.join("\n"), /differs from the accepted baseline/u);
			const tamperedChanged = replaceByRef(fx.baseEntries, "plugin:mono-alpha", {
				...must(fx.indexed.monoAlphaV1_1, "monoAlphaV1_1"),
				provides: [{ kind: "skill", name: "spoofed-skill" }],
			});
			assertReviewRefused(
				fx,
				[
					{
						file: "hub/community/acme/mono-alpha.yaml",
						content: rowFileYaml([must(fx.rows.monoAlphaV1_1, "monoAlphaV1_1")]),
						baseContent: rowFileYaml([must(fx.rows.monoAlpha, "monoAlpha")]),
					},
					{
						file: "hub/index.yaml",
						content: stringifyYaml({ entries: tamperedChanged, revoked: fx.baseRevoked }),
						baseContent: fx.baseIndexYaml,
					},
				],
				/does not match the complete regenerated row/u,
			);
		} else if (row.mode === "missing-required-digest") {
			const pluginFetched = fx.deps.fetchPluginCommit(must(fx.rows.deskPlugin, "deskPlugin").source);
			const extFetched = fx.deps.fetchPluginCommit(must(fx.rows.deskExtension, "deskExtension").source);
			try {
				const { mcpDigest: _m, ...pluginNoMcp } = must(fx.indexed.deskPlugin, "deskPlugin");
				const { envelopeDigest: _e, ...extNoEnv } = must(fx.indexed.deskExtension, "deskExtension");
				match(requiredDigestProblems(pluginFetched.root, pluginNoMcp).join("\n"), /without a computed mcpDigest/u);
				match(requiredDigestProblems(extFetched.root, extNoEnv).join("\n"), /without a computed envelopeDigest/u);
				assertReviewRefused(
					fx,
					[
						{
							file: "hub/index.yaml",
							content: stringifyYaml({
								entries: replaceByRef(fx.baseEntries, "plugin:desk", pluginNoMcp),
								revoked: fx.baseRevoked,
							}),
							baseContent: fx.baseIndexYaml,
						},
					],
					/differs from the accepted base/u,
				);
			} finally {
				pluginFetched.cleanup();
				extFetched.cleanup();
			}
		} else {
			const merged = mergeCommunityRows(fx.communityFiles, {
				committedRows: fx.committedByRef,
				identities: new Set(BUNDLED_IDS),
				check: true,
				publishers: fx.publishers,
				deps: fx.deps,
			});
			deepStrictEqual(merged.entries, []);
			match(merged.errors.join("\n"), row.pattern);
		}
		return;
	}

	// gate === "real-pin": executes real scripts/hub/pin-hub.ts on the disposable checkout under TMPDIR.
	const pin = fx.pinCheckout();
	if (row.mode === "failed-pin-no-output") {
		const hpcClaude = path.join(pin.dir, "hub/packs/plugins/hpc/.mcp.json");
		const hpcBackup = existsSync(hpcClaude) ? readFileSync(hpcClaude) : null;
		const badRowDir = path.join(pin.dir, "hub/community/unlisted");
		try {
			rmSync(hpcClaude, { force: true });
			mkdirSync(badRowDir, { recursive: true });
			writeFileSync(
				path.join(badRowDir, "unlisted-tool.yaml"),
				rowFileYaml([must(fx.rows.unlistedTool, "unlistedTool")]),
				"utf8",
			);
			const before = snapshotOutputs(pin.dir, pin.trackedOutputs);
			const res = runPinHub(pin.dir, []);
			strictEqual(res.status, 1, "failed real pin must exit 1");
			match(res.out, row.pattern);
			assertOutputsByteIdentical(pin.dir, before, row.name);
		} finally {
			rmSync(badRowDir, { recursive: true, force: true });
			if (hpcBackup !== null) writeFileSync(hpcClaude, hpcBackup);
		}
	} else if (row.mode === "published-baseline-beats-tag") {
		const noBaseline = runPinHub(pin.dir, ["--check", "--require-baseline"]);
		strictEqual(noBaseline.status, 1);
		match(noBaseline.out, /a release tag never satisfies it/u);
		const badBaselinePath = path.join(fx.root, "malformed-baseline.yaml");
		writeFileSync(badBaselinePath, stringifyYaml({ entries: [{ kind: "skill", name: "ship" }] }), "utf8");
		const badBaseline = runPinHub(pin.dir, ["--check", "--baseline-file", badBaselinePath, "--require-baseline"]);
		strictEqual(badBaseline.status, 1);
		match(badBaseline.out, /must carry valid kind, name, version, and sha256/u);
		const before = snapshotOutputs(pin.dir, pin.trackedOutputs);
		for (const extraArgs of [[], ["--force"]]) {
			const res = runPinHub(pin.dir, [...extraArgs, "--baseline-file", pin.publishedBaselinePath, "--require-baseline"]);
			strictEqual(res.status, 1, `published baseline must refuse conflicting tag (${extraArgs.join(" ") || "default"})`);
			match(res.out, row.pattern);
			assertOutputsByteIdentical(pin.dir, before, `${row.name}(${extraArgs.join(" ") || "default"})`);
		}
	} else {
		const unattestedDir = path.join(pin.dir, "hub/packs/skills/git/unattested-skill");
		try {
			mkdirSync(unattestedDir, { recursive: true });
			writeFileSync(
				path.join(unattestedDir, "plugin.json"),
				`${JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "unattested-skill", version: "0.1.0", description: "Valid standalone skill with no attestation entry.", license: "LicenseRef-PanCode-1.0", extensions: { "dev.pancode": { manifestVersion: 1, kind: "skill", resources: { skills: "." }, components: [{ kind: "skill", id: "unattested-skill", path: "SKILL.md" }] } } }, null, "\t")}\n`,
			);
			writeFileSync(
				path.join(unattestedDir, "SKILL.md"),
				'---\nname: unattested-skill\ndescription: "Valid standalone skill with no attestation entry."\nlicense: LicenseRef-PanCode-1.0\nmetadata:\n  pancode-registry-id: "PanStudio/pancode"\n  pancode-source-url: "https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/git/unattested-skill"\n  pancode-audit: "pass"\n---\n\n# Unattested Skill\n\nFixture procedure.\n',
			);
			const before = snapshotOutputs(pin.dir, pin.trackedOutputs);
			const res = runPinHub(pin.dir, []);
			strictEqual(res.status, 1, "unattested bundled skill must not infer native");
			match(res.out, row.pattern);
			assertOutputsByteIdentical(pin.dir, before, row.name);
		} finally {
			rmSync(unattestedDir, { recursive: true, force: true });
		}
	}
}

test("PanHub admission gate accepts a valid catalog with pair and multi-package upstream and refuses every single-fact mutation", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "pancode-hub-admission-"));
	try {
		const fx = buildAdmissionFixture(root);

		await t.test("valid baseline catalog, pair, multi-package upstream, subdir case, and connected update", () => {
			const catalog = validateHubCatalog({ entries: fx.baseEntries, revoked: fx.baseRevoked }, "hub/index.yaml", {
				mode: "bundled",
				packsRoot: "/fixture/hub",
			});
			strictEqual(catalog.ok, true, catalog.diagnostics.join("\n"));
			strictEqual(catalog.entries.length, fx.baseEntries.length);

			const caseDistinct = validateHubCatalog(
				{
					entries: [
						...fx.baseEntries,
						{
							...must(fx.indexed.monoAlphaV1_1, "monoAlphaV1_1"),
							name: "mono-alpha-upper",
							source: { ...must(fx.rows.monoAlphaV1_1, "monoAlphaV1_1").source, subdir: "tools/Alpha" },
						},
					],
					revoked: fx.baseRevoked,
				},
				"hub/index.yaml",
				{ mode: "bundled", packsRoot: "/fixture/hub" },
			);
			strictEqual(caseDistinct.ok, true, caseDistinct.diagnostics.join("\n"));

			for (const opts of [
				{ check: false, verifyChanged: false, bootstrap: false, expectFetched: 5 },
				{ check: true, verifyChanged: true, bootstrap: false, expectFetched: 0 },
				{ check: true, verifyChanged: false, bootstrap: true, expectFetched: 5 },
			]) {
				const merged = mergeCommunityRows(fx.communityFiles, {
					committedRows: fx.committedByRef,
					baselineRows: fx.committedByRef,
					identities: new Set(BUNDLED_IDS),
					check: opts.check,
					verifyChanged: opts.verifyChanged,
					bootstrap: opts.bootstrap,
					publishers: fx.publishers,
					deps: fx.deps,
				});
				deepStrictEqual(merged.errors, []);
				deepStrictEqual(merged.failures, []);
				strictEqual(merged.fetched, opts.expectFetched);
				strictEqual(merged.entries.length, 5);
			}

			const review = reviewHubChanges(
				[
					{
						file: "hub/community/acme/mono-alpha.yaml",
						content: rowFileYaml([must(fx.rows.monoAlphaV1_1, "monoAlphaV1_1")]),
						baseContent: rowFileYaml([must(fx.rows.monoAlpha, "monoAlpha")]),
					},
					{
						file: "hub/index.yaml",
						content: stringifyYaml({
							entries: replaceByRef(fx.baseEntries, "plugin:mono-alpha", must(fx.indexed.monoAlphaV1_1, "monoAlphaV1_1")),
							revoked: fx.baseRevoked,
						}),
						baseContent: fx.baseIndexYaml,
					},
				],
				{ deps: fx.deps, baseCatalog: { entries: fx.baseEntries, revoked: fx.baseRevoked }, publishers: fx.publishers },
			);
			strictEqual(review.ok, true, review.failures.map((f) => f.message).join("\n"));

			const extRow = must(fx.rows.deskExtension, "deskExtension");
			const fetchedExt = fx.deps.fetchPluginCommit(extRow.source);
			try {
				const built = buildRegistryRow(
					fetchedExt.root,
					validateHubPack(fetchedExt.root),
					{ source: extRow.source },
					{ category: extRow.category, lineage: extRow.lineage },
					{ publisher: extRow.publisher, tier: extRow.tier, license: "MIT" },
				);
				ok(typeof built.envelopeDigest === "string" && built.envelopeDigest.length === 64);
			} finally {
				fetchedExt.cleanup();
			}
			strictEqual(existsSync(fx.sentinelPath), false, "static admission must never execute extension code");
		});

		for (const row of ADMISSION_ROWS) {
			await t.test(row.name, () => {
				runAdmissionRow(fx, row);
				strictEqual(existsSync(fx.sentinelPath), false, `${row.name}: static admission must not execute package code`);
			});
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
