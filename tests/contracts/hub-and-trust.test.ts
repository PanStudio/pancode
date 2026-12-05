// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	deepEqual,
	deepStrictEqual,
	doesNotMatch,
	equal,
	fail,
	match,
	ok,
	rejects,
	strictEqual,
	throws,
} from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { installRecordFindings } from "../../src/cli/doctor-install-records.js";
import { runHubCommand } from "../../src/cli/hub.js";
import { readSettings, settingsPath, updateSettings } from "../../src/core/config.js";
import { readLifecycleReceipts } from "../../src/core/hub-receipts.js";
import { revokedHubDigests } from "../../src/core/hub-revocations.js";
import { INTERNAL_GIT_BASE_OPTIONS } from "../../src/core/internal-git.js";
import type { PackActivity } from "../../src/core/pack-activity.js";
import { bindPackActivitySink, flushPackActivities } from "../../src/core/pack-activity.js";
import { resolvePackageRoot } from "../../src/core/package-root.js";
import { egressResultNote } from "../../src/core/sandbox/egress/bridge.js";
import { installedEgressPresetPacks } from "../../src/core/sandbox/egress/policy.js";
import { EGRESS_UNGRANTED } from "../../src/core/sandbox/egress/setup.js";
import { pancodeStateDir, resetXdgCache } from "../../src/core/xdg.js";
import { validateExtensionPackage } from "../../src/domains/extensions/authoring/validate.js";
import { parseExtensionManifest } from "../../src/domains/extensions/discovery.js";
import { extensionBaseDir } from "../../src/domains/extensions/index.js";
import { OperatorExtensions } from "../../src/domains/extensions/operator-extensions.js";
import { installExtension, listInstalledExtensions } from "../../src/domains/extensions/state.js";
import {
	commitHubInstallPlan,
	confirmHubRemote,
	discoverHub,
	hubInstallPath,
	planHubInstall,
	syncHub,
} from "../../src/domains/hub/hub.js";
import type { HubRefreshHost } from "../../src/domains/hub/hub-actions.js";
import {
	applyHubAction,
	hubImportOutcome,
	planHubAction,
	releaseHubAction,
	retryHubRefresh,
} from "../../src/domains/hub/hub-actions.js";
import { readHubInventory } from "../../src/domains/hub/hub-inventory.js";
import { HUB_ROOT_PUBLIC_KEYS } from "../../src/domains/hub/hub-keys.js";
import type {
	HubEnvelope,
	HubKeyCertificate,
	HubRefusalReason,
	HubVerification,
} from "../../src/domains/hub/hub-signature.js";
import {
	HUB_INDEX_PAYLOAD_TYPE,
	HUB_KEYS_PAYLOAD_TYPE,
	hubKeyId,
	hubPublicKeyBase64,
	signHubEnvelope,
	verifyIndexStatement,
	verifyKeyCertificate,
} from "../../src/domains/hub/hub-signature.js";
import type { HubAssetFetch } from "../../src/domains/hub/hub-trust.js";
import {
	autoRefreshRemoteIndex,
	HUB_CERTIFICATE_ASSET,
	HUB_ENVELOPE_ASSET,
	HUB_INDEX_ASSET,
	hubIndexDir,
	hubTrustStatePath,
	readHubTrustState,
	refreshRemoteIndex,
	remoteIndexRows,
} from "../../src/domains/hub/hub-trust.js";
import { loadSkills } from "../../src/domains/hub/skills/loader.js";
import { discoverMarketplaceSkills, installSkill } from "../../src/domains/hub/skills/marketplace.js";
import { applyHubImport, planHubImport } from "../../src/domains/interop/import.js";
import { loadMcpServerConfig } from "../../src/domains/mcp/index.js";
import type { CapabilityCandidate } from "../../src/domains/middleware/capability-gate.js";
import {
	capabilityWorthNaming,
	createCapabilityGate,
	skillWorthOffering,
} from "../../src/domains/middleware/capability-gate.js";
import {
	bundledHubIndexPath,
	bundledPluginCatalog,
	fetchPluginCommit,
	parseHubIndexRows,
} from "../../src/domains/plugins/catalog.js";
import type { HubTier } from "../../src/domains/plugins/hub-types.js";
import {
	clearPluginSnapshots,
	disablePlugin,
	installPlugin,
	listInstalledPlugins,
	PLUGIN_SCHEMA,
	pluginBaseDir,
	pluginContentDigest,
	pluginStatePath,
	readPluginInstallRecord,
	readServedPlugins,
	reloadPluginResources,
	removePlugin,
	withPluginScopeLock,
} from "../../src/domains/plugins/index.js";
import type { PluginScope } from "../../src/domains/plugins/types.js";
import { trustProjectPackages } from "../harness/project-trust.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv, scratchPancodeEnvVars, writeOfflineHubIndexSettings } from "../harness/scratch-env.js";

describe("hub default packs", () => {
	describe("default first-party packs", () => {
		it("ships no auto-installed default packs while keeping specialist packs bundled and installable", async (t) => {
			const scratch = await isolatePancodeEnv("pancode-default-packs-home-");
			t.after(() => scratch.restore());
			const defaultsDoc = parse(readFileSync(path.join(resolvePackageRoot(), "hub", "defaults.yaml"), "utf8")) as {
				defaults?: unknown;
			};
			deepEqual(defaultsDoc.defaults, []);

			const diagnostics: string[] = [];
			const catalog = bundledPluginCatalog(diagnostics);
			deepEqual(diagnostics, []);
			deepEqual(
				catalog.filter((row) => row.default === true).map((row) => `${row.kind}:${row.name}`),
				[],
			);

			for (const name of ["music", "arena", "research", "campaign"]) {
				const row = catalog.find((entry) => entry.kind === "extension" && entry.name === name);
				ok(row, `expected bundled extension:${name} in catalog`);
				equal(row.default, undefined);
				const plan = planHubAction({
					operation: "install",
					ref: `extension:${name}`,
					scope: "user",
					catalogOnly: true,
					cwd: scratch.dir,
				});
				try {
					equal(plan.steps.length, 1);
					equal(plan.steps[0]?.refusal, undefined);
				} finally {
					releaseHubAction(plan);
				}
			}
		});

		it("keeps default to first-party bundled rows", () => {
			const base = {
				kind: "extension",
				name: "demo",
				description: "demo",
				version: "1.0.0",
				sha256: "a".repeat(64),
				publisher: "pancode",
				tier: "core",
				license: "MIT",
				sourceUrl: "packs/extensions/demo",
			};
			const community = {
				...base,
				sourceUrl: undefined,
				publisher: "octo",
				tier: "listed",
				source: { repo: "https://github.com/octo/demo", commit: "1".repeat(40), subdir: "" },
			};
			const read = (row: object, mode: "bundled" | "operator") => {
				const diagnostics: string[] = [];
				const rows = parseHubIndexRows({ entries: [row] }, "index.yaml", diagnostics, { mode });
				return { rows, diagnostics: diagnostics.join("\n") };
			};
			equal(read({ ...base, default: true }, "bundled").rows[0]?.default, true);
			const yes = read({ ...base, default: "yes" }, "bundled");
			equal(yes.rows.length, 0);
			match(yes.diagnostics, /default is true or absent/);
			const foreign = read({ ...community, default: true }, "bundled");
			equal(foreign.rows.length, 0);
			match(foreign.diagnostics, /only a first-party row is installed by default/);
			equal(read({ ...base, default: true }, "operator").rows[0]?.default, undefined);
		});
	});
});

describe("hub packs plugin servers", () => {
	const REPO = fileURLToPath(new URL("../../", import.meta.url));
	const PLUGINS = path.join(REPO, "hub/packs/plugins");
	const SERVER_OF: Record<string, string> = { hpc: "hpc", "science-data": "catalog" };

	/** The servers a pack's `mcp.json` declares, each with the tools its `toolActionClasses` names. */
	function packServers(pack: string): Map<string, Set<string>> {
		const declared =
			(
				JSON.parse(readFileSync(path.join(PLUGINS, pack, "mcp.json"), "utf8")) as {
					mcpServers?: Record<string, { toolActionClasses?: Record<string, string> }>;
				}
			).mcpServers ?? {};
		return new Map(
			Object.entries(declared).map(([id, server]) => [id, new Set(Object.keys(server.toolActionClasses ?? {}))]),
		);
	}

	function filesUnder(dir: string): string[] {
		return readdirSync(dir).flatMap((name) => {
			const file = path.join(dir, name);
			return statSync(file).isDirectory() ? filesUnder(file) : [file];
		});
	}

	/** Every `mcp_<id>__<tool>` token in a pack's text files, with the file it came from. */
	function capabilityTokens(pack: string): Array<{ file: string; id: string; tool: string }> {
		return filesUnder(path.join(PLUGINS, pack))
			.filter((file) => /\.(md|json|ya?ml|txt)$/u.test(file))
			.flatMap((file) =>
				[...readFileSync(file, "utf8").matchAll(/mcp_([a-z0-9][a-z0-9_-]*?)__([a-z0-9_-]+)/gu)].map((match) => ({
					file: path.relative(REPO, file),
					id: match[1] as string,
					tool: match[2] as string,
				})),
			);
	}

	describe("first-party packs and their MCP servers", () => {
		it("ship exactly their own server in mcp.json", () => {
			for (const [pack, id] of Object.entries(SERVER_OF)) deepStrictEqual([...packServers(pack).keys()], [id], pack);
		});

		it("name only tools their mcp.json lists, and their own server's tools", () => {
			for (const [pack, own] of Object.entries(SERVER_OF)) {
				const servers = packServers(pack);
				const tokens = capabilityTokens(pack);
				for (const { file, id, tool } of tokens) {
					ok(servers.get(id)?.has(tool) === true, `${file} names mcp_${id}__${tool}, which ${pack}/mcp.json does not list`);
				}
				ok(
					tokens.some((token) => token.id === own),
					`${pack} names no ${own} tool`,
				);
			}
		});
	});
});

describe("hub signature", () => {
	const root = generateKeyPairSync("ed25519");
	const signer = generateKeyPairSync("ed25519");
	const stranger = generateKeyPairSync("ed25519");
	const rootKeys = [hubPublicKeyBase64(root.publicKey)];
	const signerPub = hubPublicKeyBase64(signer.publicKey);
	const signerId = hubKeyId(signerPub) as string;
	const NOW = new Date("2026-11-25T12:00:00.000Z");
	const INDEX = "version: 1\npacks: []\n";

	function certifiedKey(
		publicKey: string,
		notBefore = "2026-01-01T00:00:00.000Z",
		notAfter = "2027-01-01T00:00:00.000Z",
	) {
		return { keyId: hubKeyId(publicKey) as string, publicKey, notBefore, notAfter };
	}

	function certificateEnvelope(
		sequence: number,
		options: { keys?: ReturnType<typeof certifiedKey>[]; revoked?: string[]; signers?: KeyObject[] } = {},
	): string {
		const payload = { sequence, keys: options.keys ?? [certifiedKey(signerPub)], revoked: options.revoked ?? [] };
		return JSON.stringify(signHubEnvelope(HUB_KEYS_PAYLOAD_TYPE, payload, options.signers ?? [root.privateKey]));
	}

	function statementEnvelope(
		overrides: Record<string, unknown> = {},
		signers: KeyObject[] = [signer.privateKey],
	): string {
		const payload = {
			sequence: 412,
			generatedAt: "2026-11-24T12:00:00.000Z",
			expires: "2026-12-24T12:00:00.000Z",
			commit: "a".repeat(40),
			indexPath: "hub/index.yaml",
			indexSha256: createHash("sha256").update(INDEX).digest("hex"),
			...overrides,
		};
		return JSON.stringify(signHubEnvelope(HUB_INDEX_PAYLOAD_TYPE, payload, signers));
	}

	function certified(envelope = certificateEnvelope(1)): HubKeyCertificate {
		const result = verifyKeyCertificate({ envelope, rootKeys, minSequence: 0 });
		if (!result.ok) throw new Error(`certificate refused: ${result.message}`);
		return result.value;
	}

	function verifyStatement(
		envelope: string,
		options: { index?: string; certificate?: HubKeyCertificate; now?: Date; minSequence?: number } = {},
	) {
		return verifyIndexStatement({
			envelope,
			indexBytes: options.index ?? INDEX,
			certificate: options.certificate ?? certified(),
			now: options.now ?? NOW,
			minSequence: options.minSequence ?? 0,
		});
	}

	function refusedAs<T>(result: HubVerification<T>, reason: HubRefusalReason, label: string = reason): void {
		strictEqual(result.ok, false, `${label}: expected a refusal`);
		if (!result.ok) {
			strictEqual(result.reason, reason, `${label}: ${result.message}`);
			strictEqual(result.message.length > 0, true);
		}
	}

	function edited(envelope: string, change: (parsed: HubEnvelope) => void): string {
		const parsed = JSON.parse(envelope) as HubEnvelope;
		change(parsed);
		return JSON.stringify(parsed);
	}

	function flipByte(base64: string, at: number): string {
		const bytes = Buffer.from(base64, "base64");
		bytes[at] = (bytes[at] as number) ^ 0x01;
		return bytes.toString("base64");
	}

	test("a root-signed certificate and a statement by a certified key verify, beside signatures by unknown keys", () => {
		const certificate = certificateEnvelope(3, { signers: [stranger.privateKey, root.privateKey] });
		const keys = verifyKeyCertificate({ envelope: certificate, rootKeys, minSequence: 3 });
		strictEqual(keys.ok, true);
		if (keys.ok) {
			strictEqual(keys.value.sequence, 3);
			deepStrictEqual(
				keys.value.keys.map((key) => key.keyId),
				[signerId],
			);
		}
		const statement = verifyStatement(statementEnvelope({}, [stranger.privateKey, signer.privateKey]), {
			certificate: certified(certificate),
			minSequence: 412,
		});
		strictEqual(statement.ok, true);
		if (statement.ok) {
			strictEqual(statement.value.sequence, 412);
			strictEqual(statement.value.indexPath, "hub/index.yaml");
		}
	});

	test("one flipped byte in the index, the statement payload or the signature refuses", () => {
		const envelope = statementEnvelope();
		refusedAs(verifyStatement(envelope, { index: INDEX.replace("1", "2") }), "index-hash-mismatch");
		refusedAs(
			verifyStatement(
				edited(envelope, (parsed) => {
					parsed.payload = flipByte(parsed.payload, 20);
				}),
			),
			"bad-signature",
			"payload byte",
		);
		refusedAs(
			verifyStatement(
				edited(envelope, (parsed) => {
					const [signature] = parsed.signatures;
					if (signature) signature.sig = flipByte(signature.sig, 10);
				}),
			),
			"bad-signature",
			"signature byte",
		);
	});

	test("an expired statement and a key outside its validity window refuse", () => {
		refusedAs(
			verifyStatement(statementEnvelope({ generatedAt: "2026-10-01T00:00:00.000Z", expires: "2026-10-31T00:00:00.000Z" })),
			"expired",
		);
		const lapsed = certified(
			certificateEnvelope(1, { keys: [certifiedKey(signerPub, "2026-01-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z")] }),
		);
		refusedAs(verifyStatement(statementEnvelope(), { certificate: lapsed }), "key-not-valid-now", "lapsed key");
		const early = certified(
			certificateEnvelope(1, { keys: [certifiedKey(signerPub, "2026-12-01T00:00:00.000Z", "2027-12-01T00:00:00.000Z")] }),
		);
		refusedAs(verifyStatement(statementEnvelope(), { certificate: early }), "key-not-valid-now", "future key");
	});

	test("a statement or certificate below the accepted sequence is a rollback", () => {
		refusedAs(verifyStatement(statementEnvelope({ sequence: 411 }), { minSequence: 412 }), "index-rollback");
		refusedAs(
			verifyKeyCertificate({ envelope: certificateEnvelope(2), rootKeys, minSequence: 3 }),
			"certificate-rollback",
		);
	});

	test("a key revoked by a newer certificate refuses although its signature is valid", () => {
		const statement = statementEnvelope();
		strictEqual(verifyStatement(statement, { certificate: certified(certificateEnvelope(1)) }).ok, true);
		const successor = certifiedKey(hubPublicKeyBase64(stranger.publicKey));
		const newer = certified(certificateEnvelope(2, { keys: [successor], revoked: [signerId] }));
		refusedAs(verifyStatement(statement, { certificate: newer }), "revoked-key");
	});

	test("a certificate signed by a key that is not a root key refuses", () => {
		refusedAs(
			verifyKeyCertificate({
				envelope: certificateEnvelope(1, { signers: [signer.privateKey] }),
				rootKeys,
				minSequence: 0,
			}),
			"bad-root-signature",
		);
	});

	test("with no root key, every certificate refuses; the compiled root verifies only the shipped certificate", () => {
		refusedAs(verifyKeyCertificate({ envelope: certificateEnvelope(1), rootKeys: [], minSequence: 0 }), "no-root-key");
		refusedAs(
			verifyKeyCertificate({ envelope: certificateEnvelope(1), rootKeys: HUB_ROOT_PUBLIC_KEYS, minSequence: 0 }),
			"bad-root-signature",
		);
		const shipped = readFileSync(path.resolve("hub/keys/signing.json"));
		const verified = verifyKeyCertificate({ envelope: shipped, rootKeys: HUB_ROOT_PUBLIC_KEYS, minSequence: 1 });
		strictEqual(verified.ok, true);
	});

	test("malformed input refuses as malformed and never throws", () => {
		const certificate = certificateEnvelope(1);
		const statement = statementEnvelope();
		const certificateCases: Record<string, string | Uint8Array> = {
			"not JSON": "{not json",
			"not an object": "[]",
			"wrong payloadType": edited(certificate, (parsed) => {
				parsed.payloadType = HUB_INDEX_PAYLOAD_TYPE;
			}),
			"bad payload base64": edited(certificate, (parsed) => {
				parsed.payload = "%%%";
			}),
			"bad signature base64": edited(certificate, (parsed) => {
				parsed.signatures = [{ keyId: hubKeyId(rootKeys[0] as string) as string, sig: "not base64!" }];
			}),
			"no signatures": edited(certificate, (parsed) => {
				parsed.signatures = [];
			}),
			"missing keys": JSON.stringify(
				signHubEnvelope(HUB_KEYS_PAYLOAD_TYPE, { sequence: 1, revoked: [] }, [root.privateKey]),
			),
			"invalid UTF-8": new Uint8Array([0xff, 0xfe, 0x00]),
		};
		for (const [label, envelope] of Object.entries(certificateCases))
			refusedAs(verifyKeyCertificate({ envelope, rootKeys, minSequence: 0 }), "malformed", label);
		const statementCases: Record<string, string> = {
			"not JSON": "",
			"wrong payloadType": edited(statement, (parsed) => {
				parsed.payloadType = HUB_KEYS_PAYLOAD_TYPE;
			}),
			"bad payload base64": edited(statement, (parsed) => {
				parsed.payload = `${parsed.payload.slice(1)}`;
			}),
			"missing commit": statementEnvelope({ commit: undefined }),
			"missing expires": statementEnvelope({ expires: undefined }),
		};
		for (const [label, envelope] of Object.entries(statementCases))
			refusedAs(verifyStatement(envelope), "malformed", label);
		refusedAs(verifyStatement(statement, { now: new Date(Number.NaN) }), "malformed", "invalid clock");
	});
});

describe("hub skill ranking", () => {
	let isolatedEnv: IsolatedPancodeEnv | null = null;

	beforeEach(async () => {
		isolatedEnv = await isolatePancodeEnv("pancode-hub-skill-ranking-");
	});

	afterEach(() => {
		isolatedEnv?.restore();
		isolatedEnv = null;
	});

	const packs = join(import.meta.dirname, "..", "..", "hub", "packs");

	function skillDirs(dir: string): string[] {
		return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) return [];
			const child = join(dir, entry.name);
			return readdirSync(child).includes("SKILL.md") ? [child] : skillDirs(child);
		});
	}

	/** The reminder's ranking over every skill the hub ships, as the session ranks its ready skills. */
	function rankHubSkills(task: string, installed?: string) {
		const hub = loadSkills({ disableDiscovery: true, explicitSkillPaths: skillDirs(packs) }).items;
		ok(hub.length > 30, `loaded ${hub.length} hub skills`);
		const skills = installed === undefined ? hub : hub.filter((skill) => skill.name === installed);
		return createCapabilityGate().rank({
			kind: "skills",
			task,
			candidates: skills.map((skill) => ({
				id: skill.name,
				description: skill.description,
				triggers: Array.isArray(skill.metadata.triggers)
					? skill.metadata.triggers.filter((value): value is string => typeof value === "string")
					: [],
			})),
		});
	}

	describe("The hub skill ranking", () => {
		it("offers science-data first for a question about simulation output", () => {
			const task = "What variables are in the simulation output?";
			const [top] = rankHubSkills(task);
			strictEqual(top?.id, "science-data", JSON.stringify(top));
			ok(capabilityWorthNaming(top, task), `coverage ${top.coverage}`);
		});

		it("offers tdd for a test-first request, not for an edit that only mentions tests (R2-F11)", () => {
			const offered = (task: string, installed?: string) => rankHubSkills(task, installed).map((match) => match.id);
			const edit =
				"Add a --headers boolean flag to parseArgs/runCli or bin/rate-bucket.js so that when --headers is passed, each JSON result object includes a headers property from formatHeaders(result) in src/headers.js. Add unit and subprocess tests in tests/bin.test.js and verify with npm test.";
			const tdd = loadSkills({ disableDiscovery: true, explicitSkillPaths: skillDirs(packs) }).items.find(
				(skill) => skill.name === "tdd",
			);
			ok(tdd, "tdd skill is present in hub packs");
			// Without triggers, tdd installed alone tops the lexical rank on "test" at full coverage; gating blocks it.
			strictEqual(
				createCapabilityGate().rank({
					kind: "skills",
					task: edit,
					candidates: [{ id: tdd.name, description: tdd.description }],
				})[0]?.coverage,
				1,
			);
			strictEqual(offered(edit, "tdd").length, 0);
			strictEqual(offered("Build this test-first: add a TokenBucketLimiter class", "tdd")[0], "tdd");
			for (const task of [
				"Build this test-first: add a TokenBucketLimiter class",
				"Write the test first for parseArgs, then implement --verbose",
				"Use tdd to add a --json flag",
			])
				strictEqual(offered(task)[0], "tdd", task);
		});

		it("offers a skill with a Greek trigger on a request typed without tonos or in capitals", () => {
			const cases: ReadonlyArray<readonly [CapabilityCandidate, string]> = [
				[
					{ id: "customer-clustering", description: "Cluster customers.", triggers: ["ομαδοποίηση πελατών"] },
					"κανε ομαδοποιηση πελατων",
				],
				[
					{ id: "customer-clustering", description: "Cluster customers.", triggers: ["ομαδοποίηση πελατών"] },
					"ΟΜΑΔΟΠΟΙΗΣΗ ΠΕΛΑΤΩΝ",
				],
				[
					{
						id: "grain-check",
						description: "Audit messy rows.",
						triggers: ["ακυρώσεις αρνητικές ποσότητες διπλές εγγραφές"],
					},
					"Πριν βγαλω συνολικο τζιρο απο το data/online_retail.csv, ελεγξε αν υπαρχουν ακυρωσεις, αρνητικες ποσοτητες η διπλες εγγραφες.",
				],
			];
			for (const [candidate, task] of cases) {
				ok(skillWorthOffering(candidate, task), task);
				strictEqual(createCapabilityGate().rank({ kind: "skills", task, candidates: [candidate] })[0]?.id, candidate.id);
			}
		});

		it("offers no hub skill for an ordinary edit or review, and each domain skill on its own request", () => {
			const offered = (task: string) => rankHubSkills(task).map((match) => match.id);
			// Before the hpc, life-science and literature skills declared triggers, these offered hpc-darshan,
			// hpc-parallel-io with hpc-modules, and pubchem-compounds on one shared word each.
			for (const task of [
				"Fix the failing test in src/parser.ts and run npm test",
				"Refactor the module loader to read config from a file",
				"Review this pull request for bugs",
				"Update the text in src/foo.ts",
				"Handle the HTTP post request on port 8080",
				"Fix the chat panel scroll in the sidebar",
				"Update this state modal in the UI",
				"Fix the classification modal validation",
				"Check the cable calculation in the wiring",
			])
				deepStrictEqual(offered(task), [], task);
			for (const [task, skill] of [
				["Analyze this Darshan log and tell me the I/O bottleneck", "hpc-darshan"],
				["Tune the Lustre stripe count for my parallel writes", "hpc-parallel-io"],
				["What is the molecular weight of caffeine?", "pubchem-compounds"],
				["Check the citations in my paper draft are real", "citation-check"],
			] as const)
				strictEqual(offered(task)[0], skill, task);
		});

		it("tolerates bounded typos and inflections, blocks short near-matches, enforces cap and keeps triggerless floor", () => {
			const excel: CapabilityCandidate = {
				id: "excel",
				description: "Convert spreadsheet formulas or pivots to Python.",
				triggers: ["excel", "xlsx", "spreadsheet", "convert pivot to python"],
			};
			const grain: CapabilityCandidate = {
				id: "grain-check",
				description: "Audit messy rows and double-counts.",
				triggers: ["check the grain", "double counting", "missing customer id", "join duplicated rows"],
			};
			const descriptive: CapabilityCandidate = {
				id: "pandas-descriptive",
				description: "Summarize tables by group.",
				triggers: ["pivot table", "percent of total", "average order"],
			};
			const descOnly: CapabilityCandidate = {
				id: "opaque-workflow",
				description: "Spreadsheet revenue totals for orders and profit margins.",
				triggers: ["custom quarterly reconciliation"],
			};

			// Bounded Damerau typos (>=5 letters; 5-letter equal-length transposition only) and English suffix folding.
			for (const [candidate, task] of [
				[excel, "convert my spredsheets to pyton"],
				[descriptive, "build a pivot tabel by region"],
				[grain, "chekc the grain of orders.csv"],
				[grain, "find missng customer numbers and duplcate rows"],
				[descriptive, "what percentage of total revenue is each category"],
				[grain, "orders might get double counted across rows"],
			] as const)
				ok(skillWorthOffering(candidate, task), task);
			strictEqual(
				createCapabilityGate().rank({ kind: "skills", task: "open my spredsheets", candidates: [excel] })[0]?.id,
				"excel",
			);

			// Short/near words stay exact, distance 2 misses, and description words never satisfy the gate.
			for (const [candidate, task] of [
				[{ id: "t", description: "", triggers: ["date"] }, "clean the data file"],
				[{ id: "t", description: "", triggers: ["test"] }, "read the text"],
				[{ id: "t", description: "", triggers: ["plot"] }, "send a post"],
				[{ id: "t", description: "", triggers: ["sort"] }, "bind the port"],
				[{ id: "t", description: "", triggers: ["chart"] }, "fix the chat panel"],
				[{ id: "t", description: "", triggers: ["model"] }, "open the modal"],
				[{ id: "t", description: "", triggers: ["order"] }, "load older files"],
				[{ id: "t", description: "", triggers: ["table"] }, "plug the cable"],
				[excel, "convert my exl sheet"],
				[descOnly, "spreadsheet revenue totals for orders and profit margins"],
			] as const)
				strictEqual(skillWorthOffering(candidate, task), false, task);

			// Gating before the cap never surfaces more than five skills.
			const manyMatching = Array.from({ length: 8 }, (_, i) => ({
				id: `match-${i}`,
				description: "Spreadsheet workbook helper.",
				triggers: ["spreadsheet"],
			}));
			strictEqual(
				createCapabilityGate().rank({ kind: "skills", task: "open spreadsheet", candidates: manyMatching }).length,
				5,
			);

			// Gating out a high-scoring triggered skill does not promote a triggerless skill that fell below the 0.22 floor.
			const triggeredHigh: CapabilityCandidate = {
				id: "high-triggered",
				description: "alpha beta gamma delta epsilon zeta eta theta iota kappa",
				triggers: ["unrelated quantum workflow"],
			};
			const weakTriggerless: CapabilityCandidate = {
				id: "weak-plain",
				description: "alpha one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen",
			};
			const task = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
			strictEqual(
				createCapabilityGate().rank({ kind: "skills", task, candidates: [triggeredHigh, weakTriggerless] }).length,
				0,
			);
		});

		it("gates skills before the five-place limit on the data-analytics pack (1c09d0232b) and in a crowded workspace", () => {
			const skill = (id: string, description: string, triggers: string): CapabilityCandidate => ({
				id,
				description,
				triggers: triggers.split("|"),
			});
			// Snapshot of hub/packs/plugins/data-analytics/skills/*/SKILL.md at dp-int 1c09d0232b.
			const pack: ReadonlyArray<CapabilityCandidate> = [
				skill(
					"analysis-project",
					"Start a pinned uv analysis project or check workspace readiness.",
					"start an analysis project|new analysis project|set up a data analysis project|create a python analytics project|scaffold an analysis folder|check this workspace|is this folder ready|is my environment ready|uv not found|project notebook|analysis notebook|reproducible notebook|prompt appendix|export my prompts",
				),
				skill(
					"charts",
					"Make and check bar, line, histogram or scatter charts (plotly_chart.py, matplotlib).",
					"bar chart|line chart|pie chart|scatter plot|histogram|make a chart|draw a graph|interactive chart|chart of sales|visualize the data|plotly|matplotlib|kaleido png",
				),
				skill(
					"customer-analytics",
					"Cohort retention, top-customer share and RFM for repeat and best customers.",
					"cohort retention table|new vs returning customers|repeat customers|customer retention|top customers|best customers|customer revenue concentration|profit pareto 80 20|rfm customer segmentation|recency frequency monetary|cohort|pareto|rfm|champions",
				),
				skill(
					"excel",
					"Turn spreadsheet work into Python: VLOOKUP, SUMIFS and pivot tables to pandas, .xlsx read/write.",
					"spreadsheet|sumifs|vlookup|xlookup|pivot table|convert pivot to python|excel formula|excel workbook|excel to pandas|export summary to excel|query csv with duckdb sql|excel|xlsx|duckdb",
				),
				skill(
					"grain-check",
					"Check messy rows and double counts before totals (grain_report.py): cancellations, duplicates.",
					"what does one row represent|check the grain|grain|count orders not lines|double counting|join duplicated rows|cancellations or returns|cancelled orders|negative quantities|missing customer id|repeated lines|messy rows|orders on multiple lines",
				),
				skill(
					"modelling",
					"Forecast sales (ets_holdout.py), predict outcomes or cluster customers against baselines.",
					"predict profit|regression model|classification model|loss-making lines|train test split|beat the baseline|confusion matrix|data leakage|model accuracy|precision and recall|customer segmentation|cluster customers|segment customers into groups|group similar customers|clustering|kmeans|k-means|elbow method|silhouette score|time series forecast|monthly sales forecast|forecast sales|holt winters ets forecast|seasonal decomposition and moving average|ets|holdout|seasonal naive",
				),
				skill(
					"pandas-descriptive",
					"Summary tables by group: total sales, profit margin, share of total, average order and pivots.",
					"breakdown by|summary table|total sales|profit margin|share of total|percentage of total|percent of total|average order|running total|pivot table|descriptive analysis|groupby|pandas",
				),
				skill(
					"streamlit-app",
					"Build a Streamlit dashboard and verify every KPI headlessly (verify_app.py).",
					"streamlit|streamlit dashboard|build a dashboard|kpi dashboard|analytics dashboard|interactive dashboard|multipage streamlit|apptest",
				),
				skill(
					"tableau",
					"Match Tableau in pandas: exports, LODs, table calculations, Across vs Down.",
					"translate tableau calculation to pandas|fixed lod in pandas|lod|table calculation|quick table calculation|running total and percent of total in pandas|table across|table down|compute using|reconcile with tableau|compare tableau and pandas|tableau numbers do not match|tableau export",
				),
			];
			const unrelated = (count: number): ReadonlyArray<CapabilityCandidate> =>
				Array.from({ length: count }, (_, i) =>
					skill(
						`unrelated-workspace-${i + 1}`,
						"Reads data/orders.csv and data/online_retail.csv, computes product sub-categories share percentage total sales overall revenue and writes scripts under out/.",
						`unrelated domain trigger alpha${i + 1} beta${i + 1}`,
					),
				);

			const p2Task =
				"In data/orders.csv, which product sub-categories make up the biggest share of total sales, and what percentage of overall revenue does each one contribute? Keep any script under out/.";
			const stripTriggers = (list: ReadonlyArray<CapabilityCandidate>) =>
				list.map(({ id, description }) => ({ id, description }));
			// Crowded workspace where the matching skill ranked fourth before gating and is displaced at limit 5 without gating.
			const beforeGating = createCapabilityGate().rank({
				kind: "skills",
				task: p2Task,
				candidates: stripTriggers([...unrelated(3), ...pack]),
				limit: 10,
			});
			ok(beforeGating.findIndex((m) => m.id === "pandas-descriptive") >= 3, "ranked >= 4 before gating");
			const crowded = [...pack, ...unrelated(6)];
			strictEqual(
				createCapabilityGate()
					.rank({ kind: "skills", task: p2Task, candidates: stripTriggers(crowded) })
					.some((m) => m.id === "pandas-descriptive"),
				false,
				"unrelated data/csv/out skills fill the five-place cap before gating",
			);

			const benchmarks: ReadonlyArray<readonly [string, string, string]> = [
				[
					"E1",
					"excel",
					'I usually do this in a spreadsheet: how do I turn =SUMIFS(Sales, Region, "Central", Category, "Office Supplies") into Python on data/orders.csv, and get the total? Keep any script under out/.',
				],
				[
					"E2",
					"excel",
					"Can you open data/orders_messy.xlsx, pull the regional sales totals matched with the targets tab, and save a clean spreadsheet for my manager in out/manager_report.xlsx? Keep any script under out/.",
				],
				[
					"E4",
					"excel",
					"pls convert my exel pivot tabel (Sales by Region and Category) on data/orders.csv to pyton and tell me if anything differs from how spredsheets total averages. Keep any script under out/.",
				],
				[
					"G1",
					"grain-check",
					"Before I report total revenue from data/online_retail.csv, are there cancelled orders, negative amounts, missing customer numbers, or repeated lines I need to watch out for? Keep any script under out/.",
				],
				[
					"G2",
					"grain-check",
					"In data/orders.csv, how many orders do we have and what is the average spend per order? I'm worried some orders appear on multiple lines and might get double counted. Keep any script under out/.",
				],
				[
					"G4",
					"grain-check",
					"chekc data/online_retail.csv for messy rows: cancels, negetive qty, zero prices, missng customer ids, duplcate lines, and tell me how much they change total revenue. Keep any script under out/.",
				],
				[
					"P1",
					"pandas-descriptive",
					"Give me a quick breakdown of total sales, profit, and profit margin by Region in data/orders.csv, sorted highest to lowest. Keep any script under out/.",
				],
				["P2", "pandas-descriptive", p2Task],
				[
					"P4",
					"pandas-descriptive",
					"sumarize data/orders.csv by segment: total sales, profitt margin, and averge order size, and show how many rows are in each group. Keep any script under out/.",
				],
			];

			for (const [id, expected, task] of benchmarks) {
				for (const [label, candidates] of [
					["pack", pack],
					["crowded", crowded],
				] as const) {
					const offered = createCapabilityGate()
						.rank({ kind: "skills", task, candidates })
						.map((m) => m.id);
					ok(offered.includes(expected), `${id} on ${label} offered [${offered.join(", ")}]`);
				}
			}
		});
	});
});

describe("hub trust", () => {
	const SAMPLE_KIT = path.resolve(import.meta.dirname, "../fixtures/plugins/sample-kit");
	const URL_BASE = "https://example.invalid/hub-index/";
	const NOW = new Date("2019-06-01T00:00:00.000Z");
	const root = generateKeyPairSync("ed25519");
	const signer = generateKeyPairSync("ed25519");
	const rootKeys = [hubPublicKeyBase64(root.publicKey)];
	const signerPub = hubPublicKeyBase64(signer.publicKey);
	const signerId = hubKeyId(signerPub) as string;

	function scratchDir(prefix: string): string {
		return mkdtempSync(path.join(tmpdir(), prefix));
	}

	function remoteRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			kind: "plugin",
			name: "remote-kit",
			description: "Synthetic community row",
			version: "1.0.0",
			source: { repo: "https://github.com/example/remote-kit", commit: "b".repeat(40), subdir: "" },
			sha256: "c".repeat(64),
			publisher: "example",
			license: "MIT",
			tier: "listed",
			...overrides,
		};
	}

	function indexYaml(revoked: string[] = [], rows = [remoteRow()]): string {
		return stringify({
			entries: rows,
			revoked: revoked.map((sha256) => ({ sha256, reason: "synthetic revocation", date: "2019-05-01" })),
		});
	}

	interface Publication {
		certificateSequence?: number;
		keys?: Array<{ keyId: string; publicKey: string; notBefore: string; notAfter: string }>;
		revokedKeys?: string[];
		sequence?: number;
		index?: string;
		/** Bytes served as index.yaml when they differ from the signed ones. */
		served?: string;
		expires?: string;
		signers?: KeyObject[];
	}

	function signerKey(notBefore = "2019-01-01T00:00:00.000Z", notAfter = "2020-01-01T00:00:00.000Z") {
		return { keyId: signerId, publicKey: signerPub, notBefore, notAfter };
	}

	function publication(options: Publication = {}): Map<string, Uint8Array> {
		const index = options.index ?? indexYaml();
		const certificate = signHubEnvelope(
			HUB_KEYS_PAYLOAD_TYPE,
			{
				sequence: options.certificateSequence ?? 3,
				keys: options.keys ?? [signerKey()],
				revoked: options.revokedKeys ?? [],
			},
			[root.privateKey],
		);
		const statement = signHubEnvelope(
			HUB_INDEX_PAYLOAD_TYPE,
			{
				sequence: options.sequence ?? 10,
				generatedAt: "2019-05-31T00:00:00.000Z",
				expires: options.expires ?? "2019-07-01T00:00:00.000Z",
				commit: "a".repeat(40),
				indexPath: "hub/index.yaml",
				indexSha256: createHash("sha256").update(index).digest("hex"),
			},
			options.signers ?? [signer.privateKey],
		);
		return new Map([
			[HUB_CERTIFICATE_ASSET, Buffer.from(JSON.stringify(certificate))],
			[HUB_ENVELOPE_ASSET, Buffer.from(JSON.stringify(statement))],
			[HUB_INDEX_ASSET, Buffer.from(options.served ?? index)],
		]);
	}

	function serve(assets: Map<string, Uint8Array>, calls: string[] = []): HubAssetFetch {
		return async (url) => {
			calls.push(url.href);
			const name = path.posix.basename(url.pathname);
			const bytes = assets.get(name);
			if (!bytes) throw new Error(`no asset ${name}`);
			return bytes;
		};
	}

	function refresh(stateDir: string | undefined, options: Publication = {}, now = NOW) {
		return refreshRemoteIndex({
			url: URL_BASE,
			rootKeys,
			now: () => now,
			fetch: serve(publication(options)),
			...(stateDir ? { stateDir } : {}),
		});
	}

	/** The stored index, sequences and revocations, byte for byte. */
	function keptBytes(stateDir: string): Record<string, string> {
		const out: Record<string, string> = {};
		for (const file of [
			hubTrustStatePath(stateDir),
			...[HUB_CERTIFICATE_ASSET, HUB_ENVELOPE_ASSET, HUB_INDEX_ASSET].map((name) =>
				path.join(hubIndexDir(stateDir), name),
			),
		])
			out[file] = existsSync(file) ? readFileSync(file, "base64") : "(absent)";
		return out;
	}

	function pluginSource(dir: string, name: string, mcp = false): string {
		const source = path.join(dir, "source", name);
		mkdirSync(path.join(source, "skills", "notes"), { recursive: true });
		writeFileSync(
			path.join(source, "skills", "notes", "SKILL.md"),
			"---\nname: notes\ndescription: Notes\n---\nTake notes.\n",
		);
		writeFileSync(
			path.join(source, "plugin.json"),
			JSON.stringify({ $schema: PLUGIN_SCHEMA, name, version: "1.0.0", description: "Fixture", license: "MIT" }),
		);
		if (mcp)
			writeFileSync(
				path.join(source, "mcp.json"),
				JSON.stringify({ mcpServers: { notes: { type: "stdio", command: "node", args: ["server.mjs"] } } }),
			);
		return source;
	}

	/** Run the hub CLI capturing its text; byte chunks are the test runner's own events and pass through while it awaits. */
	async function captureHub(args: string[], options: { catalog?: string } = {}): Promise<{ code: number; out: string }> {
		const out: string[] = [];
		const write = process.stdout.write.bind(process.stdout);
		const writeErr = process.stderr.write.bind(process.stderr);
		const capture = (passThrough: typeof write) =>
			((chunk: string | Uint8Array, ...rest: unknown[]) =>
				typeof chunk === "string"
					? out.push(chunk) > 0
					: (passThrough as (...a: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;
		process.stdout.write = capture(write);
		process.stderr.write = capture(writeErr);
		try {
			const code = await runHubCommand(args, options);
			return { code, out: out.join("") };
		} finally {
			process.stdout.write = write;
			process.stderr.write = writeErr;
		}
	}

	function attempt(run: () => { diagnostics: Array<{ type: string; message: string }> }): string {
		try {
			return run()
				.diagnostics.filter((item) => item.type === "error")
				.map((item) => item.message)
				.join("; ");
		} catch (err) {
			return err instanceof Error ? err.message : String(err);
		}
	}

	test("the fetcher takes one exact commit from a real file:// repository and refuses anything else", async (t) => {
		const dir = scratchDir("pancode-hub-fetch-");
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const git = (cwd: string, ...args: string[]) => {
			const result = spawnSync(
				"git",
				["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
				{ cwd, encoding: "utf8" },
			);
			equal(result.status, 0, result.stderr);
			return result.stdout.trim();
		};
		const work = path.join(dir, "work");
		mkdirSync(work);
		git(work, "init", "-q");
		const commitVersion = (version: string) => {
			const target = path.join(work, "plugins", "fixture");
			rmSync(target, { recursive: true, force: true });
			cpSync(pluginSource(path.join(dir, version), "fixture"), target, { recursive: true });
			const manifest = path.join(target, "plugin.json");
			writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version }));
			git(work, "add", "-A");
			git(work, "commit", "-q", "-m", version);
			return { commit: git(work, "rev-parse", "HEAD"), digest: pluginContentDigest(target) };
		};
		const pinned = commitVersion("1.0.0");
		commitVersion("1.0.1");
		const bare = path.join(dir, "remote.git");
		git(dir, "clone", "-q", "--bare", work, bare);
		git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
		const repo = `file://${bare}`;

		const fetched = fetchPluginCommit({ repo, commit: pinned.commit, subdir: "plugins/fixture" }, pinned.digest);
		try {
			equal(fetched.commit, pinned.commit);
			equal(
				JSON.parse(readFileSync(path.join(fetched.root, "plugin.json"), "utf8")).version,
				"1.0.0",
				"not the branch tip",
			);
			equal(pluginContentDigest(fetched.root), pinned.digest);
		} finally {
			fetched.cleanup();
		}
		throws(
			() => fetchPluginCommit({ repo, commit: pinned.commit, subdir: "plugins/fixture" }, "0".repeat(64)),
			/plugin_pin_mismatch: plugins\/fixture at /,
		);
		throws(() => fetchPluginCommit({ repo, commit: "d".repeat(40), subdir: "plugins/fixture" }), /d{40}/);
		throws(() => fetchPluginCommit({ repo, commit: pinned.commit.slice(0, 12), subdir: "" }), /40 lowercase hex/);
		throws(() => fetchPluginCommit({ repo, commit: pinned.commit.toUpperCase(), subdir: "" }), /40 lowercase hex/);

		// A stand-in git whose checkout reports another HEAD.
		const tools = path.join(dir, "bin");
		mkdirSync(tools);
		writeFileSync(
			path.join(tools, "git"),
			`#!${process.execPath}\nif(process.argv.includes('rev-parse'))process.stdout.write('${"e".repeat(40)}\\n');\n`,
			{ mode: 0o755 },
		);
		const previousPath = process.env.PATH;
		process.env.PATH = `${tools}${path.delimiter}${previousPath ?? ""}`;
		try {
			throws(
				() => fetchPluginCommit({ repo: "https://github.com/example/repo.git", commit: "f".repeat(40), subdir: "" }),
				new RegExp(`fetched ${"e".repeat(40)} where ${"f".repeat(40)} was requested`),
			);
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
		}
	});

	test("row parsing drops unsafe, unlicensed, misattributed and duplicate rows", () => {
		const firstParty = {
			kind: "extension",
			name: "local-status",
			description: "First-party row",
			sourceUrl: "packs/extensions/local-status",
			version: "0.1.1",
			sha256: "d".repeat(64),
			publisher: "pancode",
			license: "LicenseRef-PanCode-1.0",
			tier: "core",
		};
		const diagnostics: string[] = [];
		const bundled = parseHubIndexRows(
			{ entries: [firstParty, { ...firstParty, name: "absolute", sourceUrl: "/srv/packs/absolute" }] },
			"/pkg/hub/index.yaml",
			diagnostics,
			{ mode: "bundled" },
		);
		deepStrictEqual(
			bundled.map((row) => row.name),
			["local-status"],
		);
		match(diagnostics.join("\n"), /row dropped \(extension:absolute\): sourceUrl must be relative to the index/);

		const remote: string[] = [];
		const { license: _license, ...unlicensed } = remoteRow({ name: "unlicensed" });
		const rows = parseHubIndexRows(
			{
				entries: [
					remoteRow(),
					unlicensed,
					remoteRow({ name: "core-claim", tier: "core" }),
					remoteRow({ name: "gpl-verified", tier: "verified", license: "GPL-3.0-only" }),
					remoteRow({ description: "second row, same kind and name" }),
				],
			},
			"index.yaml",
			remote,
			{ mode: "remote" },
		);
		deepStrictEqual(
			rows.map((row) => [row.name, row.publisher, row.tier, row.license]),
			[["remote-kit", "example", "listed", "MIT"]],
		);
		const text = remote.join("\n");
		match(text, /\(plugin:unlicensed\): .*a community row has a license/);
		match(text, /\(plugin:core-claim\): .*a core row comes from packs\//);
		match(text, /\(plugin:gpl-verified\): .*license is on the allowlist, not GPL-3\.0-only/);
		match(text, /\(plugin:remote-kit\): a second row with the same kind and name/);
	});

	test("a verified index is kept, and every refusal leaves the kept index byte for byte", async () => {
		const stateDir = scratchDir("pancode-hub-trust-state-");
		const accepted = await refresh(stateDir);
		ok(accepted.ok, JSON.stringify(accepted));
		equal(accepted.changed, true);
		equal(accepted.state.indexSequence, 10);
		equal(accepted.state.certificateSequence, 3);
		equal(accepted.state.keyId, signerId);
		deepStrictEqual(readHubTrustState(stateDir), accepted.state);
		const kept = keptBytes(stateDir);

		const revokingCertificate = { certificateSequence: 4, revokedKeys: [signerId], sequence: 11 };
		const cases: Array<[string, Publication]> = [
			["index-hash-mismatch", { sequence: 11, served: indexYaml(["e".repeat(64)]) }],
			["expired", { sequence: 11, expires: "2019-05-31T12:00:00.000Z" }],
			["index-rollback", { sequence: 9 }],
			["sequence-reused", { sequence: 10, index: indexYaml(["e".repeat(64)]) }],
			["revoked-key", revokingCertificate],
			[
				"key-not-valid-now",
				{ certificateSequence: 4, sequence: 11, keys: [signerKey("2019-01-01T00:00:00.000Z", "2019-02-01T00:00:00.000Z")] },
			],
			["certificate-rollback", { certificateSequence: 2, sequence: 11 }],
		];
		for (const [reason, options] of cases) {
			const result = await refresh(stateDir, options);
			ok(!result.ok, `${reason} was accepted`);
			equal(result.reason, reason, result.message);
			equal(result.kept?.indexSequence, 10);
			deepStrictEqual(keptBytes(stateDir), kept, `${reason} changed the kept index`);
		}

		const same = await refresh(stateDir);
		ok(same.ok);
		equal(same.changed, false);
	});

	test("with an empty root, refresh refuses without a fetch and discovery offers bundled rows only", async (t) => {
		const env = await isolatePancodeEnv("pancode-hub-no-root-");
		t.after(() => env.restore());
		const calls: string[] = [];
		// `hub list`, `install` and `update` never try, so none prints a refusal banner (R2-F9).
		equal(await autoRefreshRemoteIndex({ url: URL_BASE, rootKeys: [], fetch: serve(publication(), calls) }), undefined);
		const result = await refreshRemoteIndex({ url: URL_BASE, rootKeys: [], fetch: serve(publication(), calls) });
		ok(!result.ok);
		equal(result.reason, "no-root-key");
		deepStrictEqual(calls, []);
		equal(readHubTrustState(), undefined);
		const discovered = discoverHub({ cwd: env.dir });
		ok(discovered.entries.length > 0);
		const bundled = path.resolve(bundledHubIndexPath());
		deepStrictEqual(
			discovered.entries.filter((entry) => entry.index !== bundled).map((entry) => entry.name),
			[],
		);
		// The CLI accepts both verbs: refresh refuses offline when remote index is blank (exit 1) and status reports the compiled root key.
		mkdirSync(path.dirname(settingsPath()), { recursive: true });
		writeFileSync(settingsPath(), 'version: 2\nintegrations:\n  hub:\n    index: ""\n');
		const refresh = await captureHub(["refresh", "--json"]);
		const status = await captureHub(["status", "--json"]);
		equal(refresh.code, 1, refresh.out);
		equal(status.code, 0, status.out);
		match(refresh.out, /"reason": "off"/u);
		match(status.out, /"rootKey": true/u);
	});

	test("a dry run of an install plans its missing requirements first and says which pack requires them", async (t) => {
		const env = await isolatePancodeEnv("pancode-hub-dry-requires-");
		t.after(() => env.restore());
		const preview = await captureHub(["install", "plugin:literature", "--dry-run"]);
		match(
			preview.out,
			/^planned install skill:arxiv-literature \(user\); required by plugin:literature\nplanned install plugin:literature \(user\)$/mu,
			preview.out,
		);
		doesNotMatch(preview.out, /would refuse/u, preview.out);
	});

	test("after expiry remote rows are withdrawn while installed packs load and stored revocations apply", async (t) => {
		const env = await isolatePancodeEnv("pancode-hub-expiry-");
		t.after(() => {
			clearPluginSnapshots();
			env.restore();
		});
		const cwd = path.join(env.dir, "workspace");
		mkdirSync(cwd);
		const revokedSource = pluginSource(env.dir, "revoked-kit");
		const revokedDigest = pluginContentDigest(revokedSource);
		ok(installPlugin(SAMPLE_KIT, { cwd, scope: "user" }).plugin?.loadable);
		ok(installPlugin(revokedSource, { cwd, scope: "user" }).plugin?.loadable);

		const accepted = await refresh(undefined, { index: indexYaml([revokedDigest]) });
		ok(accepted.ok, JSON.stringify(accepted));
		const packsRoot = path.dirname(bundledHubIndexPath());
		const current = remoteIndexRows([], { url: URL_BASE, now: () => NOW, packsRoot });
		equal(current.status, "current");
		deepStrictEqual(
			current.rows.map((row) => row.name),
			["remote-kit"],
		);

		const diagnostics: string[] = [];
		const later = remoteIndexRows(diagnostics, {
			url: URL_BASE,
			now: () => new Date("2019-07-02T00:00:00.000Z"),
			packsRoot,
		});
		equal(later.status, "expired");
		deepStrictEqual(later.rows, []);
		match(diagnostics.join("\n"), /remote index expired at 2019-07-01T00:00:00.000Z/);
		equal(
			discoverHub({ cwd }).entries.some((entry) => entry.name === "remote-kit"),
			false,
			"the wall clock is past the 2019 expiry",
		);

		ok(revokedHubDigests().has(revokedDigest));
		clearPluginSnapshots();
		const installed = listInstalledPlugins(cwd, { scope: "user" });
		equal(installed.find((entry) => entry.id === "sample-kit")?.loadable, true);
		const revoked = installed.find((entry) => entry.id === "revoked-kit");
		equal(revoked?.loadable, false);
		match(
			JSON.stringify(revoked?.diagnostics),
			new RegExp(`pack_revoked: revoked-kit ${revokedDigest} revoked 2019-05-01: synthetic revocation`),
		);
	});

	test("an id held by another publisher is refused in either scope, with or without force", async (t) => {
		const env = await isolatePancodeEnv("pancode-hub-publisher-");
		t.after(() => {
			clearPluginSnapshots();
			env.restore();
		});
		const cwd = path.join(env.dir, "workspace");
		mkdirSync(cwd);
		ok(installPlugin(SAMPLE_KIT, { cwd, scope: "user", publisher: "alice" }).plugin);
		const refusal =
			/hub_publisher_collision: sample-kit is installed from alice \(user\); remove it before installing sample-kit from bob/;
		for (const [scope, force] of [
			["user", true],
			["user", false],
			["project", false],
			["project", true],
		] as const)
			match(
				attempt(() => installPlugin(SAMPLE_KIT, { cwd, scope, force, publisher: "bob" })),
				refusal,
				`${scope} ${force}`,
			);
		equal(readPluginInstallRecord("sample-kit", { cwd, scope: "user" })?.publisher, "alice");
		// A remote row from another publisher is refused before any fetch: its repository does not exist.
		const missingRepo = path.join(env.dir, "no-such-repo");
		throws(
			() =>
				planHubInstall(
					{
						kind: "plugin",
						name: "sample-kit",
						description: "Fixture",
						sourceUrl: `file://${missingRepo}`,
						source: { repo: `file://${missingRepo}`, commit: "1".repeat(40), subdir: "." },
						origin: "catalog",
						sha256: "0".repeat(64),
						publisher: "bob",
					},
					{ cwd, scope: "project", force: true },
				),
			refusal,
		);
		// The listing names the copy's own publisher when the row's differs.
		const catalog = path.join(env.dir, "catalog.yaml");
		writeFileSync(
			catalog,
			stringify({
				entries: [
					{
						kind: "plugin",
						name: "sample-kit",
						version: "1.0.0",
						description: "Fixture",
						sourceUrl: SAMPLE_KIT,
						sha256: pluginContentDigest(SAMPLE_KIT),
						publisher: "bob",
					},
				],
			}),
		);
		const listed = await captureHub(["list", "--user"], { catalog });
		equal(listed.code, 0, listed.out);
		match(listed.out, /^\w+:sample-kit +\S+ +user:[a-z-]+ \(installed from alice\)(?: .* bob$|\n {2}bob, from )/mu);
	});

	test("a revoked plugin digest is not loadable and its MCP declaration disappears", async (t) => {
		const env = await isolatePancodeEnv("pancode-hub-revoked-mcp-");
		t.after(() => {
			clearPluginSnapshots();
			env.restore();
		});
		const cwd = path.join(env.dir, "workspace");
		mkdirSync(path.join(cwd, ".pancode"), { recursive: true });
		const source = pluginSource(env.dir, "notes-kit", true);
		const digest = pluginContentDigest(source);
		ok(installPlugin(source, { cwd, scope: "user" }).plugin?.loadable);
		const servers = () => loadMcpServerConfig({ cwd }).servers.map((server) => server.id);
		deepStrictEqual(servers(), ["notes"]);

		mkdirSync(pancodeStateDir(), { recursive: true });
		writeFileSync(
			path.join(pancodeStateDir(), "hub-trust.json"),
			JSON.stringify({ revoked: [{ sha256: digest, reason: "synthetic revocation", date: "2019-05-01" }] }),
		);
		clearPluginSnapshots();
		const listed = listInstalledPlugins(cwd, { scope: "user" }).find((entry) => entry.id === "notes-kit");
		equal(listed?.loadable, false);
		match(JSON.stringify(listed?.diagnostics), /pack_revoked: notes-kit [a-f0-9]{64} revoked 2019-05-01/);
		deepStrictEqual(servers(), []);
	});

	test("a revoked running extension is retired with installation-revoked on the next maintenance tick", async (t) => {
		const env = await isolatePancodeEnv("pancode-hub-revoked-runtime-");
		const cwd = path.join(env.dir, "workspace");
		const source = path.join(env.dir, "source");
		mkdirSync(cwd);
		mkdirSync(source);
		writeFileSync(
			path.join(source, "pancode-extension.json"),
			JSON.stringify({
				id: "lab_status.v1",
				name: "Lab status",
				version: "1.0.0",
				description: "Synthetic revoked fixture",
				runtime: {
					api: 2,
					entrypoint: "extension.mjs",
					commands: [{ name: "inspect", description: "Inspect synthetic measurements", timeoutMs: 1000 }],
					events: [],
					ui: ["status"],
				},
			}),
		);
		writeFileSync(
			path.join(source, "extension.mjs"),
			'export default api => { let n=0; api.handle("inspect", () => ({ text: JSON.stringify({ n: ++n }) })); };',
		);
		const digest = installExtension(source, { cwd, scope: "user" }).extension?.provenance?.contentDigest;
		ok(digest);
		const runtime = new OperatorExtensions({
			list: (root) => listInstalledExtensions(readServedPlugins, root, { all: true }),
			context: () => ({ workspace: cwd, sessionId: null, mode: "interactive" }),
			isIdle: () => true,
			stateDir: () => path.join(env.dir, "state"),
		});
		const activity: PackActivity[] = [];
		const unbind = bindPackActivitySink((row) => {
			activity.push(row);
			return true;
		});
		t.after(async () => {
			await runtime.dispose();
			unbind();
			env.restore();
		});
		equal((await runtime.reload("startup")).status, "committed");
		equal(JSON.parse((await runtime.invoke("ext:lab_status.v1:inspect", "")).text).n, 1);
		ok(runtime.maintenanceDelayMs !== null && runtime.maintenanceDelayMs >= 30000, "a ready process schedules the tick");
		mkdirSync(pancodeStateDir(), { recursive: true });
		writeFileSync(
			path.join(pancodeStateDir(), "hub-trust.json"),
			JSON.stringify({ revoked: [{ sha256: digest, reason: "synthetic revocation", date: "2019-05-01" }] }),
		);
		runtime.maintenance();
		flushPackActivities();
		ok(
			activity.some(
				(row) =>
					row.kind === "runtime_retire" && row.owner.id === "lab_status.v1" && row.outcome === "installation-revoked",
			),
			JSON.stringify(activity.map((row) => [row.kind, row.outcome])),
		);
		await rejects(runtime.invoke("ext:lab_status.v1:inspect", ""), /not an available extension command/);
		const listed = listInstalledExtensions(readServedPlugins, cwd).find((entry) => entry.id === "lab_status.v1");
		equal(listed?.valid, false);
		match(
			JSON.stringify(listed?.diagnostics),
			/pack_revoked: lab_status\.v1 [a-f0-9]{64} revoked 2019-05-01: synthetic revocation/,
		);
	});

	test("core and verified rows install trusted and a listed row installs foreign", async (t) => {
		const env = await isolatePancodeEnv("pancode-hub-tier-");
		t.after(() => {
			clearPluginSnapshots();
			env.restore();
		});
		const cwd = path.join(env.dir, "workspace");
		mkdirSync(cwd);
		const sha256 = pluginContentDigest(SAMPLE_KIT);
		const trustFor = (tier: HubTier) => {
			const entry = {
				kind: "plugin" as const,
				name: "sample-kit",
				description: "Fixture",
				sourceUrl: SAMPLE_KIT,
				origin: "catalog" as const,
				sha256,
				publisher: "example",
				tier,
			};
			const result = commitHubInstallPlan({
				entry,
				path: hubInstallPath(entry, { cwd, scope: "user" }),
				sha256,
				sourceRoot: SAMPLE_KIT,
				cwd,
				scope: "user",
				force: true,
			});
			ok(result.plugin, JSON.stringify(result.diagnostics));
			return readPluginInstallRecord("sample-kit", { cwd, scope: "user" })?.trust;
		};
		equal(trustFor("listed"), "foreign");
		equal(trustFor("verified"), "trusted");
		equal(trustFor("listed"), "foreign");
		equal(trustFor("core"), "trusted");
	});

	test("an extension manifest carries its licence and validation warns when it has none", async () => {
		const manifest = { id: "lab_status.v1", name: "Lab status", version: "1.0.0", description: "Synthetic fixture" };
		const parsed = parseExtensionManifest({ ...manifest, license: "MIT" }, "/fixture/pancode-extension.json");
		equal(parsed.manifest?.license, "MIT");
		equal(parseExtensionManifest({ ...manifest, license: "" }, "/fixture/pancode-extension.json").manifest, undefined);

		const dir = scratchDir("pancode-hub-license-");
		writeFileSync(path.join(dir, "pancode-extension.json"), JSON.stringify(manifest));
		const missing = await validateExtensionPackage(dir);
		ok(
			missing.diagnostics.some((item) => item.type === "warning" && item.message.startsWith("extension_license_missing:")),
		);
		writeFileSync(path.join(dir, "pancode-extension.json"), JSON.stringify({ ...manifest, license: "MIT" }));
		const declared = await validateExtensionPackage(dir);
		equal(
			declared.diagnostics.some((item) => item.message.startsWith("extension_license_missing:")),
			false,
		);
	});

	test("hub remote confirm validates the URL before saving it, and sync refusals explain themselves", async (t) => {
		const env = await isolatePancodeEnv("pancode-hub-remote-");
		t.after(() => env.restore());
		await rejects(
			syncHub("sync", async () => fail("no git runs while sync is off")),
			(err: Error) => {
				match(err.message, /^hub_sync_disabled: .*integrations\.hub\.sync true.*pancode hub remote confirm <url>$/u);
				return true;
			},
		);
		for (const bad of [
			"http://example.com/not-https",
			"not-a-url-at-all",
			"https://user:secret@example.com/r.git",
			"ext::sh -c x",
			"-u",
		])
			throws(() => confirmHubRemote(bad), /^Error: hub_remote_invalid: /u, bad);
		equal(readSettings().integrations.hub.remote, null);
		equal(readSettings().integrations.hub.confirmedRemote, null);
		equal(confirmHubRemote("http://127.0.0.1:9/hub.git"), "http://127.0.0.1:9/hub.git");
		throws(
			() => confirmHubRemote("git@github.com:example/hub.git"),
			/^Error: hub_remote_mismatch: integrations\.hub\.remote is http:\/\/127\.0\.0\.1:9\/hub\.git, not git@github\.com:example\/hub\.git; /u,
		);
		deepStrictEqual(
			{ remote: readSettings().integrations.hub.remote, confirmed: readSettings().integrations.hub.confirmedRemote },
			{ remote: "http://127.0.0.1:9/hub.git", confirmed: "http://127.0.0.1:9/hub.git" },
		);
	});
});

describe("hub lifecycle", () => {
	let root: string;
	let previousEnv: NodeJS.ProcessEnv;
	let previousCwd: string;

	interface PackageSpec {
		name: string;
		version?: string;
		kind?: "plugin" | "skill";
		requires?: string[];
		egressPresets?: string[];
		skill?: string;
	}

	function source(spec: PackageSpec): string {
		const location = path.join(root, "sources", `${spec.name}-${spec.version ?? "1.0.0"}`);
		mkdirSync(path.join(location, "assets"), { recursive: true });
		const pancode =
			spec.kind === "skill"
				? {
						manifestVersion: 1,
						kind: "skill",
						...(spec.requires ? { requires: spec.requires } : {}),
						...(spec.egressPresets ? { egressPresets: spec.egressPresets } : {}),
						resources: { skills: "." },
						components: [{ kind: "skill", id: spec.skill ?? spec.name, path: "SKILL.md" }],
					}
				: spec.requires || spec.egressPresets
					? {
							manifestVersion: 1,
							...(spec.requires ? { requires: spec.requires } : {}),
							...(spec.egressPresets ? { egressPresets: spec.egressPresets } : {}),
							resources: {},
							components: [],
						}
					: undefined;
		writeFileSync(
			path.join(location, "plugin.json"),
			JSON.stringify({
				$schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
				name: spec.name,
				version: spec.version ?? "1.0.0",
				description: `Lifecycle fixture ${spec.name}`,
				...(pancode ? { extensions: { "dev.pancode": pancode } } : {}),
			}),
		);
		if (spec.kind === "skill")
			writeFileSync(
				path.join(location, "SKILL.md"),
				`---\nname: ${spec.skill ?? spec.name}\ndescription: Lifecycle skill ${spec.name}\n---\nUse it.\n`,
			);
		writeFileSync(path.join(location, "assets", "evidence.txt"), `evidence ${spec.version ?? "1.0.0"}`);
		return location;
	}

	function catalog(sources: string[]): void {
		writeFileSync(
			path.join(root, "config", "hub.yaml"),
			stringify({
				entries: sources.map((location) => {
					const manifest = JSON.parse(readFileSync(path.join(location, "plugin.json"), "utf8"));
					const pancode = manifest.extensions?.["dev.pancode"];
					return {
						kind: pancode?.kind ?? "plugin",
						name: manifest.name,
						version: manifest.version,
						description: manifest.description,
						sourceUrl: location,
						sha256: pluginContentDigest(location),
						...(pancode?.requires ? { requires: pancode.requires } : {}),
					};
				}),
			}),
		);
	}

	function install(ref: string, scope: PluginScope = "user") {
		const plan = planHubAction({ operation: "install", ref, scope, cwd: root });
		const result = applyHubAction(plan);
		equal(
			result.failed,
			0,
			JSON.stringify(
				result.outcomes.map((item) => item.error),
				null,
				1,
			),
		);
		return result;
	}

	/** Both scopes are listed so precedence is the real cross-scope rule, not a single-scope view. */
	function copy(scope: PluginScope, id: string) {
		return listInstalledPlugins(root, { all: true }).find((item) => item.id === id && item.scope === scope);
	}

	function stubHost(): { host: HubRefreshHost; calls: number } {
		const state = {
			calls: 0,
			host: (() => ({ status: "refreshed", generation: 1, changed: true })) as HubRefreshHost,
		};
		state.host = () => {
			state.calls += 1;
			return { status: "refreshed", generation: state.calls, changed: true };
		};
		return state;
	}

	function cli(args: string[]): { code: number; json: Record<string, unknown> } {
		const result = spawnSync(
			process.execPath,
			[new URL("../../dist/cli/index.js", import.meta.url).pathname, "hub", ...args, "--json"],
			{ cwd: root, env: process.env, encoding: "utf8" },
		);
		const text = result.stdout || result.stderr;
		return { code: result.status ?? 1, json: JSON.parse(text) };
	}

	describe("The hub lifecycle plans", () => {
		it("lifecycle receipts retain committed identity", () => {
			const name = "telemetry-lifecycle";
			const first = source({ name, version: "1.0.0" });
			catalog([first]);
			const before = readLifecycleReceipts(name).length;
			const dry = planHubAction({ operation: "install", ref: `plugin:${name}`, scope: "user", cwd: root });
			applyHubAction(dry, { dryRun: true });
			equal(readLifecycleReceipts(name).length, before);
			install(`plugin:${name}`);
			const installed = readLifecycleReceipts(name).at(-1);
			ok(installed);
			equal(installed.operation, "install");
			equal(installed.version, "1.0.0");
			equal(installed.contentDigest, pluginContentDigest(first));
			equal(installed.source, `plugin:${name}`);
			equal(installed.actor, "operator");
			ok(!Number.isNaN(Date.parse(installed.at)));
			const second = source({ name, version: "2.0.0" });
			catalog([second]);
			const update = planHubAction({ operation: "update", ref: `plugin:${name}`, scope: "user", cwd: root });
			applyHubAction(update, { refresh: () => ({ status: "failed", error: "fixture refresh refused" }) });
			equal(readLifecycleReceipts(name).at(-1)?.operation, "update");
			equal(readLifecycleReceipts(name).at(-1)?.version, "2.0.0");
			removePlugin(name, { cwd: root, scope: "user", lifecycle: { actor: "model-confirmed" } });
			const removed = readLifecycleReceipts(name).at(-1);
			equal(removed?.operation, "remove");
			equal(removed?.contentDigest, pluginContentDigest(second));
			equal(removed?.version, "2.0.0");
			equal(removed?.actor, "model-confirmed");
			removePlugin(name, { cwd: root, scope: "user" });
			equal(readLifecycleReceipts(name).at(-1)?.operationId, removed?.operationId);
		});
		beforeEach(() => {
			root = mkdtempSync(path.join(tmpdir(), "pancode-hub-lifecycle-"));
			previousEnv = { ...process.env };
			previousCwd = process.cwd();
			Object.assign(process.env, scratchPancodeEnvVars(root));
			writeOfflineHubIndexSettings(path.join(root, "config"));
			process.chdir(root);
			resetXdgCache();
		});
		afterEach(() => {
			process.chdir(previousCwd);
			for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
			Object.assign(process.env, previousEnv);
			resetXdgCache();
			rmSync(root, { recursive: true, force: true });
		});

		it("signals only newer or changed catalog copies and leaves local and imported copies alone", () => {
			const first = source({ name: "signal" });
			catalog([first]);
			install("plugin:signal");
			const update = () => readHubInventory({ cwd: root }).copies.find((p) => p.name === "signal")?.update;
			equal(update(), undefined);
			catalog([source({ name: "signal", version: "2.0.0" })]);
			deepStrictEqual(update(), { version: "2.0.0", reason: "newer-version" });
			writeFileSync(path.join(first, "assets/evidence.txt"), "changed upstream");
			catalog([first]);
			deepStrictEqual(update(), { version: "1.0.0", reason: "changed-content" });
			catalog([source({ name: "signal", version: "0.9.0" })]);
			equal(update(), undefined);
			const local = source({ name: "local-copy" });
			install(local);
			const imported = source({ name: "imported-copy", kind: "skill" });
			ok(applyHubImport(planHubImport(imported, { cwd: root }), true).published);
			catalog([
				source({ name: "local-copy", version: "2.0.0" }),
				source({ name: "imported-copy", kind: "skill", version: "2.0.0" }),
			]);
			const copies = readHubInventory({ cwd: root }).copies;
			equal(copies.find((p) => p.name === "local-copy")?.update, undefined);
			equal(copies.find((p) => p.name === "imported-copy")?.update, undefined);
		});

		it("bulk update skips extensions and continues after a damaged copy refuses", () => {
			catalog([source({ name: "a-refused" }), source({ name: "b-updated" })]);
			install("plugin:a-refused");
			install("plugin:b-updated");
			writeFileSync(path.join(copy("user", "a-refused")?.rootPath ?? "", "assets/evidence.txt"), "local edit");
			const extension = path.join(root, "sources", "extension");
			mkdirSync(extension);
			const manifest = {
				id: "skip-extension",
				name: "skip-extension",
				version: "1.0.0",
				description: "Fixture",
				runtime: { api: 2, entrypoint: "main.mjs", commands: [{ name: "check", description: "Check" }] },
			};
			writeFileSync(path.join(extension, "pancode-extension.json"), JSON.stringify(manifest));
			writeFileSync(
				path.join(extension, "main.mjs"),
				'export default function(api) { api.handle("check", () => ({ text: "ok" })); }',
			);
			const publish = () => {
				catalog([source({ name: "a-refused", version: "2.0.0" }), source({ name: "b-updated", version: "2.0.0" })]);
				const file = path.join(root, "config/hub.yaml");
				const data = parse(readFileSync(file, "utf8"));
				data.entries.push({
					kind: "extension",
					name: manifest.id,
					version: manifest.version,
					description: "Fixture",
					sourceUrl: extension,
					sha256: pluginContentDigest(extension),
				});
				writeFileSync(file, stringify(data));
			};
			publish();
			install("extension:skip-extension");
			manifest.version = "2.0.0";
			writeFileSync(path.join(extension, "pancode-extension.json"), JSON.stringify(manifest));
			publish();
			const result = cli(["update", "--all"]);
			equal(result.code, 1, JSON.stringify(result.json));
			deepStrictEqual(
				(result.json.results as Array<{ ref: string; ok: boolean }>).map((r) => [r.ref, r.ok]),
				[
					["plugin:a-refused", false],
					["plugin:b-updated", true],
				],
			);
			deepStrictEqual(result.json.skipped, [{ ref: "extension:skip-extension", scope: "user", reason: "extension" }]);
			equal(copy("user", "b-updated")?.version, "2.0.0");
			equal(
				listInstalledExtensions(readServedPlugins, root, { scope: "user" }).find((p) => p.id === manifest.id)?.version,
				"1.0.0",
			);
		});

		it("returns the pack changelog newer than the replaced version, up to the one written, from hub update", () => {
			const release = (version: string) => {
				const location = source({ name: "noted", version });
				writeFileSync(
					path.join(location, "CHANGELOG.md"),
					"# Changelog\n\n## [Unreleased]\n- next\n\n## [3.0.0] - 2026-03-01\n- three\n\n## [2.0.0] - 2026-02-01\n- two\n\n## 1.1.0\n- one-one\n\n## [1.0.0] - 2026-01-01\n- first\n",
				);
				return location;
			};
			catalog([release("1.0.0")]);
			install("plugin:noted");
			catalog([release("2.0.0")]);
			const result = cli(["update", "plugin:noted", "--user"]);
			equal(result.code, 0, JSON.stringify(result.json));
			equal(result.json.changelog, "## [2.0.0] - 2026-02-01\n- two\n\n## 1.1.0\n- one-one");
		});

		it("retains only the three newest edited recovery copies", () => {
			const location = source({ name: "recover" });
			catalog([location]);
			install("plugin:recover");
			const backups: string[] = [];
			for (let i = 0; i < 5; i++) {
				writeFileSync(path.join(copy("user", "recover")?.rootPath ?? "", "assets/evidence.txt"), `edit ${i}`);
				const result = applyHubAction(
					planHubAction({ operation: "update", ref: "plugin:recover", scope: "user", cwd: root, force: true }),
				);
				equal(result.failed, 0);
				const backup = result.outcomes[0]?.recovery?.packageBackup;
				ok(backup);
				backups.push(backup);
			}
			deepStrictEqual(
				backups.map((file) => existsSync(file)),
				[false, false, true, true, true],
			);
		});

		it("refuses stale content, state and origin facts inside the writer lock", () => {
			catalog([source({ name: "alpha" })]);
			install("plugin:alpha");
			const stateFile = pluginStatePath("user", root);

			const removal = planHubAction({ operation: "remove", ref: "plugin:alpha", scope: "user", cwd: root });
			writeFileSync(path.join(pluginBaseDir("user", root), "alpha", "assets", "evidence.txt"), "edited after review");
			const staleTree = applyHubAction(removal);
			equal(staleTree.outcomes[0]?.status, "failed");
			equal(staleTree.outcomes[0]?.error?.code, "stale_plan");
			equal(staleTree.outcomes[0]?.error?.changed?.fact, "tree");
			ok(copy("user", "alpha"), "stale plan wrote nothing");

			const toggle = planHubAction({ operation: "disable", ref: "plugin:alpha", scope: "user", cwd: root });
			disablePlugin("alpha", { cwd: root, scope: "user" });
			const staleState = applyHubAction(toggle);
			equal(staleState.outcomes[0]?.error?.code, "stale_plan");
			equal(staleState.outcomes[0]?.error?.changed?.fact, "enabled");

			// Restore the recorded bytes so only provenance differs from the reviewed plan.
			writeFileSync(path.join(pluginBaseDir("user", root), "alpha", "assets", "evidence.txt"), "evidence 1.0.0");
			const enable = planHubAction({ operation: "enable", ref: "plugin:alpha", scope: "user", cwd: root });
			equal(enable.applicable, true, enable.steps[0]?.refusal);
			const state = JSON.parse(readFileSync(stateFile, "utf8"));
			state.installed.alpha.trust = "foreign";
			state.installed.alpha.origin = {
				kind: "import",
				source: path.join(root, "sources", "alpha-1.0.0"),
				transport: "local",
				format: "portable",
			};
			writeFileSync(stateFile, JSON.stringify(state));
			const staleOrigin = applyHubAction(enable);
			equal(staleOrigin.outcomes[0]?.error?.code, "stale_plan");
			ok(["trust", "origin"].includes(String(staleOrigin.outcomes[0]?.error?.changed?.fact)));
			equal(copy("user", "alpha")?.enabled, false, "identical bytes with changed provenance did not enable");
		});

		it("reads past an install record without a publisher and doctor --fix drops it", () => {
			catalog([
				source({ name: "alpha", kind: "skill" }),
				source({ name: "beta", kind: "skill" }),
				source({ name: "gamma", kind: "skill" }),
			]);
			for (const name of ["alpha", "beta", "gamma"]) install(`skill:${name}`);
			const stateFile = pluginStatePath("user", root);
			const state = JSON.parse(readFileSync(stateFile, "utf8"));
			delete state.installed.alpha.publisher;
			delete state.installed.beta.publisher;
			writeFileSync(stateFile, JSON.stringify(state));
			writeFileSync(path.join(pluginBaseDir("user", root), "beta", "assets", "evidence.txt"), "edited by the operator");

			equal(copy("user", "gamma")?.loadable, true);
			equal(copy("user", "alpha")?.loadable, false);
			match(
				copy("user", "alpha")
					?.diagnostics.map((item) => item.message)
					.join("\n") ?? "",
				/installed\.alpha is invalid \(publisher must be a lowercase publisher name\).*hub install skill:alpha/,
			);
			disablePlugin("gamma", { cwd: root, scope: "user" });
			ok(JSON.parse(readFileSync(stateFile, "utf8")).installed.alpha, "an unrelated write keeps the invalid record");

			const audit = installRecordFindings({ cwd: root }).filter((row) => row.level === "warn");
			deepStrictEqual(
				audit.map((row) => row.name),
				["plugin install record alpha (user)", "plugin install record beta (user)"],
			);
			match(audit[0]?.detail ?? "", /`pancode doctor --fix` drops it, then `pancode hub install skill:alpha`/);

			const fixed = installRecordFindings({ cwd: root, fix: true }).filter((row) => row.level === "warn");
			match(fixed[0]?.detail ?? "", /dropped installed\.alpha .* and removed its files/);
			match(fixed[1]?.detail ?? "", /dropped installed\.beta .* did not match the record and were moved to/);
			equal(existsSync(path.join(pluginBaseDir("user", root), "alpha")), false);
			ok(readdirSync(pluginBaseDir("user", root)).some((name) => name.startsWith(".beta.removed-")));
			deepStrictEqual(Object.keys(JSON.parse(readFileSync(stateFile, "utf8")).installed), ["gamma"]);
			deepStrictEqual(
				installRecordFindings({ cwd: root }).filter((row) => row.level === "warn"),
				[],
			);
			install("skill:alpha");
			equal(copy("user", "alpha")?.loadable, true);
		});

		it("keeps a disabled project copy shadowing the user copy and reveals it on removal", () => {
			catalog([source({ name: "shared", kind: "skill" })]);
			install("skill:shared", "user");
			install("skill:shared", "project");
			trustProjectPackages(root, "plugins");
			const disable = planHubAction({ operation: "disable", ref: "skill:shared", scope: "project", cwd: root });
			equal(disable.steps[0]?.effectiveAfter?.scope, "project");
			equal(disable.steps[0]?.effectiveAfter?.loadable, false);
			match(disable.steps[0]?.fallbackNote ?? "", /still shadows the user copy/);
			const disabled = applyHubAction(disable);
			equal(disabled.committed, 1);
			// The disable rewrote the project state bytes, so the approval is stale until re-approved.
			deepStrictEqual(disabled.outcomes[0]?.verification?.effective, { scope: "user", loadable: true });
			trustProjectPackages(root, "plugins");
			equal(copy("user", "shared")?.loadable, false);

			const remove = planHubAction({ operation: "remove", ref: "skill:shared", scope: "project", cwd: root });
			equal(remove.steps[0]?.effectiveAfter?.scope, "user");
			const removed = applyHubAction(remove);
			equal(removed.outcomes[0]?.status, "committed");
			equal(removed.outcomes[0]?.verification?.tree, "absent");
			equal(removed.outcomes[0]?.verification?.record, "absent");
			deepStrictEqual(removed.outcomes[0]?.verification?.effective, { scope: "user", loadable: true });
			equal(copy("user", "shared")?.loadable, true);
		});

		it("refuses newly broken dependents but not pre-existing breakage, in plans and raw writers", () => {
			catalog([
				source({ name: "dep", kind: "skill" }),
				source({ name: "consumer", requires: ["skill:dep"] }),
				source({ name: "orphan", requires: ["skill:never"] }),
				source({ name: "spare" }),
			]);
			install("skill:dep");
			install("plugin:consumer");
			install("plugin:spare");
			// An orphan with an unmet requirement is pre-existing breakage; install it through the raw writer.
			const orphanPlan = planHubAction({ operation: "install", ref: "plugin:orphan", scope: "user", cwd: root });
			equal(orphanPlan.applicable, false);
			match(orphanPlan.steps[0]?.refusal ?? "", /hub_requirement_missing: skill:never/);
			releaseHubAction(orphanPlan);

			const remove = planHubAction({ operation: "remove", ref: "skill:dep", scope: "user", cwd: root });
			equal(remove.applicable, false);
			deepStrictEqual(remove.steps[0]?.dependents.newlyBroken, [
				{ ref: "plugin:consumer", scope: "user", missing: ["skill:dep"] },
			]);
			const refused = applyHubAction(remove);
			equal(refused.outcomes[0]?.error?.code, "refused");
			ok(copy("user", "dep"));

			const raw = removePlugin("dep", { cwd: root, scope: "user" });
			equal(raw.diagnostics[0]?.code, "dependents");
			ok(copy("user", "dep"), "raw writer cannot bypass dependency safety");
			equal(disablePlugin("dep", { cwd: root, scope: "user" }).diagnostics[0]?.code, "dependents");

			const spare = planHubAction({ operation: "remove", ref: "plugin:spare", scope: "user", cwd: root });
			equal(spare.applicable, true, "unrelated removal is not blocked by other packages");
			equal(applyHubAction(spare).committed, 1);

			const consumer = planHubAction({ operation: "disable", ref: "plugin:consumer", scope: "user", cwd: root });
			equal(applyHubAction(consumer).committed, 1);
			const afterwards = planHubAction({ operation: "remove", ref: "skill:dep", scope: "user", cwd: root });
			equal(afterwards.applicable, true, "a disabled dependent is not newly broken");
		});

		it("catches dependents installed after planning at the writer boundary", () => {
			catalog([source({ name: "dep", kind: "skill" }), source({ name: "late", requires: ["skill:dep"] })]);
			install("skill:dep");
			const remove = planHubAction({ operation: "remove", ref: "skill:dep", scope: "user", cwd: root });
			equal(remove.applicable, true);
			install("plugin:late");
			const result = applyHubAction(remove);
			equal(result.outcomes[0]?.status, "failed");
			equal(result.outcomes[0]?.error?.code, "refused");
			ok(copy("user", "dep"));
		});

		it("retains committed dependency writes, lists unattempted work and refreshes after a partial batch", () => {
			const first = source({ name: "first", kind: "skill" });
			const second = source({ name: "second", kind: "skill" });
			const target = source({ name: "target", requires: ["skill:first", "skill:second"] });
			catalog([first, second, target]);
			const plan = planHubAction({ operation: "install", ref: "plugin:target", scope: "user", cwd: root });
			deepStrictEqual(
				plan.steps.map((step) => step.identity.ref),
				["skill:first", "skill:second", "plugin:target"],
			);
			equal(
				plan.steps[2]?.expected.some((fact) => fact.id === "first"),
				false,
				"a batch never stales itself",
			);
			// Change the second dependency's source after review so its writer refuses the pinned digest.
			writeFileSync(path.join(second, "assets", "evidence.txt"), "changed after review");
			const refresh = stubHost();
			const result = applyHubAction(plan, { refresh: refresh.host });
			deepStrictEqual(
				result.outcomes.map((item) => item.status),
				["committed", "failed", "unattempted"],
			);
			equal(result.committed, 1);
			equal(result.unattempted, 1);
			ok(copy("user", "first")?.loadable, "the committed dependency is retained");
			equal(copy("user", "second"), undefined);
			equal(copy("user", "target"), undefined);
			equal(result.refresh.status, "refreshed");
			equal(refresh.calls, 1, "refresh runs once after a partial batch");
			equal(result.outcomes[0]?.verification?.evidence, "post-refresh");
			equal(result.outcomes[0]?.verification?.resources[0]?.available, true);
		});

		it("preserves edited trees as recovery copies on update and removal", () => {
			const v1 = source({ name: "edited" });
			catalog([v1]);
			install("plugin:edited");
			const installed = path.join(pluginBaseDir("user", root), "edited");
			writeFileSync(path.join(installed, "assets", "evidence.txt"), "local work");
			const blocked = planHubAction({ operation: "update", ref: "plugin:edited", scope: "user", cwd: root });
			equal(blocked.applicable, false);
			match(blocked.steps[0]?.refusal ?? "", /plugin_local_changes/);
			releaseHubAction(blocked);

			const v2 = source({ name: "edited", version: "1.1.0" });
			catalog([v2]);
			const update = planHubAction({
				operation: "update",
				ref: "plugin:edited",
				scope: "user",
				cwd: root,
				force: true,
			});
			equal(update.applicable, true);
			const updated = applyHubAction(update);
			equal(updated.outcomes[0]?.status, "committed");
			const backup = updated.outcomes[0]?.recovery?.packageBackup;
			ok(backup && existsSync(backup));
			equal(readFileSync(path.join(backup, "assets", "evidence.txt"), "utf8"), "local work");
			equal(copy("user", "edited")?.version, "1.1.0");

			writeFileSync(path.join(installed, "assets", "evidence.txt"), "more local work");
			const remove = planHubAction({ operation: "remove", ref: "plugin:edited", scope: "user", cwd: root });
			const removed = applyHubAction(remove);
			equal(removed.outcomes[0]?.status, "committed");
			ok(removed.outcomes[0]?.recovery?.packageBackup && existsSync(removed.outcomes[0].recovery.packageBackup));
		});

		it("releases every staged remote source on cancel, failure and success", () => {
			const bundle = source({ name: "remote" });
			const tools = path.join(root, "bin");
			mkdirSync(tools);
			const clones = path.join(root, "clones.txt");
			writeFileSync(
				path.join(tools, "git"),
				// A stand-in git behind the internal-git hardening: the fetch resolves the tag with ls-remote, then inits the stage (logged), fetches, checks out and reads HEAD.
				`#!${process.execPath}\nconst fs=require('node:fs');const p=require('node:path');const a=process.argv.slice(${2 + INTERNAL_GIT_BASE_OPTIONS.length});const c='1'.repeat(40);if(a.includes('ls-remote')){process.stdout.write(c+'\\trefs/tags/v1\\n');process.exit(0)}if(a.includes('init')){fs.mkdirSync(a.at(-1),{recursive:true});fs.appendFileSync(${JSON.stringify(clones)},a.at(-1)+"\\n");process.exit(0)}if(a.includes('fetch'))fs.cpSync(${JSON.stringify(bundle)},p.join(a[1],'plugins','remote'),{recursive:true});if(a.includes('rev-parse'))process.stdout.write(c+'\\n');\n`,
				{ mode: 0o755 },
			);
			const previousPath = process.env.PATH;
			process.env.PATH = `${tools}${path.delimiter}${previousPath ?? ""}`;
			try {
				writeFileSync(
					path.join(root, "config", "hub.yaml"),
					stringify({
						entries: [
							{
								kind: "plugin",
								name: "remote",
								version: "1.0.0",
								description: "remote fixture",
								sourceUrl: "https://github.com/example/repo/tree/v1/plugins/remote",
								sha256: pluginContentDigest(bundle),
							},
						],
					}),
				);
				const stagedDirs = () => readFileSync(clones, "utf8").trim().split("\n");
				const cancelled = planHubAction({ operation: "install", ref: "plugin:remote", scope: "user", cwd: root });
				equal(cancelled.steps[0]?.source?.staged, true);
				ok(existsSync(stagedDirs()[0] as string));
				releaseHubAction(cancelled);
				equal(existsSync(stagedDirs()[0] as string), false);
				equal(copy("user", "remote"), undefined, "cancel writes nothing");

				const committed = planHubAction({ operation: "install", ref: "plugin:remote", scope: "user", cwd: root });
				const dry = applyHubAction(committed, { dryRun: true });
				equal(dry.unattempted, 1);
				equal(copy("user", "remote"), undefined, "dry run writes nothing");
				equal(existsSync(stagedDirs()[1] as string), false, "dry run released its staging");

				const real = planHubAction({ operation: "install", ref: "plugin:remote", scope: "user", cwd: root });
				equal(applyHubAction(real).committed, 1);
				equal(existsSync(stagedDirs()[2] as string), false);
				const temp = readdirSync(tmpdir()).filter((name) => name.startsWith("pancode-plugin-"));
				for (const dir of stagedDirs()) ok(!temp.includes(path.basename(dir)));
			} finally {
				process.env.PATH = previousPath;
			}
		});

		it("reports refresh failure separately, retries refresh only, and re-verifies after a successful refresh", () => {
			catalog([source({ name: "refreshed", kind: "skill" })]);
			const plan = planHubAction({ operation: "install", ref: "skill:refreshed", scope: "user", cwd: root });
			const failing: HubRefreshHost = () => {
				throw new Error("namespace clash");
			};
			const result = applyHubAction(plan, { refresh: failing });
			equal(result.committed, 1);
			deepStrictEqual(result.refresh, { status: "failed", error: "namespace clash" });
			equal(result.outcomes[0]?.verification?.evidence, "pre-refresh");
			const installedAt = readPluginInstallRecord("refreshed", { cwd: root, scope: "user" })?.installedAt;
			const retry = stubHost();
			equal(retryHubRefresh(root, retry.host).status, "refreshed");
			equal(retry.calls, 1);
			equal(readPluginInstallRecord("refreshed", { cwd: root, scope: "user" })?.installedAt, installedAt, "no reinstall");
			equal(retryHubRefresh(root).status, "not-applicable");
		});

		it("keeps a durable commit when read-back verification fails and still refreshes", () => {
			catalog([source({ name: "durable" })]);
			const plan = planHubAction({ operation: "install", ref: "plugin:durable", scope: "user", cwd: root });
			const refresh = stubHost();
			const corrupting: HubRefreshHost = (cwd) => {
				writeFileSync(pluginStatePath("user", root), "{broken");
				return refresh.host(cwd);
			};
			const result = applyHubAction(plan, { refresh: corrupting });
			equal(result.outcomes[0]?.status, "committed");
			equal(result.committed, 1);
			equal(result.refresh.status, "refreshed");
			equal(result.outcomes[0]?.error?.code, "verification");
			equal(result.outcomes[0]?.verification?.evidence, "post-refresh");
			equal(result.outcomes[0]?.verification?.record, "unreadable");
			ok(existsSync(path.join(pluginBaseDir("user", root), "durable")), "the committed tree is still on disk");
		});

		it("fails fast with a locked code while another scope operation holds the peer lock", () => {
			catalog([source({ name: "locked", kind: "skill" })]);
			install("skill:locked", "user");
			install("skill:locked", "project");
			const plan = planHubAction({ operation: "remove", ref: "skill:locked", scope: "project", cwd: root });
			ok(
				plan.steps[0]?.expected.some((fact) => fact.scope === "user"),
				"peer copy is a reviewed fact",
			);
			const held = withPluginScopeLock("user", root, () => applyHubAction(plan));
			equal(held.outcomes[0]?.error?.code, "locked");
			ok(copy("project", "locked"));
			const again = planHubAction({ operation: "remove", ref: "skill:locked", scope: "project", cwd: root });
			equal(applyHubAction(again).committed, 1);
		});

		it("projects an import into the outcome shape with its actual kind and separate admission", () => {
			const foreign = source({ name: "imported", kind: "skill", skill: "imported-skill" });
			const plan = planHubImport(foreign, { cwd: root, scope: "project" });
			equal(plan.action, "install", plan.reasons.join("; "));
			const result = applyHubImport(plan, true, { trustProjectImports: false });
			equal(result.published, true);
			trustProjectPackages(root, "plugins");
			const outcome = hubImportOutcome(plan, result);
			equal(outcome.status, "committed");
			equal(outcome.identity.ref, "skill:imported");
			equal(outcome.identity.scope, "project");
			equal(outcome.verification?.tree, "present");
			equal(copy("project", "imported")?.trust, "foreign");
			const admission = outcome.verification?.resources.find((item) => item.name === "imported-skill");
			ok(admission, "the published skill is visible to verification");
			equal(admission.available, false, "publication is not admission for foreign content");
		});

		it("bundles the catalog without installing it, and the skill offer uses the active profile in both scopes", () => {
			const inventory = readHubInventory({ cwd: root });
			ok(inventory.packages.some((item) => item.ref === "skill:architecture"));
			equal(inventory.copies.length, 0);
			for (const scope of ["user", "project"] as const) {
				const installed = installSkill({ source: "skill:architecture", cwd: root, scope });
				ok(existsSync(installed.path));
				ok(copy(scope, "architecture")?.valid);
			}
			trustProjectPackages(root, "plugins");
			equal(copy("project", "architecture")?.loadable, true);
			equal(copy("user", "architecture")?.effective, false);
		});

		it("labels drift as damaged and repairs through a forced update with a backup", () => {
			catalog([source({ name: "repair", kind: "skill" })]);
			install("skill:repair");
			const installed = copy("user", "repair");
			ok(installed);
			writeFileSync(path.join(installed.rootPath, "assets", "evidence.txt"), "local changes");
			const listed = cli(["list", "--kind", "skill"]);
			const row = (listed.json.entries as Array<{ name: string; copies: Array<{ state: string }> }>).find(
				(item) => item.name === "repair",
			);
			equal(row?.copies[0]?.state, "damaged");
			const refused = cli(["enable", "skill:repair", "--user"]);
			equal(refused.code, 1);
			match(String(refused.json.error), /hub update skill:repair --user --force/);
			const repaired = cli(["update", "skill:repair", "--user", "--force"]);
			equal(repaired.code, 0, JSON.stringify(repaired.json));
			ok(copy("user", "repair")?.loadable);
			ok(JSON.stringify(repaired.json).includes("backup"));
		});

		it("applies only the reviewed extension envelope and loads only a copy whose recorded envelope matches", () => {
			const location = path.join(root, "sources", "gamma-1.0.0");
			mkdirSync(location, { recursive: true });
			writeFileSync(
				path.join(location, "pancode-extension.json"),
				JSON.stringify({
					id: "gamma",
					name: "gamma",
					version: "1.0.0",
					description: "Lifecycle extension",
					runtime: { api: 2, entrypoint: "main.mjs", commands: [{ name: "check", description: "Check" }] },
				}),
			);
			writeFileSync(
				path.join(location, "main.mjs"),
				'export default function (api) { api.handle("check", () => ({ text: "ok" })); }\n',
			);
			writeFileSync(
				path.join(root, "config", "hub.yaml"),
				stringify({
					entries: [
						{
							kind: "extension",
							name: "gamma",
							version: "1.0.0",
							description: "Lifecycle extension",
							sourceUrl: location,
							sha256: pluginContentDigest(location),
						},
					],
				}),
			);
			const plan = planHubAction({ operation: "install", ref: "extension:gamma", scope: "user", cwd: root });
			const review = plan.reviews?.find((item) => item.ref === "extension:gamma");
			ok(review?.envelopeDigest);
			review.envelopeDigest = "0".repeat(64);
			const refused = applyHubAction(plan);
			equal(refused.outcomes[0]?.status, "failed");
			match(String(refused.outcomes[0]?.error?.message), /envelope differs from the one reviewed/);
			equal(listInstalledExtensions(readServedPlugins, root, { scope: "user", all: true }).length, 0);

			install("extension:gamma");
			const loadable = () =>
				listInstalledExtensions(readServedPlugins, root, { scope: "user", all: true }).find((item) => item.id === "gamma")
					?.loadable;
			equal(loadable(), true);
			const stateFile = path.join(extensionBaseDir("user", root), "state.json");
			const state = JSON.parse(readFileSync(stateFile, "utf8"));
			state.installed.gamma.envelopeDigest = "1".repeat(64);
			writeFileSync(stateFile, JSON.stringify(state));
			equal(loadable(), false, "a differing recorded envelope");
			delete state.installed.gamma.envelopeDigest;
			writeFileSync(stateFile, JSON.stringify(state));
			equal(loadable(), false, "a missing recorded envelope");
		});

		it("keeps a disabled extension copy disabled across hub update", () => {
			const location = path.join(root, "sources", "delta");
			const writeExtension = (version: string) => {
				mkdirSync(location, { recursive: true });
				writeFileSync(
					path.join(location, "pancode-extension.json"),
					JSON.stringify({
						id: "delta",
						name: "delta",
						version,
						description: "Disabled-update extension",
						runtime: { api: 2, entrypoint: "main.mjs", commands: [{ name: "check", description: "Check" }] },
					}),
				);
				writeFileSync(
					path.join(location, "main.mjs"),
					`export default function (api) { api.handle("check", () => ({ text: ${JSON.stringify(version)} })); }\n`,
				);
				writeFileSync(
					path.join(root, "config", "hub.yaml"),
					stringify({
						entries: [
							{
								kind: "extension",
								name: "delta",
								version,
								description: "Disabled-update extension",
								sourceUrl: location,
								sha256: pluginContentDigest(location),
							},
						],
					}),
				);
			};
			writeExtension("1.0.0");
			install("extension:delta");
			const disable = applyHubAction(
				planHubAction({ operation: "disable", ref: "extension:delta", scope: "user", cwd: root }),
			);
			equal(disable.outcomes[0]?.status, "committed");

			writeExtension("1.0.1");
			const plan = planHubAction({ operation: "update", ref: "extension:delta", scope: "user", cwd: root });
			equal(plan.steps[0]?.effectiveAfter?.state, "disabled");
			equal(plan.steps[0]?.effectiveAfter?.loadable, false);
			const updated = applyHubAction(plan);
			equal(updated.outcomes[0]?.status, "committed");
			const copyAfter = listInstalledExtensions(readServedPlugins, root, { scope: "user", all: true }).find(
				(item) => item.id === "delta",
			);
			equal(copyAfter?.version, "1.0.1");
			equal(copyAfter?.enabled, false);
			equal(copyAfter?.loadable, false);
		});

		it("exposes plans and outcomes through the CLI with additive JSON and dry-run for every mutation", () => {
			catalog([source({ name: "cli", kind: "skill" }), source({ name: "user", requires: ["skill:cli"] })]);
			const dry = cli(["install", "skill:cli", "--dry-run"]);
			equal(dry.code, 0, JSON.stringify(dry.json));
			equal(dry.json.confirmed, false);
			equal((dry.json.apply as { unattempted: number }).unattempted, 1);
			equal(copy("user", "cli"), undefined);
			const installed = cli(["install", "skill:cli"]);
			equal(installed.code, 0, JSON.stringify(installed.json));
			equal(installed.json.confirmed, true);
			equal((installed.json.writes as unknown[]).length, 1);
			equal((installed.json.apply as { refresh: { status: string } }).refresh.status, "not-applicable");
			const disableDry = cli(["disable", "skill:cli", "--dry-run"]);
			equal(disableDry.code, 0);
			equal(copy("user", "cli")?.enabled, true, "dry-run disable writes nothing");
			equal(cli(["install", "plugin:user"]).code, 0);
			const refused = cli(["remove", "skill:cli"]);
			equal(refused.code, 1);
			equal(refused.json.ok, false);
			match(String(refused.json.error), /would break user:plugin:user/);
			ok(copy("user", "cli"));
			const disabled = cli(["disable", "plugin:user"]);
			equal(disabled.code, 0);
			equal((disabled.json.plugin as { enabled: boolean }).enabled, false);
			const removed = cli(["remove", "skill:cli"]);
			equal(removed.code, 0, JSON.stringify(removed.json));
			equal(removed.json.removed, "skill:cli");
			equal(copy("user", "cli"), undefined);
		});

		it("keeps lifecycle code out of native workers and headless discovery", () => {
			const forbidden = [
				"src/worker",
				"src/engine/worker-runtime.ts",
				"src/engine/worker-run",
				"src/engine/worker-run-types.ts",
				"src/engine/worker-assistant-reply.ts",
				"src/engine/worker-result-contract.ts",
				"src/engine/worker-grounding.ts",
				"src/engine/worker-thrash-note.ts",
				"src/engine/worker-escalation.ts",
				"src/domains/plugins/resources.ts",
				"src/domains/agents",
			];
			const repo = path.resolve(new URL("../..", import.meta.url).pathname);
			const walk = (target: string): string[] => {
				const full = path.join(repo, target);
				if (!existsSync(full)) return [];
				if (!readdirSync(path.dirname(full)).includes(path.basename(full))) return [];
				try {
					return readdirSync(full, { withFileTypes: true }).flatMap((entry) =>
						entry.isDirectory() ? walk(path.join(target, entry.name)) : [path.join(target, entry.name)],
					);
				} catch {
					return [target];
				}
			};
			for (const file of forbidden.flatMap(walk).filter((file) => file.endsWith(".ts")))
				ok(!readFileSync(path.join(repo, file), "utf8").includes("hub-actions"), `${file} imports lifecycle code`);
		});

		it("grants pack egress presets on user-scope approval, leaves workers untouched, and refuses silent or project writes", () => {
			const analytics = source({ name: "analytics-egress", egressPresets: ["pypi"] });
			const bad = source({ name: "bad-egress", egressPresets: ["pypi.org:443"] });
			catalog([analytics]);

			throws(
				() => planHubAction({ operation: "install", ref: bad, scope: "user", cwd: root }),
				/not a known egress preset/u,
			);

			// Unattended apply installs the pack, never silently writes user settings, and reports the ungranted preset.
			const unattendedPlan = planHubAction({
				operation: "install",
				ref: "plugin:analytics-egress",
				scope: "user",
				cwd: root,
			});
			equal(unattendedPlan.egress?.action, "add");
			deepStrictEqual(unattendedPlan.egress?.presets, [
				{ preset: "pypi", origins: ["pypi.org:443", "files.pythonhosted.org:443"] },
			]);
			const unattended = applyHubAction(unattendedPlan);
			equal(unattended.committed, 1);
			equal(unattended.egress?.status, "unattended");
			deepStrictEqual(unattended.egress?.notApplied, [
				{ preset: "pypi", origins: ["pypi.org:443", "files.pythonhosted.org:443"] },
			]);
			match(unattended.egress?.message ?? "", /pypi\.org:443.*pancode hub enable plugin:analytics-egress/u);
			deepStrictEqual(readSettings().safety.egress.main.presets, []);
			equal(readPluginInstallRecord("analytics-egress", { cwd: root, scope: "user" })?.egressPresetsAdded, undefined);

			// Reloaded snapshot feeds the pack name into main-session refusal notes without leaking to callers without presetPacks (such as workers).
			reloadPluginResources(root);
			try {
				const presetPacks = installedEgressPresetPacks(root);
				const receipts = [
					{
						host: "pypi.org",
						port: 443,
						decision: "denied" as const,
						reason: EGRESS_UNGRANTED,
						code: "ungranted" as const,
						count: 1,
					},
				];
				const refusalNote = egressResultNote({
					receipts,
					listeningPorts: [],
					setupFailed: false,
					denyHint: "grant it in safety.egress.main.presets",
					...(presetPacks !== undefined ? { presetPacks } : {}),
				});
				match(refusalNote ?? "", /preset "pypi" \(declared by plugin:analytics-egress\) grants it/u);
				const workerNote = egressResultNote({
					receipts,
					listeningPorts: [],
					setupFailed: false,
					denyHint: "the operator grants it in safety.egress.workers.allow or presets",
				});
				ok(!(workerNote ?? "").includes("analytics-egress"));
				equal(installedEgressPresetPacks(path.join(root, "other-workspace")), undefined);
			} finally {
				clearPluginSnapshots();
			}

			// Enabling an already-enabled unattended/GUI-installed pack with approval grants its missing preset without touching workers.
			const enablePlan = planHubAction({
				operation: "enable",
				ref: "plugin:analytics-egress",
				scope: "user",
				cwd: root,
			});
			equal(enablePlan.egress?.action, "add");
			const enabled = applyHubAction(enablePlan, { egress: "approve" });
			equal(enabled.committed, 1);
			equal(enabled.egress?.status, "granted");
			deepStrictEqual(readSettings().safety.egress.main.presets, ["pypi"]);
			deepStrictEqual(readSettings().safety.egress.workers.presets, []);
			deepStrictEqual(readSettings().safety.egress.workers.mode, "off");
			deepStrictEqual(readPluginInstallRecord("analytics-egress", { cwd: root, scope: "user" })?.egressPresetsAdded, [
				"pypi",
			]);

			// Project scope never modifies user settings even when approval is passed.
			updateSettings((settings) => {
				settings.safety.egress.main.presets = [];
			});
			const projectPlan = planHubAction({
				operation: "install",
				ref: "plugin:analytics-egress",
				scope: "project",
				cwd: root,
			});
			equal(projectPlan.egress?.action, "project-ignored");
			const projectResult = applyHubAction(projectPlan, { egress: "approve" });
			equal(projectResult.committed, 1);
			equal(projectResult.egress?.status, "project-ignored");
			deepStrictEqual(readSettings().safety.egress.main.presets, []);

			// CLI unattended (--json / non-TTY) installs the pack and reports the ungranted preset without writing settings.
			const cliPack = source({ name: "cli-egress", egressPresets: ["crates"] });
			catalog([analytics, cliPack]);
			const cliResult = cli(["install", "plugin:cli-egress"]);
			equal(cliResult.code, 0, JSON.stringify(cliResult.json));
			equal((cliResult.json.apply as { egress?: { status?: string } }).egress?.status, "unattended");
			deepStrictEqual(readSettings().safety.egress.main.presets, []);
		});

		it("offers to remove pack-added presets on disable or remove while keeping operator and peer-pack presets", () => {
			updateSettings((settings) => {
				settings.safety.egress.main.presets = ["github"];
			});
			const first = source({ name: "pack-first", egressPresets: ["pypi", "github"] });
			const second = source({ name: "pack-second", egressPresets: ["pypi"] });
			catalog([first, second]);

			// Installing first adds only pypi because the operator already had github set before.
			const firstInstall = planHubAction({ operation: "install", ref: "plugin:pack-first", scope: "user", cwd: root });
			equal(firstInstall.egress?.action, "add");
			deepStrictEqual(
				firstInstall.egress?.presets.map((entry) => entry.preset),
				["pypi"],
			);
			deepStrictEqual(
				firstInstall.egress?.kept.map((entry) => [entry.preset, entry.reason]),
				[["github", "already-granted"]],
			);
			const firstApplied = applyHubAction(firstInstall, { egress: "approve" });
			equal(firstApplied.egress?.status, "granted");
			deepStrictEqual(readSettings().safety.egress.main.presets, ["github", "pypi"]);
			deepStrictEqual(readPluginInstallRecord("pack-first", { cwd: root, scope: "user" })?.egressPresetsAdded, ["pypi"]);

			// Installing second sees pypi already granted.
			const secondInstall = planHubAction({ operation: "install", ref: "plugin:pack-second", scope: "user", cwd: root });
			equal(secondInstall.egress?.action, "none");
			applyHubAction(secondInstall, { egress: "approve" });
			equal(readPluginInstallRecord("pack-second", { cwd: root, scope: "user" })?.egressPresetsAdded, undefined);

			// Removing first keeps pypi because second still declares it, and keeps github because the operator set it.
			const removeFirstPlan = planHubAction({ operation: "remove", ref: "plugin:pack-first", scope: "user", cwd: root });
			equal(removeFirstPlan.egress?.action, "none");
			deepStrictEqual(removeFirstPlan.egress?.presets, []);
			deepStrictEqual(
				removeFirstPlan.egress?.kept.map((entry) => [entry.preset, entry.reason, entry.by ?? null]),
				[
					["pypi", "declared-by-pack", ["plugin:pack-second"]],
					["github", "operator-set", null],
				],
			);
			const removeFirst = applyHubAction(removeFirstPlan, { egress: "approve" });
			equal(removeFirst.egress?.status, "unchanged");
			deepStrictEqual(readSettings().safety.egress.main.presets, ["github", "pypi"]);

			// Now removing second offers to remove pypi (provenance transferred), and declining keeps it.
			const disableSecondPlan = planHubAction({
				operation: "disable",
				ref: "plugin:pack-second",
				scope: "user",
				cwd: root,
			});
			equal(disableSecondPlan.egress?.action, "remove");
			deepStrictEqual(
				disableSecondPlan.egress?.presets.map((entry) => entry.preset),
				["pypi"],
			);
			const disableSecond = applyHubAction(disableSecondPlan, { egress: "approve" });
			equal(disableSecond.egress?.status, "removed");
			deepStrictEqual(readSettings().safety.egress.main.presets, ["github"]);

			// Re-enabling second offers to add pypi again, and declining on disable keeps it for good.
			applyHubAction(planHubAction({ operation: "enable", ref: "plugin:pack-second", scope: "user", cwd: root }), {
				egress: "approve",
			});
			deepStrictEqual(readSettings().safety.egress.main.presets, ["github", "pypi"]);
			const declinedDisable = applyHubAction(
				planHubAction({ operation: "disable", ref: "plugin:pack-second", scope: "user", cwd: root }),
				{ egress: "decline" },
			);
			equal(declinedDisable.egress?.status, "declined");
			deepStrictEqual(readSettings().safety.egress.main.presets, ["github", "pypi"]);
			// Updating a disabled pack never plans an egress grant until it is enabled.
			updateSettings((settings) => {
				settings.safety.egress.main.presets = ["github"];
			});
			const disabledUpdate = planHubAction({ operation: "update", ref: "plugin:pack-second", scope: "user", cwd: root });
			equal(disabledUpdate.egress, undefined);
			releaseHubAction(disabledUpdate);
			updateSettings((settings) => {
				settings.safety.egress.main.presets = ["github", "pypi"];
			});
			const removeAfterKeep = planHubAction({ operation: "remove", ref: "plugin:pack-second", scope: "user", cwd: root });
			equal(removeAfterKeep.egress?.action, "none");
			applyHubAction(removeAfterKeep, { egress: "approve" });
			deepStrictEqual(readSettings().safety.egress.main.presets, ["github", "pypi"]);
		});
	});
});

describe("marketplace index", () => {
	it("reads only hub/index.yaml entries of kind skill without legacy JSON fallbacks", () => {
		const bundled = discoverMarketplaceSkills({ catalogDir: null });
		equal(bundled.status, "installable");
		ok(bundled.skills.length >= 30);
		ok(bundled.skills.every((skill) => skill.kind === "skill" && skill.origin === "index"));
		ok(bundled.skills.some((skill) => skill.name === "architecture" && path.isAbsolute(skill.sourceUrl)));

		const dir = mkdtempSync(path.join(tmpdir(), "pancode-marketplace-index-"));
		try {
			const yamlIndex = path.join(dir, "index.yaml");
			writeFileSync(
				yamlIndex,
				"entries:\n  - kind: skill\n    name: alpha\n    description: alpha desc\n    sourceUrl: packs/skills/alpha\n  - kind: plugin\n    name: beta\n    description: beta desc\n    sourceUrl: packs/plugins/beta\n",
			);
			const parsed = discoverMarketplaceSkills({ indexPath: yamlIndex, catalogDir: null });
			deepStrictEqual(
				parsed.skills.map((skill) => [skill.name, skill.sourceUrl]),
				[["alpha", path.join(dir, "packs/skills/alpha")]],
			);

			const legacySkills = path.join(dir, "legacy-skills.json");
			writeFileSync(legacySkills, JSON.stringify({ skills: [{ name: "old", description: "d", sourceUrl: "/x" }] }));
			equal(discoverMarketplaceSkills({ indexPath: legacySkills, catalogDir: null }).skills.length, 0);

			const legacyArray = path.join(dir, "legacy-array.json");
			writeFileSync(legacyArray, JSON.stringify([{ name: "old", description: "d", sourceUrl: "/x" }]));
			equal(discoverMarketplaceSkills({ indexPath: legacyArray, catalogDir: null }).skills.length, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
