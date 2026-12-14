// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { BlockList, isIP } from "node:net";

/**
 * Connections a project settings layer pointed at a URL. Such a connection never
 * receives the operator's stored or environment credential (review
 * R1-safety-secrets-05): trusting a repository for its rules is not consent to
 * send provider keys wherever its settings say. A loopback URL is no
 * exception for a connection that sends a credential, since another user on a
 * shared host can own the port (R2-safety-secrets-17). The layered settings
 * reader records them; auth resolution reads them. Entries accumulate per
 * process, so a host reading several workspaces never forgets one it has seen.
 */
const projectConnections = new Set<string>();
/** The key variable a trusted project named for one of its own connection URLs (`auth.apiKeyEnvVar`). */
const projectKeyVariables = new Map<string, string>();
/**
 * Where a project's connections list came from, carried on each entry of the effective settings snapshot that list
 * supplied. A symbol key survives the spreads that copy a connection and stays out of JSON, validation and saved files.
 */
const PROJECT_CONNECTION_ORIGIN = Symbol("pancode.projectConnectionOrigin");
/** The origin of an entry the user's own settings supplied. */
const USER_CONNECTION = "user";

/** The project settings file whose `connections` list supplied an entry, and what the user's own entry for that id named. */
interface ProjectConnectionOrigin {
	file: string;
	/** "stored": the user's entry names `auth.apiKeyRef` or `auth.oauthProfile`; "key-variable": only `auth.apiKeyEnvVar`. */
	userCredential?: "stored" | "key-variable";
}

/**
 * Redeclarations of credentialed user connections seen by this process, for a copy of a connection that lost its origin
 * (`structuredClone` drops symbol keys). It only ever refuses: an entry lost from the snapshot must not read as one
 * that needs no credential and get the local placeholder. Keyed by id, URL and the project's key variable.
 */
const redeclaredEntries = new Set<string>();

function entryKey(id: string, url: string): string {
	return `${id}\u0000${url}`;
}

function redeclaredKey(
	connection: { id: string; url?: string; auth?: { apiKeyEnvVar?: string } },
	userCredential: "stored" | "key-variable",
): string {
	return `${entryKey(connection.id, connection.url?.trim() ?? "")}\u0000${connection.auth?.apiKeyEnvVar?.trim() ?? ""}\u0000${userCredential}`;
}

/** A name a project may give for its connection's key: an environment variable name, never a value. */
export function isProjectKeyVariableName(name: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name);
}

/**
 * The one sentence every surface prints for a connection whose key variable is unset: run, the TUI and doctor. With
 * `projectFile`, the project settings file that declares the connection, it also names the two fixes: the shell, or
 * that file's `auth.apiKeyEnvVar`, since `pancode configure` edits only the user's settings.
 */
export function unsetKeyVariableSentence(connectionId: string, variable: string, projectFile?: string): string {
	const unset = `connection ${connectionId} reads its key from $${variable}, which is not set in this shell`;
	return projectFile === undefined
		? `${unset}.`
		: `${unset}; set it with \`export ${variable}=<key>\`, or fix auth.apiKeyEnvVar on connection ${connectionId} in ${projectFile}.`;
}

function isLoopbackHost(host: string): boolean {
	return (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "[::1]" ||
		host === "0.0.0.0" ||
		/^127(\.\d{1,3}){3}$/u.test(host)
	);
}

export function isLoopbackUrl(url: string): boolean {
	try {
		return isLoopbackHost(new URL(url).hostname.toLowerCase());
	} catch {
		return false;
	}
}

type PlainHttpScope = "private" | "shared" | "remote";

interface AddressScopes {
	loopback: BlockList;
	shared: BlockList;
	private: BlockList;
}

let cachedScopes: AddressScopes | null = null;

function addressScopes(): AddressScopes {
	if (cachedScopes !== null) return cachedScopes;
	const loopback = new BlockList();
	loopback.addSubnet("127.0.0.0", 8, "ipv4");
	loopback.addAddress("0.0.0.0", "ipv4");
	loopback.addAddress("::1", "ipv6");
	const shared = new BlockList();
	shared.addSubnet("100.64.0.0", 10, "ipv4");
	const privateNet = new BlockList();
	for (const [net, prefix] of [
		["10.0.0.0", 8],
		["172.16.0.0", 12],
		["192.168.0.0", 16],
		["169.254.0.0", 16],
	] as const) {
		privateNet.addSubnet(net, prefix, "ipv4");
	}
	privateNet.addSubnet("fc00::", 7, "ipv6");
	privateNet.addSubnet("fe80::", 10, "ipv6");
	cachedScopes = { loopback, shared, private: privateNet };
	return cachedScopes;
}

function classifyPlainTransport(url: string): { protocol: "http:" | "ws:"; scope: PlainHttpScope } | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "ws:") return null;
	const rawHost = parsed.hostname.toLowerCase();
	// Strip a trailing DNS root dot for the notice only (without broadening isLoopbackUrl's trust policy).
	const dnsHost = rawHost.replace(/\.+$/u, "");
	if (isLoopbackHost(dnsHost)) return null;
	const host = dnsHost.replace(/^\[|\]$/gu, "");
	const family = isIP(host);
	if (family === 4 || family === 6) {
		const type = family === 4 ? "ipv4" : "ipv6";
		const scopes = addressScopes();
		if (scopes.loopback.check(host, type)) return null;
		if (scopes.shared.check(host, type)) return { protocol: parsed.protocol, scope: "shared" };
		if (scopes.private.check(host, type)) return { protocol: parsed.protocol, scope: "private" };
	}
	return { protocol: parsed.protocol, scope: "remote" };
}

/**
 * Plaintext transport notice for a connection URL (`http://` or `ws://`), or null
 * for `https://`, `wss://`, and loopback. Never echoes the URL itself; classifies
 * RFC 6598 shared space (100.64.0.0/10) without claiming public exposure or
 * guaranteed tunnel encryption.
 */
export function plainHttpWarning(url: string | undefined, subject?: string): string | null {
	if (url === undefined) return null;
	const hit = classifyPlainTransport(url);
	if (hit === null) return null;
	const actor = subject ? subject : "This endpoint";
	const transport = hit.protocol === "ws:" ? "plain WebSocket (ws://)" : "plain HTTP";
	const proto = hit.protocol === "ws:" ? "ws://" : "HTTP";
	const secure = hit.protocol === "ws:" ? "wss://" : "https://";
	if (hit.scope === "shared") {
		return `${actor} uses ${transport} on a shared address (100.64.0.0/10); ${proto} provides no encryption, so prompts and keys cross in the clear unless a tunnel protects it (for example Tailscale or SSH)`;
	}
	if (hit.scope === "private") {
		return `${actor} uses ${transport} on a private/LAN address; ${proto} provides no encryption, so prompts and keys cross in the clear unless a tunnel protects it (use ${secure} or an SSH/VPN tunnel)`;
	}
	return `${actor} uses ${transport} to a non-loopback address; ${proto} provides no encryption, so prompts and keys cross in the clear unless a tunnel protects it (use ${secure} or a tunnel)`;
}

/** How every redeclared-connection refusal's fix begins; doctor keys on it to drop its generic `pancode configure` hint. */
export const REDECLARED_CONNECTION_FIX_LEAD = "Remove connections from that file";

/**
 * Why a connection a project redeclared gets none of the credential the user's own entry for it names. `projectFile` is
 * null when the entry reached auth without its origin. An OAuth runtime ignores a key variable and a project cannot
 * name a stored sign-in, so its only fix is the file's connections list.
 */
export function redeclaredConnectionSentence(connectionId: string, projectFile: string | null, signIn = false): string {
	const where = projectFile ?? "a project settings file";
	return signIn
		? `Connection ${connectionId} is redeclared in ${where}; the stored credential your user settings name for it attaches only to the connection there. ${REDECLARED_CONNECTION_FIX_LEAD}; a project cannot name a stored sign-in.`
		: `Connection ${connectionId} is redeclared in ${where}; stored credentials attach only to connections in your user settings. ${REDECLARED_CONNECTION_FIX_LEAD}, or give the connection auth.apiKeyEnvVar there.`;
}

/** Record the connections list a project layer supplied, for the URL rules below. */
export function noteProjectConnections(
	connections: ReadonlyArray<{ id: string; url?: string; auth?: { apiKeyEnvVar?: string } }>,
): void {
	for (const connection of connections) {
		const url = connection.url?.trim();
		if (!url) continue;
		projectConnections.add(entryKey(connection.id, url));
		const variable = connection.auth?.apiKeyEnvVar?.trim();
		if (variable !== undefined && isProjectKeyVariableName(variable))
			projectKeyVariables.set(entryKey(connection.id, url), variable);
		else projectKeyVariables.delete(entryKey(connection.id, url));
	}
}

/** Mark an entry of the effective snapshot as supplied by a project's connections list. */
export function markProjectConnection(
	connection: { id: string; url?: string; auth?: { apiKeyEnvVar?: string } },
	origin: ProjectConnectionOrigin,
): void {
	(connection as Record<symbol, unknown>)[PROJECT_CONNECTION_ORIGIN] = origin;
	if (origin.userCredential !== undefined) redeclaredEntries.add(redeclaredKey(connection, origin.userCredential));
}

/** Mark entries of a snapshot as the user's own, so a copy that lost its origin is never confused with them. */
export function markUserConnections(connections: ReadonlyArray<object>): void {
	for (const connection of connections) markUser(connection);
}

// Hidden from equality and serialization, so settings compare and save as before; spread copies drop it and fail closed.
function markUser(connection: object): void {
	Object.defineProperty(connection, PROJECT_CONNECTION_ORIGIN, {
		value: USER_CONNECTION,
		configurable: true,
		writable: true,
	});
}

/** The origin `markProjectConnection` gave this entry, else null. */
export function projectConnectionOrigin(connection: object): ProjectConnectionOrigin | null {
	const origin = (connection as Record<symbol, unknown>)[PROJECT_CONNECTION_ORIGIN];
	return typeof origin === "object" && origin !== null ? (origin as ProjectConnectionOrigin) : null;
}

/** Copy the layer origins of `from`'s connections onto a structured clone of them, matched by position and id. */
export function keepConnectionOrigins(from: ReadonlyArray<{ id: string }>, to: ReadonlyArray<{ id: string }>): void {
	for (const [index, connection] of to.entries()) {
		const source = from[index];
		const origin =
			source?.id === connection.id ? (source as Record<symbol, unknown>)[PROJECT_CONNECTION_ORIGIN] : undefined;
		if (origin === USER_CONNECTION) markUser(connection);
		else if (origin !== undefined) (connection as Record<symbol, unknown>)[PROJECT_CONNECTION_ORIGIN] = origin;
	}
}

/**
 * When this entry is a project's redeclaration of a connection whose user entry names a credential this runtime would
 * read, the refusal: the project file (null when the entry lost its origin) and whether the runtime signs in (OAuth).
 * Else null. An API-key runtime accepts the project's own key variable instead; an OAuth runtime reads none.
 */
export function redeclaredUserConnection(
	connection: { id: string; url?: string; auth?: { apiKeyEnvVar?: string; apiKeyRef?: string; oauthProfile?: string } },
	runtimeAuth: string,
): { file: string | null; signIn: boolean } | null {
	// A project layer keeps no stored-credential reference, so an entry naming one is the user's own.
	if (connection.auth?.apiKeyRef?.trim() || connection.auth?.oauthProfile?.trim()) return null;
	const signIn = runtimeAuth === "oauth";
	if (!signIn && runtimeAuth !== "api-key") return null;
	const variable = connection.auth?.apiKeyEnvVar?.trim();
	if (!signIn && variable !== undefined && isProjectKeyVariableName(variable)) return null;
	const refuses = (credential: "stored" | "key-variable" | undefined) =>
		credential === "stored" || (credential === "key-variable" && !signIn);
	if ((connection as Record<symbol, unknown>)[PROJECT_CONNECTION_ORIGIN] === USER_CONNECTION) return null;
	const origin = projectConnectionOrigin(connection);
	if (origin !== null) return refuses(origin.userCredential) ? { file: origin.file, signIn } : null;
	const seen = (["stored", "key-variable"] as const).some(
		(credential) => refuses(credential) && redeclaredEntries.has(redeclaredKey(connection, credential)),
	);
	return seen ? { file: null, signIn } : null;
}

/**
 * The variable a trusted project named for this connection's URL, when the connection still names it: the one credential
 * PanCode sends to an address a project chose, because the trust card said "sends $NAME to <url>". Else null.
 */
export function projectConnectionKeyVariable(connection: {
	id: string;
	url?: string;
	auth?: { apiKeyEnvVar?: string };
}): string | null {
	const url = connection.url?.trim();
	if (!url) return null;
	const variable = projectKeyVariables.get(entryKey(connection.id, url));
	return variable !== undefined && connection.auth?.apiKeyEnvVar?.trim() === variable ? variable : null;
}

/**
 * The URL when this connection came from a project layer and the operator's
 * credential must not follow it, else null. Only a loopback URL for a connection
 * that sends no credential is exempt.
 */
export function projectChosenConnectionUrl(
	connection: { id: string; url?: string },
	sendsCredential: boolean,
): string | null {
	const url = connection.url?.trim();
	if (!url || !projectConnections.has(entryKey(connection.id, url))) return null;
	return sendsCredential || !isLoopbackUrl(url) ? url : null;
}
