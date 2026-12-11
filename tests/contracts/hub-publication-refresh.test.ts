// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stringify as stringifyYaml } from "yaml";
import { revokedHubDigests } from "../../src/core/hub-revocations.js";
import {
	HUB_INDEX_PAYLOAD_TYPE,
	HUB_KEYS_PAYLOAD_TYPE,
	hubKeyId,
	signHubEnvelope,
} from "../../src/domains/hub/hub-signature.js";
import {
	HUB_CERTIFICATE_ASSET,
	HUB_ENVELOPE_ASSET,
	HUB_INDEX_ASSET,
	type HubAssetFetch,
	readHubTrustState,
	refreshRemoteIndex,
	remoteIndexRows,
} from "../../src/domains/hub/hub-trust.js";
import { HUB_INDEX_MAX_BYTES } from "../../src/domains/plugins/hub-types.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

const sha256 = (input: string | Uint8Array): string => createHash("sha256").update(input).digest("hex");
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const HUB_ROOT_TOOL = path.join(REPO_ROOT, "scripts/hub/hub-root.mjs");
const HUB_SIGN_TOOL = path.join(REPO_ROOT, "scripts/hub/hub-sign.mjs");
const DAY_MS = 24 * 60 * 60 * 1000;
const COMMIT_V1 = "1".repeat(40);
const COMMIT_V2 = "2".repeat(40);
const REVOKED_A = sha256("revoked-digest-a");
const REVOKED_B = sha256("revoked-digest-b");
const CORE_SHA = sha256("pub-core-base-v1");
const DESK_PLUGIN_V1_SHA = sha256("pub-desk-plugin-v1");
const DESK_PLUGIN_V2_SHA = sha256("pub-desk-plugin-v2");
const DESK_EXT_V1_SHA = sha256("pub-desk-ext-v1");

const encodeEnvelope = (envelope: object): Uint8Array =>
	Buffer.from(`${JSON.stringify(envelope, null, "\t")}\n`, "utf8");

function must<T>(value: T | undefined, label: string): T {
	if (value === undefined) throw new Error(`missing required fixture value: ${label}`);
	return value;
}

function runTool(script: string, args: ReadonlyArray<string>, cwd: string): { status: number; out: string } {
	const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
	return { status: result.status ?? 1, out: `${result.stdout}${result.stderr}` };
}

type CatalogDoc = { entries: Array<Record<string, unknown>>; revoked: Array<Record<string, unknown>> };

function makeBaseCatalogDoc(): CatalogDoc {
	return {
		entries: [
			{
				kind: "skill",
				publisher: "pancode",
				name: "core-base",
				description: "Bundled base skill for publication and refresh gate.",
				category: "developer-tools",
				lineage: { kind: "native" },
				audit: "pass",
				version: "1.0.0",
				sourceUrl: "packs/skills/core-base",
				sha256: CORE_SHA,
				license: "LicenseRef-PanCode-1.0",
				tier: "core",
			},
			{
				kind: "plugin",
				publisher: "acme",
				name: "desk",
				description: "Portable fixture writing plugin.",
				category: "papers-and-writing",
				lineage: { kind: "community", publisher: "acme", source: "https://github.com/acme/suite" },
				version: "1.0.0",
				source: { repo: "https://github.com/acme/suite", commit: COMMIT_V1, subdir: "packages/plugin" },
				sha256: DESK_PLUGIN_V1_SHA,
				license: "MIT",
				tier: "verified",
				requires: ["skill:core-base"],
			},
			{
				kind: "extension",
				publisher: "acme",
				name: "desk",
				description: "Fixture desk runtime extension.",
				category: "papers-and-writing",
				lineage: { kind: "community", publisher: "acme", source: "https://github.com/acme/suite" },
				version: "1.0.0",
				source: { repo: "https://github.com/acme/suite", commit: COMMIT_V1, subdir: "packages/extension" },
				sha256: DESK_EXT_V1_SHA,
				license: "MIT",
				tier: "verified",
				plugin: "desk",
			},
		],
		revoked: [{ sha256: REVOKED_A, reason: "compromised fixture build", date: "2026-01-15" }],
	};
}

const certEnvelope = (
	sequence: number,
	keys: Array<{ keyId: string; publicKey: string; notBefore: string; notAfter: string }>,
	revoked: string[],
	signer: KeyObject,
): Uint8Array => encodeEnvelope(signHubEnvelope(HUB_KEYS_PAYLOAD_TYPE, { sequence, keys, revoked }, [signer]));

function signStatement(
	indexBytes: Uint8Array,
	key: KeyObject,
	now: Date,
	opts: { sequence: number; generatedAt?: string; expires?: string },
): Uint8Array {
	return encodeEnvelope(
		signHubEnvelope(
			HUB_INDEX_PAYLOAD_TYPE,
			{
				sequence: opts.sequence,
				generatedAt: opts.generatedAt ?? new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
				expires: opts.expires ?? new Date(now.getTime() + 30 * DAY_MS).toISOString(),
				commit: COMMIT_V2,
				indexPath: "hub/index.yaml",
				indexSha256: sha256(indexBytes),
			},
			[key],
		),
	);
}

const assetMapFetch =
	(assets: Partial<Record<string, Uint8Array>>): HubAssetFetch =>
	async (url) => {
		const bytes = assets[path.posix.basename(url.pathname)];
		if (bytes === undefined) throw new Error(`${url.href} answered HTTP 404`);
		return bytes;
	};

function signAndVerifyBundle(opts: {
	workDir: string;
	outDir: string;
	keyFile: string;
	indexRel: string;
	indexBytes: Buffer;
	certPath: string;
	rootPub: string;
	commit: string;
	sequence: number;
	baselineIndex?: string;
}): void {
	const sha = sha256(opts.indexBytes);
	const signRes = runTool(
		HUB_SIGN_TOOL,
		[
			"sign",
			"--key-file",
			opts.keyFile,
			"--index",
			opts.indexRel,
			"--validated-sha256",
			sha,
			"--commit",
			opts.commit,
			"--sequence",
			String(opts.sequence),
			"--expires-days",
			"30",
			"--out",
			opts.outDir,
			...(opts.baselineIndex ? ["--baseline-index", opts.baselineIndex] : []),
		],
		opts.workDir,
	);
	strictEqual(signRes.status, 0, signRes.out);
	writeFileSync(path.join(opts.outDir, HUB_INDEX_ASSET), opts.indexBytes);
	const verifyRes = runTool(
		HUB_SIGN_TOOL,
		[
			"verify",
			"--envelope",
			path.join(opts.outDir, HUB_ENVELOPE_ASSET),
			"--index",
			path.join(opts.workDir, opts.indexRel),
			"--validated-sha256",
			sha,
			"--certificate",
			opts.certPath,
			"--root-pub",
			opts.rootPub,
		],
		opts.workDir,
	);
	strictEqual(verifyRes.status, 0, verifyRes.out);
}

interface PublicationFixture {
	now: Date;
	certNotBefore: string;
	certNotAfter: string;
	workDir: string;
	certPath: string;
	rootKey: KeyObject;
	rootPub: string;
	rogueRootKey: KeyObject;
	k1Key: KeyObject;
	k1Pub: string;
	k1Id: string;
	k2Key: KeyObject;
	k2Pub: string;
	k2Id: string;
	k3Key: KeyObject;
	certSeq2: Uint8Array;
	indexV1Bytes: Buffer;
	indexV2Bytes: Buffer;
	k1KeyFile: string;
	k2KeyFile: string;
	rootKeyFile: string;
}

interface RefreshCandidate {
	certificate: Uint8Array;
	envelope?: Uint8Array;
	index: Uint8Array;
}

type PublishRow =
	| {
			name: string;
			pattern: RegExp;
			op: "sign";
			mutate?: "drop-lineage" | "version-reuse" | "drop-tombstone";
			validatedSha?: string;
			useBaseline?: true;
	  }
	| { name: string; pattern: RegExp; op: "cert-rollback"; sequence: number };

const PUBLISH_REFUSAL_ROWS: ReadonlyArray<PublishRow> = [
	{ name: "publish-invalid-row-missing-lineage", op: "sign", mutate: "drop-lineage", pattern: /lineage is required/u },
	{
		name: "publish-validated-sha256-mismatch",
		op: "sign",
		validatedSha: "0".repeat(64),
		pattern: /does not match validated preflight digest/u,
	},
	{
		name: "publish-baseline-version-reuse",
		op: "sign",
		mutate: "version-reuse",
		useBaseline: true,
		pattern: /version immutability violation/u,
	},
	{
		name: "publish-baseline-dropped-tombstone",
		op: "sign",
		mutate: "drop-tombstone",
		useBaseline: true,
		pattern: /dropped revocation tombstone/u,
	},
	{ name: "publish-certificate-sequence-rollback", op: "cert-rollback", sequence: 2, pattern: /not higher than 2/u },
];

type RefreshTuple =
	| readonly [
			string,
			string,
			"envelope",
			(
				| "empty-sigs"
				| "missing-envelope"
				| "tampered-bytes"
				| "tampered-sig"
				| "unknown-key"
				| "expired"
				| "rollback"
				| "equivocation"
				| "oversized"
			),
	  ]
	| readonly [string, string, "cert", "bad-root" | "revoked-key" | "key-future" | "key-expired" | "cert-rollback"]
	| readonly [
			string,
			string,
			"signed-catalog",
			(
				| "missing-lineage"
				| "dup-name"
				| "dup-digest"
				| "dup-upstream"
				| "revoked-offer"
				| "drop-tombstone"
				| "version-reuse"
				| "unresolved-requires"
				| "malformed-revocation"
			),
	  ];

const REFRESH_REFUSAL_ROWS: ReadonlyArray<RefreshTuple> = [
	["unsigned-empty-signatures", "malformed", "envelope", "empty-sigs"],
	["unsigned-missing-envelope", "unreachable", "envelope", "missing-envelope"],
	["tampered-index-bytes", "index-hash-mismatch", "envelope", "tampered-bytes"],
	["tampered-signature", "bad-signature", "envelope", "tampered-sig"],
	["unknown-signing-key", "unknown-key", "envelope", "unknown-key"],
	["bad-root-signature", "bad-root-signature", "cert", "bad-root"],
	["revoked-signing-key", "revoked-key", "cert", "revoked-key"],
	["key-not-valid-yet", "key-not-valid-now", "cert", "key-future"],
	["key-expired-window", "key-not-valid-now", "cert", "key-expired"],
	["certificate-rollback", "certificate-rollback", "cert", "cert-rollback"],
	["expired-statement", "expired", "envelope", "expired"],
	["index-rollback", "index-rollback", "envelope", "rollback"],
	["equivocation-same-sequence-different-bytes", "sequence-reused", "envelope", "equivocation"],
	["signed-invalid-row-missing-lineage", "malformed", "signed-catalog", "missing-lineage"],
	["signed-invalid-row-duplicate-name", "malformed", "signed-catalog", "dup-name"],
	["signed-invalid-row-duplicate-digest", "malformed", "signed-catalog", "dup-digest"],
	["signed-invalid-row-duplicate-upstream", "malformed", "signed-catalog", "dup-upstream"],
	["signed-invalid-row-revoked-offer", "malformed", "signed-catalog", "revoked-offer"],
	["signed-invalid-row-dropped-tombstone", "malformed", "signed-catalog", "drop-tombstone"],
	["signed-invalid-row-version-reuse", "malformed", "signed-catalog", "version-reuse"],
	["signed-invalid-row-unresolved-requires", "malformed", "signed-catalog", "unresolved-requires"],
	["signed-invalid-malformed-revocation", "malformed", "signed-catalog", "malformed-revocation"],
	["oversized-index-exceeds-cap", "unreachable", "envelope", "oversized"],
];

function runPublishRefusal(fx: PublicationFixture, row: PublishRow, outDir: string): void {
	if (row.op === "cert-rollback") {
		const before = readFileSync(fx.certPath);
		const res = runTool(
			HUB_ROOT_TOOL,
			[
				"certify",
				"--root-key",
				fx.rootKeyFile,
				"--sequence",
				String(row.sequence),
				"--key",
				`${fx.k1Pub}:${fx.certNotBefore}:${fx.certNotAfter}`,
				"--out",
				fx.certPath,
			],
			fx.workDir,
		);
		strictEqual(res.status, 1, `${row.name} must exit non-zero`);
		match(res.out, row.pattern);
		ok(readFileSync(fx.certPath).equals(before), `${row.name}: signing.json bytes changed`);
		return;
	}
	let indexRel = "index-v2.yaml";
	if (row.mutate) {
		const doc = makeBaseCatalogDoc();
		if (row.mutate === "drop-lineage") Reflect.deleteProperty(must(doc.entries[0], "entry[0]"), "lineage");
		else if (row.mutate === "version-reuse") must(doc.entries[1], "entry[1]").sha256 = DESK_PLUGIN_V2_SHA;
		else doc.revoked = [];
		indexRel = `${row.name}.yaml`;
		writeFileSync(path.join(fx.workDir, indexRel), stringifyYaml(doc), "utf8");
	}
	const res = runTool(
		HUB_SIGN_TOOL,
		[
			"sign",
			"--key-file",
			fx.k1KeyFile,
			"--index",
			indexRel,
			"--commit",
			COMMIT_V2,
			"--sequence",
			"6",
			"--expires-days",
			"30",
			"--out",
			outDir,
			...(row.validatedSha ? ["--validated-sha256", row.validatedSha] : []),
			...(row.useBaseline ? ["--baseline-index", path.join(fx.workDir, "index-v1.yaml")] : []),
		],
		fx.workDir,
	);
	strictEqual(res.status, 1, `${row.name} must exit non-zero`);
	match(res.out, row.pattern);
	strictEqual(existsSync(path.join(outDir, HUB_ENVELOPE_ASSET)), false, `${row.name}: must not emit envelope`);
}

function buildRefreshCandidate(fx: PublicationFixture, row: RefreshTuple): RefreshCandidate {
	const [, , kind, mutate] = row;
	if (kind === "envelope") {
		if (mutate === "missing-envelope") return { certificate: fx.certSeq2, index: fx.indexV2Bytes };
		if (mutate === "tampered-bytes")
			return {
				certificate: fx.certSeq2,
				envelope: signStatement(fx.indexV2Bytes, fx.k1Key, fx.now, { sequence: 6 }),
				index: Buffer.concat([fx.indexV2Bytes, Buffer.from("# tampered\n", "utf8")]),
			};
		if (mutate === "unknown-key")
			return {
				certificate: fx.certSeq2,
				envelope: signStatement(fx.indexV2Bytes, fx.k3Key, fx.now, { sequence: 6 }),
				index: fx.indexV2Bytes,
			};
		if (mutate === "expired")
			return {
				certificate: fx.certSeq2,
				envelope: signStatement(fx.indexV2Bytes, fx.k1Key, fx.now, {
					sequence: 6,
					generatedAt: new Date(fx.now.getTime() - 31 * DAY_MS).toISOString(),
					expires: fx.now.toISOString(),
				}),
				index: fx.indexV2Bytes,
			};
		if (mutate === "rollback" || mutate === "equivocation")
			return {
				certificate: fx.certSeq2,
				envelope: signStatement(fx.indexV2Bytes, fx.k1Key, fx.now, { sequence: mutate === "rollback" ? 4 : 5 }),
				index: fx.indexV2Bytes,
			};
		if (mutate === "oversized") {
			const huge = Buffer.alloc(HUB_INDEX_MAX_BYTES + 1, 0x20);
			return { certificate: fx.certSeq2, envelope: signStatement(huge, fx.k1Key, fx.now, { sequence: 6 }), index: huge };
		}
		const env = JSON.parse(
			Buffer.from(signStatement(fx.indexV2Bytes, fx.k1Key, fx.now, { sequence: 6 })).toString("utf8"),
		) as { signatures: Array<{ keyId: string; sig: string }> };
		if (mutate === "empty-sigs") env.signatures = [];
		else {
			const firstSig = must(env.signatures[0], "first signature");
			const rawSig = Buffer.from(firstSig.sig, "base64");
			rawSig[0] = (rawSig[0] ?? 0) ^ 0xff;
			firstSig.sig = rawSig.toString("base64");
		}
		return { certificate: fx.certSeq2, envelope: encodeEnvelope(env), index: fx.indexV2Bytes };
	}

	if (kind === "cert") {
		const k1Entry = { keyId: fx.k1Id, publicKey: fx.k1Pub, notBefore: fx.certNotBefore, notAfter: fx.certNotAfter };
		const k2Entry = (notBefore: string, notAfter: string) => ({
			keyId: fx.k2Id,
			publicKey: fx.k2Pub,
			notBefore,
			notAfter,
		});
		if (mutate === "bad-root")
			return {
				certificate: certEnvelope(3, [k1Entry], [], fx.rogueRootKey),
				envelope: signStatement(fx.indexV2Bytes, fx.k1Key, fx.now, { sequence: 6 }),
				index: fx.indexV2Bytes,
			};
		if (mutate === "revoked-key")
			return {
				certificate: certEnvelope(3, [k2Entry(fx.certNotBefore, fx.certNotAfter)], [fx.k1Id], fx.rootKey),
				envelope: signStatement(fx.indexV2Bytes, fx.k1Key, fx.now, { sequence: 6 }),
				index: fx.indexV2Bytes,
			};
		if (mutate === "cert-rollback")
			return {
				certificate: certEnvelope(1, [k1Entry], [], fx.rootKey),
				envelope: signStatement(fx.indexV2Bytes, fx.k1Key, fx.now, { sequence: 6 }),
				index: fx.indexV2Bytes,
			};
		const [from, until] =
			mutate === "key-future"
				? [new Date(fx.now.getTime() + 30 * DAY_MS).toISOString(), new Date(fx.now.getTime() + 365 * DAY_MS).toISOString()]
				: [new Date(fx.now.getTime() - 365 * DAY_MS).toISOString(), fx.now.toISOString()];
		return {
			certificate: certEnvelope(3, [k2Entry(from, until)], [], fx.rootKey),
			envelope: signStatement(fx.indexV2Bytes, fx.k2Key, fx.now, { sequence: 6 }),
			index: fx.indexV2Bytes,
		};
	}

	const doc = makeBaseCatalogDoc();
	const e0 = must(doc.entries[0], "entry[0]");
	const e1 = must(doc.entries[1], "entry[1]");
	if (mutate === "missing-lineage") Reflect.deleteProperty(e1, "lineage");
	else if (mutate === "dup-name")
		doc.entries.push({ ...e0, name: "desk", sourceUrl: "packs/skills/desk", sha256: sha256("dup-skill-desk") });
	else if (mutate === "dup-digest")
		doc.entries.push({
			...e0,
			name: "dup-digest-skill",
			sourceUrl: "packs/skills/dup-digest-skill",
			sha256: DESK_PLUGIN_V1_SHA,
		});
	else if (mutate === "dup-upstream")
		doc.entries.push({
			...e1,
			name: "desk-clone",
			source: { repo: "https://github.com/ACME/Suite.git/", commit: COMMIT_V2, subdir: "packages/plugin" },
			sha256: DESK_PLUGIN_V2_SHA,
		});
	else if (mutate === "revoked-offer")
		doc.entries.push({ ...e0, name: "revoked-return", sourceUrl: "packs/skills/revoked-return", sha256: REVOKED_A });
	else if (mutate === "drop-tombstone") doc.revoked = [];
	else if (mutate === "version-reuse") e1.sha256 = DESK_PLUGIN_V2_SHA;
	else if (mutate === "unresolved-requires") e1.requires = ["skill:missing-dep"];
	else doc.revoked.push({ sha256: sha256("bad-rev-date"), reason: "bad date", date: "2026-02-31" });
	const bytes = Buffer.from(stringifyYaml(doc), "utf8");
	return { certificate: fx.certSeq2, envelope: signStatement(bytes, fx.k1Key, fx.now, { sequence: 6 }), index: bytes };
}

function readSnapshot(stateDir: string, operatorSentinelPath: string): Map<string, Buffer> {
	const dir = path.join(stateDir, "hub-index");
	return new Map([
		["signing.json", readFileSync(path.join(dir, HUB_CERTIFICATE_ASSET))],
		["index.envelope.json", readFileSync(path.join(dir, HUB_ENVELOPE_ASSET))],
		["index.yaml", readFileSync(path.join(dir, HUB_INDEX_ASSET))],
		["hub-trust.json", readFileSync(path.join(stateDir, "hub-trust.json"))],
		["operator-sentinel.yaml", readFileSync(operatorSentinelPath)],
	]);
}

function assertSnapshotByteIdentical(
	stateDir: string,
	operatorSentinelPath: string,
	expected: ReadonlyMap<string, Buffer>,
	label: string,
): void {
	const actual = readSnapshot(stateDir, operatorSentinelPath);
	for (const [name, exp] of expected)
		ok(must(actual.get(name), name).equals(exp), `${label}: kept ${name} bytes changed`);
	strictEqual(existsSync(path.join(stateDir, "hub-index/.pending")), false, `${label}: .pending left behind`);
}

function assertCurrentDeskVersion(
	stateDir: string,
	packsRoot: string,
	url: string,
	expectedVersion: string,
	now?: Date,
	label = "offers",
): void {
	const diags: string[] = [];
	const offered = remoteIndexRows(diags, { ...(now ? { now: () => now } : {}), stateDir, packsRoot, url });
	strictEqual(offered.status, "current", `${label}: expected current (${diags.join("; ")})`);
	strictEqual(offered.rows.length, 3);
	strictEqual(offered.rows.find((entry) => entry.kind === "plugin" && entry.name === "desk")?.version, expectedVersion);
}

test("PanHub publication and refresh gate accepts verified signed indexes and refuses invalid candidates without altering kept state", async (t) => {
	const isolated = await isolatePancodeEnv("pancode-hub-pub-refresh-");
	try {
		const stateDir = must(process.env.PANCODE_STATE_DIR, "PANCODE_STATE_DIR");
		const configDir = must(process.env.PANCODE_CONFIG_DIR, "PANCODE_CONFIG_DIR");
		mkdirSync(configDir, { recursive: true });
		const operatorSentinelPath = path.join(configDir, "operator-sentinel.yaml");
		writeFileSync(operatorSentinelPath, "operator: intact\n", "utf8");

		const workDir = path.join(isolated.dir, "publish");
		const keysDir = path.join(workDir, "keys");
		const packsRoot = path.join(workDir, "packs-root");
		mkdirSync(keysDir, { recursive: true });
		const [rootDir, rogueRootDir, k1Dir, k2Dir, k3Dir] = ["root", "rogue-root", "k1", "k2", "k3"].map((name) =>
			path.join(keysDir, name),
		) as [string, string, string, string, string];
		for (const [tool, out] of [
			[HUB_ROOT_TOOL, rootDir],
			[HUB_ROOT_TOOL, rogueRootDir],
			[HUB_SIGN_TOOL, k1Dir],
			[HUB_SIGN_TOOL, k2Dir],
			[HUB_SIGN_TOOL, k3Dir],
		] as const) {
			const gen = runTool(tool, ["keygen", "--out", out], workDir);
			strictEqual(gen.status, 0, gen.out);
		}

		const rootKeyFile = path.join(rootDir, "hub-root.key.pem");
		const rootKey = createPrivateKey(readFileSync(rootKeyFile));
		const rogueRootKey = createPrivateKey(readFileSync(path.join(rogueRootDir, "hub-root.key.pem")));
		const k1KeyFile = path.join(k1Dir, "hub-signing.key.pem");
		const k2KeyFile = path.join(k2Dir, "hub-signing.key.pem");
		const k1Key = createPrivateKey(readFileSync(k1KeyFile));
		const k2Key = createPrivateKey(readFileSync(k2KeyFile));
		const k3Key = createPrivateKey(readFileSync(path.join(k3Dir, "hub-signing.key.pem")));
		const k1Pub = readFileSync(path.join(k1Dir, "hub-signing.pub"), "utf8").trim();
		const k2Pub = readFileSync(path.join(k2Dir, "hub-signing.pub"), "utf8").trim();
		const k1Id = must(hubKeyId(k1Pub), "k1Id");
		const k2Id = must(hubKeyId(k2Pub), "k2Id");
		const rootPub = Buffer.from(rootKey.export({ format: "jwk" }).x as string, "base64url").toString("base64");

		const v1Dir = path.join(workDir, "v1");
		const certPath = path.join(v1Dir, HUB_CERTIFICATE_ASSET);
		const setupNow = new Date();
		const certNotBefore = new Date(setupNow.getTime() - 180 * DAY_MS).toISOString();
		const certNotAfter = new Date(setupNow.getTime() + 180 * DAY_MS).toISOString();
		const certifyV1 = runTool(
			HUB_ROOT_TOOL,
			[
				"certify",
				"--root-key",
				rootKeyFile,
				"--sequence",
				"2",
				"--key",
				`${k1Pub}:${certNotBefore}:${certNotAfter}`,
				"--out",
				certPath,
			],
			workDir,
		);
		strictEqual(certifyV1.status, 0, certifyV1.out);

		const v1Doc = makeBaseCatalogDoc();
		const v2Doc = makeBaseCatalogDoc();
		Object.assign(must(v2Doc.entries[1], "v2 desk"), {
			version: "1.1.0",
			sha256: DESK_PLUGIN_V2_SHA,
			source: { repo: "https://github.com/acme/suite", commit: COMMIT_V2, subdir: "packages/plugin" },
		});
		v2Doc.revoked.push({ sha256: REVOKED_B, reason: "withdrawn fixture build", date: "2026-06-14" });
		const indexV1Bytes = Buffer.from(stringifyYaml(v1Doc), "utf8");
		const indexV2Bytes = Buffer.from(stringifyYaml(v2Doc), "utf8");
		writeFileSync(path.join(workDir, "index-v1.yaml"), indexV1Bytes);
		writeFileSync(path.join(workDir, "index-v2.yaml"), indexV2Bytes);
		signAndVerifyBundle({
			workDir,
			outDir: v1Dir,
			keyFile: k1KeyFile,
			indexRel: "index-v1.yaml",
			indexBytes: indexV1Bytes,
			certPath,
			rootPub,
			commit: COMMIT_V1,
			sequence: 5,
		});

		const now = new Date();
		const fx: PublicationFixture = {
			now,
			certNotBefore,
			certNotAfter,
			workDir,
			certPath,
			rootKey,
			rootPub,
			rogueRootKey,
			k1Key,
			k1Pub,
			k1Id,
			k2Key,
			k2Pub,
			k2Id,
			k3Key,
			certSeq2: readFileSync(certPath),
			indexV1Bytes,
			indexV2Bytes,
			k1KeyFile,
			k2KeyFile,
			rootKeyFile,
		};

		for (const row of PUBLISH_REFUSAL_ROWS) {
			await t.test(row.name, () => runPublishRefusal(fx, row, path.join(workDir, "refused-out", row.name)));
		}

		await t.test("initial-refusal-writes-nothing", async () => {
			const bad = await refreshRemoteIndex({
				url: "https://hub.fixture.test/hub-index/",
				rootKeys: [rootPub],
				now: () => now,
				stateDir,
				fetch: assetMapFetch({
					[HUB_CERTIFICATE_ASSET]: fx.certSeq2,
					[HUB_ENVELOPE_ASSET]: signStatement(indexV1Bytes, k1Key, now, { sequence: 5 }),
					[HUB_INDEX_ASSET]: Buffer.concat([indexV1Bytes, Buffer.from("# bad\n", "utf8")]),
				}),
			});
			strictEqual(bad.ok, false);
			if (!bad.ok) strictEqual(bad.reason, "index-hash-mismatch");
			for (const rel of [
				"hub-trust.json",
				"hub-index/index.yaml",
				"hub-index/index.envelope.json",
				"hub-index/signing.json",
				"hub-index/.pending",
			]) {
				strictEqual(existsSync(path.join(stateDir, rel)), false, `${rel} must not exist after initial refusal`);
			}
		});

		await t.test("accept-verified-baseline-v1", async () => {
			const v1Url = `${pathToFileURL(v1Dir).href}/`;
			const first = await refreshRemoteIndex({ url: v1Url, rootKeys: [rootPub], now: () => now, stateDir });
			strictEqual(first.ok, true, first.ok ? "" : first.message);
			if (first.ok) {
				strictEqual(first.changed, true);
				strictEqual(first.state.indexSequence, 5);
				strictEqual(first.state.certificateSequence, 2);
				strictEqual(first.state.indexSha256, sha256(indexV1Bytes));
				deepStrictEqual(
					first.state.revoked.map((r) => r.sha256),
					[REVOKED_A],
				);
			}
			assertCurrentDeskVersion(stateDir, packsRoot, v1Url, "1.0.0", now, "baseline-v1");
			ok(revokedHubDigests().has(REVOKED_A), "kept remote revocation must take effect immediately");
			strictEqual(existsSync(path.join(stateDir, "hub-index/.pending")), false);
		});

		const keptBaseline = readSnapshot(stateDir, operatorSentinelPath);
		const keptStateBefore = must(readHubTrustState(stateDir), "kept trust state");

		for (const row of REFRESH_REFUSAL_ROWS) {
			const [name, expectedReason] = row;
			await t.test(name, async () => {
				const candidate = buildRefreshCandidate(fx, row);
				const res = await refreshRemoteIndex({
					url: "https://hub.fixture.test/hub-index/",
					rootKeys: [rootPub],
					now: () => now,
					stateDir,
					fetch: assetMapFetch({
						[HUB_CERTIFICATE_ASSET]: candidate.certificate,
						[HUB_INDEX_ASSET]: candidate.index,
						...(candidate.envelope !== undefined ? { [HUB_ENVELOPE_ASSET]: candidate.envelope } : {}),
					}),
				});
				strictEqual(res.ok, false, `${name} must be refused`);
				if (!res.ok) {
					strictEqual(res.reason, expectedReason, `${name}: unexpected refusal reason (${res.message})`);
					strictEqual(res.kept?.indexSequence, 5);
					strictEqual(res.kept?.indexSha256, keptStateBefore.indexSha256);
				}
				assertSnapshotByteIdentical(stateDir, operatorSentinelPath, keptBaseline, name);
				assertCurrentDeskVersion(stateDir, packsRoot, "https://hub.fixture.test/hub-index/", "1.0.0", now, name);
				ok(revokedHubDigests().has(REVOKED_A), `${name}: kept revocation tombstone must remain active`);
			});
		}

		await t.test("advance-verified-v2-with-key-rotation-revocation-and-pending-recovery", async () => {
			const v2Dir = path.join(workDir, "v2");
			mkdirSync(v2Dir, { recursive: true });
			const certV2Path = path.join(v2Dir, HUB_CERTIFICATE_ASSET);
			const certifyV2 = runTool(
				HUB_ROOT_TOOL,
				[
					"certify",
					"--root-key",
					rootKeyFile,
					"--sequence",
					"3",
					"--key",
					`${k2Pub}:${certNotBefore}:${certNotAfter}`,
					"--revoke",
					k1Id,
					"--out",
					certV2Path,
				],
				workDir,
			);
			strictEqual(certifyV2.status, 0, certifyV2.out);
			signAndVerifyBundle({
				workDir,
				outDir: v2Dir,
				keyFile: k2KeyFile,
				indexRel: "index-v2.yaml",
				indexBytes: indexV2Bytes,
				certPath: certV2Path,
				rootPub,
				commit: COMMIT_V2,
				sequence: 6,
				baselineIndex: path.join(workDir, "index-v1.yaml"),
			});

			const v2Url = `${pathToFileURL(v2Dir).href}/`;
			const advanced = await refreshRemoteIndex({ url: v2Url, rootKeys: [rootPub], stateDir });
			strictEqual(advanced.ok, true, advanced.ok ? "" : advanced.message);
			if (advanced.ok) {
				strictEqual(advanced.changed, true);
				strictEqual(advanced.state.indexSequence, 6);
				strictEqual(advanced.state.certificateSequence, 3);
				strictEqual(advanced.state.keyId, k2Id);
				strictEqual(advanced.state.indexSha256, sha256(indexV2Bytes));
			}
			strictEqual(existsSync(path.join(stateDir, "hub-index/.pending")), false);
			assertCurrentDeskVersion(stateDir, packsRoot, v2Url, "1.1.0", undefined, "advance-v2");
			const revocations = revokedHubDigests();
			ok(revocations.has(REVOKED_A) && revocations.has(REVOKED_B), "old and new tombstones must both be active");
			strictEqual(readFileSync(operatorSentinelPath, "utf8"), "operator: intact\n");

			// Round-3 pending-generation recovery: remoteIndexRows recovers digest-verified v2 from .pending/<sha256>/.
			const recoveryStateDir = path.join(isolated.dir, "recovery-state");
			const v2Sha = sha256(indexV2Bytes);
			mkdirSync(path.join(recoveryStateDir, "hub-index/.pending", v2Sha), { recursive: true });
			writeFileSync(path.join(recoveryStateDir, "hub-index", HUB_INDEX_ASSET), indexV1Bytes);
			writeFileSync(path.join(recoveryStateDir, "hub-index/.pending", v2Sha, HUB_INDEX_ASSET), indexV2Bytes);
			writeFileSync(path.join(recoveryStateDir, "hub-trust.json"), readFileSync(path.join(stateDir, "hub-trust.json")));
			assertCurrentDeskVersion(recoveryStateDir, packsRoot, v2Url, "1.1.0", undefined, "pending-recovery");
		});
	} finally {
		isolated.restore();
	}
});
