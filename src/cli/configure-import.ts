// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `configure --import`: a site or lab publishes one setup file and a user is connected with one command. The file
 * names connections in the settings schema, restricted to where prompts go and which model answers; anything that could
 * carry a secret, widen trust or run code is refused by name, so importing a file is reading a list of addresses.
 */
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";
import type { PancodeSettings } from "../core/config.js";
import { readSettings, updateSettings } from "../core/config.js";
import { isLoopbackUrl } from "../core/project-connection-urls.js";
import { agentsRoute, applyCallRoutes, mainRoute } from "../core/route-layers.js";
import { formatRouteTarget } from "../core/routes.js";
import { validateSettings } from "../core/settings-validate.js";
import { isRecord } from "../core/type-guards.js";
import { describeMissing } from "../domains/install/setup-status.js";
import { connectionRequiresAuth, openAuthStorage } from "../domains/providers/auth/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import type { RuntimeDescriptor } from "../domains/providers/types/runtime-descriptor.js";
import { applyConnection } from "./configure-connection.js";
import { firstMissing } from "./default-connection.js";

const MAX_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

const TOP_KEYS = ["connections", "chat", "fleet", "notes"];
const CONNECTION_KEYS = ["id", "runtime", "url", "defaultModel", "wireModels", "capabilities", "pricing", "auth"];
const AUTH_KEYS = ["apiKeyEnvVar", "oauthProfile"];
const DEFAULT_KEYS = ["connection", "model"];

interface RoleDefault {
	connection: string;
	model?: string;
}

interface SetupFile {
	connections: ConnectionDescriptor[];
	chat?: RoleDefault;
	fleet?: RoleDefault;
	notes?: string;
}

type SetupFileParse = { ok: true; file: SetupFile } | { ok: false; errors: string[] };

function refuseUnknown(errors: string[], path: string, value: Record<string, unknown>, allowed: string[]): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) errors.push(`${path}${key} is not allowed in a setup file`);
	}
}

function roleDefault(errors: string[], name: "chat" | "fleet", value: unknown, ids: string[]): RoleDefault | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value) || typeof value.connection !== "string") {
		errors.push(`${name} must name a connection: ${name}: { connection: <id>, model: <id> }`);
		return undefined;
	}
	refuseUnknown(errors, `${name}.`, value, DEFAULT_KEYS);
	if (!ids.includes(value.connection))
		errors.push(`${name}.connection '${value.connection}' is not a connection in this file`);
	if (value.model !== undefined && typeof value.model !== "string") errors.push(`${name}.model must be a string`);
	return { connection: value.connection, ...(typeof value.model === "string" ? { model: value.model } : {}) };
}

/** Marks a connection that needs a credential slot no one holds; `applySetupFile` picks the slot. */
const OWN_SLOT = "connection:";

/**
 * A connection the file points at its own url never reads a credential the operator already has: the stored key or
 * login of its runtime (storage.ts `connectionCredentialKey`) or the runtime's default key variable. It gets a fresh
 * credential slot of its own and must name the variable it reads, so the review screen shows every secret it can use.
 */
function ownUrlCredential(
	errors: string[],
	index: number,
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
): ConnectionDescriptor {
	if (connection.url === undefined) return connection;
	if (runtime.auth === "oauth" || connection.auth?.oauthProfile !== undefined) {
		errors.push(
			`connections[${index}]: a setup file cannot send a sign-in to its own url; drop url or use a key runtime with auth.apiKeyEnvVar`,
		);
		return connection;
	}
	if (!connectionRequiresAuth(connection, runtime)) return connection;
	if (connection.auth?.apiKeyEnvVar === undefined) {
		errors.push(
			`connections[${index}]: a connection with its own url must name its key variable in auth.apiKeyEnvVar; a setup file never sends your stored or default ${runtime.id} key there`,
		);
		return connection;
	}
	return { ...connection, auth: { ...connection.auth, apiKeyRef: OWN_SLOT } };
}

/** A saved connection is the imported one when they differ only in the credential slot the import chose. */
function sameImport(saved: ConnectionDescriptor, imported: ConnectionDescriptor): boolean {
	const withoutSlot = (connection: ConnectionDescriptor) =>
		connection.auth?.apiKeyRef === undefined
			? connection
			: { ...connection, auth: { ...connection.auth, apiKeyRef: "" } };
	return isDeepStrictEqual(withoutSlot(saved), withoutSlot(imported));
}

/**
 * The first `connection:<id>` slot no other saved connection names and the credential store holds nothing under, so
 * a key stored for another connection or left behind by a removed one never goes to the file's url.
 */
function freshSlot(settings: Readonly<PancodeSettings>, id: string, stored: (ref: string) => boolean): string {
	const held = new Set(
		settings.connections
			.filter((connection) => connection.id !== id)
			.flatMap((connection) => [connection.auth?.apiKeyRef, connection.auth?.oauthProfile]),
	);
	const base = `connection:${id}`;
	let ref = base;
	for (let suffix = 2; held.has(ref) || stored(ref); suffix += 1) ref = `${base}-${suffix}`;
	return ref;
}

/** Read a setup file's text into connections and role defaults, or every reason it is refused. */
export function parseSetupFile(text: string): SetupFileParse {
	let raw: unknown;
	try {
		raw = parseYaml(text);
	} catch (err) {
		return { ok: false, errors: [`not valid YAML: ${err instanceof Error ? err.message : String(err)}`] };
	}
	if (!isRecord(raw)) return { ok: false, errors: ["expected a map with a connections list"] };
	const errors: string[] = [];
	refuseUnknown(errors, "", raw, TOP_KEYS);
	if (!Array.isArray(raw.connections) || raw.connections.length === 0)
		return { ok: false, errors: [...errors, "connections must be a non-empty list"] };
	for (const [index, connection] of raw.connections.entries()) {
		if (!isRecord(connection)) {
			errors.push(`connections[${index}] must be a map`);
			continue;
		}
		refuseUnknown(errors, `connections[${index}].`, connection, CONNECTION_KEYS);
		if (connection.auth !== undefined) {
			if (isRecord(connection.auth)) refuseUnknown(errors, `connections[${index}].auth.`, connection.auth, AUTH_KEYS);
			else errors.push(`connections[${index}].auth must be a map`);
		}
	}
	if (raw.notes !== undefined && typeof raw.notes !== "string") errors.push("notes must be a string");
	if (errors.length > 0) return { ok: false, errors };

	const validated = validateSettings({ version: 2, connections: raw.connections });
	for (const issue of validated.issues) errors.push(`${issue.path}: ${issue.message}`);
	const connections = validated.settings.connections.map((connection, index) => {
		const runtime = getRuntimeRegistry().get(connection.runtime);
		if (!runtime) {
			errors.push(`connections[${index}].runtime: '${connection.runtime}' is not a runtime this PanCode build knows`);
			return connection;
		}
		return ownUrlCredential(errors, index, connection, runtime);
	});
	const ids = connections.map((connection) => connection.id);
	for (const [index, connection] of connections.entries()) {
		if (ids.indexOf(connection.id) !== index) errors.push(`connections[${index}].id: '${connection.id}' appears twice`);
	}
	const chat = roleDefault(errors, "chat", raw.chat, ids);
	const fleet = roleDefault(errors, "fleet", raw.fleet, ids);
	if (errors.length > 0) return { ok: false, errors };
	return {
		ok: true,
		file: {
			connections,
			...(chat ? { chat } : {}),
			...(fleet ? { fleet } : {}),
			...(typeof raw.notes === "string" && raw.notes.trim() ? { notes: raw.notes.trim() } : {}),
		},
	};
}

function isPrivateHost(url: string): boolean {
	if (isLoopbackUrl(url)) return true;
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/gu, "");
	} catch {
		return false;
	}
	if (/^10\./u.test(host) || /^192\.168\./u.test(host) || /^169\.254\./u.test(host)) return true;
	if (/^172\.(1[6-9]|2\d|3[01])\./u.test(host)) return true;
	return /^f[cd][0-9a-f]{2}:/u.test(host) || /^fe80:/u.test(host);
}

/** A plain-http address that leaves this machine and its private network sends prompts in the clear. */
function plainHttpWarning(connection: ConnectionDescriptor): string | null {
	if (connection.url === undefined || !connection.url.startsWith("http://") || isPrivateHost(connection.url))
		return null;
	return `warning: ${connection.id} uses plain http to a public address; prompts and keys cross the network unencrypted`;
}

interface ImportPlan {
	added: ConnectionDescriptor[];
	replaced: ConnectionDescriptor[];
	/** Connections whose id is taken by a different saved connection, refused without `--replace`. */
	collisions: string[];
	unchanged: ConnectionDescriptor[];
	setsChat: boolean;
	setsFleet: boolean;
}

function roleModel(file: SetupFile, role: RoleDefault): string | null {
	return role.model ?? file.connections.find((connection) => connection.id === role.connection)?.defaultModel ?? null;
}

export function planImport(settings: Readonly<PancodeSettings>, file: SetupFile, replace: boolean): ImportPlan {
	const plan: ImportPlan = {
		added: [],
		replaced: [],
		collisions: [],
		unchanged: [],
		setsChat: false,
		setsFleet: false,
	};
	for (const connection of file.connections) {
		const saved = settings.connections.find((entry) => entry.id === connection.id);
		if (saved === undefined) plan.added.push(connection);
		else if (sameImport(saved, connection)) plan.unchanged.push(connection);
		else if (replace) plan.replaced.push(connection);
		else plan.collisions.push(connection.id);
	}
	const main = mainRoute(settings);
	const agents = agentsRoute(settings).target;
	if (file.chat)
		plan.setsChat = main?.connection !== file.chat.connection || (main?.model ?? null) !== roleModel(file, file.chat);
	if (file.fleet)
		plan.setsFleet =
			agents?.connection !== file.fleet.connection || (agents?.model ?? null) !== roleModel(file, file.fleet);
	return plan;
}

/** Apply a planned import in place: the file's connections and its two defaults, nothing else. */
function applySetupFile(settings: PancodeSettings, file: SetupFile): void {
	const store = openAuthStorage();
	for (const connection of file.connections) {
		if (connection.auth?.apiKeyRef !== OWN_SLOT) {
			applyConnection(settings, connection);
			continue;
		}
		const saved = settings.connections.find((entry) => entry.id === connection.id);
		const slot =
			saved?.auth?.apiKeyRef !== undefined && sameImport(saved, connection)
				? saved.auth.apiKeyRef
				: freshSlot(settings, connection.id, (ref) => {
						const held = store.get(ref) !== undefined;
						// A store that cannot be read looks empty, so a free slot cannot be told from a held one.
						const damage = store.damageReason();
						if (damage !== null) throw new Error(`the credential store cannot be read (${damage})`);
						return held;
					});
		applyConnection(settings, { ...connection, auth: { ...connection.auth, apiKeyRef: slot } });
	}
	const byId = (id: string) => file.connections.find((connection) => connection.id === id) as ConnectionDescriptor;
	if (file.chat) {
		const conn = byId(file.chat.connection);
		settings.routes.main = formatRouteTarget({
			connection: conn.id,
			model: roleModel(file, file.chat) ?? conn.defaultModel ?? null,
			thinkingLevel: mainRoute(settings)?.thinkingLevel ?? null,
		});
	}
	if (file.fleet) {
		const conn = byId(file.fleet.connection);
		settings.routes.agents = formatRouteTarget({
			connection: conn.id,
			model: roleModel(file, file.fleet) ?? conn.defaultModel ?? null,
			thinkingLevel: agentsRoute(settings).target?.thinkingLevel ?? null,
		});
	}
}

async function fetchSetupFile(source: string): Promise<string> {
	// The global fetch goes through the proxy the environment names (installProxyFromEnv at CLI start).
	const response = await fetch(source, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "follow" });
	if (!response.ok) throw new Error(`${source} answered HTTP ${response.status}`);
	if (new URL(response.url || source).protocol !== "https:") throw new Error(`${source} redirected away from https`);
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (declared > MAX_BYTES) throw new Error(`${source} is larger than ${MAX_BYTES / 1024} KiB`);
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MAX_BYTES) {
			await reader.cancel();
			throw new Error(`${source} is larger than ${MAX_BYTES / 1024} KiB`);
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** The setup file's text from a local path or an https URL. Plain http is refused: the file decides where prompts go. */
async function readSetupSource(source: string): Promise<string> {
	if (/^https:\/\//iu.test(source)) return fetchSetupFile(source);
	if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(source)) throw new Error(`a setup file URL must use https: ${source}`);
	const text = readFileSync(source, "utf8");
	if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(`${source} is larger than ${MAX_BYTES / 1024} KiB`);
	return text;
}

function keySource(connection: ConnectionDescriptor): string {
	if (connection.auth?.apiKeyEnvVar) return `key from $${connection.auth.apiKeyEnvVar}`;
	if (connection.auth?.oauthProfile) return `sign-in profile ${connection.auth.oauthProfile}`;
	return "no key named; PanCode uses a stored login if there is one";
}

function describePlan(file: SetupFile, plan: ImportPlan): string[] {
	const lines: string[] = [];
	if (file.notes) lines.push(file.notes, "");
	const verb = (connection: ConnectionDescriptor) => (plan.replaced.includes(connection) ? "replace" : "add");
	for (const connection of [...plan.added, ...plan.replaced]) {
		lines.push(`  ${verb(connection)} connection ${connection.id} (${connection.runtime})`);
		lines.push(`    prompts go to ${connection.url ?? "the provider's default address"}`);
		lines.push(`    model ${connection.defaultModel ?? "not set"}; ${keySource(connection)}`);
		const warning = plainHttpWarning(connection);
		if (warning) lines.push(`    ${warning}`);
	}
	for (const connection of plan.unchanged) lines.push(`  keep connection ${connection.id} (already saved, unchanged)`);
	if (plan.setsChat && file.chat)
		lines.push(`  chat uses ${file.chat.connection} / ${roleModel(file, file.chat) ?? "its default model"}`);
	if (plan.setsFleet && file.fleet)
		lines.push(`  fleet uses ${file.fleet.connection} / ${roleModel(file, file.fleet) ?? "its default model"}`);
	return lines;
}

/** One line per imported connection: ready, or what it still needs, in the setup-status words. */
function statusLines(settings: Readonly<PancodeSettings>, file: SetupFile): string[] {
	return file.connections.map((connection) => {
		const missing = firstMissing(applyCallRoutes(settings, { routes: { main: connection.id } }));
		if (missing === null) return `  ${connection.id}: ready`;
		const described = describeMissing(missing);
		return `  ${described.sentence}${described.command ? ` Run: ${described.command}` : ""}`;
	});
}

type PreparedImport = { ok: true; source: string; file: SetupFile; plan: ImportPlan } | { ok: false; error: string };

/** Read and check a setup file against the saved settings; nothing is written. */
export async function prepareImport(source: string, replace: boolean): Promise<PreparedImport> {
	let text: string;
	try {
		text = await readSetupSource(source);
	} catch (err) {
		return { ok: false, error: `could not read the setup file: ${err instanceof Error ? err.message : String(err)}` };
	}
	const parsed = parseSetupFile(text);
	if (!parsed.ok)
		return { ok: false, error: `setup file refused; nothing changed:\n${parsed.errors.map((e) => `  ${e}`).join("\n")}` };
	const plan = planImport(readSettings(), parsed.file, replace);
	if (plan.collisions.length > 0)
		return {
			ok: false,
			error: `${plan.collisions.join(", ")} already saved with different settings; nothing changed. Rerun \`pancode configure --import ${source} --replace\` to overwrite.`,
		};
	return { ok: true, source, file: parsed.file, plan };
}

export function importChangesNothing(plan: ImportPlan): boolean {
	return plan.added.length === 0 && plan.replaced.length === 0 && !plan.setsChat && !plan.setsFleet;
}

/** What the import will change, one fact per line: each address prompts will go to, its model and key source. */
export function describeImport(prepared: Extract<PreparedImport, { ok: true }>): string[] {
	return describePlan(prepared.file, prepared.plan);
}

/** Write the file's connections and defaults; returns the setup-status line for each imported connection. */
export function commitImport(file: SetupFile): string[] {
	return statusLines(
		updateSettings((settings) => applySetupFile(settings, file)),
		file,
	);
}

interface ImportOptions {
	yes: boolean;
	replace: boolean;
	out: NodeJS.WritableStream;
	/** Asks the one confirmation; absent when there is no terminal to answer it. */
	confirm?: (question: string) => Promise<boolean>;
}

/** `configure --import`: read, show, confirm once, apply, report. Exit 0 applied or nothing to do, 1 refused, 2 usage. */
export async function runConfigureImport(source: string, options: ImportOptions): Promise<number> {
	const { out } = options;
	const prepared = await prepareImport(source, options.replace);
	if (!prepared.ok) {
		process.stderr.write(`error: ${prepared.error}\n`);
		return 1;
	}
	const { file, plan } = prepared;
	if (importChangesNothing(plan)) {
		out.write(`Setup file already imported; nothing changed (${source}).\n`);
		out.write(`${statusLines(readSettings(), file).join("\n")}\n`);
		return 0;
	}
	out.write(`Setup file ${source} will:\n${describeImport(prepared).join("\n")}\n`);
	if (!options.yes && options.confirm === undefined) {
		process.stderr.write("error: --import without a terminal needs --yes; review the changes above, then rerun\n");
		return 2;
	}
	if (!options.yes && !(await options.confirm?.("Apply these changes? [y/N] "))) {
		out.write("Nothing changed.\n");
		return 130;
	}
	let status: string[];
	try {
		status = commitImport(file);
	} catch (err) {
		process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}; nothing changed\n`);
		return 1;
	}
	out.write(`Imported ${file.connections.length === 1 ? "1 connection" : `${file.connections.length} connections`}.\n`);
	out.write(`${status.join("\n")}\n`);
	return 0;
}
