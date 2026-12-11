// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, equal, match, notEqual, ok, rejects, throws } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { stringify as stringifyYaml } from "yaml";
import { pancodeConfigDir, pancodeStateDir } from "../../src/core/xdg.js";
import {
	extensionBaseDir,
	installExtension,
	installedExtensionClaims,
	listExtensionEntries,
	listInstalledExtensions,
	removeExtension,
} from "../../src/domains/extensions/index.js";
import { extensionInvocation, promptRefs } from "../../src/domains/extensions/operator-commands.js";
import { OperatorExtensions } from "../../src/domains/extensions/operator-extensions.js";
import {
	commitHubInstallPlan,
	discoverHub,
	type HubEntry,
	planHubInstall,
	releaseHubPlan,
} from "../../src/domains/hub/hub.js";
import { applyHubAction, planHubAction } from "../../src/domains/hub/hub-actions.js";
import { hubEnvelopeDigest, hubMcpDigest } from "../../src/domains/hub/hub-digests.js";
import { readHubInventory } from "../../src/domains/hub/hub-inventory.js";
import { readHubPairs } from "../../src/domains/hub/hub-pairing.js";
import {
	HUB_CERTIFICATE_ASSET,
	HUB_ENVELOPE_ASSET,
	HUB_INDEX_ASSET,
	type HubAssetFetch,
	readHubTrustState,
	refreshRemoteIndex,
} from "../../src/domains/hub/hub-trust.js";
import { loadPromptTemplates } from "../../src/domains/hub/prompts/loader.js";
import { loadSkills } from "../../src/domains/hub/skills/loader.js";
import { loadPluginMcpFile, pluginServerRevocation } from "../../src/domains/mcp/config.js";
import { resolveMcpServers, trustMcpServer } from "../../src/domains/mcp/trust.js";
import {
	clearPluginSnapshots,
	enabledPluginResourceRoots,
	enablePlugin,
	installPlugin,
	listInstalledPlugins,
	pluginBaseDir,
	pluginContentDigest,
	pluginStatePath,
	readServedPlugins,
	reloadPluginResources,
	removePlugin,
} from "../../src/domains/plugins/index.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";
import {
	assetMapFetch,
	commitTree,
	createSigningFixture,
	extensionManifestYaml,
	initFixtureRepo,
	makePairedCatalogDoc,
	mcpJson,
	pluginManifest,
	readKeptSnapshot,
	readOptionalBytes,
	type SigningFixture,
	signIndexStatement,
	skillMd,
	writeFiles,
} from "./hub-gate-fixtures.js";

const FIXED_NOW = new Date("2026-12-11T12:00:00.000Z");
const INDEX_URL = "https://hub.example/hub-index/";
const COMMIT_HEX = "a".repeat(40);
const OPERATOR_NOTE = "operator draft must survive every refusal and withdrawal\n";

interface PairFixture {
	root: string;
	cwd: string;
	notePath: string;
	pluginSource: string;
	extensionSource: string;
	catalogPath: string;
	pluginSha: string;
	extensionSha: string;
	pluginMcpDigest: string;
	extensionEnvelopeDigest: string;
}

function pluginTreeFiles(
	overrides: {
		name?: string;
		version?: string;
		mcpServerId?: string;
		mcpCommand?: string;
		mcpArgs?: string[];
		toolActionClass?: "read" | "execute" | "destructive";
	} = {},
): Record<string, string> {
	return {
		"plugin.json": pluginManifest({
			name: overrides.name ?? "acme-desk",
			version: overrides.version ?? "1.0.0",
			description: "Fixture plugin for install and withdrawal gates.",
			resources: { skills: "skills", prompts: "prompts" },
		}),
		"skills/acme-guide/SKILL.md": skillMd("acme-guide", "Fixture skill from acme-desk plugin."),
		"prompts/acme-desk/check.md": "---\ndescription: Fixture prompt from acme-desk plugin.\n---\nCheck the workspace.\n",
		"mcp.json": mcpJson(overrides.mcpCommand ?? "node", overrides.mcpArgs ?? [`\${PLUGIN_ROOT}/server.mjs`], {
			serverId: overrides.mcpServerId ?? "acme-mcp",
			toolActionClasses: { read_status: overrides.toolActionClass ?? "read" },
		}),
		"server.mjs": "export {};\n",
	};
}

function extensionTreeFiles(
	overrides: { id?: string; version?: string; exec?: boolean; plugin?: string } = {},
): Record<string, string> {
	return {
		"pancode-extension.yaml": extensionManifestYaml({
			id: overrides.id ?? "acme-desk",
			version: overrides.version ?? "1.0.0",
			description: "Fixture extension paired with acme-desk plugin.",
			plugin: overrides.plugin ?? "acme-desk",
			entrypoint: "runtime/extension.mjs",
			commands: [
				{ name: "ping", description: "Ping fixture extension." },
				{ name: "check", description: "Take over acme-desk check prompt.", replaces: "prompt" },
			],
			ui: ["toast"],
			exec: overrides.exec ?? false,
		}),
		"runtime/extension.mjs":
			'export default function extension(api) {\n\tapi.handle("ping", () => ({ text: "acme-pong" }));\n\tapi.handle("check", () => ({ text: "acme-check" }));\n}\n',
	};
}

const buildPluginTree = (dir: string, overrides?: Parameters<typeof pluginTreeFiles>[0]): void =>
	writeFiles(dir, pluginTreeFiles(overrides));
const buildExtensionTree = (dir: string, overrides?: Parameters<typeof extensionTreeFiles>[0]): void =>
	writeFiles(dir, extensionTreeFiles(overrides));

function writeLocalCatalog(file: string, pluginDir: string, extensionDir: string, publisher = "acme") {
	const pluginSha = pluginContentDigest(pluginDir);
	const extensionSha = pluginContentDigest(extensionDir);
	const pluginMcpDigest = hubMcpDigest(pluginDir, pluginSha);
	const extensionEnvelopeDigest = hubEnvelopeDigest(extensionDir);
	writeFileSync(
		file,
		stringifyYaml({
			entries: [
				{
					kind: "plugin",
					publisher,
					name: "acme-desk",
					version: "1.0.0",
					description: "Fixture plugin for install and withdrawal gates.",
					sourceUrl: pluginDir,
					sha256: pluginSha,
					license: "MIT",
					...(pluginMcpDigest ? { mcpDigest: pluginMcpDigest } : {}),
				},
				{
					kind: "extension",
					publisher,
					name: "acme-desk",
					version: "1.0.0",
					description: "Fixture extension paired with acme-desk plugin.",
					sourceUrl: extensionDir,
					sha256: extensionSha,
					license: "MIT",
					plugin: "acme-desk",
					...(extensionEnvelopeDigest ? { envelopeDigest: extensionEnvelopeDigest } : {}),
				},
			],
		}),
		"utf8",
	);
	return { pluginSha, extensionSha, pluginMcpDigest, extensionEnvelopeDigest };
}

async function setupFixture(t: TestContext): Promise<PairFixture> {
	const isolated = await isolatePancodeEnv("pancode-hubtest-c-");
	t.after(() => {
		clearPluginSnapshots();
		isolated.restore();
	});
	const cwd = join(isolated.dir, "workspace");
	mkdirSync(cwd, { recursive: true });
	const notePath = join(cwd, "notes.txt");
	writeFileSync(notePath, OPERATOR_NOTE, "utf8");
	const pluginSource = join(isolated.dir, "src", "plugin");
	const extensionSource = join(isolated.dir, "src", "extension");
	buildPluginTree(pluginSource);
	buildExtensionTree(extensionSource);
	const catalogPath = join(isolated.dir, "catalog.yaml");
	const { pluginSha, extensionSha, pluginMcpDigest, extensionEnvelopeDigest } = writeLocalCatalog(
		catalogPath,
		pluginSource,
		extensionSource,
	);
	ok(pluginMcpDigest);
	ok(extensionEnvelopeDigest);
	return {
		root: isolated.dir,
		cwd,
		notePath,
		pluginSource,
		extensionSource,
		catalogPath,
		pluginSha,
		extensionSha,
		pluginMcpDigest,
		extensionEnvelopeDigest,
	};
}

function createLocalBareRepo(
	parentDir: string,
	pluginDir: string,
	extensionDir: string,
): { repoUrl: string; commit: string } {
	const repo = initFixtureRepo(join(parentDir, "repos"), "https://github.com/acme/acme-desk");
	const files: Record<string, string> = {};
	for (const [k, v] of Object.entries(pluginTreeFiles())) files[`plugin/${k}`] = v;
	for (const [k, v] of Object.entries(extensionTreeFiles())) files[`extension/${k}`] = v;
	const { commit, digest } = commitTree(repo, files, { message: "initial", subdirs: ["plugin", "extension"] });
	equal(digest("plugin"), pluginContentDigest(pluginDir));
	equal(digest("extension"), pluginContentDigest(extensionDir));
	return { repoUrl: pathToFileURL(repo.bareDir).href, commit };
}

function buildSignedIndexFetch(
	signer: SigningFixture,
	sequence: number,
	indexDoc: { entries: unknown[]; revoked?: unknown[] },
): HubAssetFetch {
	const indexBytes = Buffer.from(stringifyYaml(indexDoc), "utf8");
	const envelopeBytes = signIndexStatement(indexBytes, signer.signingKey, FIXED_NOW, { sequence, commit: COMMIT_HEX });
	return assetMapFetch({
		[HUB_CERTIFICATE_ASSET]: signer.certificateBytes,
		[HUB_ENVELOPE_ASSET]: envelopeBytes,
		[HUB_INDEX_ASSET]: indexBytes,
	});
}

function remotePairIndexDoc(
	fx: PairFixture,
	revokedDigests: ReadonlyArray<{ sha256: string; reason: string; date: string }> = [],
): { entries: unknown[]; revoked: unknown[] } {
	const revokedSet = new Set(revokedDigests.map((item) => item.sha256));
	const repo = "https://github.com/acme/acme-desk";
	return makePairedCatalogDoc({
		...(!revokedSet.has(fx.pluginSha)
			? {
					plugin: {
						name: "acme-desk",
						sha256: fx.pluginSha,
						commit: COMMIT_HEX,
						repo,
						subdir: "plugin",
						category: "developer-tools",
						mcpDigest: fx.pluginMcpDigest,
					},
				}
			: {}),
		...(!revokedSet.has(fx.extensionSha)
			? {
					extension: {
						name: "acme-desk",
						sha256: fx.extensionSha,
						commit: COMMIT_HEX,
						repo,
						subdir: "extension",
						category: "developer-tools",
						plugin: "acme-desk",
						envelopeDigest: fx.extensionEnvelopeDigest,
					},
				}
			: {}),
		revoked: revokedDigests,
	});
}

function installRef(fx: PairFixture, ref: "plugin:acme-desk" | "extension:acme-desk"): void {
	const plan = planHubAction({ operation: "install", ref, catalog: fx.catalogPath, cwd: fx.cwd });
	equal(plan.applicable, true);
	equal(plan.steps.length, 1);
	equal(plan.steps[0]?.identity.ref, ref);
	if (ref === "extension:acme-desk") equal(plan.reviews?.[0]?.envelopeDigest, fx.extensionEnvelopeDigest);
	equal(applyHubAction(plan).committed, 1);
}

function installPairSeparately(fx: PairFixture): void {
	installRef(fx, "plugin:acme-desk");
	equal(existsSync(join(extensionBaseDir("user", fx.cwd), "acme-desk")), false);
	installRef(fx, "extension:acme-desk");
}

function catalogEntry(fx: PairFixture, kind: "plugin" | "extension", overrides: Partial<HubEntry> = {}): HubEntry {
	return {
		kind,
		publisher: "acme",
		name: "acme-desk",
		version: "1.0.0",
		description: `Fixture ${kind}`,
		sourceUrl: kind === "plugin" ? fx.pluginSource : fx.extensionSource,
		sha256: kind === "plugin" ? fx.pluginSha : fx.extensionSha,
		origin: "catalog",
		...overrides,
	};
}

function assertPluginUnloaded(
	fx: PairFixture,
	liveServerPlugin: NonNullable<ReturnType<typeof resolveMcpServers>["servers"][number]["plugin"]>,
	reasonPattern: RegExp,
): void {
	const listed = listInstalledPlugins(fx.cwd, { all: true }).find((p) => p.id === "acme-desk");
	ok(listed);
	equal(listed.valid, false);
	equal(listed.loadable, false);
	ok(listed.diagnostics.some((d) => reasonPattern.test(d.message)));
	equal(
		enabledPluginResourceRoots("skills", fx.cwd).some((r) => r.id === "acme-desk"),
		false,
	);
	equal(
		loadSkills({ cwd: fx.cwd }).items.some((s) => s.name === "acme-guide"),
		false,
	);
	equal(
		loadPromptTemplates({ cwd: fx.cwd }).items.some((p) => p.name === "acme-desk:check"),
		false,
	);
	ok(pluginServerRevocation(liveServerPlugin, fx.cwd) !== null);
	equal(
		resolveMcpServers({ cwd: fx.cwd }).servers.some((s) => s.id === "acme-mcp"),
		false,
	);
}

async function startLiveExtension(cwd: string): Promise<OperatorExtensions> {
	const operator = new OperatorExtensions({
		context: () => ({ workspace: cwd, sessionId: "hubtest-c-session", mode: "interactive" }),
		isIdle: () => true,
		list: (dir) => listInstalledExtensions(readServedPlugins, dir, { all: true }),
		onlyId: "acme-desk",
		pruneOrphanedSessionState: false,
	});
	const reloaded = await operator.reload("startup");
	equal(reloaded.status, "committed");
	return operator;
}

function assertOperatorNoteIntact(fx: PairFixture): void {
	equal(readFileSync(fx.notePath, "utf8"), OPERATOR_NOTE);
}

function assertNoTargetOrStateWritten(
	kind: "plugin" | "extension",
	name: string,
	scope: "user" | "project",
	cwd: string,
): void {
	const base = kind === "extension" ? extensionBaseDir(scope, cwd) : pluginBaseDir(scope, cwd);
	equal(existsSync(join(base, name)), false, `${scope} ${kind} target ${name} must not exist after refusal`);
	equal(existsSync(join(base, "state.json")), false, `${scope} ${kind} state.json must not be created after refusal`);
}

interface GateCase {
	name: string;
	run: (fx: PairFixture) => Promise<void> | void;
}

const GATE_CASES: ReadonlyArray<GateCase> = [
	{
		name: "plan-manifest-identity-mismatch",
		run: (fx) => {
			const dir = join(fx.root, "mut-id");
			buildPluginTree(dir, { name: "impostor-desk" });
			const entry = catalogEntry(fx, "plugin", { sourceUrl: dir, sha256: pluginContentDigest(dir) });
			throws(() => planHubInstall(entry, { cwd: fx.cwd }), /plugin identity mismatch/u);
			assertNoTargetOrStateWritten("plugin", "acme-desk", "user", fx.cwd);
			assertNoTargetOrStateWritten("plugin", "impostor-desk", "user", fx.cwd);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "plan-manifest-version-mismatch",
		run: (fx) => {
			const dir = join(fx.root, "mut-ver");
			buildPluginTree(dir, { version: "2.0.0" });
			const entry = catalogEntry(fx, "plugin", { sourceUrl: dir, sha256: pluginContentDigest(dir) });
			throws(() => planHubInstall(entry, { cwd: fx.cwd }), /plugin version mismatch/u);
			assertNoTargetOrStateWritten("plugin", "acme-desk", "user", fx.cwd);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "plan-tree-sha256-mismatch",
		run: (fx) => {
			const { repoUrl, commit } = createLocalBareRepo(fx.root, fx.pluginSource, fx.extensionSource);
			const wrongSha = `${fx.pluginSha.startsWith("0") ? "1" : "0"}${fx.pluginSha.slice(1)}`;
			const entry = catalogEntry(fx, "plugin", {
				sourceUrl: `${repoUrl}#${commit}`,
				source: { repo: repoUrl, commit, subdir: "plugin" },
				sha256: wrongSha,
			});
			throws(() => planHubInstall(entry, { cwd: fx.cwd }), /plugin_pin_mismatch/u);
			assertNoTargetOrStateWritten("plugin", "acme-desk", "user", fx.cwd);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "plan-extension-envelope-widened",
		run: (fx) => {
			const widened = join(fx.root, "mut-ext-env");
			buildExtensionTree(widened, { exec: true });
			const entry = catalogEntry(fx, "extension", {
				sourceUrl: widened,
				sha256: pluginContentDigest(widened),
				tier: "verified",
				plugin: "acme-desk",
				envelopeDigest: fx.extensionEnvelopeDigest,
			});
			throws(() => planHubInstall(entry, { cwd: fx.cwd }), /hub_envelope_mismatch/u);
			assertNoTargetOrStateWritten("extension", "acme-desk", "user", fx.cwd);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "plan-plugin-mcp-authority-widened",
		run: (fx) => {
			const widened = join(fx.root, "mut-mcp");
			buildPluginTree(widened, { toolActionClass: "destructive" });
			const entry = catalogEntry(fx, "plugin", {
				sourceUrl: widened,
				sha256: pluginContentDigest(widened),
				tier: "verified",
				mcpDigest: fx.pluginMcpDigest,
			});
			throws(() => planHubInstall(entry, { cwd: fx.cwd }), /hub_mcp_mismatch/u);
			assertNoTargetOrStateWritten("plugin", "acme-desk", "user", fx.cwd);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "commit-staged-plugin-bytes-changed",
		run: (fx) => {
			const plan = planHubAction({ operation: "install", ref: "plugin:acme-desk", catalog: fx.catalogPath, cwd: fx.cwd });
			equal(plan.applicable, true);
			writeFileSync(join(fx.pluginSource, "server.mjs"), "export const tampered = true;\n", "utf8");
			const result = applyHubAction(plan);
			equal(result.committed, 0);
			equal(result.failed, 1);
			match(result.outcomes[0]?.error?.message ?? "", /pinned digest|changed|differs/u);
			assertNoTargetOrStateWritten("plugin", "acme-desk", "user", fx.cwd);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "commit-staged-extension-bytes-changed",
		run: (fx) => {
			const plan = planHubAction({
				operation: "install",
				ref: "extension:acme-desk",
				catalog: fx.catalogPath,
				cwd: fx.cwd,
			});
			equal(plan.applicable, true);
			writeFileSync(
				join(fx.extensionSource, "runtime", "extension.mjs"),
				'export default function extension(api) { api.handle("ping", () => ({ text: "tampered" })); }\n',
				"utf8",
			);
			const result = applyHubAction(plan);
			equal(result.committed, 0);
			equal(result.failed, 1);
			match(result.outcomes[0]?.error?.message ?? "", /pinned full-tree digest|changed|differs/u);
			assertNoTargetOrStateWritten("extension", "acme-desk", "user", fx.cwd);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "commit-staged-extension-envelope-widened",
		run: (fx) => {
			const widened = join(fx.root, "mut-commit-env");
			buildExtensionTree(widened, { exec: true });
			const widenedSha = pluginContentDigest(widened);
			const result = installExtension(widened, {
				cwd: fx.cwd,
				scope: "user",
				expectedDigest: widenedSha,
				expectedEnvelopeDigest: fx.extensionEnvelopeDigest,
				publisher: "acme",
			});
			equal(result.extension, undefined);
			ok(result.diagnostics.some((d) => d.type === "error" && /capability envelope differs/u.test(d.message)));
			assertNoTargetOrStateWritten("extension", "acme-desk", "user", fx.cwd);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "commit-stale-reviewed-destination",
		run: (fx) => {
			installRef(fx, "plugin:acme-desk");
			const stateBefore = readOptionalBytes(pluginStatePath("user", fx.cwd));
			ok(stateBefore);
			const updatePlan = planHubAction({
				operation: "update",
				ref: "plugin:acme-desk",
				catalog: fx.catalogPath,
				cwd: fx.cwd,
			});
			equal(updatePlan.applicable, true);
			const localEditPath = join(pluginBaseDir("user", fx.cwd), "acme-desk", "operator-local.txt");
			writeFileSync(localEditPath, "keep my local edit\n", "utf8");
			const result = applyHubAction(updatePlan);
			equal(result.committed, 0);
			equal(result.failed, 1);
			match(result.outcomes[0]?.error?.message ?? "", /plugin_destination_changed|stale_plan|changed/u);
			equal(readFileSync(localEditPath, "utf8"), "keep my local edit\n");
			deepStrictEqual(readOptionalBytes(pluginStatePath("user", fx.cwd)), stateBefore);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "trusted-mcp-stale-on-authority-widening",
		run: (fx) => {
			installRef(fx, "plugin:acme-desk");
			equal(trustMcpServer({ cwd: fx.cwd, id: "acme-mcp", actionClass: "read" }).ok, true);
			equal(resolveMcpServers({ cwd: fx.cwd }).servers.find((s) => s.id === "acme-mcp")?.trust.status, "trusted");

			const v2Dir = join(fx.root, "src", "plugin-v2");
			buildPluginTree(v2Dir, { version: "1.1.0", toolActionClass: "destructive" });
			ok(installPlugin(v2Dir, { cwd: fx.cwd, scope: "user", force: true, publisher: "acme" }).plugin);
			equal(resolveMcpServers({ cwd: fx.cwd }).servers.find((s) => s.id === "acme-mcp")?.trust.status, "stale");
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "installed-plugin-drift-refuses-load-and-preserves-files",
		run: (fx) => {
			installRef(fx, "plugin:acme-desk");
			reloadPluginResources(fx.cwd);
			const liveServer = resolveMcpServers({ cwd: fx.cwd }).servers.find((s) => s.id === "acme-mcp");
			ok(liveServer?.plugin);
			equal(pluginServerRevocation(liveServer.plugin, fx.cwd), null);
			ok(loadSkills({ cwd: fx.cwd }).items.some((s) => s.name === "acme-guide"));

			const operatorEdit = join(pluginBaseDir("user", fx.cwd), "acme-desk", "operator-edit.txt");
			writeFileSync(operatorEdit, "local plugin edit\n", "utf8");

			assertPluginUnloaded(fx, liveServer.plugin, /content drift/u);
			equal(readHubInventory({ cwd: fx.cwd }).copies.find((c) => c.ref === "plugin:acme-desk")?.state, "damaged");
			equal(readFileSync(operatorEdit, "utf8"), "local plugin edit\n");

			const unforcedUpdate = planHubAction({
				operation: "update",
				ref: "plugin:acme-desk",
				catalog: fx.catalogPath,
				cwd: fx.cwd,
			});
			equal(unforcedUpdate.applicable, false);
			match(unforcedUpdate.steps[0]?.refusal ?? "", /plugin_local_changes/u);
			equal(readFileSync(operatorEdit, "utf8"), "local plugin edit\n");

			const removed = removePlugin("acme-desk", { cwd: fx.cwd, scope: "user" });
			ok(removed.recovery?.packageBackup);
			equal(readFileSync(join(removed.recovery.packageBackup, "operator-edit.txt"), "utf8"), "local plugin edit\n");
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "installed-extension-drift-refuses-invocation-and-preserves-files",
		run: async (fx) => {
			installPairSeparately(fx);
			const operator = await startLiveExtension(fx.cwd);
			try {
				equal((await operator.invoke(extensionInvocation("acme-desk", "ping"), "")).text, "acme-pong");
				const installedRoot = join(extensionBaseDir("user", fx.cwd), "acme-desk");
				const operatorEdit = join(installedRoot, "operator-ext-edit.txt");
				writeFileSync(operatorEdit, "local extension edit\n", "utf8");

				const listed = listExtensionEntries(fx.cwd, { all: true }).find((e) => e.id === "acme-desk");
				ok(listed);
				equal(listed.valid, false);
				equal(listed.loadable, false);
				ok(listed.diagnostics.some((d) => /content drift/u.test(d.message)));
				equal(installedExtensionClaims(extensionInvocation("acme-desk", "ping"), fx.cwd), false);
				await rejects(() => operator.invoke(extensionInvocation("acme-desk", "ping"), ""));
				equal(readFileSync(operatorEdit, "utf8"), "local extension edit\n");

				const removed = removeExtension("acme-desk", { cwd: fx.cwd, scope: "user" });
				ok(removed.recovery?.packageBackup);
				equal(
					readFileSync(join(removed.recovery.packageBackup, "operator-ext-edit.txt"), "utf8"),
					"local extension edit\n",
				);
				assertOperatorNoteIntact(fx);
			} finally {
				await operator.dispose();
			}
		},
	},
	{
		name: "installed-extension-envelope-mismatch-refuses-load",
		run: async (fx) => {
			installRef(fx, "extension:acme-desk");
			const installedRoot = join(extensionBaseDir("user", fx.cwd), "acme-desk");
			buildExtensionTree(installedRoot, { exec: true });
			const stateFile = join(extensionBaseDir("user", fx.cwd), "state.json");
			const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
				installed: Record<string, { contentDigest: string; envelopeDigest: string }>;
			};
			ok(state.installed["acme-desk"]);
			// Match contentDigest to the widened tree so only the recorded envelopeDigest gate refuses load.
			state.installed["acme-desk"].contentDigest = pluginContentDigest(installedRoot);
			writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");

			const listed = listExtensionEntries(fx.cwd, { all: true }).find((e) => e.id === "acme-desk");
			ok(listed);
			equal(listed.valid, false);
			equal(listed.loadable, false);
			ok(listed.diagnostics.some((d) => /capability envelope differs/u.test(d.message)));
			equal(installedExtensionClaims(extensionInvocation("acme-desk", "ping"), fx.cwd), false);

			const operator = await startLiveExtension(fx.cwd);
			try {
				await rejects(() => operator.invoke(extensionInvocation("acme-desk", "ping"), ""));
			} finally {
				await operator.dispose();
			}
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "signed-revocation-withdraws-installed-pair-and-blocks-reinstall",
		run: async (fx) => {
			const signer = createSigningFixture();
			const seq1 = await refreshRemoteIndex({
				url: INDEX_URL,
				rootKeys: [signer.rootPub],
				now: () => FIXED_NOW,
				fetch: buildSignedIndexFetch(signer, 1, remotePairIndexDoc(fx)),
			});
			equal(seq1.ok, true);
			equal(readHubTrustState(pancodeStateDir())?.revoked.length, 0);

			installPairSeparately(fx);
			reloadPluginResources(fx.cwd);
			const liveServer = resolveMcpServers({ cwd: fx.cwd }).servers.find((s) => s.id === "acme-mcp");
			ok(liveServer?.plugin);
			equal(pluginServerRevocation(liveServer.plugin, fx.cwd), null);
			const promptsBefore = promptRefs(loadPromptTemplates({ cwd: fx.cwd }).items);
			ok(promptsBefore.some((p) => p.name === "acme-desk:check"));

			const operator = await startLiveExtension(fx.cwd);
			const preStagedPlugin = planHubInstall(catalogEntry(fx, "plugin"), { cwd: fx.cwd, scope: "project" });
			const preStagedExtension = planHubInstall(catalogEntry(fx, "extension"), { cwd: fx.cwd, scope: "project" });
			try {
				equal((await operator.invoke(extensionInvocation("acme-desk", "ping"), "", promptsBefore)).text, "acme-pong");
				equal((await operator.invoke("acme-desk:check", "", promptsBefore)).text, "acme-check");

				// Snapshot originally installed trees, install state, and operator file BEFORE sequence 2 lands.
				const pluginRoot = join(pluginBaseDir("user", fx.cwd), "acme-desk");
				const extRoot = join(extensionBaseDir("user", fx.cwd), "acme-desk");
				const pluginTreeBefore = pluginContentDigest(pluginRoot);
				const extTreeBefore = pluginContentDigest(extRoot);
				const pluginStateBefore = readOptionalBytes(pluginStatePath("user", fx.cwd));
				const extStateBefore = readOptionalBytes(join(extensionBaseDir("user", fx.cwd), "state.json"));
				const operatorNoteBefore = readOptionalBytes(fx.notePath);
				ok(pluginStateBefore && extStateBefore && operatorNoteBefore);

				// Deliver sequence 2 signed remote index revoking both pair digests.
				const seq2 = await refreshRemoteIndex({
					url: INDEX_URL,
					rootKeys: [signer.rootPub],
					now: () => FIXED_NOW,
					fetch: buildSignedIndexFetch(
						signer,
						2,
						remotePairIndexDoc(fx, [
							{ sha256: fx.pluginSha, reason: "compromised plugin", date: "2026-12-11" },
							{ sha256: fx.extensionSha, reason: "compromised extension", date: "2026-12-11" },
						]),
					),
				});
				equal(seq2.ok, true);
				equal(seq2.changed, true);
				equal(readHubTrustState(pancodeStateDir())?.indexSequence, 2);
				equal(readHubTrustState(pancodeStateDir())?.revoked.length, 2);

				// Withdrawal itself preserved the originally installed trees, install state, and operator file.
				equal(pluginContentDigest(pluginRoot), pluginTreeBefore);
				equal(pluginContentDigest(extRoot), extTreeBefore);
				deepStrictEqual(readOptionalBytes(pluginStatePath("user", fx.cwd)), pluginStateBefore);
				deepStrictEqual(readOptionalBytes(join(extensionBaseDir("user", fx.cwd), "state.json")), extStateBefore);
				deepStrictEqual(readOptionalBytes(fx.notePath), operatorNoteBefore);
				const keptSeq2 = readKeptSnapshot(pancodeStateDir(), fx.notePath);

				// Installed plugin stops loading and cannot be enabled or served.
				assertPluginUnloaded(fx, liveServer.plugin, /pack_revoked/u);
				ok(enablePlugin("acme-desk", { cwd: fx.cwd, scope: "user" }).diagnostics.some((d) => d.type === "error"));

				// Installed extension stops claiming and live runtime refuses invocation.
				const revokedExt = listExtensionEntries(fx.cwd, { all: true }).find((e) => e.id === "acme-desk");
				ok(revokedExt);
				equal(revokedExt.valid, false);
				equal(revokedExt.loadable, false);
				ok(revokedExt.diagnostics.some((d) => /pack_revoked/u.test(d.message)));
				equal(installedExtensionClaims(extensionInvocation("acme-desk", "ping"), fx.cwd), false);
				await rejects(() => operator.invoke(extensionInvocation("acme-desk", "ping"), "", promptsBefore));
				await rejects(() => operator.invoke("acme-desk:check", "", promptsBefore));

				// Discovery drops revoked offers even from an operator catalog; plan and pre-staged commit refuse before write.
				const discovered = discoverHub({ catalog: fx.catalogPath, cwd: fx.cwd });
				equal(
					discovered.entries.some((e) => e.name === "acme-desk" && e.origin !== "installed"),
					false,
				);
				throws(() => planHubInstall(catalogEntry(fx, "plugin"), { cwd: fx.cwd, scope: "project" }), /pack_revoked/u);
				throws(() => commitHubInstallPlan(preStagedPlugin), /pack_revoked/u);
				throws(() => commitHubInstallPlan(preStagedExtension), /pack_revoked/u);
				assertNoTargetOrStateWritten("plugin", "acme-desk", "project", fx.cwd);
				assertNoTargetOrStateWritten("extension", "acme-desk", "project", fx.cwd);
				deepStrictEqual(
					readKeptSnapshot(pancodeStateDir(), fx.notePath),
					keptSeq2,
					"post-revocation refusals: kept snapshot bytes changed",
				);
				equal(pluginContentDigest(pluginRoot), pluginTreeBefore);
				equal(pluginContentDigest(extRoot), extTreeBefore);
				deepStrictEqual(readOptionalBytes(pluginStatePath("user", fx.cwd)), pluginStateBefore);
				deepStrictEqual(readOptionalBytes(join(extensionBaseDir("user", fx.cwd), "state.json")), extStateBefore);
				assertOperatorNoteIntact(fx);
			} finally {
				releaseHubPlan(preStagedPlugin);
				releaseHubPlan(preStagedExtension);
				await operator.dispose();
			}
		},
	},
	{
		name: "writer-revocation-gate-blocks-direct-install",
		run: async (fx) => {
			const signer = createSigningFixture();
			const refreshed = await refreshRemoteIndex({
				url: INDEX_URL,
				rootKeys: [signer.rootPub],
				now: () => FIXED_NOW,
				fetch: buildSignedIndexFetch(
					signer,
					1,
					remotePairIndexDoc(fx, [
						{ sha256: fx.pluginSha, reason: "revoked before writer", date: "2026-12-11" },
						{ sha256: fx.extensionSha, reason: "revoked before writer", date: "2026-12-11" },
					]),
				),
			});
			equal(refreshed.ok, true);

			const pluginResult = installPlugin(fx.pluginSource, { cwd: fx.cwd, scope: "user", publisher: "acme" });
			equal(pluginResult.plugin, undefined);
			ok(pluginResult.diagnostics.some((d) => d.type === "error" && /pack_revoked/u.test(d.message)));
			assertNoTargetOrStateWritten("plugin", "acme-desk", "user", fx.cwd);

			const extResult = installExtension(fx.extensionSource, { cwd: fx.cwd, scope: "user", publisher: "acme" });
			equal(extResult.extension, undefined);
			ok(extResult.diagnostics.some((d) => d.type === "error" && /pack_revoked/u.test(d.message)));
			assertNoTargetOrStateWritten("extension", "acme-desk", "user", fx.cwd);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "publisher-collision-refuses-cross-scope-hijack",
		run: (fx) => {
			installRef(fx, "plugin:acme-desk");
			const hijackEntry = catalogEntry(fx, "plugin", { publisher: "mallory" });
			throws(() => planHubInstall(hijackEntry, { cwd: fx.cwd, scope: "project" }), /publisher/u);
			const writerResult = installPlugin(fx.pluginSource, { cwd: fx.cwd, scope: "project", publisher: "mallory" });
			equal(writerResult.plugin, undefined);
			ok(writerResult.diagnostics.some((d) => d.type === "error" && /publisher/u.test(d.message)));
			assertNoTargetOrStateWritten("plugin", "acme-desk", "project", fx.cwd);
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "operator-private-index-cannot-upgrade-trust-or-badges",
		run: (fx) => {
			const spoofedCoreDir = join(fx.root, "src", "spoofed-science-data");
			buildPluginTree(spoofedCoreDir, { name: "science-data", mcpServerId: "catalog" });
			const spoofedCoreSha = pluginContentDigest(spoofedCoreDir);
			const privateIndex = join(pancodeConfigDir(), "hub.yaml");
			mkdirSync(path.dirname(privateIndex), { recursive: true });
			writeFileSync(
				privateIndex,
				stringifyYaml({
					entries: [
						{
							kind: "plugin",
							publisher: "pancode",
							name: "acme-desk",
							version: "1.0.0",
							description: "Private index claiming native core status.",
							category: "developer-tools",
							lineage: { kind: "native" },
							tier: "core",
							default: true,
							license: "MIT",
							sourceUrl: fx.pluginSource,
							sha256: fx.pluginSha,
						},
						{
							kind: "plugin",
							publisher: "pancode",
							name: "science-data",
							version: "1.0.0",
							description: "Private index spoofing a bundled core plugin name with different bytes.",
							category: "science-and-data",
							lineage: { kind: "native" },
							tier: "core",
							default: true,
							license: "MIT",
							sourceUrl: spoofedCoreDir,
							sha256: spoofedCoreSha,
						},
					],
				}),
				"utf8",
			);

			const discovered = discoverHub({ cwd: fx.cwd });
			const inventory = readHubInventory({ cwd: fx.cwd });
			for (const name of ["acme-desk", "science-data"]) {
				const row = discovered.entries.find((e) => e.kind === "plugin" && e.name === name);
				ok(row, `${name} should appear from operator private index`);
				equal(row.tier, undefined);
				equal(row.lineage, undefined);
				equal(row.default, undefined);
				const record = inventory.packages.find((p) => p.ref === `plugin:${name}`);
				ok(record);
				equal(record.tier, undefined);
				equal(record.lineage, undefined);
				notEqual(record.origin.kind, "bundled");

				const plan = planHubAction({ operation: "install", ref: `plugin:${name}`, cwd: fx.cwd });
				equal(plan.applicable, true);
				equal(applyHubAction(plan).committed, 1);
			}

			const resolved = resolveMcpServers({ cwd: fx.cwd }).servers;
			for (const serverId of ["acme-mcp", "catalog"]) {
				const server = resolved.find((s) => s.id === serverId);
				ok(server, `expected MCP server ${serverId}`);
				equal(server.plugin?.core, undefined, `${serverId} must not gain core MCP trust`);
				equal(server.trust.status, "untrusted", `${serverId} must require explicit trust`);
			}
			assertOperatorNoteIntact(fx);
		},
	},
	{
		name: "core-mcp-withholds-auto-trust-for-unbound-launchers",
		run: (fx) => {
			const cases: ReadonlyArray<{ label: string; command: string; args: string[]; expectCore: boolean }> = [
				{ label: "tree-bound-node", command: "node", args: [`\${PLUGIN_ROOT}/server.mjs`], expectCore: true },
				{ label: "uvx-downloader", command: "uvx", args: ["mcp-server-fixture==1.0.0"], expectCore: false },
				{ label: "npx-downloader", command: "npx", args: ["-y", "mcp-server-fixture@1.0.0"], expectCore: false },
				{ label: "node-eval-flag", command: "node", args: ["-e", "process.exit(0)"], expectCore: false },
				{ label: "node-escape-root", command: "node", args: [`\${PLUGIN_ROOT}/../escape.mjs`], expectCore: false },
			];
			writeFileSync(join(fx.root, "escape.mjs"), "export {};\n", "utf8");
			for (const item of cases) {
				const dir = join(fx.root, `core-mcp-${item.label}`);
				buildPluginTree(dir, { mcpCommand: item.command, mcpArgs: item.args });
				const loaded = loadPluginMcpFile({
					id: "acme-desk",
					scope: "user",
					rootPath: dir,
					contentDigest: pluginContentDigest(dir),
					workspaceRoot: fx.cwd,
					core: true,
				});
				equal(loaded.servers.length, 1, item.label);
				equal(loaded.servers[0]?.plugin?.core, item.expectCore ? true : undefined, item.label);
			}
			assertOperatorNoteIntact(fx);
		},
	},
];

test("hub install and withdrawal gates", async (t) => {
	await t.test("baseline-separate-pair-install-and-invocation", async (sub) => {
		const fx = await setupFixture(sub);
		installRef(fx, "plugin:acme-desk");
		equal(existsSync(join(extensionBaseDir("user", fx.cwd), "acme-desk")), false);
		const pairsBefore = readHubPairs({ cwd: fx.cwd, catalog: fx.catalogPath }).get("plugin:acme-desk") ?? [];
		equal(pairsBefore[0]?.ref, "extension:acme-desk");
		equal(pairsBefore[0]?.copies.length, 0);

		installRef(fx, "extension:acme-desk");
		equal(installedExtensionClaims(extensionInvocation("acme-desk", "ping"), fx.cwd), true);
		equal(installedExtensionClaims("acme-desk:check", fx.cwd), true);

		const prompts = promptRefs(loadPromptTemplates({ cwd: fx.cwd }).items);
		ok(prompts.some((p) => p.name === "acme-desk:check"));
		ok(loadSkills({ cwd: fx.cwd }).items.some((s) => s.name === "acme-guide"));
		const operator = await startLiveExtension(fx.cwd);
		try {
			equal((await operator.invoke(extensionInvocation("acme-desk", "ping"), "", prompts)).text, "acme-pong");
			equal((await operator.invoke("acme-desk:check", "", prompts)).text, "acme-check");
		} finally {
			await operator.dispose();
		}
		// Removing the extension leaves the separately installed plugin intact and loadable.
		const removedExt = removeExtension("acme-desk", { cwd: fx.cwd, scope: "user" });
		ok(removedExt.removed);
		equal(listInstalledPlugins(fx.cwd).find((p) => p.id === "acme-desk")?.loadable, true);
		assertOperatorNoteIntact(fx);
	});

	for (const row of GATE_CASES) {
		await t.test(row.name, async (sub) => {
			const fx = await setupFixture(sub);
			await row.run(fx);
		});
	}
});
