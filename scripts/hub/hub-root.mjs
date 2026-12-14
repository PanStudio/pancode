#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The hub root key tool, run by the maintainer on an offline machine.
 *
 *   keygen     --out <dir> [--algorithm ed25519|ml-dsa-65]
 *              write a root private key (PKCS#8 PEM, mode 0600) as <dir>/hub-root.key.pem (or
 *              hub-root-mldsa65.key.pem) and print the base64 public key and the line for
 *              src/domains/hub/hub-keys.ts
 *   certify    --root-key <file> [--root-key <file>] --sequence <n>
 *              --key <base64 public key>:<notBefore>:<notAfter> [--key ...] [--revoke <keyId> ...] --out <file>
 *              write an Ed25519 key certificate (hub/keys/signing.json) signed by each root key
 *   certify-pq --root-key <file> [--root-key <file>] --ed-certificate <file> [--ed-root-pub <base64> ...]
 *              --sequence <n> --key <ed25519KeyId>:<base64 pq public key>:<notBefore>:<notAfter> [--key ...]
 *              [--revoke <pqKeyId> ...] --out <file>
 *              write an ML-DSA-65 companion key certificate (hub/keys/signing.mldsa65.json) bound to the exact
 *              bytes of the root-verified --ed-certificate and active Ed25519 signer ids
 *   verify     --certificate <file> [--root-pub <base64> ...]
 *              [--pq-certificate <file> [--pq-root-pub <base64> ...]]
 *              print the certified keys or the refusal; without --root-pub/--pq-root-pub, uses the compiled roots
 *
 * Fails closed: any problem prints one line and exits 1. A private key is never printed.
 */
import { createHash, createPrivateKey, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { HUB_PQ_ROOT_PUBLIC_KEYS, HUB_ROOT_PUBLIC_KEYS } from "../../src/domains/hub/hub-keys.ts";
import {
	HUB_KEYS_PAYLOAD_TYPE,
	HUB_PQ_KEYS_PAYLOAD_TYPE,
	hubKeyId,
	hubPqKeyId,
	hubPqPublicKeyBase64,
	hubPublicKeyBase64,
	signHubEnvelope,
	signHubPqEnvelope,
	verifyKeyCertificate,
	verifyPqKeyCertificate,
} from "../../src/domains/hub/hub-signature.ts";

const TOOL = "hub-root";
const DATE = String.raw`\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?`;
const KEY_SPEC = new RegExp(`^([A-Za-z0-9+/]+={0,2}):(${DATE}):(${DATE})$`, "u");
const PQ_KEY_SPEC = new RegExp(`^([0-9a-f]{16}):([A-Za-z0-9+/]+={0,2}):(${DATE}):(${DATE})$`, "u");

function fail(message) {
	throw new Error(message);
}

function option(values, name) {
	const value = values[name];
	if (typeof value !== "string" || value.length === 0) fail(`--${name} is required`);
	return value;
}

function positiveInteger(text, name) {
	if (!/^[1-9]\d*$/u.test(text) || !Number.isSafeInteger(Number(text))) fail(`--${name} must be a positive integer`);
	return Number(text);
}

function readPrivateKeyOfType(file, expectedType, label) {
	const key = createPrivateKey(readFileSync(file));
	if (key.asymmetricKeyType !== expectedType) fail(`${file} is not an ${label} private key`);
	return key;
}

const KEYGEN_CONFIG = {
	ed25519: {
		file: "hub-root.key.pem",
		label: "root",
		pubBase64: hubPublicKeyBase64,
		keyId: hubKeyId,
		exportName: "HUB_ROOT_PUBLIC_KEYS",
		printPub: true,
	},
	"ml-dsa-65": {
		file: "hub-root-mldsa65.key.pem",
		label: "ML-DSA-65 root",
		pubBase64: hubPqPublicKeyBase64,
		keyId: hubPqKeyId,
		exportName: "HUB_PQ_ROOT_PUBLIC_KEYS",
		printPub: false,
	},
};

function keygen(values) {
	const algorithm = values.algorithm ?? "ed25519";
	const cfg = Object.hasOwn(KEYGEN_CONFIG, algorithm) ? KEYGEN_CONFIG[algorithm] : undefined;
	if (!cfg) fail("--algorithm must be ed25519 or ml-dsa-65");
	const dir = resolve(option(values, "out"));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, cfg.file);
	const { privateKey, publicKey } = generateKeyPairSync(algorithm);
	writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
	const pub = cfg.pubBase64(publicKey);
	console.log(`${cfg.label} private key: ${file} (keep offline)`);
	console.log(
		cfg.printPub
			? `${cfg.label} public key: ${pub} (key id ${cfg.keyId(pub)})`
			: `${cfg.label} public key id: ${cfg.keyId(pub)}`,
	);
	console.log("src/domains/hub/hub-keys.ts:");
	console.log(`export const ${cfg.exportName}: ReadonlyArray<string> = [${JSON.stringify(pub)}];`);
}

function isoDate(text, spec) {
	const iso = /T/u.test(text) ? text : `${text}T00:00:00Z`;
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/u.exec(iso);
	if (!match) fail(`--key ${spec}: ${text} is not a date`);
	const [, y, mo, d, h, mi, s] = match.map(Number);
	const cal = new Date(Date.UTC(y, mo - 1, d));
	if (
		h > 23 ||
		mi > 59 ||
		s > 59 ||
		cal.getUTCFullYear() !== y ||
		cal.getUTCMonth() !== mo - 1 ||
		cal.getUTCDate() !== d
	) {
		fail(`--key ${spec}: ${text} is not a valid calendar date`);
	}
	const time = Date.parse(iso);
	if (!Number.isFinite(time)) fail(`--key ${spec}: ${text} is not a date`);
	return new Date(time).toISOString();
}

function writeAtomic(out, text) {
	mkdirSync(dirname(out), { recursive: true });
	const staging = `${out}.${process.pid}.tmp`;
	writeFileSync(staging, text, { flag: "wx" });
	renameSync(staging, out);
}

function certify(values) {
	const roots = (values["root-key"] ?? []).map((f) => readPrivateKeyOfType(f, "ed25519", "Ed25519"));
	if (roots.length === 0) fail("--root-key is required");
	const rootPubs = roots.map(hubPublicKeyBase64);
	const sequence = positiveInteger(option(values, "sequence"), "sequence");
	const out = resolve(option(values, "out"));
	const keys = (values.key ?? []).map((spec) => {
		const match = KEY_SPEC.exec(spec);
		if (!match) fail(`--key ${spec} is not <base64 public key>:<notBefore>:<notAfter>`);
		const [, publicKey, from, until] = match;
		const keyId = hubKeyId(publicKey);
		if (keyId === undefined) fail(`--key ${spec}: not a base64 raw Ed25519 public key`);
		const notBefore = isoDate(from, spec);
		const notAfter = isoDate(until, spec);
		if (notBefore >= notAfter) fail(`--key ${spec}: notBefore is not before notAfter`);
		return { keyId, publicKey, notBefore, notAfter };
	});
	const revoked = values.revoke ?? [];
	for (const id of revoked) if (!/^[0-9a-f]{16}$/u.test(id)) fail(`--revoke ${id} is not a 16-hex key id`);
	const ids = keys.map((key) => key.keyId);
	if (new Set(ids).size !== ids.length) fail("a key is listed twice");
	const both = ids.find((id) => revoked.includes(id));
	if (both) fail(`key ${both} is both certified and revoked`);
	if (rootPubs.some((pub) => ids.includes(hubKeyId(pub)))) fail("a root key cannot certify itself as a signing key");
	if (existsSync(out)) {
		const existing = verifyKeyCertificate({ envelope: readFileSync(out), rootKeys: rootPubs, minSequence: 0 });
		if (!existing.ok) fail(`existing ${out} does not verify under the given root key: ${existing.message}`);
		if (sequence <= existing.value.sequence)
			fail(`--sequence ${sequence} is not higher than ${existing.value.sequence} in ${out}`);
	}
	const envelope = signHubEnvelope(HUB_KEYS_PAYLOAD_TYPE, { sequence, keys, revoked }, roots);
	const text = `${JSON.stringify(envelope, null, "\t")}\n`;
	const check = verifyKeyCertificate({ envelope: text, rootKeys: rootPubs, minSequence: sequence });
	if (!check.ok) fail(`the new certificate does not verify: ${check.message}`);
	writeAtomic(out, text);
	console.log(`certified ${keys.length} key(s), revoked ${revoked.length}, sequence ${sequence}: ${out}`);
}

function certifyPq(values) {
	const roots = (values["root-key"] ?? []).map((f) => readPrivateKeyOfType(f, "ml-dsa-65", "ML-DSA-65"));
	if (roots.length === 0) fail("--root-key is required");
	const rootPubs = roots.map(hubPqPublicKeyBase64);
	const edCertFile = option(values, "ed-certificate");
	const edCertBytes = readFileSync(edCertFile);
	const edRootKeys = values["ed-root-pub"] ?? HUB_ROOT_PUBLIC_KEYS;
	const edCert = verifyKeyCertificate({ envelope: edCertBytes, rootKeys: edRootKeys, minSequence: 0 });
	if (!edCert.ok) fail(`${edCertFile} failed Ed25519 root verification (${edCert.reason}): ${edCert.message}`);
	const edCertSha256 = createHash("sha256").update(edCertBytes).digest("hex");
	const edRevoked = new Set(edCert.value.revoked);
	const edActiveIds = new Set(edCert.value.keys.map((k) => k.keyId).filter((id) => !edRevoked.has(id)));
	const sequence = positiveInteger(option(values, "sequence"), "sequence");
	const out = resolve(option(values, "out"));
	const keys = (values.key ?? []).map((spec) => {
		const match = PQ_KEY_SPEC.exec(spec);
		if (!match) fail(`--key is not <ed25519KeyId>:<base64 ml-dsa-65 public key>:<notBefore>:<notAfter>`);
		const [, ed25519KeyId, publicKey, from, until] = match;
		if (!edActiveIds.has(ed25519KeyId))
			fail(`--key binds ed25519KeyId ${ed25519KeyId}, which is not an active certified key in ${edCertFile}`);
		const keyId = hubPqKeyId(publicKey);
		if (keyId === undefined) fail(`--key does not carry a valid base64 raw 1952-byte ML-DSA-65 public key`);
		const notBefore = isoDate(from, ed25519KeyId);
		const notAfter = isoDate(until, ed25519KeyId);
		if (notBefore >= notAfter) fail(`--key ${keyId}: notBefore is not before notAfter`);
		return { keyId, ed25519KeyId, publicKey, notBefore, notAfter };
	});
	const revoked = values.revoke ?? [];
	for (const id of revoked) if (!/^[0-9a-f]{16}$/u.test(id)) fail(`--revoke ${id} is not a 16-hex key id`);
	const ids = keys.map((key) => key.keyId);
	if (new Set(ids).size !== ids.length) fail("an ML-DSA-65 key is listed twice");
	const both = ids.find((id) => revoked.includes(id));
	if (both) fail(`ML-DSA-65 key ${both} is both certified and revoked`);
	if (rootPubs.some((pub) => ids.includes(hubPqKeyId(pub))))
		fail("an ML-DSA-65 root key cannot certify itself as a signing key");
	if (existsSync(out)) {
		const prevRaw = readFileSync(out, "utf8");
		let claimedEdSha;
		try {
			const prevEnv = JSON.parse(prevRaw);
			claimedEdSha = JSON.parse(Buffer.from(prevEnv.payload, "base64").toString("utf8"))?.ed25519CertSha256;
		} catch {
			fail(`existing ${out} is not a readable ML-DSA-65 certificate`);
		}
		if (typeof claimedEdSha !== "string") fail(`existing ${out} has no ed25519CertSha256`);
		// Authenticate existing certificate under the ML-DSA-65 root using its own bound Ed25519 digest (works across signing.json rotations).
		const existing = verifyPqKeyCertificate({
			envelope: prevRaw,
			expectedEd25519CertSha256: claimedEdSha,
			pqRootKeys: rootPubs,
			minSequence: 0,
		});
		if (!existing.ok) fail(`existing ${out} does not verify under the given ML-DSA-65 root key: ${existing.message}`);
		if (sequence <= existing.value.sequence)
			fail(`--sequence ${sequence} is not higher than ${existing.value.sequence} in ${out}`);
	}
	const envelope = signHubPqEnvelope(
		HUB_PQ_KEYS_PAYLOAD_TYPE,
		{ sequence, ed25519CertSha256: edCertSha256, keys, revoked },
		roots,
	);
	const text = `${JSON.stringify(envelope, null, "\t")}\n`;
	const check = verifyPqKeyCertificate({
		envelope: text,
		expectedEd25519CertSha256: edCertSha256,
		pqRootKeys: rootPubs,
		minSequence: sequence,
	});
	if (!check.ok) fail(`the new ML-DSA-65 certificate does not verify: ${check.message}`);
	writeAtomic(out, text);
	console.log(
		`certified ${keys.length} ML-DSA-65 key(s), revoked ${revoked.length}, sequence ${sequence} (bound to Ed25519 cert ${edCertSha256.slice(0, 12)}): ${out}`,
	);
}

function verifyCommand(values) {
	const file = option(values, "certificate");
	const edBytes = readFileSync(file);
	const rootKeys = values["root-pub"] ?? HUB_ROOT_PUBLIC_KEYS;
	const result = verifyKeyCertificate({ envelope: edBytes, rootKeys, minSequence: 0 });
	if (!result.ok) {
		console.error(`${TOOL}: refused (${result.reason}): ${result.message}`);
		return 1;
	}
	const { sequence, keys, revoked } = result.value;
	console.log(`certificate sequence ${sequence}: ${keys.length} key(s), revoked [${revoked.join(", ")}]`);
	for (const key of keys) console.log(`  ${key.keyId} ${key.publicKey} ${key.notBefore} .. ${key.notAfter}`);
	if (values["pq-certificate"]) {
		const pqRootKeys = values["pq-root-pub"] ?? HUB_PQ_ROOT_PUBLIC_KEYS;
		const pq = verifyPqKeyCertificate({
			envelope: readFileSync(values["pq-certificate"]),
			expectedEd25519CertSha256: createHash("sha256").update(edBytes).digest("hex"),
			pqRootKeys,
			minSequence: 0,
		});
		if (!pq.ok) {
			console.error(`${TOOL}: ML-DSA-65 certificate refused (${pq.reason}): ${pq.message}`);
			return 1;
		}
		console.log(
			`ML-DSA-65 certificate sequence ${pq.value.sequence}: ${pq.value.keys.length} key(s), revoked [${pq.value.revoked.join(", ")}]`,
		);
		for (const key of pq.value.keys)
			console.log(`  ${key.keyId} (pairs Ed25519 ${key.ed25519KeyId}) ${key.notBefore} .. ${key.notAfter}`);
	}
	return 0;
}

const COMMANDS = {
	keygen: { options: { out: { type: "string" }, algorithm: { type: "string" } }, run: keygen },
	certify: {
		options: {
			"root-key": { type: "string", multiple: true },
			sequence: { type: "string" },
			key: { type: "string", multiple: true },
			revoke: { type: "string", multiple: true },
			out: { type: "string" },
		},
		run: certify,
	},
	"certify-pq": {
		options: {
			"root-key": { type: "string", multiple: true },
			"ed-certificate": { type: "string" },
			"ed-root-pub": { type: "string", multiple: true },
			sequence: { type: "string" },
			key: { type: "string", multiple: true },
			revoke: { type: "string", multiple: true },
			out: { type: "string" },
		},
		run: certifyPq,
	},
	verify: {
		options: {
			certificate: { type: "string" },
			"root-pub": { type: "string", multiple: true },
			"pq-certificate": { type: "string" },
			"pq-root-pub": { type: "string", multiple: true },
		},
		run: verifyCommand,
	},
};

try {
	const [name, ...rest] = process.argv.slice(2);
	const command = Object.hasOwn(COMMANDS, name ?? "") ? COMMANDS[name] : undefined;
	if (!command) fail(`usage: ${TOOL}.mjs keygen|certify|certify-pq|verify [options]`);
	const { values } = parseArgs({ args: rest, options: command.options, strict: true, allowPositionals: false });
	process.exitCode = command.run(values) ?? 0;
} catch (err) {
	console.error(`${TOOL}: ${err instanceof Error ? err.message : String(err)}`);
	process.exitCode = 1;
}
