// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { launchTicket, remoteServerMeta } from "../local-server.js";
import { listenAddress, networkOrigin } from "../options.js";
import {
	getVersionInfo,
	makeDirectory,
	ownerIdentity,
	ownerState,
	resolvePackageRoot,
	resolvePancodeDirs,
	runningBuildId,
	startedUnderPancodeAgent,
	withStateFileLock,
} from "../pancode/http-shims.js";
import { sameInstallation } from "./background.js";
import { missing, readReplacedFile } from "./fs-util.js";

const path = Type.String({ minLength: 1, maxLength: 4096 });
const text = Type.String({ minLength: 1, maxLength: 256 });
const nullable = Type.Union([text, Type.Null()]);
const roles = ["config", "data", "state", "cache"] as const;
const AppRecord = Type.Object(
	{
		host: text,
		env: Type.Optional(text),
		pid: Type.Integer({ minimum: 1, maximum: 0x7fffffff }),
		birthToken: nullable,
		pidNs: nullable,
		bootId: nullable,
		port: Type.Integer({ minimum: 1, maximum: 65535 }),
		listen: nullable,
		tailnet: Type.Optional(Type.Boolean()),
		token: Type.String({ pattern: "^[A-Za-z0-9_-]{32,256}$" }),
		pancode: text,
		build: nullable,
		packageRoot: path,
		roots: Type.Object({ config: path, data: path, state: path, cache: path }, { additionalProperties: false }),
	},
	{ additionalProperties: false },
);
type AppRecord = Static<typeof AppRecord>;
const Registry = Type.Object({ apps: Type.Array(AppRecord, { maxItems: 32 }) }, { additionalProperties: false });
const invalid = () => new Error("The GUI discovery record is not private or is invalid; refusing to select an app.");
const owned = (stat: Stats, mask: number) =>
	(!process.getuid || stat.uid === process.getuid()) && (process.platform === "win32" || (stat.mode & mask) === 0);

async function registryFile() {
	const state = resolvePancodeDirs().state;
	await makeDirectory(state, 0o700);
	const root = await realpath(state);
	if (!owned(await lstat(root), 0o022)) throw invalid();
	const gui = join(root, "gui");
	await makeDirectory(gui, 0o700);
	const info = await lstat(gui);
	if (!info.isDirectory() || !owned(info, 0o022) || (await realpath(gui)) !== gui) throw invalid();
	return join(gui, "foreground.json");
}

async function records(file: string): Promise<AppRecord[]> {
	let info: Stats;
	try {
		info = await lstat(file);
	} catch (error) {
		if (missing(error)) return [];
		throw error;
	}
	const accept = (s: Stats) => s.isFile() && s.nlink === 1 && owned(s, 0o077);
	// No link left: another app replaced the file during the lstat, and the read below judges the new one.
	if ((info.nlink !== 0 && !accept(info)) || (await realpath(file)) !== file) throw invalid();
	const bytes = await readReplacedFile(file, 128 * 1024, accept, invalid);
	let data: unknown;
	try {
		data = JSON.parse(bytes.toString("utf8"));
	} catch {
		throw invalid();
	}
	if (!Value.Check(Registry, data)) throw invalid();
	for (const app of data.apps) {
		if (!isAbsolute(app.packageRoot) || !roles.every((role) => isAbsolute(app.roots[role]))) throw invalid();
		if (app.listen !== null && listenAddress(app.listen) !== app.listen) throw invalid();
	}
	return data.apps.filter((app) => ownerState(app) !== "gone");
}

/** Each live listener keeps a slot, including the managed background app at its actual fallback port. */
async function changeRecords(change: (apps: AppRecord[]) => AppRecord[]) {
	const file = await registryFile();
	await withStateFileLock(
		file,
		async () => {
			const data = { apps: change(await records(file)) };
			const bytes = JSON.stringify(data);
			if (!Value.Check(Registry, data) || Buffer.byteLength(bytes) > 128 * 1024) throw invalid();
			const tmp = `${file}.${randomUUID()}.tmp`;
			try {
				await writeFile(tmp, bytes, { mode: 0o600, flag: "wx" });
				await rename(tmp, file);
			} finally {
				await unlink(tmp).catch(() => undefined);
			}
		},
		{ timeoutMs: 5000 },
	);
}

export function recordForeground(port: number, listen: string | null, token: string, tailnet = false) {
	return changeRecords((apps) => [
		...apps.filter((app) => app.token !== token),
		{
			...ownerIdentity(),
			port,
			listen,
			...(tailnet ? { tailnet: true } : {}),
			token,
			roots: resolvePancodeDirs(),
			packageRoot: resolvePackageRoot(),
			pancode: getVersionInfo().pancode,
			build: runningBuildId,
		},
	]);
}
export function forgetForeground(token: string) {
	return changeRecords((apps) => apps.filter((app) => app.token !== token));
}

export class AmbiguousGuiError extends Error {}

/**
 * Discovery never starts a service or selects the last writer. Ambiguity and failed proof are not absence. A command an
 * agent started finds none: joining a running app would sign the agent in as the operator.
 */
export async function discoverApp(forUse: "network-link" | "ssh") {
	if (startedUnderPancodeAgent()) return null;
	const roots = resolvePancodeDirs();
	let selected: AppRecord | null = null;
	for (const app of await records(await registryFile())) {
		if (
			(forUse === "network-link" && app.listen === null && app.tailnet !== true) ||
			!roles.every((role) => roots[role] === app.roots[role]) ||
			app.pancode !== getVersionInfo().pancode ||
			app.build !== runningBuildId ||
			ownerState(app) !== "alive" ||
			!(await sameInstallation(app.packageRoot, resolvePackageRoot()))
		)
			continue;
		const meta = await remoteServerMeta(app.port, app.port, app.token);
		if (!meta || meta.pancode !== app.pancode || meta.build !== app.build)
			throw new Error("The recorded GUI did not prove its identity and build on its recorded port.");
		if (selected)
			throw new AmbiguousGuiError(
				"Multiple matching GUI servers are running in this PanCode home. Stop the extra apps and retry.",
			);
		selected = app;
	}
	return selected;
}

export function appLinks(app: AppRecord, path: string) {
	const link = async (origin: string) => {
		const ticket = await launchTicket(app.port, app.token);
		if (!ticket) throw new Error("The running GUI issued no launch ticket.");
		return `${origin}${path}#ticket=${ticket}`;
	};
	return {
		local: () => link(`http://127.0.0.1:${app.port}`),
		network: async () => {
			if (app.listen === null) return null;
			const origin = new URL(networkOrigin(app.listen, app.port));
			// As for a managed app, loopback must confirm this network authority at issuance.
			const ticket = await launchTicket(app.port, app.token, origin.host);
			return ticket ? `${origin.origin}${path}#ticket=${ticket}` : null;
		},
		tailnet: async () => {
			if (app.tailnet !== true) return null;
			const meta = await remoteServerMeta(app.port, app.port, app.token);
			if (!meta?.tailnetOrigin) return null;
			const ticket = await launchTicket(app.port, app.token, undefined, true);
			return ticket ? `${meta.tailnetOrigin}${path}#ticket=${ticket}` : null;
		},
	};
}
