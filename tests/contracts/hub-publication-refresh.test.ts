// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import { sha256Hex } from "../../src/core/hash.js";
import {
	type CertifiedKey,
	HUB_KEYS_PAYLOAD_TYPE,
	type HubEnvelope,
	type HubPqSidecar,
	hubKeyId,
	hubPublicKeyBase64,
	signHubEnvelope,
} from "../../src/domains/hub/hub-signature.js";
import {
	HUB_CERTIFICATE_ASSET,
	HUB_ENVELOPE_ASSET,
	HUB_INDEX_ASSET,
	HUB_PQ_ENVELOPE_ASSET,
	readHubTrustState,
	refreshRemoteIndex,
	remoteIndexRows,
} from "../../src/domains/hub/hub-trust.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";
import {
	assetMapFetch,
	encodeEnvelope,
	generatePqKeyPair,
	type KeptSnapshot,
	makePairedCatalogDoc,
	makePqCertKey,
	readKeptSnapshot,
	signIndexStatement,
	signPqIndexSidecar,
	signPqKeyCertificate,
} from "./hub-gate-fixtures.js";

const NOW = new Date("2026-06-01T00:00:00.000Z");
const URL_BASE = "https://hub.fixture.test/hub-index/";
const DEFAULT_REVOKED = [{ sha256: sha256Hex("revoked-a"), reason: "compromised fixture build", date: "2026-01-15" }];

function catalogBytes(
	version: string,
	pluginSha: string,
	revoked: ReadonlyArray<Record<"sha256" | "reason" | "date", string>> = DEFAULT_REVOKED,
): Buffer {
	const doc = makePairedCatalogDoc({
		coreSkill: { sha256: sha256Hex("core-base-v1") },
		plugin: { commit: "1".repeat(40), sha256: pluginSha, version, requires: ["skill:core-base"] },
		extension: { commit: "1".repeat(40), sha256: sha256Hex("desk-ext-v1") },
		revoked,
	});
	return Buffer.from(stringifyYaml(doc), "utf8");
}

function makeEdCertKey(key: { publicKey: KeyObject }): CertifiedKey {
	const publicKey = hubPublicKeyBase64(key.publicKey);
	return {
		keyId: hubKeyId(publicKey) as string,
		publicKey,
		notBefore: "2026-01-01T00:00:00.000Z",
		notAfter: "2027-01-01T00:00:00.000Z",
	};
}

function makeFixtureKeyring() {
	const [root, k1, k2] = [0, 1, 2].map(() => generateKeyPairSync("ed25519"));
	if (!root || !k1 || !k2) throw new Error("Ed25519 key generation failed");
	const rootPub = hubPublicKeyBase64(root.publicKey);
	const pqRoot = generatePqKeyPair();
	const pq1 = generatePqKeyPair();
	const pq2 = generatePqKeyPair();
	const cert = (sequence: number, keys: CertifiedKey[], revoked: string[]): HubEnvelope =>
		signHubEnvelope(HUB_KEYS_PAYLOAD_TYPE, { sequence, keys, revoked }, [root.privateKey]);
	return { rootPub, k1, k2, pqRoot, pq1, pq2, cert };
}

function flipFirstSignatureByte(sidecarBytes: Uint8Array): Uint8Array {
	const parsed = JSON.parse(Buffer.from(sidecarBytes).toString("utf8")) as HubPqSidecar;
	const first = parsed.signatures[0];
	if (!first) throw new Error("sidecar carries no signature");
	const raw = Buffer.from(first.sig, "base64");
	raw[0] = (raw[0] ?? 0) ^ 0xff;
	return encodeEnvelope({
		...parsed,
		signatures: [{ ...first, sig: raw.toString("base64") }, ...parsed.signatures.slice(1)],
	});
}

function assertKeptUnchanged(stateDir: string, sentinel: string, kept: KeptSnapshot, label: string): void {
	deepStrictEqual(readKeptSnapshot(stateDir, sentinel), kept, `${label}: kept index changed`);
}

test("hub refresh refuses a forged root certificate, a revoked signer and a reused sequence, keeping the verified index", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-hub-refresh-");
	const stateDir = path.join(env.dir, "state");
	mkdirSync(stateDir, { recursive: true });
	const sentinel = path.join(env.dir, "operator-sentinel.yaml");
	writeFileSync(sentinel, "operator: intact\n");

	const { rootPub, k1, k2, pqRoot, pq1, cert } = makeFixtureKeyring();
	const k1Entry = makeEdCertKey(k1);
	const k2Entry = makeEdCertKey(k2);
	const refresh = (certificateBytes: Uint8Array, envelope: Uint8Array, pqSidecar: Uint8Array, index: Uint8Array) =>
		refreshRemoteIndex({
			url: URL_BASE,
			rootKeys: [rootPub],
			pqRootKeys: [pqRoot.publicKeyBase64],
			now: () => NOW,
			stateDir,
			fetch: assetMapFetch({
				[HUB_CERTIFICATE_ASSET]: certificateBytes,
				[HUB_ENVELOPE_ASSET]: envelope,
				[HUB_PQ_ENVELOPE_ASSET]: pqSidecar,
				[HUB_INDEX_ASSET]: index,
			}),
		});

	const certV2Bytes = encodeEnvelope(cert(2, [k1Entry], []));
	const pqCertV2 = signPqKeyCertificate(certV2Bytes, pqRoot.privateKey, {
		sequence: 2,
		keys: [makePqCertKey(pq1, k1Entry.keyId)],
	});
	const indexV1 = catalogBytes("1.0.0", sha256Hex("desk-plugin-v1"));
	const indexV2 = catalogBytes("1.1.0", sha256Hex("desk-plugin-v2"));
	const envV1 = signIndexStatement(indexV1, k1.privateKey, NOW, { sequence: 5 });
	const pqV1 = signPqIndexSidecar(envV1, pqCertV2, pq1.privateKey);
	const accepted = await refresh(certV2Bytes, envV1, pqV1, indexV1);
	strictEqual(accepted.ok, true, accepted.ok ? "" : accepted.message);
	if (accepted.ok) {
		strictEqual(accepted.state.version, 2);
		strictEqual(accepted.state.indexSequence, 5);
		strictEqual(accepted.state.certificateSequence, 2);
		strictEqual(accepted.state.pqCertificateSequence, 2);
		strictEqual(accepted.state.keyId, k1Entry.keyId);
		strictEqual(accepted.state.pqKeyId, pq1.keyId);
		deepStrictEqual(readHubTrustState(stateDir), accepted.state);
	}
	const kept: KeptSnapshot = readKeptSnapshot(stateDir, sentinel);

	// The forged certificate claims the root's key id over a payload the root never signed.
	const genuine = cert(3, [k1Entry], []);
	const forgedPayload = Buffer.from(JSON.stringify({ sequence: 3, keys: [k1Entry, k2Entry], revoked: [] }));
	const forgedBytes = encodeEnvelope({ ...genuine, payload: forgedPayload.toString("base64") });
	const revokedCertBytes = encodeEnvelope(cert(3, [k1Entry], [k1Entry.keyId]));
	const envV2K2 = signIndexStatement(indexV2, k2.privateKey, NOW, { sequence: 6 });
	const envV2K1 = signIndexStatement(indexV2, k1.privateKey, NOW, { sequence: 6 });
	const envV2Seq5 = signIndexStatement(indexV2, k1.privateKey, NOW, { sequence: 5 });
	const candidates = [
		[
			"bad-root-signature",
			forgedBytes,
			envV2K2,
			signPqIndexSidecar(
				envV2K2,
				signPqKeyCertificate(forgedBytes, pqRoot.privateKey, { sequence: 3, keys: [makePqCertKey(pq1, k2Entry.keyId)] }),
				pq1.privateKey,
			),
		],
		[
			"revoked-key",
			revokedCertBytes,
			envV2K1,
			signPqIndexSidecar(
				envV2K1,
				signPqKeyCertificate(revokedCertBytes, pqRoot.privateKey, {
					sequence: 3,
					keys: [makePqCertKey(pq1, k1Entry.keyId)],
				}),
				pq1.privateKey,
			),
		],
		["sequence-reused", certV2Bytes, envV2Seq5, signPqIndexSidecar(envV2Seq5, pqCertV2, pq1.privateKey)],
	] as const;
	for (const [reason, certificateBytes, envelope, pqSidecar] of candidates) {
		const refused = await refresh(certificateBytes, envelope, pqSidecar, indexV2);
		strictEqual(refused.ok, false, `${reason}: candidate must be refused`);
		if (!refused.ok) strictEqual(refused.reason, reason, refused.message);
		assertKeptUnchanged(stateDir, sentinel, kept, reason);
	}

	const advanced = await refresh(certV2Bytes, envV2K1, signPqIndexSidecar(envV2K1, pqCertV2, pq1.privateKey), indexV2);
	strictEqual(advanced.ok, true, advanced.ok ? "" : advanced.message);
	if (advanced.ok) {
		strictEqual(advanced.state.version, 2);
		strictEqual(advanced.state.indexSha256, sha256Hex(indexV2));
		strictEqual(advanced.state.pqCertificateSequence, 2);
		strictEqual(advanced.state.keyId, k1Entry.keyId);
		strictEqual(advanced.state.pqKeyId, pq1.keyId);
	}
});

test("hub refresh refuses missing, altered, mixed, revoked and rolled-back ML-DSA-65 sidecars without changing kept files", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-hub-pq-refusals-");
	const stateDir = path.join(env.dir, "state");
	mkdirSync(stateDir, { recursive: true });
	const sentinel = path.join(env.dir, "operator-sentinel.yaml");
	writeFileSync(sentinel, "operator: intact\n");

	const { rootPub, k1, k2, pqRoot, pq1, pq2, cert } = makeFixtureKeyring();
	const roguePqRoot = generatePqKeyPair();
	const k1Entry = makeEdCertKey(k1);
	const k2Entry = makeEdCertKey(k2);

	const certV2Bytes = encodeEnvelope(cert(2, [k1Entry], []));
	const certV3Bytes = encodeEnvelope(cert(3, [k1Entry, k2Entry], []));
	const pqCertV2 = signPqKeyCertificate(certV2Bytes, pqRoot.privateKey, {
		sequence: 2,
		keys: [makePqCertKey(pq1, k1Entry.keyId)],
	});
	const indexV1 = catalogBytes("1.0.0", sha256Hex("desk-plugin-v1"));
	const indexV2 = catalogBytes("1.1.0", sha256Hex("desk-plugin-v2"));
	const envV1 = signIndexStatement(indexV1, k1.privateKey, NOW, { sequence: 5 });
	const pqV1 = signPqIndexSidecar(envV1, pqCertV2, pq1.privateKey);

	const seed = await refreshRemoteIndex({
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => NOW,
		stateDir,
		fetch: assetMapFetch({
			[HUB_CERTIFICATE_ASSET]: certV2Bytes,
			[HUB_ENVELOPE_ASSET]: envV1,
			[HUB_PQ_ENVELOPE_ASSET]: pqV1,
			[HUB_INDEX_ASSET]: indexV1,
		}),
	});
	strictEqual(seed.ok, true, seed.ok ? "" : seed.message);
	const kept: KeptSnapshot = readKeptSnapshot(stateDir, sentinel);

	const envV2 = signIndexStatement(indexV2, k1.privateKey, NOW, { sequence: 6 });
	const validPqV2 = signPqIndexSidecar(envV2, pqCertV2, pq1.privateKey);

	// Forged PQ certificate: root-signed payload replaced after signing.
	const forgedPqPayload = Buffer.from(
		JSON.stringify({
			sequence: 3,
			ed25519CertSha256: sha256Hex(certV2Bytes),
			keys: [makePqCertKey(pq1, k1Entry.keyId), makePqCertKey(pq2, k1Entry.keyId)],
			revoked: [],
		}),
		"utf8",
	);
	const forgedPqCert: HubEnvelope = {
		...signPqKeyCertificate(certV2Bytes, pqRoot.privateKey, {
			sequence: 3,
			keys: [makePqCertKey(pq1, k1Entry.keyId)],
		}),
		payload: forgedPqPayload.toString("base64"),
	};
	const roguePqCert = signPqKeyCertificate(certV2Bytes, roguePqRoot.privateKey, {
		sequence: 3,
		keys: [makePqCertKey(pq1, k1Entry.keyId)],
	});
	// PQ certificate bound to a different Ed25519 certificate (certV3Bytes instead of certV2Bytes).
	const wrongEdCertPqCert = signPqKeyCertificate(certV3Bytes, pqRoot.privateKey, {
		sequence: 3,
		keys: [makePqCertKey(pq1, k1Entry.keyId)],
	});
	// PQ signing key paired with k2 while the Ed25519 envelope was signed only by k1.
	const mismatchedPairPqCert = signPqKeyCertificate(certV3Bytes, pqRoot.privateKey, {
		sequence: 3,
		keys: [makePqCertKey(pq2, k2Entry.keyId)],
	});
	// Revoked PQ signing key in advancing PQ certificate.
	const revokedPqCert = signPqKeyCertificate(certV2Bytes, pqRoot.privateKey, {
		sequence: 3,
		keys: [makePqCertKey(pq1, k1Entry.keyId)],
		revoked: [pq1.keyId],
	});
	// Rolled-back PQ certificate sequence (1 < kept 2).
	const rolledBackPqCert = signPqKeyCertificate(certV2Bytes, pqRoot.privateKey, {
		sequence: 1,
		keys: [makePqCertKey(pq1, k1Entry.keyId)],
	});

	const refusalCases: ReadonlyArray<{
		label: string;
		reason: string;
		assets: Partial<Record<string, Uint8Array>>;
	}> = [
		{
			label: "missing sidecar",
			reason: "unreachable",
			assets: {
				[HUB_CERTIFICATE_ASSET]: certV2Bytes,
				[HUB_ENVELOPE_ASSET]: envV2,
				[HUB_INDEX_ASSET]: indexV2,
			},
		},
		{
			label: "altered sidecar signature",
			reason: "bad-signature",
			assets: {
				[HUB_CERTIFICATE_ASSET]: certV2Bytes,
				[HUB_ENVELOPE_ASSET]: envV2,
				[HUB_PQ_ENVELOPE_ASSET]: flipFirstSignatureByte(validPqV2),
				[HUB_INDEX_ASSET]: indexV2,
			},
		},
		{
			label: "forged PQ root certificate payload",
			reason: "bad-root-signature",
			assets: {
				[HUB_CERTIFICATE_ASSET]: certV2Bytes,
				[HUB_ENVELOPE_ASSET]: envV2,
				[HUB_PQ_ENVELOPE_ASSET]: signPqIndexSidecar(envV2, forgedPqCert, pq2.privateKey),
				[HUB_INDEX_ASSET]: indexV2,
			},
		},
		{
			label: "untrusted PQ root certificate",
			reason: "bad-root-signature",
			assets: {
				[HUB_CERTIFICATE_ASSET]: certV2Bytes,
				[HUB_ENVELOPE_ASSET]: envV2,
				[HUB_PQ_ENVELOPE_ASSET]: signPqIndexSidecar(envV2, roguePqCert, pq1.privateKey),
				[HUB_INDEX_ASSET]: indexV2,
			},
		},
		{
			label: "PQ certificate bound to different ed25519CertSha256",
			reason: "bad-root-signature",
			assets: {
				[HUB_CERTIFICATE_ASSET]: certV2Bytes,
				[HUB_ENVELOPE_ASSET]: envV2,
				[HUB_PQ_ENVELOPE_ASSET]: signPqIndexSidecar(envV2, wrongEdCertPqCert, pq1.privateKey),
				[HUB_INDEX_ASSET]: indexV2,
			},
		},
		{
			label: "PQ signing key paired with non-signing ed25519KeyId",
			reason: "bad-signature",
			assets: {
				[HUB_CERTIFICATE_ASSET]: certV3Bytes,
				[HUB_ENVELOPE_ASSET]: envV2,
				[HUB_PQ_ENVELOPE_ASSET]: signPqIndexSidecar(envV2, mismatchedPairPqCert, pq2.privateKey),
				[HUB_INDEX_ASSET]: indexV2,
			},
		},
		{
			label: "PQ sidecar signed over a different statement",
			reason: "bad-signature",
			assets: {
				[HUB_CERTIFICATE_ASSET]: certV2Bytes,
				[HUB_ENVELOPE_ASSET]: envV2,
				[HUB_PQ_ENVELOPE_ASSET]: pqV1,
				[HUB_INDEX_ASSET]: indexV2,
			},
		},
		{
			label: "revoked PQ signing key",
			reason: "revoked-key",
			assets: {
				[HUB_CERTIFICATE_ASSET]: certV2Bytes,
				[HUB_ENVELOPE_ASSET]: envV2,
				[HUB_PQ_ENVELOPE_ASSET]: signPqIndexSidecar(envV2, revokedPqCert, pq1.privateKey),
				[HUB_INDEX_ASSET]: indexV2,
			},
		},
		{
			label: "PQ certificate sequence rollback",
			reason: "certificate-rollback",
			assets: {
				[HUB_CERTIFICATE_ASSET]: certV2Bytes,
				[HUB_ENVELOPE_ASSET]: envV2,
				[HUB_PQ_ENVELOPE_ASSET]: signPqIndexSidecar(envV2, rolledBackPqCert, pq1.privateKey),
				[HUB_INDEX_ASSET]: indexV2,
			},
		},
	];

	for (const entry of refusalCases) {
		const result = await refreshRemoteIndex({
			url: URL_BASE,
			rootKeys: [rootPub],
			pqRootKeys: [pqRoot.publicKeyBase64],
			now: () => NOW,
			stateDir,
			fetch: assetMapFetch(entry.assets),
		});
		strictEqual(result.ok, false, `${entry.label}: must be refused`);
		if (!result.ok) strictEqual(result.reason, entry.reason, `${entry.label}: ${result.message}`);
		assertKeptUnchanged(stateDir, sentinel, kept, entry.label);
	}

	// Missing pqRootKeys fails closed before fetching and turns off remoteIndexRows.
	let fetchCalls = 0;
	const noPqRoot = await refreshRemoteIndex({
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [],
		now: () => NOW,
		stateDir,
		fetch: async (url, limits) => {
			fetchCalls += 1;
			return assetMapFetch({})(url, limits);
		},
	});
	strictEqual(noPqRoot.ok, false);
	if (!noPqRoot.ok) strictEqual(noPqRoot.reason, "no-root-key", noPqRoot.message);
	strictEqual(fetchCalls, 0);
	assertKeptUnchanged(stateDir, sentinel, kept, "missing pqRootKeys");
	const offRows = remoteIndexRows([], {
		stateDir,
		packsRoot: env.dir,
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [],
		now: () => NOW,
	});
	strictEqual(offRows.status, "off");
	deepStrictEqual(offRows.rows, []);

	// A valid dual-signed refresh with a rotated PQ signing key still succeeds afterwards.
	const rotatedPqCert = signPqKeyCertificate(certV2Bytes, pqRoot.privateKey, {
		sequence: 3,
		keys: [makePqCertKey(pq2, k1Entry.keyId)],
		revoked: [pq1.keyId],
	});
	const advanced = await refreshRemoteIndex({
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => NOW,
		stateDir,
		fetch: assetMapFetch({
			[HUB_CERTIFICATE_ASSET]: certV2Bytes,
			[HUB_ENVELOPE_ASSET]: envV2,
			[HUB_PQ_ENVELOPE_ASSET]: signPqIndexSidecar(envV2, rotatedPqCert, pq2.privateKey),
			[HUB_INDEX_ASSET]: indexV2,
		}),
	});
	strictEqual(advanced.ok, true, advanced.ok ? "" : advanced.message);
	if (advanced.ok) {
		strictEqual(advanced.state.version, 2);
		strictEqual(advanced.state.pqCertificateSequence, 3);
		strictEqual(advanced.state.pqKeyId, pq2.keyId);
		strictEqual(advanced.state.keyId, k1Entry.keyId);
	}
});

test("hub refresh recovers interrupted pending promotions and same-index-bytes re-signs cleanly", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-hub-pending-recovery-");
	const stateDir = path.join(env.dir, "state");
	const indexDir = path.join(stateDir, "hub-index");
	const pendingRoot = path.join(indexDir, ".pending");
	mkdirSync(stateDir, { recursive: true });

	const { rootPub, k1, k2, pqRoot, pq1, pq2, cert } = makeFixtureKeyring();
	const k1Entry = makeEdCertKey(k1);
	const k2Entry = makeEdCertKey(k2);

	const certV2Bytes = encodeEnvelope(cert(2, [k1Entry], []));
	const pqCertV2 = signPqKeyCertificate(certV2Bytes, pqRoot.privateKey, {
		sequence: 2,
		keys: [makePqCertKey(pq1, k1Entry.keyId)],
	});
	const indexV1 = catalogBytes("1.0.0", sha256Hex("desk-plugin-v1"));
	const indexV2 = catalogBytes("1.1.0", sha256Hex("desk-plugin-v2"));
	const indexV2Sha = sha256Hex(indexV2);

	// 1. Accept initial generation (5-2-2) into hub-index/.
	const envV1 = signIndexStatement(indexV1, k1.privateKey, NOW, { sequence: 5 });
	const pqV1 = signPqIndexSidecar(envV1, pqCertV2, pq1.privateKey);
	const initial = await refreshRemoteIndex({
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => NOW,
		stateDir,
		fetch: assetMapFetch({
			[HUB_CERTIFICATE_ASSET]: certV2Bytes,
			[HUB_ENVELOPE_ASSET]: envV1,
			[HUB_PQ_ENVELOPE_ASSET]: pqV1,
			[HUB_INDEX_ASSET]: indexV1,
		}),
	});
	strictEqual(initial.ok, true, initial.ok ? "" : initial.message);

	// 2. Simulate an interrupted promotion of generation 6-2-2-<indexV2Sha>:
	//    hub-trust.json already committed 6-2-2 and its four files sit in .pending/6-2-2-<sha>/,
	//    while hub-index/index.yaml still holds the prior indexV1 bytes.
	const envV2 = signIndexStatement(indexV2, k1.privateKey, NOW, { sequence: 6 });
	const pqV2 = signPqIndexSidecar(envV2, pqCertV2, pq1.privateKey);
	const genKey622 = `6-2-2-${indexV2Sha}`;
	const pending622 = path.join(pendingRoot, genKey622);
	mkdirSync(pending622, { recursive: true });
	writeFileSync(path.join(pending622, HUB_CERTIFICATE_ASSET), certV2Bytes);
	writeFileSync(path.join(pending622, HUB_ENVELOPE_ASSET), envV2);
	writeFileSync(path.join(pending622, HUB_PQ_ENVELOPE_ASSET), pqV2);
	writeFileSync(path.join(pending622, HUB_INDEX_ASSET), indexV2);
	writeFileSync(
		path.join(stateDir, "hub-trust.json"),
		`${JSON.stringify(
			{
				version: 2,
				indexSequence: 6,
				certificateSequence: 2,
				pqCertificateSequence: 2,
				keyId: k1Entry.keyId,
				pqKeyId: pq1.keyId,
				commit: "a".repeat(40),
				generatedAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
				expires: new Date(NOW.getTime() + 30 * 86_400_000).toISOString(),
				verifiedAt: NOW.toISOString(),
				indexSha256: indexV2Sha,
				revoked: DEFAULT_REVOKED,
			},
			null,
			2,
		)}\n`,
	);

	// Even before recovery runs, remoteIndexRows serves the committed pending generation.
	const preRecoveryDiags: string[] = [];
	const preRecoveryRows = remoteIndexRows(preRecoveryDiags, {
		stateDir,
		packsRoot: env.dir,
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => NOW,
	});
	strictEqual(preRecoveryRows.status, "current");
	deepStrictEqual(preRecoveryDiags, []);
	strictEqual(preRecoveryRows.rows.find((r) => r.kind === "plugin")?.version, "1.1.0");

	// Refreshing with the same committed generation promotes directly and removes .pending.
	const recoveryAt = new Date(NOW.getTime() + 60_000);
	const recovered = await refreshRemoteIndex({
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => recoveryAt,
		stateDir,
		fetch: assetMapFetch({
			[HUB_CERTIFICATE_ASSET]: certV2Bytes,
			[HUB_ENVELOPE_ASSET]: envV2,
			[HUB_PQ_ENVELOPE_ASSET]: pqV2,
			[HUB_INDEX_ASSET]: indexV2,
		}),
	});
	strictEqual(recovered.ok, true, recovered.ok ? "" : recovered.message);
	if (recovered.ok) {
		strictEqual(recovered.changed, false);
		strictEqual(recovered.state.verifiedAt, recoveryAt.toISOString());
	}
	strictEqual(existsSync(pendingRoot), false, "committed pending recovery must remove .pending");
	deepStrictEqual(readFileSync(path.join(indexDir, HUB_CERTIFICATE_ASSET)), Buffer.from(certV2Bytes));
	deepStrictEqual(readFileSync(path.join(indexDir, HUB_ENVELOPE_ASSET)), Buffer.from(envV2));
	deepStrictEqual(readFileSync(path.join(indexDir, HUB_PQ_ENVELOPE_ASSET)), Buffer.from(pqV2));
	deepStrictEqual(readFileSync(path.join(indexDir, HUB_INDEX_ASSET)), indexV2);

	// 3. Re-seed an interrupted 6-2-2 promotion, then re-sign the exact same indexV2 bytes under
	//    advancing Ed25519 (seq 3, k2) and ML-DSA-65 (seq 3, pq2) certificates (generation 6-3-3-<indexV2Sha>).
	mkdirSync(pending622, { recursive: true });
	writeFileSync(path.join(pending622, HUB_CERTIFICATE_ASSET), certV2Bytes);
	writeFileSync(path.join(pending622, HUB_ENVELOPE_ASSET), envV2);
	writeFileSync(path.join(pending622, HUB_PQ_ENVELOPE_ASSET), pqV2);
	writeFileSync(path.join(pending622, HUB_INDEX_ASSET), indexV2);
	writeFileSync(path.join(indexDir, HUB_INDEX_ASSET), indexV1);

	const certV3Bytes = encodeEnvelope(cert(3, [k2Entry], [k1Entry.keyId]));
	const pqCertV3 = signPqKeyCertificate(certV3Bytes, pqRoot.privateKey, {
		sequence: 3,
		keys: [makePqCertKey(pq2, k2Entry.keyId)],
		revoked: [pq1.keyId],
	});
	const envV2Resigned = signIndexStatement(indexV2, k2.privateKey, NOW, { sequence: 6 });
	const pqV2Resigned = signPqIndexSidecar(envV2Resigned, pqCertV3, pq2.privateKey);
	const resignAt = new Date(NOW.getTime() + 120_000);
	const resigned = await refreshRemoteIndex({
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => resignAt,
		stateDir,
		fetch: assetMapFetch({
			[HUB_CERTIFICATE_ASSET]: certV3Bytes,
			[HUB_ENVELOPE_ASSET]: envV2Resigned,
			[HUB_PQ_ENVELOPE_ASSET]: pqV2Resigned,
			[HUB_INDEX_ASSET]: indexV2,
		}),
	});
	strictEqual(resigned.ok, true, resigned.ok ? "" : resigned.message);
	if (resigned.ok) {
		strictEqual(resigned.changed, true);
		strictEqual(resigned.state.version, 2);
		strictEqual(resigned.state.indexSequence, 6);
		strictEqual(resigned.state.certificateSequence, 3);
		strictEqual(resigned.state.pqCertificateSequence, 3);
		strictEqual(resigned.state.keyId, k2Entry.keyId);
		strictEqual(resigned.state.pqKeyId, pq2.keyId);
		strictEqual(resigned.state.indexSha256, indexV2Sha);
		strictEqual(resigned.state.verifiedAt, resignAt.toISOString());
	}
	strictEqual(existsSync(pending622), false, "stale committed pending generation must be removed");
	strictEqual(existsSync(pendingRoot), false, ".pending directory must be cleaned up");
	deepStrictEqual(readFileSync(path.join(indexDir, HUB_CERTIFICATE_ASSET)), Buffer.from(certV3Bytes));
	deepStrictEqual(readFileSync(path.join(indexDir, HUB_ENVELOPE_ASSET)), Buffer.from(envV2Resigned));
	deepStrictEqual(readFileSync(path.join(indexDir, HUB_PQ_ENVELOPE_ASSET)), Buffer.from(pqV2Resigned));
	deepStrictEqual(readFileSync(path.join(indexDir, HUB_INDEX_ASSET)), indexV2);
	deepStrictEqual(readHubTrustState(stateDir), resigned.ok ? resigned.state : undefined);
	const postResignDiags: string[] = [];
	const postResignRows = remoteIndexRows(postResignDiags, {
		stateDir,
		packsRoot: env.dir,
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => resignAt,
	});
	strictEqual(postResignRows.status, "current");
	deepStrictEqual(postResignDiags, []);
	strictEqual(postResignRows.rows.length, 3);
});

test("hub refresh enforces v1 rollback, revocation and immutability floors before upgrading to v2", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-hub-v1-to-v2-");
	const stateDir = path.join(env.dir, "state");
	const indexDir = path.join(stateDir, "hub-index");
	mkdirSync(indexDir, { recursive: true });
	const sentinel = path.join(env.dir, "operator-sentinel.yaml");
	writeFileSync(sentinel, "operator: intact\n");

	const { rootPub, k1, pqRoot, pq1, cert } = makeFixtureKeyring();
	const k1Entry = makeEdCertKey(k1);

	const certV2Bytes = encodeEnvelope(cert(2, [k1Entry], []));
	const certV3Bytes = encodeEnvelope(cert(3, [k1Entry], []));
	const indexV1 = catalogBytes("1.0.0", sha256Hex("desk-plugin-v1"));
	const indexV2 = catalogBytes("1.1.0", sha256Hex("desk-plugin-v2"));
	const envV1 = signIndexStatement(indexV1, k1.privateKey, NOW, { sequence: 5 });

	// Seed a legacy v1 Ed25519-only state (version: 1, no PQ fields, no index.mldsa65.json).
	const v1TrustBytes = Buffer.from(
		`${JSON.stringify(
			{
				version: 1,
				indexSequence: 5,
				certificateSequence: 3,
				keyId: k1Entry.keyId,
				commit: "a".repeat(40),
				generatedAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
				expires: new Date(NOW.getTime() + 30 * 86_400_000).toISOString(),
				verifiedAt: NOW.toISOString(),
				indexSha256: sha256Hex(indexV1),
				revoked: DEFAULT_REVOKED,
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	writeFileSync(path.join(stateDir, "hub-trust.json"), v1TrustBytes);
	writeFileSync(path.join(indexDir, HUB_CERTIFICATE_ASSET), certV3Bytes);
	writeFileSync(path.join(indexDir, HUB_ENVELOPE_ASSET), envV1);
	writeFileSync(path.join(indexDir, HUB_INDEX_ASSET), indexV1);

	// Legacy v1 state confers no row admission and is invisible to readHubTrustState.
	strictEqual(readHubTrustState(stateDir), undefined);
	const preDiags: string[] = [];
	const preRows = remoteIndexRows(preDiags, {
		stateDir,
		packsRoot: env.dir,
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => NOW,
	});
	strictEqual(preRows.status, "none");
	deepStrictEqual(preRows.rows, []);
	deepStrictEqual(preDiags, []);

	const readV1Disk = () => ({
		certificate: readFileSync(path.join(indexDir, HUB_CERTIFICATE_ASSET)),
		envelope: readFileSync(path.join(indexDir, HUB_ENVELOPE_ASSET)),
		index: readFileSync(path.join(indexDir, HUB_INDEX_ASSET)),
		trustState: readFileSync(path.join(stateDir, "hub-trust.json")),
		operatorSentinel: readFileSync(sentinel),
		hasPqSidecar: existsSync(path.join(indexDir, HUB_PQ_ENVELOPE_ASSET)),
	});
	const v1Kept = readV1Disk();
	strictEqual(v1Kept.hasPqSidecar, false);

	const dualSign = (certBytes: Uint8Array, indexBytes: Uint8Array, indexSequence: number, pqCertSeq = 1) => {
		const pqCert = signPqKeyCertificate(certBytes, pqRoot.privateKey, {
			sequence: pqCertSeq,
			keys: [makePqCertKey(pq1, k1Entry.keyId)],
		});
		const envelope = signIndexStatement(indexBytes, k1.privateKey, NOW, { sequence: indexSequence });
		const pqSidecar = signPqIndexSidecar(envelope, pqCert, pq1.privateKey);
		return {
			[HUB_CERTIFICATE_ASSET]: certBytes,
			[HUB_ENVELOPE_ASSET]: envelope,
			[HUB_PQ_ENVELOPE_ASSET]: pqSidecar,
			[HUB_INDEX_ASSET]: indexBytes,
		};
	};

	const droppedRevocationIndex = catalogBytes("1.1.0", sha256Hex("desk-plugin-v2"), []);
	const mutatedVersionIndex = catalogBytes("1.0.0", sha256Hex("desk-plugin-v1-mutated"));
	const v1FloorRefusals = [
		["Ed25519 certificate rollback", "certificate-rollback", dualSign(certV2Bytes, indexV2, 6)],
		["index sequence rollback", "index-rollback", dualSign(certV3Bytes, indexV2, 4)],
		["reused v1 index sequence for different bytes", "sequence-reused", dualSign(certV3Bytes, indexV2, 5)],
		["catalog dropping v1 revocation tombstone", "malformed", dualSign(certV3Bytes, droppedRevocationIndex, 6)],
		["catalog mutating published v1 package version digest", "malformed", dualSign(certV3Bytes, mutatedVersionIndex, 6)],
	] as const;

	for (const [label, reason, assets] of v1FloorRefusals) {
		const refused = await refreshRemoteIndex({
			url: URL_BASE,
			rootKeys: [rootPub],
			pqRootKeys: [pqRoot.publicKeyBase64],
			now: () => NOW,
			stateDir,
			fetch: assetMapFetch(assets),
		});
		strictEqual(refused.ok, false, `${label}: must be refused`);
		if (!refused.ok) {
			strictEqual(refused.reason, reason, `${label}: ${refused.message}`);
			strictEqual(refused.kept, undefined, `${label}: v1 state must not report as kept v2 state`);
		}
		deepStrictEqual(readV1Disk(), v1Kept, `${label}: on-disk v1 files changed`);
	}

	// A valid dual-signed refresh at >= the v1 floors upgrades hub-trust.json to version 2.
	const upgraded = await refreshRemoteIndex({
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => NOW,
		stateDir,
		fetch: assetMapFetch(dualSign(certV3Bytes, indexV2, 6, 1)),
	});
	strictEqual(upgraded.ok, true, upgraded.ok ? "" : upgraded.message);
	if (upgraded.ok) {
		strictEqual(upgraded.changed, true);
		strictEqual(upgraded.state.version, 2);
		strictEqual(upgraded.state.indexSequence, 6);
		strictEqual(upgraded.state.certificateSequence, 3);
		strictEqual(upgraded.state.pqCertificateSequence, 1);
		strictEqual(upgraded.state.keyId, k1Entry.keyId);
		strictEqual(upgraded.state.pqKeyId, pq1.keyId);
		strictEqual(upgraded.state.indexSha256, sha256Hex(indexV2));
		deepStrictEqual(readHubTrustState(stateDir), upgraded.state);
	}
	ok(existsSync(path.join(indexDir, HUB_PQ_ENVELOPE_ASSET)));
	const postDiags: string[] = [];
	const postRows = remoteIndexRows(postDiags, {
		stateDir,
		packsRoot: env.dir,
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => NOW,
	});
	strictEqual(postRows.status, "current");
	deepStrictEqual(postDiags, []);
	strictEqual(postRows.rows.length, 3);
	strictEqual(postRows.rows.find((r) => r.kind === "plugin")?.version, "1.1.0");
});

test("hub refresh cleans up stale v1 pending generation on upgrade and ignores corrupt negative sequences", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-hub-v1-pending-cleanup-");
	const stateDir = path.join(env.dir, "state");
	const indexDir = path.join(stateDir, "hub-index");
	const pendingRoot = path.join(indexDir, ".pending");
	mkdirSync(indexDir, { recursive: true });

	const { rootPub, k1, pqRoot, pq1, cert } = makeFixtureKeyring();
	const k1Entry = makeEdCertKey(k1);
	const certV2Bytes = encodeEnvelope(cert(2, [k1Entry], []));
	const pqCertV1 = signPqKeyCertificate(certV2Bytes, pqRoot.privateKey, {
		sequence: 1,
		keys: [makePqCertKey(pq1, k1Entry.keyId)],
	});
	const indexV1 = catalogBytes("1.0.0", sha256Hex("desk-plugin-v1"));
	const indexV2 = catalogBytes("1.1.0", sha256Hex("desk-plugin-v2"));
	const v1Sha = sha256Hex(indexV1);

	// Seed an interrupted v1 promotion where index.yaml lives only in .pending/<v1Sha>/.
	mkdirSync(path.join(pendingRoot, v1Sha), { recursive: true });
	writeFileSync(path.join(pendingRoot, v1Sha, HUB_INDEX_ASSET), indexV1);
	writeFileSync(
		path.join(stateDir, "hub-trust.json"),
		`${JSON.stringify(
			{
				version: 1,
				indexSequence: 5,
				certificateSequence: 2,
				keyId: k1Entry.keyId,
				commit: "a".repeat(40),
				generatedAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
				expires: new Date(NOW.getTime() + 30 * 86_400_000).toISOString(),
				verifiedAt: NOW.toISOString(),
				indexSha256: v1Sha,
				revoked: DEFAULT_REVOKED,
			},
			null,
			2,
		)}\n`,
	);

	// Baseline immutability still enforces against the v1 pending index before upgrading.
	const mutated = catalogBytes("1.0.0", sha256Hex("desk-plugin-v1-tampered"));
	const envMutated = signIndexStatement(mutated, k1.privateKey, NOW, { sequence: 6 });
	const refused = await refreshRemoteIndex({
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => NOW,
		stateDir,
		fetch: assetMapFetch({
			[HUB_CERTIFICATE_ASSET]: certV2Bytes,
			[HUB_ENVELOPE_ASSET]: envMutated,
			[HUB_PQ_ENVELOPE_ASSET]: signPqIndexSidecar(envMutated, pqCertV1, pq1.privateKey),
			[HUB_INDEX_ASSET]: mutated,
		}),
	});
	strictEqual(refused.ok, false);
	if (!refused.ok) strictEqual(refused.reason, "malformed", refused.message);

	// Valid v2 upgrade promotes cleanly and removes the legacy v1 .pending/<v1Sha> directory.
	const envV2 = signIndexStatement(indexV2, k1.privateKey, NOW, { sequence: 6 });
	const upgraded = await refreshRemoteIndex({
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => NOW,
		stateDir,
		fetch: assetMapFetch({
			[HUB_CERTIFICATE_ASSET]: certV2Bytes,
			[HUB_ENVELOPE_ASSET]: envV2,
			[HUB_PQ_ENVELOPE_ASSET]: signPqIndexSidecar(envV2, pqCertV1, pq1.privateKey),
			[HUB_INDEX_ASSET]: indexV2,
		}),
	});
	strictEqual(upgraded.ok, true, upgraded.ok ? "" : upgraded.message);
	strictEqual(existsSync(pendingRoot), false, "v1->v2 upgrade must clean up legacy v1 .pending/<sha>");

	// A corrupt negative sequence in hub-trust.json is ignored rather than wedging future refreshes.
	writeFileSync(
		path.join(stateDir, "hub-trust.json"),
		`${JSON.stringify({ ...upgraded.state, pqCertificateSequence: -1 }, null, 2)}\n`,
	);
	strictEqual(readHubTrustState(stateDir), undefined);
	const recovered = await refreshRemoteIndex({
		url: URL_BASE,
		rootKeys: [rootPub],
		pqRootKeys: [pqRoot.publicKeyBase64],
		now: () => NOW,
		stateDir,
		fetch: assetMapFetch({
			[HUB_CERTIFICATE_ASSET]: certV2Bytes,
			[HUB_ENVELOPE_ASSET]: envV2,
			[HUB_PQ_ENVELOPE_ASSET]: signPqIndexSidecar(envV2, pqCertV1, pq1.privateKey),
			[HUB_INDEX_ASSET]: indexV2,
		}),
	});
	strictEqual(recovered.ok, true, recovered.ok ? "" : recovered.message);
	if (recovered.ok) {
		strictEqual(recovered.state.version, 2);
		strictEqual(recovered.state.pqCertificateSequence, 1);
		deepStrictEqual(readHubTrustState(stateDir), recovered.state);
	}
});
