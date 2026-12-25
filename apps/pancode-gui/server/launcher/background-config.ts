// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { Token } from "../../contracts/auth.js";
import { resolvePackageRoot, resolvePancodeDirs } from "../pancode/http-shims.js";
import { readReplacedFile } from "./fs-util.js";
import { launchdPlist, serviceHost, serviceIdentity, taskSpec } from "./service-model.js";

const path = Type.String({ minLength: 1, maxLength: 4096 });
const BackgroundConfig = Type.Object(
	{
		v: Type.Literal(1),
		port: Type.Integer({ minimum: 1, maximum: 65535 }),
		/** The address `install --listen` named, where browsers on other machines reach the app. */
		listen: Type.Optional(Type.String({ minLength: 2, maxLength: 45 })),
		/** Whether the background app publishes itself on this computer's Tailscale HTTPS address. */
		tailnet: Type.Optional(Type.Boolean()),
		token: Token,
		roots: Type.Object({ config: path, data: path, state: path, cache: path }, { additionalProperties: false }),
		packageRoot: path,
		path: Type.String({ maxLength: 8192 }),
		launch: Type.Object(
			{ node: path, loader: Type.Optional(path), entry: path, icon: Type.Optional(path) },
			{ additionalProperties: false },
		),
		desktopPrefix: path,
	},
	{ additionalProperties: false },
);
export type BackgroundConfig = Static<typeof BackgroundConfig>;

/** `unit` names the service for this host's manager (systemd, launchd or Task Scheduler); `unitFile` defines it. */
export function backgroundPaths(directory: string, platform: string = process.platform) {
	if (!isAbsolute(directory)) throw new Error("The background directory must be absolute.");
	return {
		directory,
		config: join(directory, "server.json"),
		...serviceIdentity(directory, platform),
		manifest: join(directory, "owner.json"),
	};
}
export async function readBackgroundConfig(file: string): Promise<BackgroundConfig> {
	const data = await readReplacedFile(
		file,
		16_384,
		(stat) =>
			stat.nlink === 1 &&
			(process.platform === "win32" || (stat.mode & 0o077) === 0) &&
			(!process.getuid || stat.uid === process.getuid()),
		() => new Error(`Background credentials at ${file} must be a private regular file owned by this user.`),
	);
	const value: unknown = JSON.parse(data.toString("utf8"));
	if (
		!Value.Check(BackgroundConfig, value) ||
		![...Object.values(value.roots), value.packageRoot, value.desktopPrefix, ...Object.values(value.launch)].every(
			isAbsolute,
		)
	)
		throw new Error(
			`Background configuration at ${file} is invalid. No settings were applied. Stop the PanCode background app if running, delete ${dirname(file)}, then run pancode gui background install.`,
		);
	return value;
}
export async function newBackgroundConfig(
	port: number,
	launch: BackgroundConfig["launch"],
	desktopPrefix: string,
	env = process.env,
	listen?: string,
	tailnet?: boolean,
): Promise<BackgroundConfig> {
	const config = {
		v: 1 as const,
		port,
		...(listen !== undefined ? { listen } : {}),
		...(tailnet ? { tailnet: true } : {}),
		token: randomBytes(32).toString("base64url"),
		roots: resolvePancodeDirs(),
		packageRoot: resolvePackageRoot(),
		path: env.PATH ?? "",
		launch: {
			node: await realpath(launch.node),
			...(launch.loader ? { loader: await realpath(launch.loader) } : {}),
			...(launch.icon ? { icon: await realpath(launch.icon) } : {}),
			entry: await realpath(launch.entry),
		},
		desktopPrefix,
	};
	if (!Value.Check(BackgroundConfig, config) || !isAbsolute(desktopPrefix))
		throw new Error("Invalid background setup options.");
	return config;
}
export function backgroundEnvironment(config: BackgroundConfig): NodeJS.ProcessEnv {
	return {
		PATH: config.path,
		PANCODE_PACKAGE_ROOT: config.packageRoot,
		PANCODE_CONFIG_DIR: config.roots.config,
		PANCODE_DATA_DIR: config.roots.data,
		PANCODE_STATE_DIR: config.roots.state,
		PANCODE_CACHE_DIR: config.roots.cache,
	};
}

/** systemd syntax has its own escaping; neither a shell nor desktop Exec parsing applies. */
export function systemdArgument(value: string) {
	if ([...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
		throw new Error("Service paths cannot contain control characters.");
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}
/** The definition of the background service in its manager's own format. */
export function backgroundUnit(config: BackgroundConfig, directory: string, platform: string = process.platform) {
	const files = backgroundPaths(directory, platform);
	const argv = [
		config.launch.node,
		...(config.launch.loader ? ["--import", config.launch.loader] : []),
		config.launch.entry,
		"--persistent",
		files.config,
	];
	const host = serviceHost(platform);
	if (host === "launchd") return launchdPlist(files.unit, argv);
	if (host === "task-scheduler") return taskSpec(files.unit, argv);
	return [
		"[Unit]",
		"Description=PanCode graphical application",
		"StartLimitIntervalSec=30",
		"StartLimitBurst=5",
		"",
		"[Service]",
		"Type=simple",
		`ExecStart=${argv.map(systemdArgument).join(" ")}`,
		"Restart=on-failure",
		"RestartSec=1",
		"KillMode=control-group",
		"TimeoutStopSec=15",
		"UMask=0077",
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	].join("\n");
}
