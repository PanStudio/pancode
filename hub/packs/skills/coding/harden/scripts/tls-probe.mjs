#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Read-only TLS key-share and post-quantum primitive probe using Node builtins only.
 *
 *   node tls-probe.mjs --self                 inspect this Node runtime's first ClientHello key_share on loopback
 *   node tls-probe.mjs --host <host[:port]>   probe one explicitly named host (control, hybrid-only, default)
 *
 * Sends no credentials and no application-layer request. Any inconclusive transport error,
 * timeout, reset, proxy refusal or unknown group reports `unknown`, never a refusal finding.
 */
import * as crypto from "node:crypto";
import * as net from "node:net";
import * as tls from "node:tls";
import { parseArgs } from "node:util";

const MAX_CLIENT_HELLO_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;

const NAMED_GROUPS = new Map([
	[0x0017, "secp256r1"],
	[0x0018, "secp384r1"],
	[0x0019, "secp521r1"],
	[0x001d, "X25519"],
	[0x001e, "X448"],
	[0x11eb, "SecP256r1MLKEM768"],
	[0x11ec, "X25519MLKEM768"],
	[0x11ed, "SecP384r1MLKEM1024"],
	[0x6399, "X25519Kyber768Draft00"],
]);

const STANDARD_HYBRID_GROUPS = new Set(["X25519MLKEM768", "SecP256r1MLKEM768", "SecP384r1MLKEM1024"]);
const CLASSICAL_OR_DRAFT_GROUPS = new Set([
	"secp256r1",
	"secp384r1",
	"secp521r1",
	"X25519",
	"X448",
	"X25519Kyber768Draft00",
]);

function groupName(id) {
	return NAMED_GROUPS.get(id) ?? `0x${id.toString(16).padStart(4, "0")}`;
}

/** Parse key_share (0x0033) and supported_groups (0x000a) from the first TLS ClientHello record. */
function parseClientHello(buf) {
	if (buf.length < 5 || buf[0] !== 0x16) return { error: "first record is not a TLS handshake" };
	const recordLen = buf.readUInt16BE(3);
	if (buf.length < 5 + recordLen || recordLen < 4) return { error: "incomplete TLS handshake record" };
	const body = buf.subarray(5, 5 + recordLen);
	if (body[0] !== 0x01) return { error: "first handshake message is not ClientHello" };
	const helloLen = (body[1] << 16) | (body[2] << 8) | body[3];
	if (body.length < 4 + helloLen) return { error: "incomplete ClientHello payload" };
	let pos = 4 + 2 + 32; // handshake header + legacy_version + random
	if (pos >= 4 + helloLen) return { error: "truncated ClientHello before session_id" };
	const sessionIdLen = body[pos];
	pos += 1 + sessionIdLen;
	if (pos + 2 > 4 + helloLen) return { error: "truncated ClientHello before cipher_suites" };
	const cipherLen = body.readUInt16BE(pos);
	pos += 2 + cipherLen;
	if (pos + 1 > 4 + helloLen) return { error: "truncated ClientHello before compression_methods" };
	const compLen = body[pos];
	pos += 1 + compLen;
	if (pos + 2 > 4 + helloLen) return { error: "ClientHello carries no extensions" };
	const extTotal = body.readUInt16BE(pos);
	pos += 2;
	const extEnd = Math.min(pos + extTotal, 4 + helloLen);

	const keyShares = [];
	const supportedGroups = [];
	while (pos + 4 <= extEnd) {
		const extType = body.readUInt16BE(pos);
		const extLen = body.readUInt16BE(pos + 2);
		pos += 4;
		if (pos + extLen > extEnd) break;
		const ext = body.subarray(pos, pos + extLen);
		pos += extLen;
		if (extType === 0x0033 && ext.length >= 2) {
			const listLen = ext.readUInt16BE(0);
			let p = 2;
			const end = Math.min(2 + listLen, ext.length);
			while (p + 4 <= end) {
				const group = ext.readUInt16BE(p);
				const kexLen = ext.readUInt16BE(p + 2);
				p += 4 + kexLen;
				if (p > end) break;
				keyShares.push({ id: `0x${group.toString(16).padStart(4, "0")}`, name: groupName(group), bytes: kexLen });
			}
		} else if (extType === 0x000a && ext.length >= 2) {
			const listLen = ext.readUInt16BE(0);
			let p = 2;
			const end = Math.min(2 + listLen, ext.length);
			while (p + 2 <= end) {
				const group = ext.readUInt16BE(p);
				p += 2;
				supportedGroups.push(groupName(group));
			}
		}
	}
	return { keyShares, supportedGroups };
}

function checkCryptoPrimitives() {
	let mlKem768 = false;
	let mlDsa65 = false;
	try {
		if (typeof crypto.encapsulate === "function" && typeof crypto.decapsulate === "function") {
			const kp = crypto.generateKeyPairSync("ml-kem-768");
			const enc = crypto.encapsulate(kp.publicKey);
			const dec = crypto.decapsulate(kp.privateKey, enc.ciphertext);
			mlKem768 = enc.sharedKey.equals(dec);
		}
	} catch {
		mlKem768 = false;
	}
	try {
		const kp = crypto.generateKeyPairSync("ml-dsa-65");
		const msg = Buffer.from("probe");
		const sig = crypto.sign(null, msg, kp.privateKey);
		mlDsa65 = crypto.verify(null, msg, kp.publicKey, sig);
	} catch {
		mlDsa65 = false;
	}
	return { mlKem768, mlDsa65 };
}

async function probeSelf(timeoutMs) {
	const chunks = [];
	let total = 0;
	let settled = false;

	const raw = await new Promise((resolve, reject) => {
		const server = net.createServer((socket) => {
			socket.on("data", (chunk) => {
				if (settled) return;
				total += chunk.length;
				if (total > MAX_CLIENT_HELLO_BYTES) {
					settled = true;
					socket.destroy();
					server.close();
					reject(new Error("ClientHello exceeded byte cap"));
					return;
				}
				chunks.push(chunk);
				const buf = Buffer.concat(chunks, total);
				if (buf.length >= 5) {
					const needed = 5 + buf.readUInt16BE(3);
					if (buf.length >= needed) {
						settled = true;
						socket.destroy();
						server.close();
						resolve(buf);
					}
				}
			});
			socket.on("error", () => {});
		});

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			server.close();
			reject(new Error(`loopback ClientHello capture timed out after ${timeoutMs}ms`));
		}, timeoutMs);

		server.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(err);
		});

		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			const client = tls.connect({
				host: "127.0.0.1",
				port,
				servername: "localhost",
				rejectUnauthorized: false,
			});
			client.on("error", () => {});
			server.once("close", () => {
				clearTimeout(timer);
				client.destroy();
			});
		});
	});

	const parsed = parseClientHello(raw);
	const primitives = checkCryptoPrimitives();
	if (parsed.error) {
		return {
			mode: "self",
			node: process.version,
			openssl: process.versions.openssl ?? "unknown",
			verdict: "unknown",
			reason: parsed.error,
			cryptoPrimitives: primitives,
		};
	}
	const firstKeyShare = parsed.keyShares[0]?.name ?? null;
	let verdict = "unknown";
	let reason = "no recognizable first key_share group";
	if (firstKeyShare !== null && STANDARD_HYBRID_GROUPS.has(firstKeyShare)) {
		verdict = "verified";
		reason = `first key_share offers standard hybrid group ${firstKeyShare}`;
	} else if (firstKeyShare !== null && CLASSICAL_OR_DRAFT_GROUPS.has(firstKeyShare)) {
		verdict = "needs-work";
		reason = `first key_share offers ${firstKeyShare}, not a standard hybrid ML-KEM group`;
	} else if (firstKeyShare !== null) {
		reason = `unrecognized first key_share group ${firstKeyShare}`;
	}
	return {
		mode: "self",
		node: process.version,
		openssl: process.versions.openssl ?? "unknown",
		firstKeyShare,
		keyShares: parsed.keyShares,
		supportedGroups: parsed.supportedGroups,
		cryptoPrimitives: primitives,
		verdict,
		reason,
	};
}

function parseHostTarget(raw) {
	const trimmed = raw.trim();
	if (!trimmed || /[\s/?#@]/u.test(trimmed)) throw new Error(`invalid host target: ${raw}`);
	const url = new URL(`https://${trimmed}`);
	const host = url.hostname.replace(/^\[|\]$/gu, "");
	const port = url.port ? Number(url.port) : 443;
	if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid host target: ${raw}`);
	return { host, port };
}

function isTlsHandshakeRefusal(err) {
	const code = String(err?.code ?? "");
	const msg = String(err?.message ?? "");
	return (
		/ERR_SSL_TLSV1_ALERT_|ERR_SSL_SSLV3_ALERT_|ERR_SSL_UNSUPPORTED_PROTOCOL/u.test(code) ||
		/handshake failure|illegal parameter|protocol version|inappropriate fallback|no shared cipher|unsupported/iu.test(msg)
	);
}

function singleHandshake(host, port, options, timeoutMs) {
	return new Promise((resolve) => {
		let done = false;
		const finish = (result) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};
		const socket = tls.connect(
			{
				host,
				port,
				servername: net.isIP(host) ? undefined : host,
				rejectUnauthorized: options.rejectUnauthorized ?? true,
				...(options.ecdhCurve ? { ecdhCurve: options.ecdhCurve } : {}),
				...(options.minVersion ? { minVersion: options.minVersion } : {}),
			},
			() => {
				const ephemeral = socket.getEphemeralKeyInfo?.() ?? null;
				const group = ephemeral && typeof ephemeral === "object" && "name" in ephemeral ? String(ephemeral.name) : null;
				finish({
					ok: true,
					protocol: socket.getProtocol() ?? null,
					cipher: socket.getCipher()?.name ?? null,
					group,
				});
			},
		);
		const timer = setTimeout(() => {
			finish({ ok: false, kind: "timeout", error: `timed out after ${timeoutMs}ms` });
		}, timeoutMs);
		socket.on("error", (err) => {
			finish({
				ok: false,
				kind: isTlsHandshakeRefusal(err) ? "tls-refusal" : "transport-error",
				code: err?.code ?? null,
				error: (err instanceof Error ? err.message : String(err)).trim(),
			});
		});
	});
}

async function probeHost(target, timeoutMs, insecure) {
	const { host, port } = parseHostTarget(target);
	const common = { rejectUnauthorized: !insecure };
	const control = await singleHandshake(host, port, { ...common, ecdhCurve: "X25519:P-256" }, timeoutMs);
	if (!control.ok) {
		return {
			mode: "host",
			host,
			port,
			control,
			verdict: "unknown",
			reason: `control handshake failed (${control.error}); cannot judge hybrid support`,
		};
	}
	const hybridOnly = await singleHandshake(
		host,
		port,
		{ ...common, ecdhCurve: "X25519MLKEM768", minVersion: "TLSv1.3" },
		timeoutMs,
	);
	const defaultOffer = await singleHandshake(host, port, common, timeoutMs);

	let verdict = "unknown";
	let reason = "inconclusive handshake outcome";
	if (hybridOnly.ok) {
		if (defaultOffer.ok && defaultOffer.group !== null && STANDARD_HYBRID_GROUPS.has(defaultOffer.group)) {
			verdict = "verified";
			reason = `accepted hybrid-only offer and negotiated ${defaultOffer.group} by default`;
		} else if (defaultOffer.ok && defaultOffer.group !== null && CLASSICAL_OR_DRAFT_GROUPS.has(defaultOffer.group)) {
			verdict = "needs-work";
			reason = `accepted hybrid-only offer, but default handshake negotiated ${defaultOffer.group}`;
		} else {
			reason = `hybrid-only succeeded, but default handshake group was inconclusive (${defaultOffer.group ?? defaultOffer.error ?? "none"})`;
		}
	} else if (hybridOnly.kind === "tls-refusal") {
		verdict = "vendor-owned";
		reason = `control succeeded (${control.protocol} ${control.group ?? "unknown"}), hybrid-only cleanly refused (${hybridOnly.error})`;
	} else {
		reason = `hybrid-only probe ended without a clean TLS refusal (${hybridOnly.kind}: ${hybridOnly.error})`;
	}
	return { mode: "host", host, port, control, hybridOnly, defaultOffer, verdict, reason };
}

async function main() {
	const { values } = parseArgs({
		options: {
			self: { type: "boolean", default: false },
			host: { type: "string" },
			timeout: { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
			insecure: { type: "boolean", default: false },
		},
	});
	const timeoutMs = Number(values.timeout);
	if (!Number.isFinite(timeoutMs) || timeoutMs < 200 || timeoutMs > 30_000) {
		throw new Error("--timeout must be between 200 and 30000 ms");
	}
	if (!values.self && !values.host) {
		process.stdout.write(`${JSON.stringify(await probeSelf(timeoutMs), null, 2)}\n`);
		return;
	}
	const results = [];
	if (values.self) results.push(await probeSelf(timeoutMs));
	if (values.host) results.push(await probeHost(values.host, timeoutMs, values.insecure));
	process.stdout.write(`${JSON.stringify(results.length === 1 ? results[0] : results, null, 2)}\n`);
}

main().catch((err) => {
	process.stderr.write(`tls-probe: ${err instanceof Error ? err.message : String(err)}\n`);
	process.exitCode = 1;
});
