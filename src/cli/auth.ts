// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";

import { readSettings } from "../core/config.js";
import { canOpenBrowser, openBrowser } from "../core/open-browser.js";
import { proxyEnvSummary } from "../core/proxy-env.js";
import { mainRoute } from "../core/route-layers.js";
import {
	authNotRequiredStatus,
	connectionRequiresAuth,
	openAuthStorage,
	resolveAuthConnection,
	resolveRuntimeAuthConnection,
} from "../domains/providers/auth/index.js";
import { copilotAuthState, prepareCopilotSdk } from "../domains/providers/copilot-setup.js";
import type { AuthStatus } from "../domains/providers/index.js";
import { supportGroupLabel } from "../domains/providers/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { formatColumns, printError, printOk } from "./argv.js";
import { askYesNo } from "./ask.js";
import { railPrefix } from "./configure-connection.js";
import { offerCopilotSignIn } from "./copilot-sign-in.js";
import { createInstallPresenter } from "./install-presenter.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import { createDelayedManualCodeInput } from "./oauth-manual-input.js";
import {
	chooseOAuthMethod,
	describeOAuthError,
	NO_LOCAL_BROWSER_LINE,
	type OAuthMethodPreference,
	oauthUrlLines,
	promptOAuthSelection,
} from "./oauth-select.js";
import {
	CONNECTABLE_LIST_CAPTION,
	type ConnectableProviderRow,
	type LogoutChoice,
	listConnectableProviderRows,
	listLogoutChoices,
	RUNTIME_LOGOUT_PREFIX,
	renderConnectableProviderRows,
	renderLogoutChoices,
	resolveCliProviderReference,
	resolveLogoutReference,
	withOwnLogin,
} from "./provider-connection.js";
import { promptText } from "./select.js";
import { credentialWriteFailed, printPlaintextCredentialWarning } from "./shared.js";
import { terminalColumns, wrapPlain } from "./text-layout.js";

const USAGE = `usage: pancode auth list [--json]
       pancode auth status [connection-or-runtime] [--json]
       pancode auth login [connection-or-runtime] [--api-key <value>] [--method browser|device]
       pancode auth logout [connection-or-runtime]
`;

interface ParsedAuthConnectionArgs {
	connection?: string;
	apiKey?: string;
	method?: OAuthMethodPreference;
	help: boolean;
}

function parseAuthConnectionArgs(args: ReadonlyArray<string>, verb: string): ParsedAuthConnectionArgs {
	const parsed: ParsedAuthConnectionArgs = { help: false };
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "--help" || arg === "-h") {
			parsed.help = true;
			continue;
		}
		if (arg === "--api-key") {
			const value = args[i + 1];
			if (!value) throw new Error("--api-key requires a value");
			parsed.apiKey = value;
			i += 1;
			continue;
		}
		if (arg === "--method") {
			const value = args[i + 1];
			if (value !== "browser" && value !== "device") throw new Error("--method requires browser or device");
			parsed.method = value;
			i += 1;
			continue;
		}
		if (arg.startsWith("-")) throw new Error(`unknown flag: ${arg}`);
		if (parsed.connection) throw new Error(`auth ${verb} accepts at most one connection or runtime`);
		parsed.connection = arg;
	}
	return parsed;
}

/** The connectable listing plus the sentence that says what it left out. */
function printConnectableListing(rows: ReadonlyArray<ConnectableProviderRow>): void {
	process.stdout.write(renderConnectableProviderRows(rows));
	for (const line of wrapPlain(CONNECTABLE_LIST_CAPTION, terminalColumns())) {
		process.stdout.write(`${line}\n`);
	}
}

function statusCells(id: string, label: string, type: string | null, present: boolean, source: string): string[] {
	return [id, label, type ?? "-", present ? "present" : "absent", source];
}

/**
 * A store that failed to parse reads back as zero credentials, which renders
 * identically to having never logged in. Saying so is the difference between
 * "you are not connected" and "your credentials are still on disk and this
 * version cannot read them", and it is the warning that stops someone from
 * treating a damaged file as a fresh start.
 */
function warnIfCredentialsDamaged(auth: ReturnType<typeof openAuthStorage>): void {
	const damage = auth.damageReason();
	if (damage === null) return;
	process.stderr.write(`warning: the credentials file could not be fully read: ${damage}\n`);
	process.stderr.write("warning: entries below may be understated. Nothing will be written until it is repaired.\n");
}

/** One credential row as `auth status --json` reports it; the text table prints the same cells. */
function credentialJson(cells: ReadonlyArray<string>): Record<string, string | null> {
	const [id = "", label = "", type = "-", state = "unknown", source = ""] = cells;
	return { id, label, credentialType: type === "-" ? null : type, state, source };
}

/** `auth list --json`: the connectable runtimes, their connection and how many connections use each. */
function connectableJson(rows: ReadonlyArray<ConnectableProviderRow>): Array<Record<string, unknown>> {
	return rows.map((row) => ({
		runtime: row.entry.runtimeId,
		label: row.entry.label,
		group: row.entry.group,
		connected: row.login ? row.login.present : row.status?.available === true,
		source: row.login ? "copilot-login" : row.status?.available ? row.status.source : null,
		detail: row.login ? row.login.detail : row.status?.available ? (row.status.detail ?? null) : null,
		connections: row.connectionCount,
	}));
}

function statusRows(rows: ReadonlyArray<ConnectableProviderRow>, auth: ReturnType<typeof openAuthStorage>): string[][] {
	const connections = readSettings().connections;
	return rows.flatMap((row) => {
		if (row.login)
			return [statusCells(row.entry.runtimeId, row.entry.label, "seat", row.login.present, row.login.detail)];
		const status = row.status;
		if (status === null) {
			return [[row.entry.runtimeId, row.entry.label, "-", "unknown", "no auth probe available"]];
		}
		const runtimeRow = [
			row.entry.runtimeId,
			row.entry.label,
			status.credentialType ?? "-",
			status.available ? "present" : "absent",
			status.detail ?? status.source,
		];
		// A connection with its own credential reference (configure stores a
		// gateway key as `connection:<id>`) is never read by its runtime's row,
		// which then said absent beside a working connection. Name each one.
		const runtime = getRuntimeRegistry().get(row.entry.runtimeId);
		if (!runtime) return [runtimeRow];
		const runtimeProviderId = resolveRuntimeAuthConnection(runtime).providerId;
		const connectionRows = connections.flatMap((connection) => {
			if (connection.runtime !== runtime.id || !connectionRequiresAuth(connection, runtime)) return [];
			const authConnection = resolveAuthConnection(connection, runtime);
			if (authConnection.providerId === runtimeProviderId) return [];
			const connectionStatus = auth.statusForConnection(authConnection, { includeFallback: false });
			return [
				[
					authConnection.providerId,
					`${row.entry.label} (connection ${connection.id})`,
					connectionStatus.credentialType ?? "-",
					connectionStatus.available ? "present" : "absent",
					connectionStatus.detail ?? connectionStatus.source,
				],
			];
		});
		return [runtimeRow, ...connectionRows];
	});
}

function defaultAuthConnection(rows: ReadonlyArray<ConnectableProviderRow>): string | undefined {
	const settings = readSettings();
	const mainConn = mainRoute(settings)?.connection ?? null;
	const activeConnection = mainConn ? settings.connections.find((entry) => entry.id === mainConn) : undefined;
	if (activeConnection && rows.some((row) => row.entry.runtimeId === activeConnection.runtime)) {
		return activeConnection.runtime;
	}
	const configured = rows.find((row) => row.connectionCount > 0);
	if (configured) return configured.entry.runtimeId;
	return rows[0]?.entry.runtimeId;
}

async function promptForLoginConnection(rows: ReadonlyArray<ConnectableProviderRow>): Promise<string | null> {
	if (rows.length === 0) {
		printError("no auth-capable runtimes are registered");
		return null;
	}
	const rl = createInterface({ input, output });
	const defaultConnection = defaultAuthConnection(rows) ?? rows[0]?.entry.runtimeId ?? "";
	try {
		process.stdout.write("Authenticate a runtime:\n");
		let lastGroup: ConnectableProviderRow["entry"]["group"] | null = null;
		for (const [index, row] of rows.entries()) {
			if (row.entry.group !== lastGroup) {
				lastGroup = row.entry.group;
				process.stdout.write(`  ${supportGroupLabel(row.entry.group)}:\n`);
			}
			const status = row.status?.available
				? row.status.source === "environment"
					? `env:${row.status.detail ?? row.entry.runtimeId}`
					: row.status.source
				: row.status === null
					? "copilot login"
					: "disconnected";
			process.stdout.write(
				`    ${String(index + 1).padStart(2)}. ${row.entry.runtimeId.padEnd(22)} ${status.padEnd(18)} connections=${row.connectionCount}\n`,
			);
		}
		// The picker is where a runtime id copied off `pancode configure --list` gets
		// typed, so it says here which runtimes it can accept.
		for (const line of wrapPlain(CONNECTABLE_LIST_CAPTION, terminalColumns())) {
			process.stdout.write(`${line}\n`);
		}
		process.stdout.write("\n");
		for (;;) {
			const answer = (await rl.question(`Selection (number or runtime id) [${defaultConnection}]: `)).trim();
			const value = answer.length > 0 ? answer : defaultConnection;
			const numeric = Number(value);
			if (Number.isInteger(numeric) && numeric >= 1 && numeric <= rows.length) {
				return rows[numeric - 1]?.entry.runtimeId ?? null;
			}
			if (rows.some((row) => row.entry.runtimeId === value)) return value;
			process.stderr.write(`unknown selection: ${value}\n`);
		}
	} catch {
		return null;
	} finally {
		rl.close();
	}
}

function statusForResolvedConnection(
	resolved: NonNullable<ReturnType<typeof resolveCliProviderReference>>,
	auth: ReturnType<typeof openAuthStorage>,
): AuthStatus {
	if (resolved.connection && !connectionRequiresAuth(resolved.connection, resolved.runtime)) {
		return authNotRequiredStatus(resolved.authConnection.providerId);
	}
	if (!resolved.connection && resolved.runtime.auth !== "api-key" && resolved.runtime.auth !== "oauth") {
		return authNotRequiredStatus(resolved.authConnection.providerId);
	}
	return auth.statusForConnection(resolved.authConnection, { includeFallback: false });
}

/** The row holding the active chat connection's key, else its runtime's row, else the first choice. */
function defaultLogoutChoice(choices: ReadonlyArray<LogoutChoice>): LogoutChoice | undefined {
	const settings = readSettings();
	const mainConn = mainRoute(settings)?.connection ?? null;
	const active = mainConn ? resolveCliProviderReference(mainConn) : null;
	const runtime = active ? resolveLogoutReference(`${RUNTIME_LOGOUT_PREFIX}${active.runtime.id}`) : null;
	const holds = (reference: typeof active) =>
		reference
			? choices.find((choice) => choice.authConnection.providerId === reference.authConnection.providerId)
			: undefined;
	return holds(active) ?? holds(runtime) ?? choices[0];
}

async function promptForLogoutChoice(choices: ReadonlyArray<LogoutChoice>): Promise<LogoutChoice | null> {
	if (choices.length === 0) {
		printError("no stored connection credentials");
		return null;
	}
	const rl = createInterface({ input, output });
	const defaultChoice = defaultLogoutChoice(choices);
	try {
		process.stdout.write("Remove stored credentials:\n");
		process.stdout.write(renderLogoutChoices(choices, true).replace(/^/gmu, "  ").replace(/ +$/u, ""));
		process.stdout.write("\n");
		for (;;) {
			const answer = (
				await rl.question(`Selection (number, runtime or connection id) [${defaultChoice?.id ?? ""}]: `)
			).trim();
			const value = answer.length > 0 ? answer : (defaultChoice?.id ?? "");
			const numeric = Number(value);
			if (Number.isInteger(numeric) && numeric >= 1 && numeric <= choices.length) {
				return choices[numeric - 1] ?? null;
			}
			const named = choices.find((choice) => choice.id === value);
			if (named) return named;
			process.stderr.write(`unknown selection: ${value}\n`);
		}
	} catch {
		return null;
	} finally {
		rl.close();
	}
}

/**
 * Remove the stored credential under `entry`, refusing one the environment supplies. A connection's stored copy of its
 * key variable is its own entry, apart from the runtime's key.
 */
function removeStoredCredential(auth: ReturnType<typeof openAuthStorage>, entry: string, status: AuthStatus): number {
	if (!status.available) {
		// A damaged store reads as zero credentials, so "no stored credential"
		// would be the same understatement the damage warning exists to remove.
		printError(
			auth.damageReason() === null
				? `no stored credential for ${entry}`
				: `cannot tell whether ${entry} is stored: the credentials file could not be fully read`,
		);
		return 1;
	}
	if (status.source === "environment") {
		printError(`credential for ${entry} comes from ${status.detail ?? "the environment"}; clear the env var to sign out`);
		return 1;
	}
	if (status.source !== "stored-api-key" && status.source !== "stored-oauth") {
		printError(`cannot remove credential for ${entry} from source ${status.source}`);
		return 1;
	}
	try {
		auth.logout(entry);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 1;
	}
	if (credentialWriteFailed(auth, `credential for ${entry} was not removed`)) return 1;
	printOk(`removed credential for ${entry}`);
	return 0;
}

/** Remove exactly the key the picked row lists, without resolving its id again. */
function logoutChoice(choice: LogoutChoice): number {
	const auth = openAuthStorage();
	warnIfCredentialsDamaged(auth);
	const status = auth.statusForConnection(choice.authConnection, { includeFallback: false });
	return removeStoredCredential(auth, choice.entry, status);
}

async function runLogin(args: ReadonlyArray<string>): Promise<number> {
	let parsed: ParsedAuthConnectionArgs;
	try {
		parsed = parseAuthConnectionArgs(args, "login");
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		process.stderr.write(USAGE);
		return 2;
	}
	if (parsed.help) {
		// Usage only, like list|status|logout. Printing the runtime inventory first
		// made `login --help` read as though the picker had already started.
		process.stdout.write(USAGE);
		return 0;
	}
	if (!parsed.connection) {
		if (!input.isTTY || !output.isTTY) {
			printConnectableListing(listConnectableProviderRows());
			process.stderr.write(USAGE);
			return 2;
		}
		const picked = await promptForLoginConnection(listConnectableProviderRows());
		if (!picked) return 0;
		parsed.connection = picked;
	}

	const resolved = resolveCliProviderReference(parsed.connection);
	if (!resolved) {
		printError(`unknown connection or runtime: ${parsed.connection}`);
		process.stderr.write(USAGE);
		return 2;
	}

	if (resolved.runtime.id === "copilot-sdk") return loginCopilotSdk();
	const auth = openAuthStorage();
	if (resolved.runtime.authNotice) process.stdout.write(`note: ${resolved.runtime.authNotice}\n`);
	if (resolved.runtime.auth === "oauth") {
		const rl = createInterface({ input, output });
		const preference = parsed.method ?? (canOpenBrowser() ? "browser" : "device");
		const manualCodeInput = createDelayedManualCodeInput(
			rl,
			"Paste verification code if the browser flow does not return automatically: ",
		);
		try {
			await auth.login(resolved.authConnection.providerId, {
				onAuth: ({ url, instructions }) => {
					const opened = preference === "browser" && openBrowser(url);
					process.stdout.write(`${oauthUrlLines(url, instructions, opened).join("\n")}\n`);
					if (preference === "browser")
						process.stdout.write("Waiting for the browser callback. A manual code prompt will appear if needed.\n");
				},
				onDeviceCode: ({ verificationUri, userCode }) => {
					process.stdout.write(`${verificationUri}\n`);
					process.stdout.write(`Enter code: ${userCode}\n`);
				},
				onPrompt: async (prompt) => {
					const answer = await rl.question(`${prompt.message}${prompt.allowEmpty ? " " : ": "}`);
					return prompt.allowEmpty ? answer : answer.trim();
				},
				onSelect: (prompt) => {
					const method = chooseOAuthMethod(prompt, preference);
					if (method === undefined) return promptOAuthSelection(rl, prompt);
					if (method !== "browser" && parsed.method === undefined) process.stdout.write(`${NO_LOCAL_BROWSER_LINE}\n`);
					return Promise.resolve(method);
				},
				onManualCodeInput: manualCodeInput.onManualCodeInput,
				onProgress: (message) => {
					process.stderr.write(`${message}\n`);
				},
			});
			// The OAuth handshake succeeding says nothing about the credential
			// reaching disk; auth.login() writes through the same swallowing
			// persist() the API-key path uses.
			if (credentialWriteFailed(auth, `credential for ${resolved.authConnection.providerId} was not stored`)) return 1;
			printOk(`authenticated ${resolved.authConnection.providerId}`);
			return 0;
		} catch (error) {
			printError(describeOAuthError(error, proxyEnvSummary()));
			return 1;
		} finally {
			manualCodeInput.cancel();
			rl.close();
		}
	}

	if (resolved.runtime.auth !== "api-key") {
		// Where a runtime id copied off `pancode configure --list` lands when it is
		// one of the ones this command cannot log into. Saying only that it is
		// unsupported leaves the user holding a name that another PanCode screen
		// showed them as connectable.
		printError(`runtime ${resolved.runtime.id} does not support interactive auth login`);
		process.stderr.write(
			`  it authenticates as '${resolved.runtime.auth}', outside PanCode: \`pancode auth status ${resolved.runtime.id}\` reports its state, and \`pancode configure --list\` shows how it is registered\n`,
		);
		return 1;
	}

	let apiKey = parsed.apiKey?.trim();
	if (parsed.apiKey !== undefined && input.isTTY) {
		process.stderr.write(
			'warning: --api-key leaves the key in shell history and in the process list. To keep it out of both, omit --api-key and paste it at the prompt, or pipe it: printf %s "$KEY" | pancode auth login <connection>\n',
		);
	}
	if (apiKey === undefined) {
		const read = await readApiKey(`API key for ${resolved.runtime.displayName}`);
		if (read === null) {
			printError("login canceled");
			return 1;
		}
		apiKey = read;
	}
	if (!apiKey) {
		printError("empty API key");
		return 1;
	}
	try {
		auth.setApiKey(resolved.authConnection.providerId, apiKey);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 1;
	}
	if (credentialWriteFailed(auth, `credential for ${resolved.authConnection.providerId} was not stored`)) return 1;
	printOk(`authenticated ${resolved.authConnection.providerId}`);
	printPlaintextCredentialWarning();
	return 0;
}

/**
 * A terminal gets the masked field the configure wizard uses, so the key never
 * reaches scrollback; a terminal that cannot draw it (TERM=dumb) reads the key
 * with echo off, since the line discipline would otherwise echo every
 * character. Anything else is read as the first line of stdin, so a script can
 * pipe the key in without it appearing in argv. Null means the user backed out
 * of the prompt.
 */
export async function readApiKey(
	label: string,
	io: { input: NodeJS.ReadStream; output: NodeJS.WriteStream } = { input, output },
): Promise<string | null> {
	if (io.input.isTTY) {
		const field = io.output.isTTY ? io.output : process.stderr;
		if (typeof io.input.setRawMode !== "function") {
			printError(
				"this terminal cannot hide typed input; pipe the key on stdin instead: pancode auth login <connection> < keyfile",
			);
			return null;
		}
		if (process.env.TERM === "dumb") return readHiddenLine(io.input, field, label);
		const result = await promptText({
			heading: ["", label],
			railPrefix: railPrefix(createInstallPresenter({ stream: field }).isPlain()),
			mask: true,
			backLabel: "cancel",
			clearOnExit: true,
			input: io.input,
			output: field,
		});
		return result.kind === "value" ? result.value.trim() : null;
	}
	const rl = createInterface({ input: io.input, terminal: false });
	try {
		for await (const line of rl) return line.trim();
		return "";
	} finally {
		rl.close();
	}
}

/** One line read in raw mode, so nothing typed is echoed; Ctrl-C backs out, Backspace and Ctrl-U edit. */
async function readHiddenLine(
	stream: NodeJS.ReadStream,
	field: NodeJS.WriteStream,
	label: string,
): Promise<string | null> {
	field.write(`${label} (typing is hidden): `);
	const wasRaw = stream.isRaw === true;
	stream.setRawMode(true);
	stream.resume();
	try {
		return await new Promise<string | null>((resolve) => {
			let value: string[] = [];
			const finish = (result: string | null): void => {
				stream.off("data", onData);
				stream.off("end", onEnd);
				stream.off("close", onEnd);
				resolve(result);
			};
			const onEnd = (): void => finish(value.join("").trim());
			const onData = (chunk: Buffer | string): void => {
				for (const char of chunk.toString()) {
					if (char === "\r" || char === "\n" || char === "\u0004") {
						finish(value.join("").trim());
						return;
					}
					if (char === "\u0003") {
						finish(null);
						return;
					}
					if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
					else if (char === "\u0015") value = [];
					else if (char >= " ") value.push(char);
				}
			};
			stream.on("data", onData);
			stream.once("end", onEnd);
			stream.once("close", onEnd);
		});
	} finally {
		if (!wasRaw) stream.setRawMode(false);
		stream.pause();
		field.write("\n");
	}
}

async function runStatus(argv: ReadonlyArray<string>): Promise<number> {
	if (argv.includes("--help") || argv.includes("-h")) {
		process.stdout.write(USAGE);
		return 0;
	}
	const json = argv.includes("--json");
	const args = argv.filter((arg) => arg !== "--json");
	const emit = (cells: ReadonlyArray<string[]>): void => {
		if (json) writeJson(process.stdout, jsonDocument({ credentials: cells.map(credentialJson) }));
		else process.stdout.write(formatColumns([...cells]));
	};
	if (args.some((arg) => arg.startsWith("-"))) {
		printError(`unknown flag: ${args.find((arg) => arg.startsWith("-"))}`);
		process.stderr.write(USAGE);
		return 2;
	}
	if (args.length > 1) {
		printError("auth status accepts at most one connection or runtime");
		process.stderr.write(USAGE);
		return 2;
	}

	const auth = openAuthStorage();
	warnIfCredentialsDamaged(auth);
	const connection = args[0];
	if (connection) {
		const resolved = resolveCliProviderReference(connection);
		if (!resolved) {
			const message = `unknown connection or runtime: ${connection}`;
			if (json) writeCliFailure({ path: ["auth", "status"], slug: "not_found", message, json });
			else printError(message);
			return 2;
		}
		if (resolved.runtime.id === "copilot-sdk") {
			// The credential is the official runtime's own login; ask the runtime who it is signed in as.
			const copilot = await copilotAuthState(input.isTTY === true && output.isTTY === true);
			emit([
				statusCells(
					resolved.authConnection.providerId,
					resolved.runtime.displayName,
					"seat",
					copilot.present,
					copilot.detail,
				),
			]);
			return copilot.present ? 0 : 1;
		}
		const status = statusForResolvedConnection(resolved, auth);
		emit([
			statusCells(
				resolved.authConnection.providerId,
				resolved.runtime.displayName,
				status.credentialType,
				status.available,
				status.detail ?? status.source,
			),
		]);
		return status.available ? 0 : 1;
	}

	// Copilot's row is its runtime's own login; the runtime starts only when its SDK component is installed.
	emit(
		statusRows(await withOwnLogin(listConnectableProviderRows(), input.isTTY === true && output.isTTY === true), auth),
	);
	return 0;
}

function runLogout(args: ReadonlyArray<string>): Promise<number> | number {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(USAGE);
		return 0;
	}
	if (args.some((arg) => arg.startsWith("-"))) {
		printError(`unknown flag: ${args.find((arg) => arg.startsWith("-"))}`);
		process.stderr.write(USAGE);
		return 2;
	}
	const connection = args[0];
	if (!connection) {
		const choices = listLogoutChoices();
		if (!input.isTTY || !output.isTTY) {
			process.stdout.write(renderLogoutChoices(choices));
			process.stderr.write(USAGE);
			return 2;
		}
		return promptForLogoutChoice(choices).then((picked) => (picked ? logoutChoice(picked) : 1));
	}
	if (args.length > 1) {
		printError("auth logout accepts at most one connection or runtime");
		process.stderr.write(USAGE);
		return 2;
	}

	const resolved = resolveLogoutReference(connection);
	if (!resolved) {
		printError(`unknown connection or runtime: ${connection}`);
		process.stderr.write(USAGE);
		return 2;
	}
	const auth = openAuthStorage();
	warnIfCredentialsDamaged(auth);
	const status = statusForResolvedConnection(resolved, auth);
	if (!status.available && auth.damageReason() === null && resolved.connection === null) {
		// Logout by runtime id never drops a connection's own key; name those connections.
		const keyed = readSettings()
			.connections.filter((t) => t.runtime === resolved.runtime.id && connectionRequiresAuth(t, resolved.runtime))
			.filter(
				(t) => auth.statusForConnection(resolveAuthConnection(t, resolved.runtime), { includeFallback: false }).available,
			)
			.map((t) => t.id);
		if (keyed.length > 0) {
			printError(
				`no stored credential for runtime ${resolved.authConnection.providerId}; connection keys are stored for ${keyed.join(", ")}. Run \`pancode auth logout <connection-id>\` to drop one`,
			);
			return 1;
		}
	}
	return removeStoredCredential(auth, status.storedRef ?? resolved.authConnection.providerId, status);
}

/**
 * Copilot's credential belongs to the official runtime (`copilot login`): this step installs the SDK component
 * when needed and confirms which account the runtime is signed in as. PanCode stores nothing.
 */
async function loginCopilotSdk(): Promise<number> {
	const interactive = input.isTTY === true && output.isTTY === true;
	const rl = interactive ? createInterface({ input, output }) : null;
	try {
		const result = await prepareCopilotSdk({
			...(rl
				? {
						confirm: (question: string) => askYesNo(rl, question, false),
						signIn: () =>
							offerCopilotSignIn({
								confirm: (question) => askYesNo(rl, question, true),
								pause: () => rl.pause(),
								resume: () => rl.resume(),
								print: (text) => process.stdout.write(`${text}\n`),
							}),
					}
				: {}),
			print: (text) => process.stdout.write(`${text}\n`),
		});
		if (!result.ok) {
			printError(result.message);
			return 1;
		}
		printOk(`GitHub Copilot ready as ${result.account.login}`);
		return 0;
	} finally {
		rl?.close();
	}
}

export async function runAuthCommand(args: ReadonlyArray<string>): Promise<number> {
	// Bare `auth` is `auth status`, so `auth --json` is its JSON form.
	const bareStatus = args[0] === "--json";
	const subcommand = bareStatus ? "status" : (args[0] ?? "status");
	const rest = bareStatus ? args : args.slice(1);
	if (subcommand === "list") {
		if (rest.includes("--help") || rest.includes("-h")) {
			process.stdout.write(USAGE);
			return 0;
		}
		const json = rest.includes("--json");
		if (rest.some((arg) => arg !== "--json")) {
			printError("auth list takes no arguments other than --json");
			process.stderr.write(USAGE);
			return 2;
		}
		warnIfCredentialsDamaged(openAuthStorage());
		const rows = await withOwnLogin(listConnectableProviderRows(), input.isTTY === true && output.isTTY === true);
		if (json) writeJson(process.stdout, jsonDocument({ runtimes: connectableJson(rows) }));
		else printConnectableListing(rows);
		return 0;
	}
	if (subcommand === "status") return runStatus(rest);
	if (subcommand === "login") return runLogin(rest);
	if (subcommand === "logout") return runLogout(rest);
	if (subcommand === "--help" || subcommand === "-h") {
		process.stdout.write(USAGE);
		return 0;
	}
	printError(`unknown auth subcommand: ${subcommand}`);
	process.stderr.write(USAGE);
	return 2;
}
