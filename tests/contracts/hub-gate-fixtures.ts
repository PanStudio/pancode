// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { sha256Hex } from "../../src/core/hash.js";
import * as sig from "../../src/domains/hub/hub-signature.js";
import * as trust from "../../src/domains/hub/hub-trust.js";

const DAY_MS = 86_400_000;
const DEFAULT_NOT_BEFORE = "2026-01-01T00:00:00.000Z";
const DEFAULT_NOT_AFTER = "2027-01-01T00:00:00.000Z";

type Rec = Record<string, unknown>;
type PStr<K extends string> = Partial<Record<K, string>>;
export type KeptSnapshot = Record<
	"certificate" | "envelope" | "pqSidecar" | "index" | "trustState" | "operatorSentinel",
	Buffer
>;
type StmtOpts = { sequence: number } & PStr<"commit" | "generatedAt" | "expires" | "indexPath" | "indexSha256">;
type PqCertOpts = {
	sequence: number;
	keys: sig.CertifiedPqKey[];
	revoked?: string[];
	ed25519CertSha256?: string;
};
type Remote = Record<"sha256" | "commit", string> & PStr<"name" | "version" | "repo" | "subdir" | "category">;
type PairedOpts = {
	coreSkill?: { name?: string; sha256: string; sourceUrl?: string };
	plugin?: Remote & { requires?: string[]; mcpDigest?: string };
	extension?: Remote & { plugin?: string; envelopeDigest?: string };
	revoked?: ReadonlyArray<Record<"sha256" | "reason" | "date", string>>;
};

export const encodeEnvelope = (envelope: object): Uint8Array =>
	Buffer.from(`${JSON.stringify(envelope, null, "\t")}\n`, "utf8");

export function generatePqKeyPair(): {
	privateKey: KeyObject;
	publicKey: KeyObject;
	publicKeyBase64: string;
	keyId: string;
} {
	const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-65");
	const publicKeyBase64 = sig.hubPqPublicKeyBase64(publicKey);
	const keyId = sig.hubPqKeyId(publicKeyBase64);
	if (keyId === undefined) throw new Error("ML-DSA-65 key id derivation failed");
	return { privateKey, publicKey, publicKeyBase64, keyId };
}

export function makePqCertKey(
	key: { publicKey: KeyObject },
	ed25519KeyId: string,
	window?: { notBefore?: string; notAfter?: string },
): sig.CertifiedPqKey {
	const publicKey = sig.hubPqPublicKeyBase64(key.publicKey);
	const keyId = sig.hubPqKeyId(publicKey);
	if (keyId === undefined) throw new Error("ML-DSA-65 key id derivation failed");
	return {
		keyId,
		ed25519KeyId,
		publicKey,
		notBefore: window?.notBefore ?? DEFAULT_NOT_BEFORE,
		notAfter: window?.notAfter ?? DEFAULT_NOT_AFTER,
	};
}

export function signPqKeyCertificate(
	ed25519CertBytes: Uint8Array,
	pqRootPrivateKey: KeyObject,
	o: PqCertOpts,
): sig.HubEnvelope {
	return sig.signHubPqEnvelope(
		sig.HUB_PQ_KEYS_PAYLOAD_TYPE,
		{
			sequence: o.sequence,
			ed25519CertSha256: o.ed25519CertSha256 ?? sha256Hex(ed25519CertBytes),
			keys: o.keys,
			revoked: o.revoked ?? [],
		},
		[pqRootPrivateKey],
	);
}

export function signPqIndexSidecar(
	ed25519EnvelopeBytes: Uint8Array,
	pqCertificate: sig.HubEnvelope,
	pqSigningKey: KeyObject,
): Uint8Array {
	const envelope = JSON.parse(Buffer.from(ed25519EnvelopeBytes).toString("utf8")) as sig.HubEnvelope;
	return encodeEnvelope(sig.signHubPqSidecar(envelope, pqCertificate, [pqSigningKey]));
}

export function signIndexStatement(indexBytes: Uint8Array, key: KeyObject, now: Date, o: StmtOpts): Uint8Array {
	const generatedAt = o.generatedAt ?? new Date(now.getTime() - 3_600_000).toISOString();
	const expires = o.expires ?? new Date(now.getTime() + 30 * DAY_MS).toISOString();
	const indexPath = o.indexPath ?? "hub/index.yaml";
	const indexSha256 = o.indexSha256 ?? sha256Hex(indexBytes);
	const body = {
		sequence: o.sequence,
		generatedAt,
		expires,
		commit: o.commit ?? "a".repeat(40),
		indexPath,
		indexSha256,
	};
	return encodeEnvelope(sig.signHubEnvelope(sig.HUB_INDEX_PAYLOAD_TYPE, body, [key]));
}

export const assetMapFetch =
	(assets: Partial<Record<string, Uint8Array>>): trust.HubAssetFetch =>
	async (url) => {
		const bytes = assets[path.posix.basename(url.pathname)];
		if (bytes === undefined) throw new Error(`${url.href} answered HTTP 404`);
		return bytes;
	};

export function makePairedCatalogDoc(o: PairedOpts): { entries: Rec[]; revoked: Rec[] } {
	const entries: Rec[] = [];
	const row = (kind: "plugin" | "extension", r: Remote, extra: Rec) => {
		const repo = r.repo ?? "https://github.com/acme/suite";
		const source = { repo, commit: r.commit, subdir: r.subdir ?? `packages/${kind}` };
		const lineage = { kind: "community", publisher: "acme", source: repo };
		const head = { kind, publisher: "acme", name: r.name ?? "desk", version: r.version ?? "1.0.0" };
		const body = { description: `Fixture ${kind}.`, category: r.category ?? "papers-and-writing", lineage, source };
		return { ...head, ...body, sha256: r.sha256, license: "MIT", tier: "verified", ...extra };
	};
	if (o.coreSkill) {
		const { name = "core-base", sha256, sourceUrl = "packs/skills/core-base" } = o.coreSkill;
		const head = { kind: "skill", publisher: "pancode", name, description: "Bundled fixture skill." };
		const body = { category: "developer-tools", lineage: { kind: "native" }, audit: "pass", version: "1.0.0" };
		entries.push({ ...head, ...body, sourceUrl, sha256, license: "LicenseRef-PanCode-1.0", tier: "core" });
	}
	if (o.plugin) {
		const { requires, mcpDigest } = o.plugin;
		entries.push(row("plugin", o.plugin, { ...(requires && { requires }), ...(mcpDigest && { mcpDigest }) }));
	}
	if (o.extension) {
		const { plugin, envelopeDigest, name } = o.extension;
		entries.push(
			row("extension", o.extension, { plugin: plugin ?? name ?? "desk", ...(envelopeDigest && { envelopeDigest }) }),
		);
	}
	return { entries, revoked: (o.revoked ?? []).map((r) => ({ ...r })) };
}

export function readKeptSnapshot(stateDir: string, sentinel: string): KeptSnapshot {
	const dir = path.join(stateDir, "hub-index");
	const assets = [
		trust.HUB_CERTIFICATE_ASSET,
		trust.HUB_ENVELOPE_ASSET,
		trust.HUB_PQ_ENVELOPE_ASSET,
		trust.HUB_INDEX_ASSET,
	];
	const [certificate, envelope, pqSidecar, index] = assets.map((f) => readFileSync(path.join(dir, f))) as [
		Buffer,
		Buffer,
		Buffer,
		Buffer,
	];
	const trustState = readFileSync(path.join(stateDir, "hub-trust.json"));
	return { certificate, envelope, pqSidecar, index, trustState, operatorSentinel: readFileSync(sentinel) };
}
