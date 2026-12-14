#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The hub index signing tool, run by CI with certified Ed25519 and ML-DSA-65 signing keys.
 *
 *   keygen [--algorithm ed25519|ml-dsa-65] --out <dir>
 *          write a signing key pair as <dir>/hub-signing.key.pem (or hub-signing-mldsa65.key.pem, mode 0600)
 *          and its .pub file, and print the public key and key id for the maintainer to certify
 *   sign   --key-file <file> [--pq-key-file <file> --pq-certificate <file>] --index <path> --commit <sha>
 *          --sequence <n> --expires-days <n> --out <dir>
 *          write <dir>/index.envelope.json (Ed25519) and, when PQ options are given, <dir>/index.mldsa65.json
 *          (detached ML-DSA-65 sidecar over the exact same typed statement bytes). Private keys are read from
 *          mode-0600 files, never from arguments or environment variables
 *   verify --envelope <file> [--pq-envelope <file>] --index <path> --certificate <file>
 *          [--root-pub <base64> ...] [--pq-root-pub <base64> ...]
 *          print the statement or the refusal; without --root-pub / --pq-root-pub, uses the keys compiled into
 *          PanCode. Uses the same verification PanCode runs
 *
 * Fails closed: any problem prints one line and exits 1. A private key is never printed.
 */
import { createHash, createPrivateKey, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { HUB_PQ_ROOT_PUBLIC_KEYS, HUB_ROOT_PUBLIC_KEYS } from "../../src/domains/hub/hub-keys.ts";
import {
	HUB_INDEX_PAYLOAD_TYPE,
	hubKeyId,
	hubPqKeyId,
	hubPqPublicKeyBase64,
	hubPublicKeyBase64,
	signHubEnvelope,
	signHubPqSidecar,
	verifyIndexStatement,
	verifyKeyCertificate,
	verifyPqIndexSidecar,
} from "../../src/domains/hub/hub-signature.ts";

const TOOL = "hub-sign";
const ENVELOPE = "index.envelope.json";
const PQ_ENVELOPE = "index.mldsa65.json";
const DAY_MS = 24 * 60 * 60 * 1000;
/** Must equal `HUB_INDEX_MAX_BYTES` (4 MiB) so CI never signs an index every client refuses. */
const HUB_INDEX_MAX_BYTES = 4 * 1024 * 1024;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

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

function keygen(values) {
	const algorithm = values.algorithm ?? "ed25519";
	if (algorithm !== "ed25519" && algorithm !== "ml-dsa-65") fail("--algorithm must be ed25519 or ml-dsa-65");
	const dir = resolve(option(values, "out"));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (algorithm === "ml-dsa-65") {
		const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-65");
		const pub = hubPqPublicKeyBase64(publicKey);
		const keyFile = join(dir, "hub-signing-mldsa65.key.pem");
		const pubFile = join(dir, "hub-signing-mldsa65.pub");
		writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
		writeFileSync(pubFile, `${pub}\n`, { flag: "wx" });
		console.log(`ML-DSA-65 signing private key: ${keyFile} (store as hub-signing secret HUB_PQ_SIGNING_KEY)`);
		console.log(`ML-DSA-65 signing public key file: ${pubFile} (key id ${hubPqKeyId(pub)})`);
		console.log(
			`certify with: hub-root.mjs certify-pq --ed-certificate hub/keys/signing.json --key <ed25519KeyId>:$(cat ${pubFile}):<notBefore>:<notAfter> ...`,
		);
		return;
	}
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const pub = hubPublicKeyBase64(publicKey);
	writeFileSync(join(dir, "hub-signing.key.pem"), privateKey.export({ type: "pkcs8", format: "pem" }), {
		mode: 0o600,
		flag: "wx",
	});
	writeFileSync(join(dir, "hub-signing.pub"), `${pub}\n`, { flag: "wx" });
	console.log(`signing private key: ${join(dir, "hub-signing.key.pem")} (store as the hub-signing environment secret)`);
	console.log(`signing public key: ${pub} (key id ${hubKeyId(pub)})`);
	console.log(`certify with: hub-root.mjs certify --key ${pub}:<notBefore>:<notAfter> ...`);
}

function readSigningKey(file, expectedType = "ed25519", label = "Ed25519") {
	// Like ssh, refuse a key other users can read; CI writes it with mode 0600.
	if (process.platform !== "win32" && (statSync(file).mode & 0o077) !== 0)
		fail(`${file} is readable by other users; chmod 600 it`);
	const key = createPrivateKey(readFileSync(file));
	if (key.asymmetricKeyType !== expectedType) fail(`${file} is not an ${label} private key`);
	return key;
}

/**
 * Publish preflight: always enforce the 4 MiB index ceiling in bare Node, verify
 * `--validated-sha256` whenever supplied, and run `validateHubCatalog` when
 * workspace dependencies (`tsx`, `yaml`) are installed. In a dependency-free
 * bare-Node environment, signing refuses unless `--validated-sha256` binds these
 * exact bytes to a prior protected check job.
 */
async function preflightIndex(index, bytes, { baselineIndex, validatedSha256 } = {}) {
	if (bytes.byteLength > HUB_INDEX_MAX_BYTES)
		fail(`${index} is ${bytes.byteLength} bytes, exceeding the ${HUB_INDEX_MAX_BYTES} byte client limit`);
	const actualSha256 = createHash("sha256").update(bytes).digest("hex");
	if (validatedSha256 !== undefined) {
		if (!/^[a-f0-9]{64}$/u.test(validatedSha256)) fail(`--validated-sha256 must be 64 lowercase hex characters`);
		if (actualSha256 !== validatedSha256)
			fail(`${index} sha256 ${actualSha256} does not match validated preflight digest ${validatedSha256}`);
	}
	let tsxPath;
	let yamlPath;
	try {
		const req = createRequire(join(REPO_ROOT, "package.json"));
		tsxPath = req.resolve("tsx/esm/api");
		yamlPath = req.resolve("yaml");
	} catch {
		if (baselineIndex) fail("--baseline-index requires installed dependencies to validate the catalog");
		if (validatedSha256 === undefined)
			fail(
				`${index} cannot be signed or verified in bare Node without strict catalog validation or --validated-sha256 from the protected check job`,
			);
		return;
	}
	const { tsImport } = await import(pathToFileURL(tsxPath).href);
	const { parse } = await import(pathToFileURL(yamlPath).href);
	const catalog = await tsImport(join(REPO_ROOT, "src", "domains", "plugins", "catalog.ts"), {
		parentURL: import.meta.url,
		tsconfig: join(REPO_ROOT, "tsconfig.json"),
	});
	let parsed;
	try {
		parsed = parse(bytes.toString("utf8"));
	} catch (error) {
		fail(`${index} is not valid YAML: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
	}
	let baseline;
	if (baselineIndex) {
		if (!existsSync(baselineIndex)) fail(`--baseline-index ${baselineIndex} does not exist`);
		const baseParsed = parse(readFileSync(baselineIndex, "utf8"));
		baseline = {
			label: baselineIndex,
			entries: Array.isArray(baseParsed?.entries) ? baseParsed.entries : [],
			revoked: Array.isArray(baseParsed?.revoked) ? baseParsed.revoked : [],
		};
	}
	const result = catalog.validateHubCatalog(parsed, resolve(index), {
		mode: "bundled",
		packsRoot: dirname(resolve(index)),
		bytes,
		...(baseline ? { baseline } : {}),
	});
	if (!result.ok) fail(`${index} failed publish preflight: ${result.diagnostics.join("; ")}`);
}

async function sign(values) {
	const index = option(values, "index");
	const indexPath = relative(process.cwd(), resolve(index));
	if (indexPath.length === 0 || indexPath.startsWith("..") || isAbsolute(indexPath))
		fail(`--index ${index} is outside the working directory`);
	const commit = option(values, "commit");
	if (!/^[0-9a-f]{40}$/u.test(commit)) fail(`--commit ${commit} is not a 40-hex commit`);
	const sequence = positiveInteger(option(values, "sequence"), "sequence");
	const days = positiveInteger(option(values, "expires-days"), "expires-days");
	if (days > 366) fail("--expires-days must be at most 366");
	const out = resolve(option(values, "out"));
	const bytes = readFileSync(index);
	await preflightIndex(index, bytes, {
		baselineIndex: values["baseline-index"],
		validatedSha256: values["validated-sha256"],
	});
	const pqKeyFile = values["pq-key-file"];
	const pqCertFile = values["pq-certificate"];
	if (Boolean(pqKeyFile) !== Boolean(pqCertFile)) fail("--pq-key-file and --pq-certificate must be provided together");
	const key = readSigningKey(option(values, "key-file"), "ed25519", "Ed25519");
	const pqKey = pqKeyFile ? readSigningKey(pqKeyFile, "ml-dsa-65", "ML-DSA-65") : undefined;
	const pqCertificate = pqCertFile ? JSON.parse(readFileSync(pqCertFile, "utf8")) : undefined;
	const now = Date.now();
	const statement = {
		sequence,
		generatedAt: new Date(now).toISOString(),
		expires: new Date(now + days * DAY_MS).toISOString(),
		commit,
		indexPath: indexPath.split(sep).join("/"),
		indexSha256: createHash("sha256").update(bytes).digest("hex"),
	};
	const envelope = signHubEnvelope(HUB_INDEX_PAYLOAD_TYPE, statement, [key]);
	mkdirSync(out, { recursive: true });
	const file = join(out, ENVELOPE);
	const staging = `${file}.${process.pid}.tmp`;
	writeFileSync(staging, `${JSON.stringify(envelope, null, "\t")}\n`, { flag: "wx" });
	renameSync(staging, file);
	if (pqKey && pqCertificate) {
		const sidecar = signHubPqSidecar(envelope, pqCertificate, [pqKey]);
		const pqFile = join(out, PQ_ENVELOPE);
		const pqStaging = `${pqFile}.${process.pid}.tmp`;
		writeFileSync(pqStaging, `${JSON.stringify(sidecar, null, "\t")}\n`, { flag: "wx" });
		renameSync(pqStaging, pqFile);
		console.log(
			`signed ${statement.indexPath} sequence ${sequence} by Ed25519 ${envelope.signatures[0]?.keyId} + ML-DSA-65 ${sidecar.signatures[0]?.keyId}, expires ${statement.expires}: ${file}, ${pqFile}`,
		);
		return;
	}
	console.log(
		`signed ${statement.indexPath} sequence ${sequence} by ${envelope.signatures[0]?.keyId}, expires ${statement.expires}: ${file}`,
	);
}

async function verifyCommand(values) {
	const index = option(values, "index");
	const indexBytes = readFileSync(index);
	await preflightIndex(index, indexBytes, { validatedSha256: values["validated-sha256"] });
	const rootKeys = values["root-pub"] ?? HUB_ROOT_PUBLIC_KEYS;
	const edCertBytes = readFileSync(option(values, "certificate"));
	const edEnvBytes = readFileSync(option(values, "envelope"));
	const certificate = verifyKeyCertificate({
		envelope: edCertBytes,
		rootKeys,
		minSequence: 0,
	});
	if (!certificate.ok) {
		console.error(`${TOOL}: refused (${certificate.reason}): ${certificate.message}`);
		return 1;
	}
	const now = new Date();
	const result = verifyIndexStatement({
		envelope: edEnvBytes,
		indexBytes,
		certificate: certificate.value,
		now,
		minSequence: 0,
	});
	if (!result.ok) {
		console.error(`${TOOL}: refused (${result.reason}): ${result.message}`);
		return 1;
	}
	let pqDetail = "";
	if (values["pq-envelope"]) {
		const pqRootKeys = values["pq-root-pub"] ?? HUB_PQ_ROOT_PUBLIC_KEYS;
		const pq = verifyPqIndexSidecar({
			sidecar: readFileSync(values["pq-envelope"]),
			ed25519Envelope: edEnvBytes,
			ed25519CertificateBytes: edCertBytes,
			ed25519Certificate: certificate.value,
			pqRootKeys,
			now,
			minPqCertificateSequence: 0,
		});
		if (!pq.ok) {
			console.error(`${TOOL}: ML-DSA-65 sidecar refused (${pq.reason}): ${pq.message}`);
			return 1;
		}
		pqDetail = `, ML-DSA-65 signer ${pq.value.keyId} (pq cert seq ${pq.value.certificateSequence})`;
	}
	const { sequence, indexPath, indexSha256, commit, expires } = result.value;
	console.log(
		`verified ${indexPath} sequence ${sequence} sha256 ${indexSha256} commit ${commit} expires ${expires} (certificate sequence ${certificate.value.sequence}${pqDetail})`,
	);
	return 0;
}

const COMMANDS = {
	keygen: { options: { out: { type: "string" }, algorithm: { type: "string" } }, run: keygen },
	sign: {
		options: {
			"key-file": { type: "string" },
			"pq-key-file": { type: "string" },
			"pq-certificate": { type: "string" },
			index: { type: "string" },
			"baseline-index": { type: "string" },
			"validated-sha256": { type: "string" },
			commit: { type: "string" },
			sequence: { type: "string" },
			"expires-days": { type: "string" },
			out: { type: "string" },
		},
		run: sign,
	},
	verify: {
		options: {
			envelope: { type: "string" },
			"pq-envelope": { type: "string" },
			index: { type: "string" },
			"validated-sha256": { type: "string" },
			certificate: { type: "string" },
			"root-pub": { type: "string", multiple: true },
			"pq-root-pub": { type: "string", multiple: true },
		},
		run: verifyCommand,
	},
};

try {
	const [name, ...rest] = process.argv.slice(2);
	const command = Object.hasOwn(COMMANDS, name ?? "") ? COMMANDS[name] : undefined;
	if (!command) fail(`usage: ${TOOL}.mjs keygen|sign|verify [options]`);
	const { values } = parseArgs({ args: rest, options: command.options, strict: true, allowPositionals: false });
	process.exitCode = (await command.run(values)) ?? 0;
} catch (err) {
	console.error(`${TOOL}: ${err instanceof Error ? err.message : String(err)}`);
	process.exitCode = 1;
}
