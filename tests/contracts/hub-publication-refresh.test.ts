// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import { sha256Hex } from "../../src/core/hash.js";
import {
	HUB_KEYS_PAYLOAD_TYPE,
	type HubEnvelope,
	hubKeyId,
	hubPublicKeyBase64,
	signHubEnvelope,
} from "../../src/domains/hub/hub-signature.js";
import {
	HUB_CERTIFICATE_ASSET,
	HUB_ENVELOPE_ASSET,
	HUB_INDEX_ASSET,
	refreshRemoteIndex,
} from "../../src/domains/hub/hub-trust.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";
import {
	assetMapFetch,
	encodeEnvelope,
	makePairedCatalogDoc,
	readKeptSnapshot,
	signIndexStatement,
} from "./hub-gate-fixtures.js";

const NOW = new Date("2026-06-01T00:00:00.000Z");
const URL_BASE = "https://hub.fixture.test/hub-index/";

function catalogBytes(version: string, pluginSha: string): Buffer {
	const doc = makePairedCatalogDoc({
		coreSkill: { sha256: sha256Hex("core-base-v1") },
		plugin: { commit: "1".repeat(40), sha256: pluginSha, version, requires: ["skill:core-base"] },
		extension: { commit: "1".repeat(40), sha256: sha256Hex("desk-ext-v1") },
		revoked: [{ sha256: sha256Hex("revoked-a"), reason: "compromised fixture build", date: "2026-01-15" }],
	});
	return Buffer.from(stringifyYaml(doc), "utf8");
}

test("hub refresh refuses a forged root certificate, a revoked signer and a reused sequence, keeping the verified index", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-hub-refresh-");
	const stateDir = path.join(env.dir, "state");
	mkdirSync(stateDir, { recursive: true });
	const sentinel = path.join(env.dir, "operator-sentinel.yaml");
	writeFileSync(sentinel, "operator: intact\n");

	const [root, k1, k2] = [0, 1, 2].map(() => generateKeyPairSync("ed25519"));
	if (!root || !k1 || !k2) throw new Error("key generation failed");
	const rootPub = hubPublicKeyBase64(root.publicKey);
	const entry = (key: typeof k1) => {
		const publicKey = hubPublicKeyBase64(key.publicKey);
		return {
			keyId: hubKeyId(publicKey) as string,
			publicKey,
			notBefore: "2026-01-01T00:00:00.000Z",
			notAfter: "2027-01-01T00:00:00.000Z",
		};
	};
	const cert = (sequence: number, keys: ReturnType<typeof entry>[], revoked: string[]): HubEnvelope =>
		signHubEnvelope(HUB_KEYS_PAYLOAD_TYPE, { sequence, keys, revoked }, [root.privateKey]);
	const refresh = (certificate: object, envelope: Uint8Array, index: Uint8Array) =>
		refreshRemoteIndex({
			url: URL_BASE,
			rootKeys: [rootPub],
			now: () => NOW,
			stateDir,
			fetch: assetMapFetch({
				[HUB_CERTIFICATE_ASSET]: encodeEnvelope(certificate),
				[HUB_ENVELOPE_ASSET]: envelope,
				[HUB_INDEX_ASSET]: index,
			}),
		});

	const certV2 = cert(2, [entry(k1)], []);
	const indexV1 = catalogBytes("1.0.0", sha256Hex("desk-plugin-v1"));
	const indexV2 = catalogBytes("1.1.0", sha256Hex("desk-plugin-v2"));
	const accepted = await refresh(certV2, signIndexStatement(indexV1, k1.privateKey, NOW, { sequence: 5 }), indexV1);
	strictEqual(accepted.ok, true, accepted.ok ? "" : accepted.message);
	const kept = readKeptSnapshot(stateDir, sentinel);

	// The forged certificate claims the root's key id over a payload the root never signed.
	const genuine = cert(3, [entry(k1)], []);
	const forgedPayload = Buffer.from(JSON.stringify({ sequence: 3, keys: [entry(k1), entry(k2)], revoked: [] }));
	const forged = { ...genuine, payload: forgedPayload.toString("base64") };
	const k1Id = entry(k1).keyId;
	const candidates = [
		["bad-root-signature", forged, signIndexStatement(indexV2, k2.privateKey, NOW, { sequence: 6 })],
		["revoked-key", cert(3, [entry(k1)], [k1Id]), signIndexStatement(indexV2, k1.privateKey, NOW, { sequence: 6 })],
		["sequence-reused", certV2, signIndexStatement(indexV2, k1.privateKey, NOW, { sequence: 5 })],
	] as const;
	for (const [reason, certificate, envelope] of candidates) {
		const refused = await refresh(certificate, envelope, indexV2);
		strictEqual(refused.ok, false, `${reason}: candidate must be refused`);
		if (!refused.ok) strictEqual(refused.reason, reason, refused.message);
		deepStrictEqual(readKeptSnapshot(stateDir, sentinel), kept, `${reason}: kept index changed`);
	}

	const advanced = await refresh(certV2, signIndexStatement(indexV2, k1.privateKey, NOW, { sequence: 6 }), indexV2);
	strictEqual(advanced.ok, true, advanced.ok ? "" : advanced.message);
	if (advanced.ok) strictEqual(advanced.state.indexSha256, sha256Hex(indexV2));
});
