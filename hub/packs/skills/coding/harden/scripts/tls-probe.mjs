#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Read-only TLS key-share and post-quantum primitive probe using Node builtins only.
 *
 *   node tls-probe.mjs --self                 inspect this Node runtime's first ClientHello key_share on loopback
 *   node tls-probe.mjs --host <host[:port]>   probe one explicitly named host (control, hybrid-only, default)
 *
 * Sends no credentials and no application-layer request. Reports wire facts only:
 * `verified`, `needs-work`, `hybrid-refused` (operator context decides vendor vs owned),
 * or `unknown`. Any inconclusive or contradictory transport/TLS outcome returns `unknown`.
 * Usage errors exit 2 with fixed messages (never echoing raw argv or URLs).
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
	[0x0100, "ffdhe2048"],
	[0x0101, "ffdhe3072"],
	[0x0102, "ffdhe4096"],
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

/** Specific peer TLS alerts indicating key-exchange/protocol refusal (excludes INTERNAL_ERROR, UNKNOWN_CA, etc.). */
const PEER_REFUSAL_CODES = new Set([
	"ERR_SSL_TLSV1_ALERT_HANDSHAKE_FAILURE",
	"ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION",
	"ERR_SSL_TLSV1_ALERT_ILLEGAL_PARAMETER",
	"ERR_SSL_TLSV1_ALERT_INAPPROPRIATE_FALLBACK",
	"ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE",
	"ERR_SSL_SSLV3_ALERT_ILLEGAL_PARAMETER",
]);

const PEER_REFUSAL_ALERT_RE =
	/(?:ssl\/tls|tlsv1|sslv3) alert (?:handshake failure|protocol version|illegal parameter|inappropriate fallback)/iu;

class UsageError extends Error {
	constructor(message) {
		super(message);
		this.name = "UsageError";
	}
}

function groupName(id) {
	return NAMED_GROUPS.get(id) ?? `0x${id.toString(16).padStart(4, "0")}`;
}

/** Return a bounded, sanitized diagnostic token/summary without raw URLs or control characters. */
function safeErrorSummary(err) {
	const code = typeof err?.code === "string" && /^[A-Z0-9_]{1,64}$/u.test(err.code) ? err.code : null;
	const msg = typeof err?.message === "string" ? err.message : "";
	const alert = PEER_REFUSAL_ALERT_RE.exec(msg)?.[0]?.toLowerCase() ?? null;
	if (code && alert) return `${code} (${alert})`;
	if (code) return code;
	if (alert) return alert;
	return "tls/transport error";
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
	const primitives = checkCryptoPrimitives();
	const capture = await new Promise((resolve) => {
		const chunks = [];
		const accepted = new Set();
		let total = 0;
		let settled = false;
		let client = null;
		let timer = null;

		const settle = (outcome) => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			if (client !== null) client.destroy();
			for (const sock of accepted) sock.destroy();
			accepted.clear();
			try {
				server.close();
			} catch {
				// Listener may never have opened if server.listen threw synchronously.
			}
			server.unref();
			resolve(outcome);
		};

		const server = net.createServer((socket) => {
			accepted.add(socket);
			socket.on("close", () => accepted.delete(socket));
			socket.on("error", () => {});
			socket.on("data", (chunk) => {
				if (settled) return;
				total += chunk.length;
				if (total > MAX_CLIENT_HELLO_BYTES) {
					settle({ ok: false, reason: "ClientHello exceeded byte cap" });
					return;
				}
				chunks.push(chunk);
				const buf = Buffer.concat(chunks, total);
				if (buf.length >= 5) {
					const needed = 5 + buf.readUInt16BE(3);
					if (buf.length >= needed) settle({ ok: true, buf });
				}
			});
		});

		timer = setTimeout(() => {
			settle({ ok: false, reason: `loopback ClientHello capture timed out after ${timeoutMs}ms` });
		}, timeoutMs);
		timer.unref();

		server.on("error", (err) => {
			settle({ ok: false, reason: `loopback listener unavailable (${safeErrorSummary(err)})` });
		});

		try {
			server.listen(0, "127.0.0.1", () => {
				if (settled) return;
				const addr = server.address();
				const port = typeof addr === "object" && addr ? addr.port : 0;
				try {
					client = tls.connect({
						host: "127.0.0.1",
						port,
						servername: "localhost",
						rejectUnauthorized: false,
					});
				} catch (err) {
					settle({ ok: false, reason: `loopback client setup failed (${safeErrorSummary(err)})` });
					return;
				}
				client.on("error", (err) => {
					if (!settled) settle({ ok: false, reason: `loopback client failed (${safeErrorSummary(err)})` });
				});
			});
		} catch (err) {
			settle({ ok: false, reason: `loopback listener setup failed (${safeErrorSummary(err)})` });
		}
	});

	if (!capture.ok) {
		return {
			mode: "self",
			node: process.version,
			openssl: process.versions.openssl ?? "unknown",
			cryptoPrimitives: primitives,
			verdict: "unknown",
			reason: capture.reason,
		};
	}

	const parsed = parseClientHello(capture.buf);
	if (parsed.error) {
		return {
			mode: "self",
			node: process.version,
			openssl: process.versions.openssl ?? "unknown",
			cryptoPrimitives: primitives,
			verdict: "unknown",
			reason: parsed.error,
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
	const invalid = () =>
		new UsageError("invalid --host value; expected hostname or hostname:port without scheme, userinfo, path, or query");
	if (!trimmed || /[\s/?#@]/u.test(trimmed) || trimmed.includes("://")) throw invalid();
	let url;
	try {
		url = new URL(`https://${trimmed}`);
	} catch {
		throw invalid();
	}
	if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw invalid();
	const host = url.hostname.replace(/^\[|\]$/gu, "");
	const port = url.port ? Number(url.port) : 443;
	if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw invalid();
	return { host, port };
}

function isSpecificPeerHybridRefusal(err) {
	const code = typeof err?.code === "string" ? err.code : "";
	const msg = typeof err?.message === "string" ? err.message : "";
	return PEER_REFUSAL_CODES.has(code) || PEER_REFUSAL_ALERT_RE.test(msg);
}

function singleHandshake(host, port, options, timeoutMs) {
	return new Promise((resolve) => {
		let done = false;
		let socket = null;
		let timer = null;
		const finish = (result) => {
			if (done) return;
			done = true;
			if (timer !== null) clearTimeout(timer);
			if (socket !== null) socket.destroy();
			resolve(result);
		};
		try {
			socket = tls.connect(
				{
					host,
					port,
					servername: net.isIP(host) ? undefined : host,
					rejectUnauthorized: true,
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
		} catch (err) {
			finish({ ok: false, kind: "local-error", error: safeErrorSummary(err) });
			return;
		}
		timer = setTimeout(() => {
			finish({ ok: false, kind: "timeout", error: `timed out after ${timeoutMs}ms` });
		}, timeoutMs);
		timer.unref();
		socket.on("error", (err) => {
			finish({
				ok: false,
				kind: isSpecificPeerHybridRefusal(err) ? "tls-refusal" : "transport-error",
				error: safeErrorSummary(err),
			});
		});
	});
}

async function probeHost({ host, port }, timeoutMs) {
	const control = await singleHandshake(host, port, { ecdhCurve: "X25519:P-256" }, timeoutMs);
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
		{ ecdhCurve: "X25519MLKEM768", minVersion: "TLSv1.3" },
		timeoutMs,
	);
	const defaultOffer = await singleHandshake(host, port, {}, timeoutMs);

	let verdict = "unknown";
	let reason = "inconclusive or contradictory handshake outcomes";
	if (hybridOnly.ok) {
		if (defaultOffer.ok && defaultOffer.group !== null && STANDARD_HYBRID_GROUPS.has(defaultOffer.group)) {
			verdict = "verified";
			reason = `accepted hybrid-only offer and negotiated ${defaultOffer.group} by default`;
		} else if (defaultOffer.ok && defaultOffer.group !== null && CLASSICAL_OR_DRAFT_GROUPS.has(defaultOffer.group)) {
			verdict = "needs-work";
			reason = `accepted hybrid-only offer, but default handshake negotiated ${defaultOffer.group}`;
		} else {
			reason = `hybrid-only succeeded, but default handshake was inconclusive (${defaultOffer.group ?? defaultOffer.error ?? "none"})`;
		}
	} else if (hybridOnly.kind === "tls-refusal") {
		if (defaultOffer.ok && defaultOffer.group !== null && CLASSICAL_OR_DRAFT_GROUPS.has(defaultOffer.group)) {
			verdict = "hybrid-refused";
			reason = `control (${control.protocol} ${control.group ?? "unknown"}) and default (${defaultOffer.group}) succeeded; hybrid-only refused with peer TLS alert (${hybridOnly.error})`;
		} else {
			reason = `hybrid-only received TLS alert (${hybridOnly.error}), but default offer was inconclusive or contradictory (${defaultOffer.group ?? defaultOffer.error ?? "none"})`;
		}
	} else {
		reason = `hybrid-only probe ended without a specific peer TLS refusal (${hybridOnly.kind}: ${hybridOnly.error})`;
	}
	return { mode: "host", host, port, control, hybridOnly, defaultOffer, verdict, reason };
}

async function main() {
	let values;
	try {
		({ values } = parseArgs({
			options: {
				self: { type: "boolean", default: false },
				host: { type: "string" },
				timeout: { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
			},
			strict: true,
			allowPositionals: false,
		}));
	} catch {
		throw new UsageError("usage: tls-probe.mjs [--self] [--host <host[:port]>] [--timeout <ms>]");
	}
	const timeoutMs = Number(values.timeout);
	if (!Number.isFinite(timeoutMs) || timeoutMs < 200 || timeoutMs > 30_000) {
		throw new UsageError("--timeout must be a number between 200 and 30000 ms");
	}
	const hasHost = values.host !== undefined;
	const hostTarget = hasHost ? parseHostTarget(values.host) : null;
	const runSelf = values.self || !hasHost;
	const results = [];
	if (runSelf) results.push(await probeSelf(timeoutMs));
	if (hostTarget !== null) results.push(await probeHost(hostTarget, timeoutMs));
	process.stdout.write(`${JSON.stringify(results.length === 1 ? results[0] : results, null, 2)}\n`);
}

main().catch((err) => {
	if (err instanceof UsageError) {
		process.stderr.write(`tls-probe: ${err.message}\n`);
		process.exitCode = 2;
		return;
	}
	process.stderr.write(`tls-probe: probe failed (${safeErrorSummary(err)})\n`);
	process.exitCode = 1;
});
