// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../core/config.js";
import {
	type AuthConnection,
	connectionRequiresAuth,
	openAuthStorage,
	resolveAuthConnection,
} from "../domains/providers/auth/index.js";
import { type CopilotAuthState, copilotAuthState } from "../domains/providers/copilot-setup.js";
import {
	type AuthStatus,
	EMPTY_CAPABILITIES,
	listProviderSupportEntries,
	type ProviderSupportEntry,
	type ResolvedProviderReference,
	resolveProviderReference,
	resolveRuntimeAuthConnection,
	supportGroupLabel,
} from "../domains/providers/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { columnWidths, formatColumnRow } from "./argv.js";
import { ensureRegistryPopulated } from "./configure-connection-setup.js";

/**
 * What the connectable listing is a listing of.
 *
 * `pancode auth` shows the runtimes whose credential PanCode owns: an OAuth flow it
 * drives or an API key it stores (`connectable` in
 * `buildProviderSupportEntry`), plus Copilot, whose own login `auth login
 * copilot-sdk` drives. Other runtimes that authenticate through a vendor CLI
 * (`claude-cli`), a cloud credential chain (`aws-sdk`), or nothing at all are
 * registered, configurable, and absent here. `pancode configure --list` renders
 * the same registry unfiltered, so a user reading one screen found eight
 * runtimes that the other did not admit existed. Both now say which set they
 * are showing and name the command that shows the rest.
 */
export const CONNECTABLE_LIST_CAPTION =
	"runtimes PanCode authenticates itself, and Copilot's own login. run `pancode configure --list` for every registered runtime, including those that authenticate through their own tool or need no credential.";

export interface ConnectableProviderRow {
	entry: ProviderSupportEntry;
	/** The stored or environment credential; null for a runtime that signs in through its own CLI. */
	status: ReturnType<ReturnType<typeof openAuthStorage>["statusForConnection"]> | null;
	connectionCount: number;
	/** The runtime's own login, once asked (`withOwnLogin`). */
	login?: CopilotAuthState;
}

/** Signs in through its own CLI, which `pancode auth login copilot-sdk` drives, so `auth` lists it beside the rest. */
const OWN_LOGIN_RUNTIME = "copilot-sdk";

export function resolveCliProviderReference(input: string): ResolvedProviderReference | null {
	ensureRegistryPopulated();
	const resolved = resolveProviderReference(input, readSettings(), (runtimeId) => getRuntimeRegistry().get(runtimeId));
	if (resolved) return resolved;
	const oauthProvider = openAuthStorage()
		.getOAuthProviders()
		.find((provider) => provider.id === input);
	if (!oauthProvider) return null;
	return {
		input,
		connection: null,
		runtime: {
			id: oauthProvider.id,
			displayName: oauthProvider.name,
			kind: "http",
			apiFamily: "openai-codex-responses",
			auth: "oauth",
			defaultCapabilities: EMPTY_CAPABILITIES,
			synthesizeModel: () => {
				throw new Error(`runtime ${oauthProvider.id} is auth-only in this context`);
			},
		},
		authConnection: {
			providerId: oauthProvider.id,
			runtimeAuth: "oauth",
		},
	};
}

export function listConnectableProviderRows(): ConnectableProviderRow[] {
	ensureRegistryPopulated();
	const settings = readSettings();
	const auth = openAuthStorage();
	return listProviderSupportEntries(getRuntimeRegistry().list())
		.filter((entry) => entry.connectable || entry.runtimeId === OWN_LOGIN_RUNTIME)
		.map((entry) => {
			const runtime = getRuntimeRegistry().get(entry.runtimeId);
			const connections = settings.connections.filter((connection) => connection.runtime === entry.runtimeId);
			if (!entry.connectable) return { entry, status: null, connectionCount: connections.length };
			let status = runtime
				? auth.statusForConnection(resolveRuntimeAuthConnection(runtime), { includeFallback: false })
				: null;
			// configure stores a connection's key under its own `apiKeyRef` (`connection:<id>`),
			// which the runtime's credential never reads. A connected connection connects
			// the runtime.
			if (runtime && status && !status.available) {
				for (const connection of connections) {
					if (!connectionRequiresAuth(connection, runtime)) continue;
					const connectionStatus = auth.statusForConnection(resolveAuthConnection(connection, runtime), {
						includeFallback: false,
					});
					if (connectionStatus.available) {
						status = connectionStatus;
						break;
					}
				}
			}
			return { entry, status, connectionCount: connections.length };
		});
}

/** The spelling `auth logout` accepts for a runtime whose id a connection also uses. */
export const RUNTIME_LOGOUT_PREFIX = "runtime:";

/**
 * Resolve an `auth logout` argument. A bare id names the connection when a connection
 * has that id; `runtime:<id>` always names the runtime's own credential.
 */
export function resolveLogoutReference(input: string): ResolvedProviderReference | null {
	if (!input.startsWith(RUNTIME_LOGOUT_PREFIX)) return resolveCliProviderReference(input);
	ensureRegistryPopulated();
	const runtime = getRuntimeRegistry().get(input.slice(RUNTIME_LOGOUT_PREFIX.length));
	if (!runtime) return null;
	return { input, connection: null, runtime, authConnection: resolveRuntimeAuthConnection(runtime) };
}

/** One stored credential `auth logout` can remove, named by an id that removes exactly it. */
export interface LogoutChoice {
	/** A runtime id (`runtime:<id>` when a connection has the same id) or a connection id. */
	id: string;
	label: string;
	group: ProviderSupportEntry["group"];
	source: "stored-api-key" | "stored-oauth";
	/** The credential removing this choice drops. */
	authConnection: AuthConnection;
	/** The storage key that credential lives under: a stored copy of the connection's key variable, else `authConnection.providerId`. */
	entry: string;
}

/**
 * The stored credentials `auth logout` can remove, one row per stored key. A
 * key several connections point at is listed once and names the connections that also
 * use it, because removing it signs all of them out.
 */
export function listLogoutChoices(): LogoutChoice[] {
	ensureRegistryPopulated();
	const settings = readSettings();
	const auth = openAuthStorage();
	const connectionIds = new Set(settings.connections.map((connection) => connection.id));
	const stored = (status: AuthStatus): LogoutChoice["source"] | null =>
		status.available && (status.source === "stored-api-key" || status.source === "stored-oauth") ? status.source : null;
	const byKey = new Map<string, { choice: LogoutChoice; sharedWith: string[] }>();
	// Rows are keyed by the entry logout would remove: a connection's stored copy of its key variable is its own.
	const add = (choice: Omit<LogoutChoice, "source" | "entry">, status: AuthStatus): void => {
		const key = status.storedRef ?? choice.authConnection.providerId;
		const existing = byKey.get(key);
		if (existing) {
			existing.sharedWith.push(choice.id);
			return;
		}
		const source = stored(status);
		if (source) byKey.set(key, { choice: { ...choice, source, entry: key }, sharedWith: [] });
	};
	for (const entry of listProviderSupportEntries(getRuntimeRegistry().list())) {
		if (!entry.connectable) continue;
		const runtime = getRuntimeRegistry().get(entry.runtimeId);
		if (!runtime) continue;
		const runtimeAuth = resolveRuntimeAuthConnection(runtime);
		const id = connectionIds.has(entry.runtimeId) ? `${RUNTIME_LOGOUT_PREFIX}${entry.runtimeId}` : entry.runtimeId;
		add(
			{ id, label: entry.label, group: entry.group, authConnection: runtimeAuth },
			auth.statusForConnection(runtimeAuth, { includeFallback: false }),
		);
		for (const connection of settings.connections) {
			if (connection.runtime !== entry.runtimeId || !connectionRequiresAuth(connection, runtime)) continue;
			const connectionAuth = resolveAuthConnection(connection, runtime);
			add(
				{ id: connection.id, label: `${entry.label} connection`, group: entry.group, authConnection: connectionAuth },
				auth.statusForConnection(connectionAuth, { includeFallback: false }),
			);
		}
	}
	return [...byKey.values()].map(({ choice, sharedWith }) =>
		sharedWith.length === 0 ? choice : { ...choice, label: `${choice.label}, also ${sharedWith.join(", ")}` },
	);
}

export function renderLogoutChoices(choices: ReadonlyArray<LogoutChoice>, numbered = false): string {
	let lastGroup: ProviderSupportEntry["group"] | null = null;
	const lines: string[] = [];
	const widths = columnWidths(choices.map((choice) => [choice.id, choice.label, choice.source]));
	for (const [index, choice] of choices.entries()) {
		if (choice.group !== lastGroup) {
			lastGroup = choice.group;
			lines.push(`${supportGroupLabel(choice.group)}:`);
		}
		const number = numbered ? `${String(index + 1).padStart(2)}. ` : "";
		lines.push(`  ${number}${formatColumnRow([choice.id, choice.label, choice.source], widths)}`);
	}
	return `${lines.join("\n")}\n`;
}

/**
 * The rows with the own-login runtime's state asked of the runtime itself. It may offer the keychain prompt only when a
 * connection uses the runtime; otherwise it reports the login headless runs see.
 */
export async function withOwnLogin(
	rows: ReadonlyArray<ConnectableProviderRow>,
	operatorPresent: boolean,
): Promise<ConnectableProviderRow[]> {
	return Promise.all(
		rows.map(async (row) =>
			row.entry.runtimeId === OWN_LOGIN_RUNTIME
				? { ...row, login: await copilotAuthState(operatorPresent && row.connectionCount > 0) }
				: row,
		),
	);
}

export function renderConnectableProviderRows(rows: ReadonlyArray<ConnectableProviderRow>): string {
	let lastGroup: ProviderSupportEntry["group"] | null = null;
	const lines: string[] = [];
	const renderedRows = rows.map((row) => {
		const status = row.login
			? row.login.summary
			: row.status?.available
				? row.status.source === "environment"
					? `env${row.status.detail ? `:${row.status.detail}` : ""}`
					: row.status.source
				: row.status === null
					? "copilot login"
					: "disconnected";
		return {
			group: row.entry.group,
			cells: [row.entry.runtimeId, row.entry.label, status, `connections=${row.connectionCount}`],
		};
	});
	const widths = columnWidths(renderedRows.map((row) => row.cells));
	for (const row of renderedRows) {
		if (row.group !== lastGroup) {
			lastGroup = row.group;
			lines.push(`${supportGroupLabel(row.group)}:`);
		}
		lines.push(`  ${formatColumnRow(row.cells, widths)}`);
	}
	return `${lines.join("\n")}\n`;
}
