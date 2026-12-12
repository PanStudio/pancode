// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Local trust verification, connection constraints, and lane policy engine for
 * PanTerm remote tabs (Phase 2).
 *
 * Security invariants:
 * - Decisions come only from fresh local evidence: effective OpenSSH config
 *   (`ssh -G`), local `known_hosts` host-key fingerprints (`ssh-keygen -F`),
 *   local address resolution, fresh local Tailscale state, and locally
 *   authorized autonomy settings. Never from discovery aliases, IP ranges,
 *   project overrides, or remote-reported claims.
 * - Never reads private keys, collects credentials, or modifies `known_hosts`
 *   or machine trust (`UpdateHostKeys=no`, `StrictHostKeyChecking=yes`).
 * - Never persists or mirrors native PanTerm consent grants. Native PanTerm
 *   owns Deny default, Allow once, and Allow this machine for this window run.
 */

import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { runCommandVector } from "../../core/safe-exec.js";
import { isSafeId } from "../../core/safe-id.js";
import {
	readTailscalePeerSnapshot,
	type TailscalePeerRecord,
	type TailscalePeerSnapshot,
	type TailscalePeerSnapshotResult,
} from "../../core/tailscale.js";
import { type AutonomyLevel, isAutonomyLevel, yoloConfinementPinned } from "../autonomy/autonomy.js";
import { hasControlChars } from "../herdr/remote-tab-host.js";
import type { PantermSplitDirection } from "./control-types.js";
import type { RemoteTabSshEndpoint } from "./remote-tab.js";

const FLEET_HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const PEER_DIGEST_RE = /^rtpeer1:[0-9a-f]{64}$/u;
const SSH_KEY_TYPE_RE = /^[A-Za-z0-9@._+-]+$/u;
const BASE64_KEY_RE = /^[A-Za-z0-9+/]+={0,2}$/u;
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]/u;

const DEFAULT_SSH_CONNECT_TIMEOUT_SEC = 10;
const DEFAULT_SSH_SERVER_ALIVE_INTERVAL_SEC = 15;
const DEFAULT_SSH_SERVER_ALIVE_COUNT_MAX = 3;
const DEFAULT_SSH_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_DNS_TIMEOUT_MS = 2_500;
const DEFAULT_TAILSCALE_TIMEOUT_MS = 2_500;
const DEFAULT_MAX_VERIFICATION_AGE_MS = 60_000;
const MAX_CWD_BYTES = 4_096;
const MAX_TOKEN_BYTES = 256;
const MAX_SEND_TEXT_BYTES = 65_536;

export type RemoteTabTrustClass = "tailnet" | "outside";
export type RemoteTabLanePolicy = "tailnet-yolo" | "normal" | "outside";
export type RemoteTabEndpointSource = "user-settings" | "project-override" | "unregistered" | "remote-claim";

/** Minimal wire/persisted peer identity (`id` and opaque `peer` digest). */
export interface RemoteTabPeerBinding {
	readonly fleetId: string;
	readonly peer: string;
}

export interface VerifiedTailnetPeer {
	readonly nodeId: string;
	readonly publicKey: string;
	readonly dnsName: string | null;
	readonly tailnetName: string | null;
	readonly matchedIp: string;
	readonly tailscaleIps: readonly string[];
}

/**
 * Locked OpenSSH connection constraints produced by local verification.
 * Apply these to both control (`-T`) and viewer (`-tt`) legs so both actual
 * connections reach the same verified host with strict host-key verification.
 */
export interface RemoteTabConnectionConstraints {
	readonly sshOptions: readonly string[];
	readonly destination: string;
	readonly resolvedHostname: string;
	readonly dialAddress: string | null;
	readonly port: number;
	readonly user: string;
	readonly proxyMode: "direct" | "proxy";
	readonly hostKeyAlias: string;
	readonly userKnownHostsFiles: readonly string[];
	readonly globalKnownHostsFiles: readonly string[];
	readonly connectTimeoutSec: number;
}

export interface VerifiedRemoteTabPeer extends RemoteTabPeerBinding {
	readonly trustClass: RemoteTabTrustClass;
	/** Plain explanation when `trustClass === "outside"`, or `null` when `"tailnet"`. */
	readonly outsideReason: string | null;
	/** Monotonic timestamp (`performance.now()`) when fresh local evidence was captured. */
	readonly verifiedAtMonotonicMs: number;
	/** Wall-clock ISO timestamp when verification completed. */
	readonly verifiedAtIso: string;
	/** Sorted non-secret SHA256 fingerprints of verified non-revoked SSH host keys. */
	readonly hostKeyFingerprints: readonly string[];
	/** Verified local Tailscale peer record, or `null` when `trustClass === "outside"`. */
	readonly tailnet: VerifiedTailnetPeer | null;
	/** Exact OpenSSH constraints to enforce on both control and viewer legs. */
	readonly connectionConstraints: RemoteTabConnectionConstraints;
}

export type RemoteTabVerificationErrorCode =
	| "invalid-endpoint"
	| "untrusted-endpoint-source"
	| "unregistered-host"
	| "project-override-refused"
	| "ssh-config-unavailable"
	| "unresolvable-destination"
	| "ambiguous-destination"
	| "missing-ssh-identity"
	| "ssh-identity-conflict"
	| "invalid-binding"
	| "verification-unavailable"
	| "identity-changed";

export type RemoteTabVerificationResult =
	| { readonly ok: true; readonly verified: VerifiedRemoteTabPeer }
	| {
			readonly ok: false;
			readonly code: RemoteTabVerificationErrorCode;
			readonly reason: string;
			readonly current?: VerifiedRemoteTabPeer;
			readonly changes?: readonly string[];
	  };

export interface VerifyRemoteTabEndpointOptions {
	/** Provenance of `endpoint`; anything other than `"user-settings"` is refused. */
	readonly endpointSource?: RemoteTabEndpointSource;
	/** User-level `readSettings().fleet.hosts`; when given, `endpoint` must match without overrides. */
	readonly registeredEndpoints?: readonly RemoteTabSshEndpoint[];
	/** Optional prior binding (`{ fleetId, peer }` or `VerifiedRemoteTabPeer`) to revalidate against. */
	readonly expectedBinding?: RemoteTabPeerBinding | VerifiedRemoteTabPeer;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}

export interface ConstrainedRemoteTabSshArgsOptions {
	readonly leg: "control" | "viewer";
	readonly remoteCommand: string;
	readonly connectTimeoutSec?: number;
	readonly serverAliveIntervalSec?: number;
	readonly serverAliveCountMax?: number;
}

export interface RemoteTabLocalAuthorization {
	readonly autonomy: AutonomyLevel;
	/** Local provenance only; never derived from a remote claim or untrusted boolean. */
	readonly source: "local-settings" | "local-session";
	/** Optional local autonomy ceiling; `"default"` caps yolo. */
	readonly ceiling?: AutonomyLevel;
	/** Local process env checked for `PANCODE_YOLO_CONFINEMENT` pin (defaults to `process.env`). */
	readonly env?: NodeJS.ProcessEnv;
}

export type RemoteTabDestination =
	| { readonly kind: "local" }
	| {
			readonly kind: "remote";
			readonly peer: VerifiedRemoteTabPeer;
			readonly expectedBinding?: RemoteTabPeerBinding | VerifiedRemoteTabPeer;
	  };

export type RemoteTabOwnedHandleTarget =
	| { readonly kind: "local" }
	| { readonly kind: "remote"; readonly fleetId: string; readonly peer: string };

export type RemoteTabLaneAction =
	| {
			readonly op: "open";
			readonly destination: RemoteTabDestination;
			readonly cwd?: string;
			readonly ticket?: string;
			readonly handle?: "";
	  }
	| {
			readonly op: "split";
			/** Empty string `""` splits self; non-empty must be an owned handle on the origin host. */
			readonly handle: string;
			readonly direction: PantermSplitDirection;
			readonly destination?: RemoteTabDestination;
			readonly cwd?: string;
			readonly ticket?: string;
	  }
	| {
			readonly op: "close";
			readonly handle: string;
			/** Optional freshly verified target peer when closing an owned cross-host handle. */
			readonly targetPeer?: VerifiedRemoteTabPeer;
	  }
	| {
			readonly op: "send";
			readonly handle: string;
			readonly text: string;
			/** Optional freshly verified target peer when sending to an owned cross-host handle. */
			readonly targetPeer?: VerifiedRemoteTabPeer;
	  };

export interface EvaluateRemoteTabLanePolicyInput {
	readonly origin: VerifiedRemoteTabPeer;
	readonly expectedOrigin?: RemoteTabPeerBinding | VerifiedRemoteTabPeer;
	readonly localAuth: RemoteTabLocalAuthorization;
	readonly action: RemoteTabLaneAction;
	/** Creator-owned lane handles; never widen with foreign panes or native grants. */
	readonly ownedHandles: ReadonlySet<string> | ReadonlyMap<string, RemoteTabOwnedHandleTarget>;
	/** Maximum verification age in ms (default 60_000); pass `null` to disable age checks. */
	readonly maxVerificationAgeMs?: number | null;
}

export type RemoteTabPolicyRefusalCode =
	| "invalid-origin"
	| "identity-changed"
	| "stale-verification"
	| "invalid-local-auth"
	| "unsupported-action"
	| "invalid-action-args"
	| "foreign-handle"
	| "split-host-mismatch"
	| "cross-host-denied"
	| "destination-not-in-tailnet"
	| "destination-identity-changed";

export type RemoteTabLanePolicyDecision =
	| {
			readonly ok: true;
			readonly policy: RemoteTabLanePolicy;
			readonly origin: RemoteTabPeerBinding;
			readonly destination: RemoteTabOwnedHandleTarget;
			readonly op: RemoteTabLaneAction["op"];
			readonly promptFree: boolean;
			/** True whenever ordinary PanCode admission must remain active (all non-yolo modes). */
			readonly preserveNormalAdmission: boolean;
			/** True when PanTerm owns native consent modal (Deny default / Allow once / Allow this machine). */
			readonly requiresNativeConsent: boolean;
			readonly deliveryMode: "fixed-launcher" | "detach-only" | "host-lease-only";
	  }
	| {
			readonly ok: false;
			readonly code: RemoteTabPolicyRefusalCode;
			readonly reason: string;
	  };

interface ParsedSshConfig {
	readonly hostname: string;
	readonly user: string;
	readonly port: number;
	readonly proxyJump: string;
	readonly proxyCommand: string;
	readonly hostKeyAlias: string | null;
	readonly userKnownHostsFiles: readonly string[];
	readonly globalKnownHostsFiles: readonly string[];
	readonly hasKnownHostsCommandOption: boolean;
	readonly addressFamily: "any" | "inet" | "inet6";
}

function isValidFleetHostId(id: string): boolean {
	return FLEET_HOST_ID_RE.test(id) && id.toLowerCase() !== "local";
}

function isValidPeerDigest(peer: string): boolean {
	return PEER_DIGEST_RE.test(peer);
}

function isValidPort(port: number): boolean {
	return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

function hasUnsafeTokenChars(value: string): boolean {
	return value.length === 0 || hasControlChars(value) || /\s/u.test(value);
}

function normalizeIpAddress(raw: string): { readonly ip: string; readonly family: 4 | 6 } | null {
	let candidate = raw.trim();
	if (candidate.startsWith("[") && candidate.endsWith("]")) {
		candidate = candidate.slice(1, -1);
	}
	if (candidate.length === 0 || candidate.includes("%")) return null;
	const family = isIP(candidate);
	if (family !== 4 && family !== 6) return null;
	try {
		const url = new URL(family === 6 ? `http://[${candidate}]/` : `http://${candidate}/`);
		const normalized = family === 6 ? url.hostname.slice(1, -1) : url.hostname;
		return isIP(normalized) === family ? { ip: normalized, family } : null;
	} catch {
		return null;
	}
}

function normalizeHostnameToken(raw: string): string {
	const trimmed = raw.trim();
	const ip = normalizeIpAddress(trimmed);
	if (ip !== null) return ip.ip;
	return trimmed.replace(/\.$/u, "").toLowerCase();
}

function validateEndpointShape(endpoint: RemoteTabSshEndpoint): string | null {
	if (!isValidFleetHostId(endpoint.id)) {
		return `invalid fleet host id '${endpoint.id}'`;
	}
	if (hasUnsafeTokenChars(endpoint.host) || endpoint.host.startsWith("-")) {
		return "ssh endpoint host must be non-empty without control characters, whitespace, or a leading dash";
	}
	if (endpoint.port !== undefined && !isValidPort(endpoint.port)) {
		return `ssh endpoint port must be an integer between 1 and 65535 (got ${endpoint.port})`;
	}
	if (endpoint.user !== undefined && (hasUnsafeTokenChars(endpoint.user) || endpoint.user.startsWith("-"))) {
		return "ssh endpoint user must be non-empty without control characters, whitespace, or a leading dash";
	}
	if (
		endpoint.identityFile !== undefined &&
		(endpoint.identityFile.length === 0 || hasControlChars(endpoint.identityFile))
	) {
		return "ssh endpoint identityFile must be non-empty without control characters";
	}
	if (
		endpoint.connectTimeoutSec !== undefined &&
		(!Number.isInteger(endpoint.connectTimeoutSec) || endpoint.connectTimeoutSec < 1 || endpoint.connectTimeoutSec > 300)
	) {
		return "ssh endpoint connectTimeoutSec must be an integer between 1 and 300";
	}
	return null;
}

function endpointsMatchRegistration(a: RemoteTabSshEndpoint, b: RemoteTabSshEndpoint): boolean {
	return (
		a.id === b.id &&
		a.host === b.host &&
		(a.user ?? undefined) === (b.user ?? undefined) &&
		(a.port ?? undefined) === (b.port ?? undefined) &&
		(a.identityFile ?? undefined) === (b.identityFile ?? undefined) &&
		(a.pancodeBinary ?? undefined) === (b.pancodeBinary ?? undefined)
	);
}

function splitSshConfigWords(raw: string): string[] {
	const words: string[] = [];
	for (const token of raw.match(/"[^"]*"|[^\s]+/gu) ?? []) {
		const unwrapped = token.startsWith('"') && token.endsWith('"') ? token.slice(1, -1) : token;
		if (unwrapped.length > 0) words.push(unwrapped);
	}
	return words;
}

function isReadableFile(filePath: string): boolean {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function expandKnownHostsFiles(rawTokens: readonly string[], homeDir: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawTokens) {
		const lower = raw.toLowerCase();
		if (lower === "none" || lower === "/dev/null" || lower === "nul" || hasControlChars(raw) || raw.includes('"')) {
			continue;
		}
		const expanded = raw === "~" ? homeDir : raw.startsWith("~/") ? join(homeDir, raw.slice(2)) : raw;
		if (expanded.length === 0 || hasControlChars(expanded) || expanded.includes('"') || seen.has(expanded)) continue;
		if (!isReadableFile(expanded)) continue;
		seen.add(expanded);
		out.push(expanded);
	}
	return out;
}

function parseSshGOutput(
	stdout: string,
	homeDir: string,
): { readonly ok: true; readonly config: ParsedSshConfig } | { readonly ok: false; readonly reason: string } {
	let hostname = "";
	let user = "";
	let port: number | null = null;
	let proxyJump = "none";
	let proxyCommand = "none";
	let hostKeyAlias: string | null = null;
	let userKnownHostsRaw: string[] = [];
	let globalKnownHostsRaw: string[] = [];
	let hasKnownHostsCommandOption = false;
	let addressFamily: "any" | "inet" | "inet6" = "any";

	for (const rawLine of stdout.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (line.length === 0) continue;
		const sep = line.indexOf(" ");
		if (sep <= 0) continue;
		const key = line.slice(0, sep).toLowerCase();
		const value = line.slice(sep + 1).trim();
		if (hasControlChars(value)) return { ok: false, reason: `ssh -G returned control characters in ${key}` };
		switch (key) {
			case "hostname":
				hostname = normalizeHostnameToken(value);
				break;
			case "user":
				user = value;
				break;
			case "port": {
				const parsed = Number(value);
				port = isValidPort(parsed) ? parsed : null;
				break;
			}
			case "proxyjump":
				proxyJump = value.length === 0 || value.toLowerCase() === "none" ? "none" : value;
				break;
			case "proxycommand":
				proxyCommand = value.length === 0 || value.toLowerCase() === "none" ? "none" : value;
				break;
			case "hostkeyalias":
				// OpenSSH uses an explicit HostKeyAlias verbatim (lowercased) without port wrapping.
				hostKeyAlias = value.length === 0 || value.toLowerCase() === "none" ? null : value.toLowerCase();
				break;
			case "userknownhostsfile":
				userKnownHostsRaw = splitSshConfigWords(value);
				break;
			case "globalknownhostsfile":
				globalKnownHostsRaw = splitSshConfigWords(value);
				break;
			case "knownhostscommand":
				hasKnownHostsCommandOption = true;
				break;
			case "addressfamily":
				if (value === "inet" || value === "inet6" || value === "any") addressFamily = value;
				break;
		}
	}

	if (hasUnsafeTokenChars(hostname) || hostname.startsWith("-")) {
		return { ok: false, reason: "ssh -G did not resolve a valid hostname" };
	}
	if (hasUnsafeTokenChars(user) || user.startsWith("-")) {
		return { ok: false, reason: "ssh -G did not resolve a valid user" };
	}
	if (port === null) {
		return { ok: false, reason: "ssh -G did not resolve a valid port" };
	}
	if (hostKeyAlias !== null && (hasUnsafeTokenChars(hostKeyAlias) || hostKeyAlias.startsWith("-"))) {
		return { ok: false, reason: "ssh -G resolved an invalid HostKeyAlias" };
	}

	return {
		ok: true,
		config: {
			hostname,
			user,
			port,
			proxyJump,
			proxyCommand,
			hostKeyAlias,
			userKnownHostsFiles: expandKnownHostsFiles(userKnownHostsRaw, homeDir),
			globalKnownHostsFiles: expandKnownHostsFiles(globalKnownHostsRaw, homeDir),
			hasKnownHostsCommandOption,
			addressFamily,
		},
	};
}

function formatKnownHostsLookupToken(host: string, port: number): string {
	return port === 22 ? host : `[${host}]:${port}`;
}

function formatKnownHostsOptionValue(files: readonly string[]): string {
	if (files.length === 0) return "none";
	return files.map((file) => (/\s/u.test(file) ? `"${file}"` : file)).join(" ");
}

function sshPublicKeySha256(base64Key: string): string | null {
	if (!BASE64_KEY_RE.test(base64Key) || base64Key.length % 4 !== 0) return null;
	const decoded = Buffer.from(base64Key, "base64");
	if (decoded.byteLength < 16) return null;
	// Round-trip check rejects malformed base64 payloads.
	if (decoded.toString("base64") !== base64Key) return null;
	return createHash("sha256").update(decoded).digest("base64").replace(/=+$/u, "");
}

function parseKnownHostsFingerprints(outputs: readonly string[]): string[] {
	const revoked = new Set<string>();
	const candidates: Array<{ readonly kind: "key" | "ca"; readonly keyType: string; readonly sha256: string }> = [];

	for (const output of outputs) {
		for (const rawLine of output.split(/\r?\n/u)) {
			const line = rawLine.trim();
			if (line.length === 0 || line.startsWith("#")) continue;
			const parts = line.split(/\s+/u);
			const first = parts[0];
			if (first === undefined) continue;
			if (first === "@revoked") {
				const keyData = parts[3];
				const sha256 = keyData !== undefined ? sshPublicKeySha256(keyData) : null;
				if (sha256 !== null) revoked.add(sha256);
				continue;
			}
			const isCa = first === "@cert-authority";
			if (!isCa && first.startsWith("@")) continue;
			const keyType = isCa ? parts[2] : parts[1];
			const keyData = isCa ? parts[3] : parts[2];
			if (keyType === undefined || keyData === undefined || !SSH_KEY_TYPE_RE.test(keyType)) continue;
			const sha256 = sshPublicKeySha256(keyData);
			if (sha256 === null) continue;
			candidates.push({ kind: isCa ? "ca" : "key", keyType, sha256 });
		}
	}

	const unique = new Set<string>();
	for (const entry of candidates) {
		if (revoked.has(entry.sha256)) continue;
		unique.add(`${entry.kind}:${entry.keyType}:SHA256:${entry.sha256}`);
	}
	return [...unique].sort();
}

async function resolveHostnameIps(
	hostname: string,
	addressFamily: "any" | "inet" | "inet6",
	signal: AbortSignal | undefined,
): Promise<readonly { readonly ip: string; readonly family: 4 | 6 }[]> {
	const literal = normalizeIpAddress(hostname);
	if (literal !== null) {
		if (addressFamily === "inet" && literal.family !== 4) return [];
		if (addressFamily === "inet6" && literal.family !== 6) return [];
		return [literal];
	}
	const family: 0 | 4 | 6 = addressFamily === "inet" ? 4 : addressFamily === "inet6" ? 6 : 0;

	let timer: ReturnType<typeof setTimeout> | null = null;
	let abortHandler: (() => void) | null = null;
	try {
		const rawIps = await new Promise<readonly string[]>((resolvePromise, rejectPromise) => {
			if (signal?.aborted) {
				rejectPromise(new Error("aborted"));
				return;
			}
			timer = setTimeout(() => rejectPromise(new Error("dns lookup timed out")), DEFAULT_DNS_TIMEOUT_MS);
			timer.unref?.();
			if (signal !== undefined) {
				abortHandler = () => rejectPromise(new Error("aborted"));
				signal.addEventListener("abort", abortHandler, { once: true });
			}
			lookup(hostname, { all: true, verbatim: true, ...(family !== 0 ? { family } : {}) })
				.then((records) => records.map((record) => record.address))
				.then(resolvePromise, rejectPromise);
		});
		const seen = new Set<string>();
		const out: Array<{ readonly ip: string; readonly family: 4 | 6 }> = [];
		for (const raw of rawIps) {
			const normalized = normalizeIpAddress(raw);
			if (normalized === null || seen.has(normalized.ip)) continue;
			if (addressFamily === "inet" && normalized.family !== 4) continue;
			if (addressFamily === "inet6" && normalized.family !== 6) continue;
			seen.add(normalized.ip);
			out.push(normalized);
		}
		return out;
	} catch {
		return [];
	} finally {
		if (timer !== null) clearTimeout(timer);
		if (signal !== undefined && abortHandler !== null) signal.removeEventListener("abort", abortHandler);
	}
}

function selectDeterministicIp(
	ips: readonly { readonly ip: string; readonly family: 4 | 6 }[],
	addressFamily: "any" | "inet" | "inet6",
): string | null {
	const ipv4s = ips
		.filter((entry) => entry.family === 4)
		.map((entry) => entry.ip)
		.sort();
	const ipv6s = ips
		.filter((entry) => entry.family === 6)
		.map((entry) => entry.ip)
		.sort();
	if (addressFamily === "inet") return ipv4s[0] ?? null;
	if (addressFamily === "inet6") return ipv6s[0] ?? null;
	return ipv4s[0] ?? ipv6s[0] ?? null;
}

type TransientTailnetGap =
	| { readonly kind: "tailscale-unavailable"; readonly reason: string }
	| {
			readonly kind: "peer-offline";
			readonly nodeId: string;
			readonly publicKey: string;
			readonly tailnetName: string | null;
			readonly reason: string;
	  };

type DestinationClassification =
	| {
			readonly ok: true;
			readonly dialAddress: string;
			readonly trustClass: RemoteTabTrustClass;
			readonly outsideReason: string | null;
			readonly tailnet: VerifiedTailnetPeer | null;
			readonly transientTailnetGap: TransientTailnetGap | null;
	  }
	| {
			readonly ok: false;
			readonly code: "unresolvable-destination" | "ambiguous-destination";
			readonly reason: string;
	  };

function classifyDirectDestination(
	resolvedIps: readonly { readonly ip: string; readonly family: 4 | 6 }[],
	addressFamily: "any" | "inet" | "inet6",
	tailscale: TailscalePeerSnapshotResult,
): DestinationClassification {
	if (resolvedIps.length === 0) {
		return { ok: false, code: "unresolvable-destination", reason: "Could not resolve SSH destination address." };
	}

	const classifyOutside = (
		outsideReason: string,
		transientTailnetGap: TransientTailnetGap | null = null,
	): DestinationClassification => {
		const ipv4Count = resolvedIps.filter((entry) => entry.family === 4).length;
		const ipv6Count = resolvedIps.filter((entry) => entry.family === 6).length;
		if (ipv4Count > 1 || ipv6Count > 1) {
			return {
				ok: false,
				code: "ambiguous-destination",
				reason: "Destination resolves to multiple addresses of the same family; pin an unambiguous host or IP.",
			};
		}
		const dialAddress = selectDeterministicIp(resolvedIps, addressFamily);
		if (dialAddress === null) {
			return { ok: false, code: "unresolvable-destination", reason: "No resolved address matches SSH AddressFamily." };
		}
		return { ok: true, dialAddress, trustClass: "outside", outsideReason, tailnet: null, transientTailnetGap };
	};

	if (!tailscale.ok) {
		const reason = `Tailscale peer state unavailable (${tailscale.reason}).`;
		return classifyOutside(reason, { kind: "tailscale-unavailable", reason });
	}

	const snapshot: TailscalePeerSnapshot = tailscale.snapshot;
	const peerByIp = new Map<string, TailscalePeerRecord[]>();
	for (const peer of snapshot.peers) {
		for (const rawIp of peer.tailscaleIps) {
			const normalized = normalizeIpAddress(rawIp);
			if (normalized === null) continue;
			const list = peerByIp.get(normalized.ip);
			if (list !== undefined) list.push(peer);
			else peerByIp.set(normalized.ip, [peer]);
		}
	}
	const selfIps = new Set(
		snapshot.self.tailscaleIps
			.map((rawIp) => normalizeIpAddress(rawIp)?.ip)
			.filter((ip): ip is string => ip !== undefined),
	);

	let singlePeer: TailscalePeerRecord | null = null;
	let multiplePeers = false;
	let unmatchedCount = 0;
	let matchedSelfCount = 0;

	for (const entry of resolvedIps) {
		if (selfIps.has(entry.ip)) {
			matchedSelfCount += 1;
			continue;
		}
		const hits = peerByIp.get(entry.ip) ?? [];
		if (hits.length > 1) {
			return {
				ok: false,
				code: "ambiguous-destination",
				reason: `Resolved address ${entry.ip} matches multiple Tailscale peers.`,
			};
		}
		const hit = hits[0];
		if (hit === undefined) {
			unmatchedCount += 1;
		} else if (singlePeer === null) {
			singlePeer = hit;
		} else if (singlePeer.id !== hit.id || singlePeer.publicKey !== hit.publicKey) {
			multiplePeers = true;
		}
	}

	if (multiplePeers || (singlePeer !== null && (unmatchedCount > 0 || matchedSelfCount > 0))) {
		return {
			ok: false,
			code: "ambiguous-destination",
			reason: "Destination resolves to mixed or multiple peers.",
		};
	}

	if (matchedSelfCount > 0 && unmatchedCount > 0) {
		return {
			ok: false,
			code: "ambiguous-destination",
			reason: "Destination resolves to both this host and another address.",
		};
	}

	if (matchedSelfCount > 0) {
		return classifyOutside("Destination resolves to this machine's own Tailscale address rather than a remote peer.");
	}

	if (singlePeer === null) {
		return classifyOutside("Resolved destination address does not belong to any peer in fresh local Tailscale state.");
	}

	const matchedPeer = singlePeer;
	const dialAddress = selectDeterministicIp(resolvedIps, addressFamily);
	if (dialAddress === null) {
		return { ok: false, code: "unresolvable-destination", reason: "No resolved address matches SSH AddressFamily." };
	}
	if (matchedPeer.shareeNode) {
		return {
			ok: true,
			dialAddress,
			trustClass: "outside",
			outsideReason: "Tailscale peer is an external shared node outside this tailnet.",
			tailnet: null,
			transientTailnetGap: null,
		};
	}
	if (matchedPeer.online !== true) {
		const reason = "Tailscale peer is not reported online in fresh local Tailscale state.";
		return {
			ok: true,
			dialAddress,
			trustClass: "outside",
			outsideReason: reason,
			tailnet: null,
			transientTailnetGap: {
				kind: "peer-offline",
				nodeId: matchedPeer.id,
				publicKey: matchedPeer.publicKey,
				tailnetName: snapshot.tailnetName,
				reason,
			},
		};
	}

	const normalizedPeerIps = matchedPeer.tailscaleIps
		.map((rawIp) => normalizeIpAddress(rawIp)?.ip)
		.filter((ip): ip is string => ip !== undefined)
		.sort();

	return {
		ok: true,
		dialAddress,
		trustClass: "tailnet",
		outsideReason: null,
		tailnet: {
			nodeId: matchedPeer.id,
			publicKey: matchedPeer.publicKey,
			dnsName: matchedPeer.dnsName,
			tailnetName: snapshot.tailnetName,
			matchedIp: dialAddress,
			tailscaleIps: normalizedPeerIps,
		},
		transientTailnetGap: null,
	};
}

function computePeerDigest(fields: {
	readonly fleetId: string;
	readonly resolvedHostname: string;
	readonly dialAddress: string | null;
	readonly port: number;
	readonly user: string;
	readonly proxyMode: "direct" | "proxy";
	readonly proxyJump: string;
	readonly proxyCommand: string;
	readonly hostKeyAlias: string;
	readonly hostKeyFingerprints: readonly string[];
	readonly trustClass: RemoteTabTrustClass;
	readonly tailnet: VerifiedTailnetPeer | null;
}): string {
	const canonical = JSON.stringify({
		v: 1,
		fleetId: fields.fleetId,
		resolvedHostname: fields.resolvedHostname,
		dialAddress: fields.dialAddress,
		port: fields.port,
		user: fields.user,
		proxyMode: fields.proxyMode,
		proxyJump: fields.proxyMode === "proxy" ? fields.proxyJump : "none",
		proxyCommand: fields.proxyMode === "proxy" ? fields.proxyCommand : "none",
		hostKeyAlias: fields.hostKeyAlias,
		hostKeyFingerprints: fields.hostKeyFingerprints,
		trustClass: fields.trustClass,
		tailnet:
			fields.tailnet !== null
				? {
						nodeId: fields.tailnet.nodeId,
						publicKey: fields.tailnet.publicKey,
						tailnetName: fields.tailnet.tailnetName,
					}
				: null,
	});
	return `rtpeer1:${createHash("sha256").update(canonical).digest("hex")}`;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function nonTailnetIdentityChanges(bound: VerifiedRemoteTabPeer, current: VerifiedRemoteTabPeer): string[] {
	const changes: string[] = [];
	if (bound.fleetId !== current.fleetId) changes.push("fleetId");
	if (bound.connectionConstraints.resolvedHostname !== current.connectionConstraints.resolvedHostname) {
		changes.push("resolvedHostname");
	}
	if (bound.connectionConstraints.dialAddress !== current.connectionConstraints.dialAddress) {
		changes.push("dialAddress");
	}
	if (bound.connectionConstraints.port !== current.connectionConstraints.port) changes.push("port");
	if (bound.connectionConstraints.user !== current.connectionConstraints.user) changes.push("user");
	if (bound.connectionConstraints.proxyMode !== current.connectionConstraints.proxyMode) changes.push("proxyMode");
	if (bound.connectionConstraints.hostKeyAlias !== current.connectionConstraints.hostKeyAlias) {
		changes.push("hostKeyAlias");
	}
	if (!stringArraysEqual(bound.hostKeyFingerprints, current.hostKeyFingerprints)) {
		changes.push("hostKeyFingerprints");
	}
	return changes;
}

function compareRemoteTabPeerIdentity(
	bound: RemoteTabPeerBinding | VerifiedRemoteTabPeer,
	current: VerifiedRemoteTabPeer,
):
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly code: "invalid-binding" | "identity-changed";
			readonly reason: string;
			readonly changes: readonly string[];
	  } {
	if (!isValidFleetHostId(bound.fleetId) || !isValidPeerDigest(bound.peer)) {
		return {
			ok: false,
			code: "invalid-binding",
			reason: "Bound remote-tab peer identity is missing or malformed.",
			changes: ["binding"],
		};
	}
	const changes: string[] = [];
	if (bound.fleetId !== current.fleetId) changes.push("fleetId");
	if (bound.peer !== current.peer) changes.push("peer");
	if ("connectionConstraints" in bound) {
		if (bound.trustClass !== current.trustClass) changes.push("trustClass");
		for (const field of nonTailnetIdentityChanges(bound, current)) {
			if (!changes.includes(field)) changes.push(field);
		}
		if (
			(bound.tailnet?.nodeId ?? null) !== (current.tailnet?.nodeId ?? null) ||
			(bound.tailnet?.publicKey ?? null) !== (current.tailnet?.publicKey ?? null)
		) {
			changes.push("tailnet");
		}
	}
	if (changes.length > 0) {
		return {
			ok: false,
			code: "identity-changed",
			reason: `Remote-tab peer identity changed (${changes.join(", ")}).`,
			changes,
		};
	}
	return { ok: true };
}

type KnownHostsLookupResult =
	| { readonly ok: true; readonly fingerprints: readonly string[] }
	| { readonly ok: false; readonly reason: string };

async function lookupKnownHostsInFiles(
	lookupToken: string,
	files: readonly string[],
	env: NodeJS.ProcessEnv,
	signal: AbortSignal | undefined,
): Promise<KnownHostsLookupResult> {
	const outputs: string[] = [];
	for (const filePath of files) {
		const result = await runCommandVector("ssh-keygen", ["-F", lookupToken, "-f", filePath], {
			timeoutMs: DEFAULT_SSH_PROBE_TIMEOUT_MS,
			killGraceMs: 200,
			maxOutputBytes: 256_000,
			baseEnv: env,
			...(signal !== undefined ? { signal } : {}),
		});
		if (result.timedOut || result.aborted || result.outputCapped || result.launched === false) {
			return { ok: false, reason: `ssh-keygen host-key lookup failed for ${filePath}` };
		}
		// ssh-keygen -F exits 0 when entries match and 1 when none match.
		if (result.exitCode === 0 && result.stdout.length > 0) {
			outputs.push(result.stdout);
		} else if (result.exitCode !== 0 && result.exitCode !== 1) {
			return { ok: false, reason: `ssh-keygen host-key lookup exited ${result.exitCode} for ${filePath}` };
		}
	}
	return { ok: true, fingerprints: parseKnownHostsFingerprints(outputs) };
}

/**
 * Verify a locally resolved SSH endpoint using fresh local evidence:
 * user-level registration, effective OpenSSH config (`ssh -G`), local address
 * resolution, fresh local Tailscale state, and strict `known_hosts` host-key
 * fingerprints. Returns a non-secret peer identity and exact locked OpenSSH
 * constraints for both control (`-T`) and viewer (`-tt`) legs.
 */
export async function verifyRemoteTabEndpoint(
	endpoint: RemoteTabSshEndpoint,
	options: VerifyRemoteTabEndpointOptions = {},
): Promise<RemoteTabVerificationResult> {
	const endpointSource = options.endpointSource ?? "user-settings";
	if (endpointSource !== "user-settings") {
		return {
			ok: false,
			code: "untrusted-endpoint-source",
			reason: `Refusing remote-tab endpoint from untrusted source '${endpointSource}'.`,
		};
	}

	const shapeError = validateEndpointShape(endpoint);
	if (shapeError !== null) {
		return { ok: false, code: "invalid-endpoint", reason: shapeError };
	}

	if (options.registeredEndpoints !== undefined) {
		const registered = options.registeredEndpoints.find((entry) => entry.id === endpoint.id);
		if (registered === undefined) {
			return {
				ok: false,
				code: "unregistered-host",
				reason: `Fleet host '${endpoint.id}' is not registered in user settings.`,
			};
		}
		if (!endpointsMatchRegistration(endpoint, registered)) {
			return {
				ok: false,
				code: "project-override-refused",
				reason: `Endpoint for '${endpoint.id}' does not match user-level fleet registration.`,
			};
		}
	}

	const env = options.env ?? process.env;
	const homeDir = env.HOME?.trim() || homedir();

	const sshGArgs: string[] = ["-G", "-o", "BatchMode=yes"];
	if (endpoint.port !== undefined) sshGArgs.push("-p", String(endpoint.port));
	if (endpoint.identityFile !== undefined) sshGArgs.push("-i", endpoint.identityFile);
	if (endpoint.user !== undefined) sshGArgs.push("-l", endpoint.user);
	sshGArgs.push("--", endpoint.host);

	const probeRes = await runCommandVector("ssh", sshGArgs, {
		timeoutMs: DEFAULT_SSH_PROBE_TIMEOUT_MS,
		killGraceMs: 200,
		maxOutputBytes: 256_000,
		baseEnv: env,
		...(options.signal !== undefined ? { signal: options.signal } : {}),
	});
	if (probeRes.exitCode !== 0 || probeRes.timedOut || probeRes.aborted || probeRes.outputCapped) {
		return {
			ok: false,
			code: "ssh-config-unavailable",
			reason: `Could not resolve local SSH configuration for '${endpoint.id}'.`,
		};
	}

	const parsedConfig = parseSshGOutput(probeRes.stdout, homeDir);
	if (!parsedConfig.ok) {
		return { ok: false, code: "ssh-config-unavailable", reason: parsedConfig.reason };
	}
	const sshConfig = parsedConfig.config;
	const knownHostsFiles = [...sshConfig.userKnownHostsFiles, ...sshConfig.globalKnownHostsFiles];
	if (knownHostsFiles.length === 0) {
		return {
			ok: false,
			code: "missing-ssh-identity",
			reason: "No readable local SSH known_hosts files are configured.",
		};
	}

	const isProxied = sshConfig.proxyJump !== "none" || sshConfig.proxyCommand !== "none";
	let dialAddress: string | null = null;
	let trustClass: RemoteTabTrustClass = "outside";
	let outsideReason: string | null = null;
	let tailnet: VerifiedTailnetPeer | null = null;
	let transientTailnetGap: TransientTailnetGap | null = null;

	if (isProxied) {
		outsideReason = "Indirect SSH path (ProxyJump or ProxyCommand) cannot be verified as a direct tailnet peer.";
	} else {
		const [resolvedIps, tailscale] = await Promise.all([
			resolveHostnameIps(sshConfig.hostname, sshConfig.addressFamily, options.signal),
			readTailscalePeerSnapshot({
				env,
				timeoutMs: DEFAULT_TAILSCALE_TIMEOUT_MS,
				...(options.signal !== undefined ? { signal: options.signal } : {}),
			}),
		]);
		const classified = classifyDirectDestination(resolvedIps, sshConfig.addressFamily, tailscale);
		if (!classified.ok) {
			return { ok: false, code: classified.code, reason: classified.reason };
		}
		dialAddress = classified.dialAddress;
		trustClass = classified.trustClass;
		outsideReason = classified.outsideReason;
		tailnet = classified.tailnet;
		transientTailnetGap = classified.transientTailnetGap;
	}

	// OpenSSH uses an explicit HostKeyAlias literally without port wrapping, and
	// formats nonstandard ports as [host]:port only when HostKeyAlias is unset.
	// Bind the exact lookup token into HostKeyAlias so preflight and both SSH legs
	// verify the identical known_hosts entry.
	const lookupKnownHostsToken = (token: string): Promise<KnownHostsLookupResult> =>
		lookupKnownHostsInFiles(token, knownHostsFiles, env, options.signal);

	let verifiedHostKeyAlias: string;
	let hostKeyFingerprints: readonly string[];

	if (sshConfig.hostKeyAlias !== null) {
		const lookupRes = await lookupKnownHostsToken(sshConfig.hostKeyAlias);
		if (!lookupRes.ok) {
			return { ok: false, code: "missing-ssh-identity", reason: lookupRes.reason };
		}
		if (lookupRes.fingerprints.length === 0) {
			return {
				ok: false,
				code: "missing-ssh-identity",
				reason: `No verified SSH host key found in known_hosts for '${sshConfig.hostKeyAlias}' (port ${sshConfig.port}).`,
			};
		}
		verifiedHostKeyAlias = sshConfig.hostKeyAlias;
		hostKeyFingerprints = lookupRes.fingerprints;
	} else {
		const primaryToken = formatKnownHostsLookupToken(sshConfig.hostname, sshConfig.port);
		const primaryLookup = await lookupKnownHostsToken(primaryToken);
		if (!primaryLookup.ok) {
			return { ok: false, code: "missing-ssh-identity", reason: primaryLookup.reason };
		}
		const secondaryToken =
			dialAddress !== null && dialAddress !== sshConfig.hostname
				? formatKnownHostsLookupToken(dialAddress, sshConfig.port)
				: null;
		const secondaryLookup = secondaryToken !== null ? await lookupKnownHostsToken(secondaryToken) : null;
		if (secondaryLookup !== null && !secondaryLookup.ok) {
			return { ok: false, code: "missing-ssh-identity", reason: secondaryLookup.reason };
		}

		const primaryKeys = primaryLookup.fingerprints;
		const secondaryKeys = secondaryLookup?.ok ? secondaryLookup.fingerprints : [];

		if (primaryKeys.length > 0 && secondaryKeys.length > 0) {
			const secondarySet = new Set(secondaryKeys);
			if (!primaryKeys.some((fp) => secondarySet.has(fp))) {
				return {
					ok: false,
					code: "ssh-identity-conflict",
					reason: `SSH known_hosts keys for '${sshConfig.hostname}' and resolved IP '${dialAddress}' do not match.`,
				};
			}
			verifiedHostKeyAlias = primaryToken;
			hostKeyFingerprints = primaryKeys;
		} else if (primaryKeys.length > 0) {
			verifiedHostKeyAlias = primaryToken;
			hostKeyFingerprints = primaryKeys;
		} else if (secondaryKeys.length > 0 && secondaryToken !== null) {
			verifiedHostKeyAlias = secondaryToken;
			hostKeyFingerprints = secondaryKeys;
		} else {
			return {
				ok: false,
				code: "missing-ssh-identity",
				reason: `No verified SSH host key found in known_hosts for '${sshConfig.hostname}' (port ${sshConfig.port}).`,
			};
		}
	}

	const proxyMode: "direct" | "proxy" = isProxied ? "proxy" : "direct";
	const sshOptions: string[] = [];
	if (endpoint.identityFile !== undefined) sshOptions.push("-i", endpoint.identityFile);
	sshOptions.push(
		"-o",
		"BatchMode=yes",
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		"UpdateHostKeys=no",
		"-o",
		"VerifyHostKeyDNS=no",
		"-o",
		"ControlMaster=no",
		"-o",
		"ControlPath=none",
		"-o",
		"ControlPersist=no",
		"-o",
		"ClearAllForwardings=yes",
		"-o",
		"ForwardAgent=no",
		"-o",
		"ForwardX11=no",
		"-o",
		`Port=${sshConfig.port}`,
		"-o",
		`User=${sshConfig.user}`,
		"-o",
		`HostKeyAlias=${verifiedHostKeyAlias}`,
		"-o",
		`UserKnownHostsFile=${formatKnownHostsOptionValue(sshConfig.userKnownHostsFiles)}`,
		"-o",
		`GlobalKnownHostsFile=${formatKnownHostsOptionValue(sshConfig.globalKnownHostsFiles)}`,
	);
	if (sshConfig.hasKnownHostsCommandOption) {
		sshOptions.push("-o", "KnownHostsCommand=none");
	}
	if (proxyMode === "direct" && dialAddress !== null) {
		sshOptions.push("-o", `Hostname=${dialAddress}`, "-o", "ProxyJump=none", "-o", "ProxyCommand=none");
	} else {
		sshOptions.push(
			"-o",
			`Hostname=${sshConfig.hostname}`,
			"-o",
			`ProxyJump=${sshConfig.proxyJump}`,
			"-o",
			`ProxyCommand=${sshConfig.proxyCommand}`,
		);
	}

	const peer = computePeerDigest({
		fleetId: endpoint.id,
		resolvedHostname: sshConfig.hostname,
		dialAddress,
		port: sshConfig.port,
		user: sshConfig.user,
		proxyMode,
		proxyJump: sshConfig.proxyJump,
		proxyCommand: sshConfig.proxyCommand,
		hostKeyAlias: verifiedHostKeyAlias,
		hostKeyFingerprints,
		trustClass,
		tailnet,
	});

	const verified: VerifiedRemoteTabPeer = {
		fleetId: endpoint.id,
		peer,
		trustClass,
		outsideReason,
		verifiedAtMonotonicMs: performance.now(),
		verifiedAtIso: new Date().toISOString(),
		hostKeyFingerprints,
		tailnet,
		connectionConstraints: {
			sshOptions,
			destination: endpoint.host,
			resolvedHostname: sshConfig.hostname,
			dialAddress,
			port: sshConfig.port,
			user: sshConfig.user,
			proxyMode,
			hostKeyAlias: verifiedHostKeyAlias,
			userKnownHostsFiles: sshConfig.userKnownHostsFiles,
			globalKnownHostsFiles: sshConfig.globalKnownHostsFiles,
			connectTimeoutSec: endpoint.connectTimeoutSec ?? DEFAULT_SSH_CONNECT_TIMEOUT_SEC,
		},
	};

	if (options.expectedBinding !== undefined) {
		const expected = options.expectedBinding;
		if (
			isValidFleetHostId(expected.fleetId) &&
			isValidPeerDigest(expected.peer) &&
			"connectionConstraints" in expected &&
			expected.trustClass === "tailnet" &&
			expected.tailnet !== null &&
			transientTailnetGap !== null &&
			nonTailnetIdentityChanges(expected, verified).length === 0 &&
			(transientTailnetGap.kind === "tailscale-unavailable" ||
				(transientTailnetGap.nodeId === expected.tailnet.nodeId &&
					transientTailnetGap.publicKey === expected.tailnet.publicKey &&
					transientTailnetGap.tailnetName === expected.tailnet.tailnetName))
		) {
			return {
				ok: false,
				code: "verification-unavailable",
				reason: `${transientTailnetGap.reason} Cannot confirm bound tailnet peer identity.`,
			};
		}
		const comparison = compareRemoteTabPeerIdentity(expected, verified);
		if (!comparison.ok) {
			return {
				ok: false,
				code: comparison.code,
				reason: comparison.reason,
				current: verified,
				changes: comparison.changes,
			};
		}
	}

	return { ok: true, verified };
}

/**
 * Re-verify an endpoint with fresh local evidence and require an exact match
 * against a previously bound peer identity before releasing saved targets,
 * reconnecting, or authorizing lane actions.
 */
export async function revalidateRemoteTabEndpoint(
	endpoint: RemoteTabSshEndpoint,
	bound: RemoteTabPeerBinding | VerifiedRemoteTabPeer,
	options: Omit<VerifyRemoteTabEndpointOptions, "expectedBinding"> = {},
): Promise<RemoteTabVerificationResult> {
	if (!isValidFleetHostId(bound.fleetId) || !isValidPeerDigest(bound.peer)) {
		return {
			ok: false,
			code: "invalid-binding",
			reason: "Cannot revalidate against an empty or malformed bound peer identity.",
		};
	}
	return verifyRemoteTabEndpoint(endpoint, { ...options, expectedBinding: bound });
}

/**
 * Build an OpenSSH argv for either the control (`-T`) or PTY viewer (`-tt`) leg
 * using the exact connection constraints captured during verification.
 */
export function buildConstrainedRemoteTabSshArgs(
	verified: VerifiedRemoteTabPeer,
	options: ConstrainedRemoteTabSshArgsOptions,
): string[] {
	const { connectionConstraints } = verified;
	const connectTimeout = options.connectTimeoutSec ?? connectionConstraints.connectTimeoutSec;
	const aliveInterval = options.serverAliveIntervalSec ?? DEFAULT_SSH_SERVER_ALIVE_INTERVAL_SEC;
	const aliveCount = options.serverAliveCountMax ?? DEFAULT_SSH_SERVER_ALIVE_COUNT_MAX;
	return [
		...connectionConstraints.sshOptions,
		"-o",
		`ConnectTimeout=${connectTimeout}`,
		"-o",
		`ServerAliveInterval=${aliveInterval}`,
		"-o",
		`ServerAliveCountMax=${aliveCount}`,
		options.leg === "viewer" ? "-tt" : "-T",
		"--",
		connectionConstraints.destination,
		options.remoteCommand,
	];
}

function isValidLocalAuthorization(localAuth: RemoteTabLocalAuthorization): boolean {
	if (!isAutonomyLevel(localAuth.autonomy)) return false;
	if (localAuth.source !== "local-settings" && localAuth.source !== "local-session") return false;
	if (localAuth.ceiling !== undefined && !isAutonomyLevel(localAuth.ceiling)) return false;
	return true;
}

function effectiveLocalYolo(localAuth: RemoteTabLocalAuthorization): boolean {
	if (!isValidLocalAuthorization(localAuth)) return false;
	if (localAuth.autonomy !== "yolo") return false;
	if (localAuth.ceiling === "default") return false;
	if (yoloConfinementPinned(localAuth.env)) return false;
	return true;
}

function isValidVerifiedPeerShape(peer: VerifiedRemoteTabPeer): boolean {
	if (!isValidFleetHostId(peer.fleetId) || !isValidPeerDigest(peer.peer)) return false;
	if (peer.hostKeyFingerprints.length === 0) return false;
	if (peer.trustClass !== "tailnet" && peer.trustClass !== "outside") return false;
	if (peer.trustClass === "tailnet" && peer.tailnet === null) return false;
	return true;
}

function checkVerificationFreshness(
	peer: VerifiedRemoteTabPeer,
	label: string,
	maxAgeMs: number | null,
	nowMs: number,
): string | null {
	if (maxAgeMs === null) return null;
	if (!Number.isFinite(peer.verifiedAtMonotonicMs)) return `${label} verification timestamp is invalid.`;
	const ageMs = nowMs - peer.verifiedAtMonotonicMs;
	if (ageMs < 0 || ageMs > maxAgeMs) {
		return `${label} verification is stale and must be refreshed from local evidence.`;
	}
	return null;
}

function validateCwdArg(cwd: string | undefined, isLocalDestination: boolean): string | null {
	if (cwd === undefined || cwd === "") return null;
	if (hasControlChars(cwd) || Buffer.byteLength(cwd, "utf8") > MAX_CWD_BYTES) {
		return "cwd must not contain control characters or exceed 4096 UTF-8 bytes";
	}
	if (isLocalDestination) {
		if (!isAbsolute(cwd) && !WINDOWS_ABS_PATH_RE.test(cwd)) {
			return "local cwd must be an absolute path";
		}
		return null;
	}
	if (!cwd.startsWith("/")) {
		return "remote cwd must be an absolute Linux path";
	}
	return null;
}

function validateTicketArg(ticket: string | undefined): string | null {
	if (ticket === undefined || ticket === "") return null;
	if (hasUnsafeTokenChars(ticket) || Buffer.byteLength(ticket, "utf8") > MAX_TOKEN_BYTES || !isSafeId(ticket)) {
		return "ticket must be a safe non-control identifier within 256 UTF-8 bytes";
	}
	return null;
}

function validateHandleArg(handle: string): string | null {
	if (hasUnsafeTokenChars(handle) || Buffer.byteLength(handle, "utf8") > MAX_TOKEN_BYTES) {
		return "handle must be a non-empty identifier without control characters or whitespace within 256 UTF-8 bytes";
	}
	return null;
}

function isOwnedHandle(
	ownedHandles: EvaluateRemoteTabLanePolicyInput["ownedHandles"],
	handle: string,
): { readonly owned: boolean; readonly target: RemoteTabOwnedHandleTarget | null } {
	if ("get" in ownedHandles) {
		const target = ownedHandles.get(handle);
		return target !== undefined ? { owned: true, target } : { owned: false, target: null };
	}
	return { owned: ownedHandles.has(handle), target: null };
}

function sameRemoteBinding(a: RemoteTabPeerBinding, b: RemoteTabPeerBinding): boolean {
	return a.fleetId === b.fleetId && a.peer === b.peer;
}

/**
 * Evaluate the lane policy (`tailnet-yolo`, `normal`, or `outside`) or return
 * an explicit refusal for one remote-tab lane action.
 *
 * Rules enforced:
 * - Missing or changed origin/destination identity is always refused.
 * - Only `open`, `split`, `close`, and `send` on creator-owned handles are admitted.
 * - `split` always stays on the originating host.
 * - `outside` SSH stays on the same machine and lane even in yolo.
 * - Only verified participating tailnet peers (and local opens) plus locally
 *   authorized yolo get prompt-free `tailnet-yolo`.
 * - Non-yolo preserves normal admission in both `normal` and `outside`.
 */
export function evaluateRemoteTabLanePolicy(input: EvaluateRemoteTabLanePolicyInput): RemoteTabLanePolicyDecision {
	const { origin, expectedOrigin, localAuth, action, ownedHandles } = input;
	if (!isValidVerifiedPeerShape(origin)) {
		return { ok: false, code: "invalid-origin", reason: "Origin peer is not backed by valid local SSH verification." };
	}
	if (expectedOrigin !== undefined) {
		const compared = compareRemoteTabPeerIdentity(expectedOrigin, origin);
		if (!compared.ok) {
			return {
				ok: false,
				code: compared.code === "invalid-binding" ? "invalid-origin" : "identity-changed",
				reason: compared.reason,
			};
		}
	}

	const nowMs = performance.now();
	const maxAgeMs =
		input.maxVerificationAgeMs === undefined ? DEFAULT_MAX_VERIFICATION_AGE_MS : input.maxVerificationAgeMs;
	const originAgeError = checkVerificationFreshness(origin, "Origin", maxAgeMs, nowMs);
	if (originAgeError !== null) {
		return { ok: false, code: "stale-verification", reason: originAgeError };
	}

	if (!isValidLocalAuthorization(localAuth)) {
		return {
			ok: false,
			code: "invalid-local-auth",
			reason: "Lane authorization requires a valid locally sourced autonomy mode.",
		};
	}

	const localYolo = effectiveLocalYolo(localAuth);
	const originBinding: RemoteTabPeerBinding = { fleetId: origin.fleetId, peer: origin.peer };
	const originTarget: RemoteTabOwnedHandleTarget = { kind: "remote", fleetId: origin.fleetId, peer: origin.peer };

	const finalizeForDestination = (
		op: RemoteTabLaneAction["op"],
		destination: RemoteTabOwnedHandleTarget,
		destinationPeer: VerifiedRemoteTabPeer | null,
		deliveryMode: "fixed-launcher" | "detach-only" | "host-lease-only",
	): RemoteTabLanePolicyDecision => {
		const isSameHost = destination.kind === "remote" && sameRemoteBinding(originBinding, destination);

		if (origin.trustClass === "outside") {
			if (!isSameHost) {
				return {
					ok: false,
					code: "cross-host-denied",
					reason: "Outside or unproven SSH peers may act only within their own lane on the same machine.",
				};
			}
			return {
				ok: true,
				policy: "outside",
				origin: originBinding,
				destination,
				op,
				promptFree: false,
				preserveNormalAdmission: !localYolo,
				requiresNativeConsent: true,
				deliveryMode,
			};
		}

		// Verified tailnet origin: cross-host remote targets must also be verified tailnet peers.
		if (destination.kind === "remote" && !isSameHost) {
			if (destinationPeer === null || destinationPeer.trustClass !== "tailnet") {
				return {
					ok: false,
					code: "destination-not-in-tailnet",
					reason: "Cross-host remote operations require a freshly verified participating tailnet destination peer.",
				};
			}
		}

		return {
			ok: true,
			policy: localYolo ? "tailnet-yolo" : "normal",
			origin: originBinding,
			destination,
			op,
			promptFree: localYolo,
			preserveNormalAdmission: !localYolo,
			requiresNativeConsent: false,
			deliveryMode,
		};
	};

	switch (action.op) {
		case "open": {
			if (action.handle !== undefined && action.handle !== "") {
				return { ok: false, code: "invalid-action-args", reason: "open requires an empty handle." };
			}
			const ticketErr = validateTicketArg(action.ticket);
			if (ticketErr !== null) return { ok: false, code: "invalid-action-args", reason: ticketErr };
			const cwdErr = validateCwdArg(action.cwd, action.destination.kind === "local");
			if (cwdErr !== null) return { ok: false, code: "invalid-action-args", reason: cwdErr };

			if (action.destination.kind === "local") {
				return finalizeForDestination("open", { kind: "local" }, null, "fixed-launcher");
			}
			const destPeer = action.destination.peer;
			if (!isValidVerifiedPeerShape(destPeer)) {
				return { ok: false, code: "invalid-action-args", reason: "Destination peer is not validly verified." };
			}
			const destAgeErr = checkVerificationFreshness(destPeer, "Destination", maxAgeMs, nowMs);
			if (destAgeErr !== null) return { ok: false, code: "stale-verification", reason: destAgeErr };
			if (action.destination.expectedBinding !== undefined) {
				const cmp = compareRemoteTabPeerIdentity(action.destination.expectedBinding, destPeer);
				if (!cmp.ok) {
					return { ok: false, code: "destination-identity-changed", reason: cmp.reason };
				}
			}
			return finalizeForDestination(
				"open",
				{ kind: "remote", fleetId: destPeer.fleetId, peer: destPeer.peer },
				destPeer,
				"fixed-launcher",
			);
		}

		case "split": {
			if (action.direction !== "right" && action.direction !== "down") {
				return { ok: false, code: "invalid-action-args", reason: "split direction must be 'right' or 'down'." };
			}
			const ticketErr = validateTicketArg(action.ticket);
			if (ticketErr !== null) return { ok: false, code: "invalid-action-args", reason: ticketErr };
			const cwdErr = validateCwdArg(action.cwd, false);
			if (cwdErr !== null) return { ok: false, code: "invalid-action-args", reason: cwdErr };

			if (action.destination !== undefined) {
				if (action.destination.kind === "local") {
					return { ok: false, code: "split-host-mismatch", reason: "A remote split must stay on its originating host." };
				}
				const destPeer = action.destination.peer;
				if (!isValidVerifiedPeerShape(destPeer) || !sameRemoteBinding(originBinding, destPeer)) {
					return { ok: false, code: "split-host-mismatch", reason: "A remote split must stay on its originating host." };
				}
			}

			if (action.handle !== "") {
				const handleErr = validateHandleArg(action.handle);
				if (handleErr !== null) return { ok: false, code: "invalid-action-args", reason: handleErr };
				const ownership = isOwnedHandle(ownedHandles, action.handle);
				if (!ownership.owned) {
					return {
						ok: false,
						code: "foreign-handle",
						reason: `Handle '${action.handle}' is not owned by this originating lane.`,
					};
				}
				if (
					ownership.target !== null &&
					(ownership.target.kind !== "remote" || !sameRemoteBinding(originBinding, ownership.target))
				) {
					return {
						ok: false,
						code: "split-host-mismatch",
						reason: "Cannot split a handle that belongs to a different host.",
					};
				}
			}

			return finalizeForDestination("split", originTarget, origin, "fixed-launcher");
		}

		case "close":
		case "send": {
			const handleErr = validateHandleArg(action.handle);
			if (handleErr !== null) return { ok: false, code: "invalid-action-args", reason: handleErr };
			if (action.op === "send") {
				if (
					typeof action.text !== "string" ||
					action.text.includes("\0") ||
					Buffer.byteLength(action.text, "utf8") > MAX_SEND_TEXT_BYTES
				) {
					return {
						ok: false,
						code: "invalid-action-args",
						reason: "send text must be a UTF-8 string without NUL bytes within 65536 bytes.",
					};
				}
			}
			const ownership = isOwnedHandle(ownedHandles, action.handle);
			if (!ownership.owned) {
				return {
					ok: false,
					code: "foreign-handle",
					reason: `Handle '${action.handle}' is not owned by this originating lane.`,
				};
			}

			const target = ownership.target ?? originTarget;
			let targetPeer: VerifiedRemoteTabPeer | null = null;
			if (target.kind === "remote") {
				if (sameRemoteBinding(originBinding, target)) {
					targetPeer = origin;
				} else if (action.targetPeer !== undefined) {
					if (!isValidVerifiedPeerShape(action.targetPeer)) {
						return { ok: false, code: "invalid-action-args", reason: "Target peer is not validly verified." };
					}
					const ageErr = checkVerificationFreshness(action.targetPeer, "Target", maxAgeMs, nowMs);
					if (ageErr !== null) return { ok: false, code: "stale-verification", reason: ageErr };
					const cmp = compareRemoteTabPeerIdentity(target, action.targetPeer);
					if (!cmp.ok) return { ok: false, code: "destination-identity-changed", reason: cmp.reason };
					targetPeer = action.targetPeer;
				}
			}

			const deliveryMode = action.op === "close" ? "detach-only" : "host-lease-only";
			return finalizeForDestination(action.op, target, targetPeer, deliveryMode);
		}

		default:
			return {
				ok: false,
				code: "unsupported-action",
				reason: "Only open, split, close, and send lane operations are permitted.",
			};
	}
}
