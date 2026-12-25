// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * User-registered fleet hosts for cross-host agent mail.
 *
 * Every outbound dial, launch staging, discovery lookup, route creation, watch subscription, and boot resume reads
 * exclusively from the user's own `settings.yaml` (`validateSettingsFile().settings.fleet.hosts`), never from project
 * settings layers, labels, caller-supplied endpoints, saved commands, or wire frames. Each registration is pinned by
 * `{ hostId, endpointHash }` over its normalized connection fields so deleting or modifying a host immediately fences
 * existing relays and routes. Raw SSH fields (`host`, `user`, `port`, `identityFile`, `pancodeEntry`) are never
 * included in error reasons or model-facing strings.
 */
import { createHash } from "node:crypto";
import { validateSettingsFile } from "../../core/config.js";
import { isWholeFileIssue } from "../../core/settings-issues.js";
import { isRecord } from "../../core/type-guards.js";

/** The connection facts of a fleet host, matching the dispatch domain's SSH endpoint shape. */
export interface RelayEndpoint {
	readonly id: string;
	readonly host: string;
	readonly user?: string;
	readonly port?: number;
	readonly identityFile?: string;
	readonly pancodeEntry?: string;
}

/** Deterministic identity pin for a registered fleet host. */
export interface HostPin {
	readonly hostId: string;
	readonly endpointHash: string;
}

/** A freshly validated user-registered fleet host and its deterministic pin. */
export interface RegisteredRelayHost {
	readonly endpoint: RelayEndpoint;
	readonly pin: HostPin;
}

export const DEFAULT_PANCODE_ENTRY = "pancode worker";
export const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const HEX_64_RE = /^[0-9a-f]{64}$/u;
const CONTROL_OR_SPACE_RE = /[\p{Cc}\s]/u;
const CONTROL_RE = /\p{Cc}/u;

/** True when `id` is syntactically valid for a registered fleet host and not the reserved `"local"` id. */
export function isValidHostId(id: string): boolean {
	return HOST_ID_RE.test(id) && id.toLowerCase() !== "local";
}

function isSafeNonOption(raw: string, forbidden: RegExp, maxLength: number): boolean {
	return raw.length > 0 && raw.length <= maxLength && !raw.startsWith("-") && !forbidden.test(raw);
}

/** Validate and normalize a raw endpoint object, returning null for malformed or unsafe connection fields. */
export function normalizeRelayEndpoint(value: unknown): RelayEndpoint | null {
	if (!isRecord(value)) return null;
	if (typeof value.id !== "string" || !isValidHostId(value.id)) return null;
	if (typeof value.host !== "string" || !isSafeNonOption(value.host, CONTROL_OR_SPACE_RE, 255)) return null;

	let user: string | undefined;
	if (value.user !== undefined) {
		if (typeof value.user !== "string" || !isSafeNonOption(value.user, CONTROL_OR_SPACE_RE, 128)) return null;
		user = value.user;
	}

	let port: number | undefined;
	if (value.port !== undefined) {
		if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
			return null;
		}
		port = value.port;
	}

	let identityFile: string | undefined;
	if (value.identityFile !== undefined) {
		if (typeof value.identityFile !== "string" || !isSafeNonOption(value.identityFile, CONTROL_RE, 1024)) return null;
		identityFile = value.identityFile;
	}

	let pancodeEntry: string | undefined;
	if (value.pancodeEntry !== undefined) {
		if (typeof value.pancodeEntry !== "string") return null;
		const trimmed = value.pancodeEntry.trim();
		if (trimmed.length === 0 || !isSafeNonOption(trimmed, CONTROL_RE, 512)) return null;
		pancodeEntry = trimmed;
	}

	return {
		id: value.id,
		host: value.host,
		...(user !== undefined ? { user } : {}),
		...(port !== undefined ? { port } : {}),
		...(identityFile !== undefined ? { identityFile } : {}),
		...(pancodeEntry !== undefined ? { pancodeEntry } : {}),
	};
}

/** Deterministic SHA-256 hex pin over all normalized connection fields of `endpoint`. */
function endpointHashOf(endpoint: RelayEndpoint): string {
	const canonical = JSON.stringify({
		v: 1,
		id: endpoint.id,
		host: endpoint.host,
		user: endpoint.user ?? null,
		port: endpoint.port ?? 22,
		identityFile: endpoint.identityFile ?? null,
		pancodeEntry: endpoint.pancodeEntry?.trim() || DEFAULT_PANCODE_ENTRY,
	});
	return createHash("sha256").update(canonical).digest("hex");
}

/** True when two endpoints name the same host id with identical normalized connection fields. */
export function endpointsMatch(a: RelayEndpoint, b: RelayEndpoint): boolean {
	return a.id === b.id && endpointHashOf(a) === endpointHashOf(b);
}

/** True when `value` is a well-formed `HostPin`. */
export function isValidHostPin(value: unknown): value is HostPin {
	if (!isRecord(value)) return false;
	const keys = Object.keys(value);
	if (keys.length !== 2) return false;
	return (
		typeof value.hostId === "string" &&
		isValidHostId(value.hostId) &&
		typeof value.endpointHash === "string" &&
		HEX_64_RE.test(value.endpointHash)
	);
}

/** True when two pins name the exact same host id and endpoint digest. */
export function sameHostPin(a: HostPin, b: HostPin): boolean {
	return a.hostId === b.hostId && a.endpointHash === b.endpointHash;
}

type HostRegistryLoad =
	| { ok: true; hosts: Map<string, RegisteredRelayHost>; duplicates: Set<string>; malformed: Set<string> }
	| { ok: false; reason: string };

function loadUserHostRegistry(): HostRegistryLoad {
	let validation: ReturnType<typeof validateSettingsFile>;
	try {
		validation = validateSettingsFile();
	} catch {
		return { ok: false, reason: "user settings could not be loaded for fleet host registration" };
	}
	const fatal = validation.issues.find(
		(issue) => isWholeFileIssue(issue) || issue.path === "fleet" || issue.path.startsWith("fleet.hosts"),
	);
	if (fatal !== undefined) {
		return { ok: false, reason: "user settings fleet.hosts configuration is invalid" };
	}
	const hosts = new Map<string, RegisteredRelayHost>();
	const duplicates = new Set<string>();
	const malformed = new Set<string>();
	const rawList = validation.settings.fleet?.hosts ?? [];
	for (const entry of rawList) {
		const rawId = isRecord(entry) && typeof entry.id === "string" ? entry.id : null;
		if (rawId !== null && (hosts.has(rawId) || duplicates.has(rawId))) {
			duplicates.add(rawId);
			hosts.delete(rawId);
			continue;
		}
		const normalized = normalizeRelayEndpoint(entry);
		if (normalized === null) {
			if (rawId !== null) malformed.add(rawId);
			continue;
		}
		hosts.set(normalized.id, {
			endpoint: normalized,
			pin: { hostId: normalized.id, endpointHash: endpointHashOf(normalized) },
		});
	}
	return { ok: true, hosts, duplicates, malformed };
}

/**
 * Look up one registered fleet host exclusively from the user's `settings.yaml`.
 * Never leaks SSH connection parameters in error reasons.
 */
export function registeredEndpoint(
	id: string,
): { ok: true; value: RegisteredRelayHost } | { ok: false; reason: string } {
	if (!isValidHostId(id)) {
		return {
			ok: false,
			reason:
				id.toLowerCase() === "local"
					? 'host "local" is reserved for this machine; address local sessions without @local'
					: `fleet host id ${JSON.stringify(id)} is invalid`,
		};
	}
	const loaded = loadUserHostRegistry();
	if (!loaded.ok) return loaded;
	if (loaded.duplicates.has(id)) {
		return { ok: false, reason: `fleet host "${id}" is declared more than once in user settings` };
	}
	if (loaded.malformed.has(id)) {
		return { ok: false, reason: `fleet host "${id}" has malformed connection settings in user settings` };
	}
	const entry = loaded.hosts.get(id);
	if (entry === undefined) {
		return { ok: false, reason: `fleet host "${id}" is not registered in user settings (fleet.hosts)` };
	}
	return { ok: true, value: entry };
}

/** Sorted list of valid registered fleet host ids from the user's `settings.yaml`. */
export function listRegisteredHostIds(): string[] {
	const loaded = loadUserHostRegistry();
	if (!loaded.ok) return [];
	return [...loaded.hosts.keys()].sort((a, b) => a.localeCompare(b));
}
