// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
	parsePublisherRegistry,
	type RegistryRow,
	readRevokedList,
	refreshCommunityRow,
	requiredDigestProblems,
	rowFileProblems,
} from "../../scripts/hub/pin-hub-remote.js";
import { sha256Hex } from "../../src/core/hash.js";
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
import {
	cleanGitEnv,
	commitTree,
	extensionManifestYaml,
	initFixtureRepo,
	makeSshKey,
	mcpJson,
	pluginManifest,
	type RepoHandle,
	readOptionalBytes,
	runGit,
	type SshKeyPair,
	skillMd,
	writeFiles,
} from "./hub-gate-fixtures.js";

type Rec = Record<string, unknown>;
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REVOKED_SHA = sha256Hex("revoked-fixture-tree-v0");
const CORE_BASE_SHA = sha256Hex("bundled-skill-core-base-v1");
const CURATED_ONE_SHA = sha256Hex("bundled-skill-curated-one-v1");
const CURATED_TWO_SHA = sha256Hex("bundled-skill-curated-two-v1");
const ALT_BUNDLED_SHA = sha256Hex("bundled-skill-core-base-v1-tampered");
const BUNDLED_IDS = ["skill:core-base", "skill:curated-one", "skill:curated-two"] as const;
const F_ALPHA = "hub/community/acme/mono-alpha.yaml";
const F_DESK = "hub/community/acme/desk.yaml";
const F_RIVAL = "hub/community/rival/rival-tool.yaml";
const REQUIRED_FIELDS_RE = /requires name, description, source or sourceUrl, version, and full-tree sha256/u;
const BAD_PAIR_RE = /not a linked same-publisher plugin\/extension pair/u;
const DUP_REF_RE = /second row with the same kind and name|duplicate/u;
const CURATED_CLAIM = {
	kind: "curated" as const,
	upstream: "https://github.com/example/shared-lib",
	revision: "1.0.0",
	license: "MIT",
	adaptation: "Self-claimed curation.",
};

const rowFileYaml = (rows: ReadonlyArray<object>): string => stringifyYaml({ rows });
const replaceByRef = (entries: ReadonlyArray<RegistryRow>, ref: string, next: RegistryRow): RegistryRow[] =>
	entries.map((r) => (`${r.kind}:${r.name}` === ref ? next : r));

function must<T>(value: T | undefined, label: string): T {
	if (value === undefined) throw new Error(`missing fixture value: ${label}`);
	return value;
}

type RowOpts = { kind?: "plugin" | "extension"; tier?: HubTier; category?: HubDomain; plugin?: string };
type RowSpec = readonly [string, string, string, string, RepoHandle, ReturnType<typeof commitTree>, string, RowOpts?];
type StatedRow = ReturnType<typeof makeRow>;
type PinCheckout = ReturnType<typeof buildPinCheckout>;
type AdmissionFixture = ReturnType<typeof buildAdmissionFixture>;

const rowOf = (fx: AdmissionFixture, k: string): StatedRow => must(fx.rows[k], k);
const idxOf = (fx: AdmissionFixture, k: string): RegistryRow => must(fx.indexed[k], k);
const indexDiff = (fx: AdmissionFixture, entries: RegistryRow[]): ChangedFile => ({
	file: "hub/index.yaml",
	content: stringifyYaml({ entries, revoked: fx.baseRevoked }),
	baseContent: fx.baseIndexYaml,
});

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
	return {
		[`${prefix}/plugin.json`]: pluginManifest({
			name,
			version,
			description: `Fixture ${name} plugin.`,
			...(opts.license ? { license: opts.license } : {}),
			...(opts.requires ? { requires: opts.requires } : {}),
		}),
		[`${prefix}/skills/${skill}/SKILL.md`]: skillMd(skill, `Fixture ${skill} skill.`, opts.body),
		...(opts.mcp ? { [`${prefix}/mcp.json`]: mcpJson(opts.mcp.command, opts.mcp.args) } : {}),
	};
}

function extensionFiles(prefix: string, id: string, sentinelPath: string, plugin?: string): Record<string, string> {
	return {
		[`${prefix}/pancode-extension.yaml`]: extensionManifestYaml({
			id,
			version: "1.0.0",
			description: `Fixture ${id} runtime extension.`,
			...(plugin ? { plugin } : {}),
		}),
		[`${prefix}/runtime/extension.ts`]: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(sentinelPath)}, "EXECUTED");\nexport default function extension() {}\n`,
	};
}

function makeRow(
	publisher: string,
	name: string,
	version: string,
	repo: RepoHandle,
	snap: ReturnType<typeof commitTree>,
	subdir: string,
	opts: RowOpts = {},
) {
	const kind: "plugin" | "extension" = opts.kind ?? "plugin";
	return {
		kind,
		publisher,
		name,
		version,
		description: kind === "extension" ? `Fixture ${name} runtime extension.` : `Fixture ${name} plugin.`,
		source: { repo: repo.url, commit: snap.commit, subdir } as HubRowSource,
		sha256: snap.digest(subdir),
		license: "MIT",
		tier: (opts.tier ?? "verified") as HubTier,
		category: (opts.category ?? "developer-tools") as HubDomain,
		lineage: { kind: "community", publisher, source: repo.url } as HubLineage,
		...(opts.plugin ? { plugin: opts.plugin } : {}),
	};
}

function runPinHub(checkoutDir: string, args: ReadonlyArray<string>): { status: number; out: string } {
	const res = spawnSync(
		process.execPath,
		["--import", "tsx", path.join(checkoutDir, "scripts/hub/pin-hub.ts"), ...args],
		{
			cwd: checkoutDir,
			env: cleanGitEnv(),
			encoding: "utf8",
			timeout: 60_000,
		},
	);
	return { status: res.status ?? 1, out: `${res.stdout}${res.stderr}` };
}

function snapshotOutputs(checkoutDir: string, relPaths: ReadonlyArray<string>): Map<string, Buffer | undefined> {
	return new Map(relPaths.map((rel) => [rel, readOptionalBytes(path.join(checkoutDir, rel))]));
}

function assertOutputsByteIdentical(
	checkoutDir: string,
	before: ReadonlyMap<string, Buffer | undefined>,
	label: string,
): void {
	for (const [rel, expected] of before) {
		const actual = readOptionalBytes(path.join(checkoutDir, rel));
		if (expected === undefined) strictEqual(actual, undefined, `${label}: ${rel} must not be created on refused pin`);
		else {
			ok(actual !== undefined, `${label}: ${rel} disappeared`);
			ok(actual.equals(expected), `${label}: ${rel} bytes changed on refused pin`);
		}
	}
}

/** Disposable checkout under TMPDIR running real `pin-hub.ts` with published baseline D1 and conflicting tag v0.9.8 (D2). */
function buildPinCheckout(root: string) {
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

function buildAdmissionFixture(root: string) {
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
	].map((url) => initFixtureRepo(reposDir, url)) as [RepoHandle, RepoHandle, RepoHandle, RepoHandle, RepoHandle];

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

	const branchCommit = (
		repo: RepoHandle,
		base: Record<string, string>,
		resetFrom: string,
		branch: string,
		patch: Record<string, string>,
		subdir: string,
		signer?: SshKeyPair,
	) =>
		commitTree(
			repo,
			{ ...base, ...patch },
			{ message: branch, branch, resetFrom, subdirs: [subdir], ...(signer ? { signer } : {}) },
		);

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
	const deskV1_1Patch = pluginFiles("packages/plugin", "desk", "1.1.0", deskOpts);
	const suiteUnsigned = branchCommit(
		suiteRepo,
		suiteFiles,
		suiteGood.commit,
		"unsigned",
		deskV1_1Patch,
		"packages/plugin",
	);
	const suiteRival = branchCommit(
		suiteRepo,
		suiteFiles,
		suiteGood.commit,
		"rival",
		deskV1_1Patch,
		"packages/plugin",
		rival,
	);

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
	const monoBranch = (branch: string, ver: string, opts: Parameters<typeof pluginFiles>[3]) =>
		branchCommit(
			monoRepo,
			monoFiles,
			monoV1.commit,
			branch,
			pluginFiles("tools/alpha", "mono-alpha", ver, opts),
			"tools/alpha",
			acme,
		);
	const monoV1_1 = monoBranch("v1-1", "1.1.0", { body: "Updated v1.1.\n" });
	const monoSameVer = monoBranch("same-ver", "1.0.0", { body: "Silent mutation.\n" });
	const monoUnpinned = monoBranch("unpinned", "1.2.0", { mcp: { command: "uvx", args: ["floating-server"] } });
	const monoLicense = monoBranch("license", "1.2.0", { license: "Apache-2.0" });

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

	const rowSpecs: ReadonlyArray<RowSpec> = [
		["deskPlugin", "acme", "desk", "1.0.0", suiteRepo, suiteGood, "packages/plugin", { category: "papers-and-writing" }],
		[
			"deskExtension",
			"acme",
			"desk",
			"1.0.0",
			suiteRepo,
			suiteGood,
			"packages/extension",
			{ kind: "extension", category: "papers-and-writing", plugin: "desk" },
		],
		["monoAlpha", "acme", "mono-alpha", "1.0.0", monoRepo, monoV1, "tools/alpha"],
		["monoBeta", "acme", "mono-beta", "1.0.0", monoRepo, monoV1, "tools/beta"],
		["monoAlphaV1_1", "acme", "mono-alpha", "1.1.0", monoRepo, monoV1_1, "tools/alpha"],
		["monoAlphaSameVer", "acme", "mono-alpha", "1.0.0", monoRepo, monoSameVer, "tools/alpha"],
		["monoAlphaUnpinned", "acme", "mono-alpha", "1.2.0", monoRepo, monoUnpinned, "tools/alpha"],
		["monoAlphaLicense", "acme", "mono-alpha", "1.2.0", monoRepo, monoLicense, "tools/alpha"],
		[
			"deskUnsigned",
			"acme",
			"desk",
			"1.1.0",
			suiteRepo,
			suiteUnsigned,
			"packages/plugin",
			{ category: "papers-and-writing" },
		],
		["deskRival", "acme", "desk", "1.1.0", suiteRepo, suiteRival, "packages/plugin", { category: "papers-and-writing" }],
		["rivalDeskPlugin", "rival", "desk", "2.0.0", rivalRepo, rivalCommit, "desk", { tier: "listed" }],
		["rivalMonoAlpha", "rival", "mono-alpha", "2.0.0", rivalRepo, rivalCommit, "mono-alpha", { tier: "listed" }],
		[
			"rivalDeskExt",
			"rival",
			"desk",
			"1.0.0",
			rivalRepo,
			rivalCommit,
			"ext",
			{ kind: "extension", tier: "listed", plugin: "desk" },
		],
		["rivalListed", "rival", "rival-listed", "1.0.0", rivalRepo, rivalCommit, "listed", { tier: "listed" }],
		["rivalTool", "rival", "rival-tool", "1.0.0", rivalRepo, rivalCommit, "tool", { tier: "listed" }],
		["acmeClash", "acme", "clash", "1.0.0", monoRepo, monoV1, "clash", { tier: "listed" }],
		["rivalClash", "rival", "clash", "1.0.0", rivalRepo, rivalCommit, "clash", { tier: "listed" }],
		["acmeUnapproved", "acme", "unapproved-tool", "1.0.0", unapprovedRepo, unapprovedCommit, "pkg", { tier: "listed" }],
		["unlistedTool", "unlisted", "unlisted-tool", "1.0.0", unlistedRepo, unlistedCommit, "pkg", { tier: "listed" }],
	];
	const rows: Record<string, StatedRow> = Object.fromEntries(
		rowSpecs.map(([key, pub, name, ver, repo, snap, sub, opts]) => [key, makeRow(pub, name, ver, repo, snap, sub, opts)]),
	);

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
			...CURATED_CLAIM,
			revision: "a".repeat(40),
			adaptation: "Adapted first procedure.",
		}),
		curatedTwo: bundledSkill("curated-two", CURATED_TWO_SHA, "planning-and-teamwork", {
			...CURATED_CLAIM,
			revision: "1.2.0",
			adaptation: "Adapted second procedure.",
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

	const baseKeys = [
		"coreBase",
		"curatedOne",
		"curatedTwo",
		"deskPlugin",
		"deskExtension",
		"monoAlpha",
		"monoBeta",
		"rivalListed",
	];
	const baseEntries = baseKeys.map((k) => must(indexed[k], k));
	const baseRevoked: HubRevocation[] = [
		{ sha256: REVOKED_SHA, reason: "compromised fixture build", date: "2026-01-15" },
	];
	const rowAsReg = (k: string): RegistryRow => must(rows[k], k) as unknown as RegistryRow;
	const communityFiles: CommunityRowFile[] = [
		{ file: F_DESK, publisher: "acme", name: "desk", rows: [rowAsReg("deskPlugin"), rowAsReg("deskExtension")] },
		{ file: F_ALPHA, publisher: "acme", name: "mono-alpha", rows: [rowAsReg("monoAlpha")] },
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
		pinCheckout: (): PinCheckout => {
			cachedPin ??= buildPinCheckout(root);
			return cachedPin;
		},
	};
}

function mergeCommunity(
	fx: AdmissionFixture,
	files: ReadonlyArray<CommunityRowFile>,
	opts: {
		committed?: ReadonlyMap<string, RegistryRow>;
		baseline?: ReadonlyMap<string, RegistryRow>;
		check: boolean;
		verifyChanged?: boolean;
		bootstrap?: boolean;
	},
) {
	return mergeCommunityRows(files, {
		committedRows: opts.committed ?? fx.committedByRef,
		...(opts.baseline ? { baselineRows: opts.baseline } : {}),
		identities: new Set(BUNDLED_IDS),
		check: opts.check,
		...(opts.verifyChanged ? { verifyChanged: true } : {}),
		...(opts.bootstrap ? { bootstrap: true } : {}),
		publishers: fx.publishers,
		deps: fx.deps,
	});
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

type CatalogOp =
	| {
			kind: "replace";
			target: string;
			fromKey?: string;
			set?: Rec;
			drop?: string[];
			lineageSet?: Rec;
			lineageDrop?: string[];
			sourceSet?: Rec;
	  }
	| { kind: "append"; fromKey: string; set?: Rec; sourceSet?: Rec; shaFrom?: string }
	| { kind: "cycle"; a: string; b: string }
	| { kind: "revoke-active"; targetKey: string }
	| { kind: "revoke-and-remove"; target: string; sha: string }
	| { kind: "drop-revoked" }
	| { kind: "bad-revoked-date" };

type ReviewSpec = {
	file: string;
	rowKeys?: string[];
	baseKeys?: string[];
	patch?: Rec;
	selfEnroll?: true;
	proposedIndex?: "omit-mono-beta" | "repeat-mono-alpha";
};
type CatAlso = "fetch-commit" | "fetch-subdir" | "read-revoked" | "review-revoked" | "row-file-schema";
type ConnAlso = "row-file" | "merge-check" | "merge-pin" | "catalog-baseline";
type RevAlso = "catalog-first-party-lineage" | "catalog-and-merge-dup";

type AdmissionRow =
	| { name: string; pattern: RegExp; gate: "catalog"; op: CatalogOp; baseline?: true; also?: CatAlso }
	| {
			name: string;
			pattern: RegExp;
			gate: "connected";
			rowKey: string;
			file: string;
			baseKeys?: string[];
			patch?: Rec;
			submission?: true;
			also?: ConnAlso;
	  }
	| { name: string; pattern: RegExp; gate: "review"; changes: ReviewSpec[]; submission?: true; also?: RevAlso }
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

const cat = (
	name: string,
	op: CatalogOp,
	pattern: RegExp,
	opts: { baseline?: true; also?: CatAlso } = {},
): AdmissionRow => ({ name, gate: "catalog", op, pattern, ...opts });
const rep = (
	name: string,
	target: string,
	mod: Omit<Extract<CatalogOp, { kind: "replace" }>, "kind" | "target">,
	pattern: RegExp,
	opts: { baseline?: true; also?: CatAlso } = {},
): AdmissionRow => cat(name, { kind: "replace", target, ...mod }, pattern, opts);
const app = (
	name: string,
	fromKey: string,
	mod: Omit<Extract<CatalogOp, { kind: "append" }>, "kind" | "fromKey">,
	pattern: RegExp,
): AdmissionRow => cat(name, { kind: "append", fromKey, ...mod }, pattern);
const conn = (
	name: string,
	rowKey: string,
	file: string,
	pattern: RegExp,
	opts: { baseKeys?: string[]; patch?: Rec; submission?: true; also?: ConnAlso } = {},
): AdmissionRow => ({ name, gate: "connected", rowKey, file, pattern, ...opts });
const rev = (
	name: string,
	changes: ReviewSpec[],
	pattern: RegExp,
	opts: { submission?: true; also?: RevAlso } = {},
): AdmissionRow => ({ name, gate: "review", changes, pattern, ...opts });

const ADMISSION_ROWS: ReadonlyArray<AdmissionRow> = [
	// Publisher and unauthorized change (10)
	conn("publisher-row-path-mismatch", "rivalTool", F_ALPHA, /publisher must be acme/u, {
		baseKeys: ["monoAlpha"],
		patch: { name: "mono-alpha" },
		also: "row-file",
	}),
	rep(
		"publisher-repo-owner-mismatch",
		"plugin:mono-alpha",
		{ sourceSet: { repo: "https://github.com/rival/tools" } },
		/publisher acme does not match repository owner rival/u,
	),
	conn("publisher-unenrolled", "unlistedTool", "hub/community/unlisted/unlisted-tool.yaml", /not enrolled/u, {
		submission: true,
		also: "merge-check",
	}),
	conn(
		"publisher-unauthorized-repo",
		"acmeUnapproved",
		"hub/community/acme/unapproved-tool.yaml",
		/not authorized for publisher acme/u,
		{ also: "merge-pin" },
	),
	rev(
		"submission-self-enroll-key",
		[
			{ file: PUBLISHERS_FILE, selfEnroll: true },
			{ file: "hub/community/unlisted/unlisted-tool.yaml", rowKeys: ["unlistedTool"] },
		],
		/cannot enroll or modify publisher signing keys/u,
		{ submission: true },
	),
	rev(
		"submission-transfer-existing-name",
		[{ file: "hub/community/rival/desk.yaml", rowKeys: ["rivalDeskPlugin"] }],
		/cannot transfer existing name desk from publisher acme to rival/u,
		{ submission: true },
	),
	rev(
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
	rev(
		"submission-claim-native-lineage",
		[{ file: F_RIVAL, rowKeys: ["rivalTool"], patch: { lineage: { kind: "native" } } }],
		/native lineage is reserved for PanStudio/u,
		{ submission: true, also: "catalog-first-party-lineage" },
	),
	rev(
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
	rep(
		"verified-disallowed-license",
		"plugin:mono-alpha",
		{ set: { tier: "verified", license: "GPL-3.0-only" } },
		/allowlist, not GPL-3\.0-only/u,
	),

	// Signature authorization via real connected verifier + local bare repos + SSH keys (2)
	conn("signature-unsigned-commit", "deskUnsigned", F_DESK, /publisher_signature_invalid/u, {
		baseKeys: ["deskPlugin", "deskExtension"],
		also: "merge-pin",
	}),
	conn("signature-wrong-publisher-key", "deskRival", F_DESK, /publisher_signature_invalid/u, {
		baseKeys: ["deskPlugin", "deskExtension"],
	}),

	// Lineage and domain (10)
	rep("lineage-missing", "plugin:mono-alpha", { drop: ["lineage"] }, /lineage is required/u),
	rep("lineage-invalid-domain", "plugin:mono-alpha", { set: { category: "not-a-domain" } }, /category must be one of/u),
	rev(
		"lineage-self-awarded-curated",
		[{ file: F_RIVAL, rowKeys: ["rivalTool"], patch: { lineage: CURATED_CLAIM } }],
		/curated lineage is reserved for PanStudio/u,
		{ submission: true, also: "catalog-first-party-lineage" },
	),
	rep(
		"lineage-curated-missing-upstream",
		"skill:curated-one",
		{ lineageDrop: ["upstream"] },
		/curated lineage requires upstream/u,
	),
	rep(
		"lineage-curated-missing-license",
		"skill:curated-one",
		{ lineageSet: { license: "   " } },
		/curated lineage requires a valid nonblank SPDX license/u,
	),
	rep(
		"lineage-curated-mutable-revision",
		"skill:curated-one",
		{ lineageSet: { revision: "main" } },
		/immutable commit SHA, exact SemVer version, or calendar date/u,
	),
	rep(
		"lineage-curated-missing-adaptation",
		"skill:curated-one",
		{ lineageDrop: ["adaptation"] },
		/curated lineage requires adaptation/u,
	),
	rep(
		"lineage-community-source-mismatch",
		"plugin:mono-alpha",
		{ set: { lineage: { kind: "community", publisher: "acme", source: "https://github.com/acme/suite" } } },
		/must match row source\.repo/u,
	),
	rep(
		"lineage-community-on-first-party",
		"skill:core-base",
		{ set: { lineage: { kind: "community", publisher: "pancode", source: "https://github.com/PanStudio/pancode" } } },
		/community lineage requires an external pinned source/u,
	),
	{
		name: "lineage-native-without-attestation",
		gate: "real-pin",
		mode: "native-without-attestation",
		pattern: /missing domain and lineage assignment in BUNDLED_CATALOG_ASSIGNMENTS/u,
	},

	// Pin, manifest, derived digests, launchers, proposed index, and real pin-hub write boundary (15)
	rep("pin-missing-sha256", "plugin:mono-alpha", { drop: ["sha256"] }, REQUIRED_FIELDS_RE, { also: "row-file-schema" }),
	rep("pin-invalid-package-kind", "plugin:mono-alpha", { set: { kind: "pack" } }, REQUIRED_FIELDS_RE, {
		also: "row-file-schema",
	}),
	conn("pin-sha256-mismatch", "monoAlpha", F_ALPHA, /plugin_pin_mismatch/u, {
		baseKeys: ["monoAlpha"],
		patch: { sha256: "f".repeat(64) },
	}),
	rep("pin-non-exact-commit", "plugin:mono-alpha", { sourceSet: { commit: "v1.0.0" } }, /40 lowercase hex/u, {
		also: "fetch-commit",
	}),
	rep(
		"pin-subdir-traversal",
		"plugin:mono-alpha",
		{ sourceSet: { subdir: "../escape" } },
		/relative path inside the repository/u,
		{ also: "fetch-subdir" },
	),
	rep("pin-non-semver-version", "plugin:mono-alpha", { set: { version: "1.0" } }, REQUIRED_FIELDS_RE),
	conn(
		"pin-manifest-license-mismatch",
		"monoAlphaLicense",
		F_ALPHA,
		/declares license Apache-2\.0, the row states MIT/u,
		{ baseKeys: ["monoAlpha"] },
	),
	conn("pin-unpinned-mcp-launcher", "monoAlphaUnpinned", F_ALPHA, /uvx floating-server names no exact version/u, {
		baseKeys: ["monoAlpha"],
	}),
	{
		name: "pin-tampered-derived-index-field",
		gate: "index-gate",
		mode: "tampered-derived",
		pattern: /differs from the accepted base/u,
	},
	rev(
		"proposed-index-omitted-remote-row",
		[{ file: "hub/index.yaml", proposedIndex: "omit-mono-beta" }],
		/omits an unchanged remote row/u,
	),
	rev(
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
	conn("version-reuse-remote", "monoAlphaSameVer", F_ALPHA, /version 1\.0\.0 already names digest/u, {
		baseKeys: ["monoAlpha"],
		also: "catalog-baseline",
	}),
	rep(
		"version-reuse-bundled",
		"skill:core-base",
		{ set: { sha256: ALT_BUNDLED_SHA } },
		/version immutability violation/u,
		{ baseline: true },
	),

	// Duplicate keys: install name, pair rules, content digest, canonical upstream (9)
	rev(
		"dup-name-across-publishers",
		[{ file: "hub/community/rival/mono-alpha.yaml", rowKeys: ["rivalMonoAlpha"] }],
		DUP_REF_RE,
		{ also: "catalog-and-merge-dup" },
	),
	rev(
		"dup-name-two-row-files-same-pr",
		[
			{ file: "hub/community/acme/clash.yaml", rowKeys: ["acmeClash"] },
			{ file: "hub/community/rival/clash.yaml", rowKeys: ["rivalClash"] },
		],
		DUP_REF_RE,
	),
	app(
		"dup-name-skill-vs-plugin",
		"coreBase",
		{ set: { name: "mono-alpha", sourceUrl: "packs/skills/mono-alpha", sha256: sha256Hex("colliding-skill") } },
		/duplicate install name: plugin:mono-alpha collides with skill:mono-alpha|collides/u,
	),
	app("dup-name-extension", "rivalDeskExt", {}, /a second row with the same kind and name/u),
	rep("dup-pair-unlinked-extension", "extension:desk", { drop: ["plugin"] }, BAD_PAIR_RE),
	rep("dup-pair-different-publisher", "extension:desk", { fromKey: "rivalDeskExt" }, BAD_PAIR_RE),
	app(
		"dup-pair-extension-vs-skill",
		"coreBase",
		{
			set: {
				kind: "extension",
				sourceUrl: "packs/extensions/core-base",
				sha256: sha256Hex("ext-skill-dup"),
				plugin: "core-base",
			},
		},
		BAD_PAIR_RE,
	),
	app(
		"dup-content-sha256",
		"rivalTool",
		{ set: { name: "cloned-bytes" }, shaFrom: "monoAlpha" },
		/duplicate content digest/u,
	),
	app(
		"dup-upstream-canonical-repo-subdir",
		"monoAlphaV1_1",
		{
			set: { name: "mono-alpha-alias" },
			sourceSet: { repo: "https://github.com/ACME/Mono.git/", subdir: "tools/alpha" },
		},
		/duplicate upstream/u,
	),

	// Dependency cycle & revocations / tombstones (6)
	cat("dep-requirement-cycle", { kind: "cycle", a: "mono-alpha", b: "mono-beta" }, /requirement cycle/u),
	cat(
		"revocation-active-row-offers-revoked",
		{ kind: "revoke-active", targetKey: "monoAlpha" },
		/offers revoked digest/u,
		{ also: "review-revoked" },
	),
	app(
		"revocation-returns-under-new-name",
		"rivalTool",
		{ set: { name: "rebranded", sha256: REVOKED_SHA } },
		/row plugin:rebranded offers revoked digest/u,
	),
	cat(
		"revocation-required-by-active-entry",
		{ kind: "revoke-and-remove", target: "skill:core-base", sha: CORE_BASE_SHA },
		/unresolved requirement: plugin:desk requires skill:core-base/u,
	),
	cat("revocation-tombstone-dropped", { kind: "drop-revoked" }, /dropped revocation tombstone/u, {
		baseline: true,
		also: "review-revoked",
	}),
	cat(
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
				? idxOf(fx, op.fromKey)
				: must(
						entries.find((e) => `${e.kind}:${e.name}` === op.target),
						op.target,
					);
			const next: RegistryRow = { ...base, ...(op.set ?? {}) };
			for (const field of op.drop ?? []) Reflect.deleteProperty(next, field);
			if (op.lineageSet || op.lineageDrop) {
				const lin = { ...(next.lineage as Rec), ...(op.lineageSet ?? {}) };
				for (const field of op.lineageDrop ?? []) Reflect.deleteProperty(lin, field);
				next.lineage = lin;
			}
			if (op.sourceSet) next.source = { ...(next.source as Rec), ...op.sourceSet };
			mutatedTarget = next;
			entries = replaceByRef(entries, op.target, next);
		} else if (op.kind === "append") {
			const next: RegistryRow = {
				...idxOf(fx, op.fromKey),
				...(op.set ?? {}),
				...(op.shaFrom ? { sha256: idxOf(fx, op.shaFrom).sha256 } : {}),
			};
			if (op.sourceSet) next.source = { ...(next.source as Rec), ...op.sourceSet };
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
				{ sha256: String(idxOf(fx, op.targetKey).sha256), reason: "revoked active", date: "2026-02-01" },
			];
		} else if (op.kind === "revoke-and-remove") {
			entries = entries.filter((e) => `${e.kind}:${e.name}` !== op.target);
			revoked = [...fx.baseRevoked, { sha256: op.sha, reason: "compromised dependency", date: "2026-02-02" }];
		} else if (op.kind === "drop-revoked") revoked = [];
		else revoked = [...fx.baseRevoked, { sha256: sha256Hex("impossible-date"), reason: "bad date", date: "2026-02-31" }];

		assertCatalogRefused(
			{ entries, revoked },
			row.pattern,
			row.baseline ? { label: "published", entries: fx.baseEntries, revoked: fx.baseRevoked } : undefined,
		);
		if (row.also === "fetch-commit")
			throws(() => fx.deps.fetchPluginCommit({ ...rowOf(fx, "monoAlpha").source, commit: "v1.0.0" }), /40 lowercase hex/u);
		else if (row.also === "fetch-subdir")
			throws(
				() => fx.deps.fetchPluginCommit({ ...rowOf(fx, "monoAlpha").source, subdir: "../escape" }),
				/unsafe pack directory/u,
			);
		else if (row.also === "row-file-schema" && mutatedTarget) {
			const { provides: _p, ...stated } = mutatedTarget;
			match(rowFileProblems(F_ALPHA, "acme", "mono-alpha", { rows: [stated] }).join("\n"), row.pattern);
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
			writeFiles(dir, { "hub/revoked.yaml": stringifyYaml({ revoked }) });
			match(readRevokedList(dir).problems.join("\n"), /YYYY-MM-DD/u);
		}
		return;
	}

	if (row.gate === "connected") {
		const mutated = { ...rowOf(fx, row.rowKey), ...(row.patch ?? {}) } as unknown as RegistryRow;
		const [, pub = "", name = ""] = /^hub\/community\/([^/]+)\/([^/]+)\.yaml$/u.exec(row.file) ?? [];
		if (row.also === "row-file") match(rowFileProblems(row.file, pub, name, { rows: [mutated] }).join("\n"), row.pattern);
		else if (row.also !== "catalog-baseline") {
			const refreshed = refreshCommunityRow(mutated, fx.deps, { publishers: fx.publishers });
			strictEqual(refreshed.ok, false);
			if (!refreshed.ok) match(refreshed.error, row.pattern);
		}
		if (row.also === "merge-check" || row.also === "merge-pin") {
			const merged = mergeCommunity(fx, [{ file: row.file, publisher: pub, name, rows: [mutated] }], {
				committed: new Map([[`${mutated.kind}:${mutated.name}`, mutated]]),
				...(row.also === "merge-check" ? { baseline: fx.committedByRef } : {}),
				check: row.also === "merge-check",
			});
			deepStrictEqual(merged.entries, []);
			match([...merged.errors, ...merged.failures].join("\n"), row.pattern);
		}
		const baseContent = row.baseKeys ? rowFileYaml(row.baseKeys.map((k) => rowOf(fx, k))) : undefined;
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
				{ label: "published", entries: fx.baseEntries, revoked: fx.baseRevoked },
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
				return indexDiff(
					fx,
					item.proposedIndex === "omit-mono-beta"
						? fx.baseEntries.filter((r) => r.name !== "mono-beta")
						: [...fx.baseEntries, idxOf(fx, "monoAlpha")],
				);
			}
			const rows = (item.rowKeys ?? []).map((k) => {
				const base = rowOf(fx, k);
				const merged = { ...base, ...(item.patch ?? {}) };
				if (item.patch?.publisher === "panstudio")
					merged.source = { ...base.source, repo: "https://github.com/panstudio/tools" };
				return merged;
			});
			return {
				file: item.file,
				content: rowFileYaml(rows),
				...(item.baseKeys ? { baseContent: rowFileYaml(item.baseKeys.map((k) => rowOf(fx, k))) } : {}),
			};
		});
		if (row.also === "catalog-first-party-lineage") {
			assertCatalogRefused(
				{
					entries: [...fx.baseEntries, { ...idxOf(fx, "rivalTool"), lineage: row.changes[0]?.patch?.lineage }],
					revoked: fx.baseRevoked,
				},
				row.pattern,
			);
		} else if (row.also === "catalog-and-merge-dup") {
			assertCatalogRefused(
				{ entries: [...fx.baseEntries, idxOf(fx, "rivalDeskPlugin")], revoked: fx.baseRevoked },
				/a second row with the same kind and name/u,
			);
			const merged = mergeCommunity(
				fx,
				[
					...fx.communityFiles,
					{
						file: "hub/community/rival/mono-alpha.yaml",
						publisher: "rival",
						name: "mono-alpha",
						rows: [rowOf(fx, "rivalMonoAlpha") as unknown as RegistryRow],
					},
				],
				{ baseline: fx.committedByRef, check: true },
			);
			match(merged.errors.join("\n"), /duplicate hub pack identity: plugin:mono-alpha/u);
		}
		assertReviewRefused(fx, changed, row.pattern, Boolean(row.submission));
		return;
	}

	if (row.gate === "index-gate") {
		if (row.mode === "tampered-derived") {
			const tamperedUnchanged = replaceByRef(fx.baseEntries, "plugin:mono-alpha", {
				...idxOf(fx, "monoAlpha"),
				provides: [{ kind: "skill", name: "spoofed-skill" }],
			});
			assertReviewRefused(
				fx,
				[indexDiff(fx, tamperedUnchanged)],
				/unchanged remote row in hub\/index\.yaml differs from the accepted base/u,
			);
			const merged = mergeCommunity(fx, fx.communityFiles, {
				committed: new Map(tamperedUnchanged.map((r) => [`${r.kind}:${r.name}`, r])),
				baseline: fx.committedByRef,
				check: true,
				verifyChanged: true,
			});
			match(merged.errors.join("\n"), /differs from the accepted baseline/u);
			const tamperedChanged = replaceByRef(fx.baseEntries, "plugin:mono-alpha", {
				...idxOf(fx, "monoAlphaV1_1"),
				provides: [{ kind: "skill", name: "spoofed-skill" }],
			});
			assertReviewRefused(
				fx,
				[
					{
						file: F_ALPHA,
						content: rowFileYaml([rowOf(fx, "monoAlphaV1_1")]),
						baseContent: rowFileYaml([rowOf(fx, "monoAlpha")]),
					},
					indexDiff(fx, tamperedChanged),
				],
				/does not match the complete regenerated row/u,
			);
		} else if (row.mode === "missing-required-digest") {
			const pluginFetched = fx.deps.fetchPluginCommit(rowOf(fx, "deskPlugin").source);
			const extFetched = fx.deps.fetchPluginCommit(rowOf(fx, "deskExtension").source);
			try {
				const { mcpDigest: _m, ...pluginNoMcp } = idxOf(fx, "deskPlugin");
				const { envelopeDigest: _e, ...extNoEnv } = idxOf(fx, "deskExtension");
				match(requiredDigestProblems(pluginFetched.root, pluginNoMcp).join("\n"), /without a computed mcpDigest/u);
				match(requiredDigestProblems(extFetched.root, extNoEnv).join("\n"), /without a computed envelopeDigest/u);
				assertReviewRefused(
					fx,
					[indexDiff(fx, replaceByRef(fx.baseEntries, "plugin:desk", pluginNoMcp))],
					/differs from the accepted base/u,
				);
			} finally {
				pluginFetched.cleanup();
				extFetched.cleanup();
			}
		} else {
			const merged = mergeCommunity(fx, fx.communityFiles, { check: true });
			deepStrictEqual(merged.entries, []);
			match(merged.errors.join("\n"), row.pattern);
		}
		return;
	}

	const pin = fx.pinCheckout();
	if (row.mode === "failed-pin-no-output") {
		const hpcClaude = path.join(pin.dir, "hub/packs/plugins/hpc/.mcp.json");
		const hpcBackup = readOptionalBytes(hpcClaude);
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
			if (hpcBackup !== undefined) writeFileSync(hpcClaude, hpcBackup);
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
			const manifest = JSON.parse(
				pluginManifest({
					name: "unattested-skill",
					version: "0.1.0",
					description: "Valid standalone skill with no attestation entry.",
					license: "LicenseRef-PanCode-1.0",
					resources: { skills: "." },
				}),
			) as { extensions: { "dev.pancode": Rec } };
			Object.assign(manifest.extensions["dev.pancode"], {
				kind: "skill",
				components: [{ kind: "skill", id: "unattested-skill", path: "SKILL.md" }],
			});
			writeFiles(unattestedDir, {
				"plugin.json": `${JSON.stringify(manifest, null, "\t")}\n`,
				"SKILL.md":
					'---\nname: unattested-skill\ndescription: "Valid standalone skill with no attestation entry."\nlicense: LicenseRef-PanCode-1.0\nmetadata:\n  pancode-registry-id: "PanStudio/pancode"\n  pancode-source-url: "https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/git/unattested-skill"\n  pancode-audit: "pass"\n---\n\n# Unattested Skill\n\nFixture procedure.\n',
			});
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
				const merged = mergeCommunity(fx, fx.communityFiles, { baseline: fx.committedByRef, ...opts });
				deepStrictEqual(merged.errors, []);
				deepStrictEqual(merged.failures, []);
				strictEqual(merged.fetched, opts.expectFetched);
				strictEqual(merged.entries.length, 5);
			}

			const review = reviewHubChanges(
				[
					{
						file: F_ALPHA,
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
