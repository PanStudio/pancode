// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { dirname, join } from "node:path";
import { errorText } from "../../core/type-guards.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import type { Installation } from "./install-method.js";
import { readInstallerRecord } from "./install-method.js";

/** Hard cap on one background installer run. */
export const NATIVE_UPDATE_TIMEOUT_MS = 10 * 60_000;

/** Which switch turned background installs off; null when they are on (#436). */
type AutoUpdateBlocker = "env" | "setting" | "installer" | "pin";

/**
 * The effective background-install policy of a native install: the
 * environment opt-out, the `interface.autoUpdate` setting, the installer's
 * recorded `autoUpdate` flag and a version pin must all allow it. Null for
 * every other install kind, which never installs from a session.
 */
export function nativeAutoUpdatePolicy(
	installation: Installation,
	setting: boolean,
): { enabled: boolean; blocker: AutoUpdateBlocker | null } | null {
	if (installation.kind !== "installer" || !installation.installer) return null;
	const record = readInstallerRecord(installation.installer.root);
	const blocker: AutoUpdateBlocker | null =
		process.env.PANCODE_AUTO_UPDATE === "0"
			? "env"
			: !setting
				? "setting"
				: !record?.autoUpdate
					? "installer"
					: record.versionPin
						? "pin"
						: null;
	return { enabled: blocker === null, blocker };
}

interface NativeUpdateResult {
	ok: boolean;
	exitCode: number | null;
	/** Last non-empty stderr line of a failed run, at most 160 characters. */
	detail: string;
	/** The detached wrapper running the installer; its outcome arrives in the result file. */
	pid?: number;
}

/**
 * Runs the installer and leaves its outcome where the next probe merges it. Plain JavaScript passed to
 * `node -e`, so it imports nothing from the prefix the installer is about to replace. A successful run then
 * asks the newly activated version to restart an idle background app that runs from this install, since the
 * installer ran without its post-install step.
 */
const WRAPPER = String.raw`
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const errorText = (e) => (e instanceof Error ? e.message : String(e));
const [file, args, out, from, to, attempt, installRoot, stateDir, restartBackground] = JSON.parse(process.argv[1]);
const r = spawnSync(file, args, { stdio: ["ignore", "ignore", "pipe"], timeout: ${NATIVE_UPDATE_TIMEOUT_MS}, killSignal: "SIGTERM", windowsHide: true, maxBuffer: 1 << 20 });
const last = String(r.stderr || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop();
const detail = r.status === 0 ? "" : r.error && r.error.code === "ETIMEDOUT" ? "timed out after 10 minutes" : last || (r.signal ? "killed by " + r.signal : "exit " + r.status);
const payload = { at: Date.now(), from, to, ok: r.status === 0, exitCode: r.status, detail: detail.slice(0, 160), pid: process.pid, attempt };
const publish = () => {
	fs.writeFileSync(out + ".tmp", JSON.stringify(payload));
	fs.renameSync(out + ".tmp", out);
};
// Publish the install result before restarting the background GUI so a systemd unit restart that kills this cgroup cannot erase a completed install.
publish();
if (r.status === 0 && restartBackground) {
	try {
		const canonical = (p) => {
			let v;
			try { v = fs.realpathSync(p); } catch { v = path.resolve(p); }
			return process.platform === "win32" ? v.toLowerCase() : v;
		};
		const versions = canonical(path.join(installRoot, "versions")) + path.sep;
		const background = path.join(stateDir, "gui", "background");
		if (fs.existsSync(path.join(background, "owner.json"))) {
			const server = JSON.parse(fs.readFileSync(path.join(background, "server.json"), "utf8"));
			const manifest = JSON.parse(fs.readFileSync(path.join(installRoot, "install.json"), "utf8"));
			if (
				typeof server.packageRoot === "string" &&
				canonical(server.packageRoot).startsWith(versions) &&
				manifest.schema === 3 &&
				manifest.kind === "pancode-installer" &&
				typeof manifest.node === "string" &&
				typeof manifest.current === "string" &&
				canonical(manifest.current).startsWith(versions)
			) {
				const entry = path.join(manifest.current, "lib", "node_modules", "pancode", "dist", "cli", "index.js");
				if (fs.existsSync(entry) && fs.existsSync(manifest.node)) {
					const cleanEnv = Object.assign({}, process.env);
					delete cleanEnv.PANCODE_PACKAGE_ROOT;
					const restart = spawnSync(manifest.node, [entry, "gui", "background", "restart", "--if-idle"], { stdio: ["ignore", "ignore", "pipe"], timeout: 60000, windowsHide: true, env: cleanEnv, maxBuffer: 1 << 20 });
					if (restart.error) throw restart.error;
					if (restart.status !== 0) {
						const restartLast = String(restart.stderr || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop();
						throw new Error(restartLast || (restart.signal ? "killed by " + restart.signal : "exit " + restart.status));
					}
				}
			}
		}
	} catch (err) {
		const restartError = errorText(err).replace(/\s+/g, " ").trim().slice(0, 160);
		payload.restartError = restartError || "background GUI restart failed";
		publish();
	}
}
`;

/**
 * A new prefix is activated without touching state or restarting the current session. The installer runs
 * under a detached wrapper, so quitting the session that started it no longer cancels a download the next
 * boot is waiting for; install.sh's watchdog follows the wrapper, which lives exactly as long as the run.
 */
export async function runNativeBackgroundUpdate(
	installation: Installation,
	version: string,
	signal: AbortSignal,
	setting: boolean,
	outcome: { resultPath: string; from: string; attempt: string },
): Promise<NativeUpdateResult> {
	const skipped = (detail: string): NativeUpdateResult => ({ ok: false, exitCode: null, detail });
	const policy = nativeAutoUpdatePolicy(installation, setting);
	if (!policy?.enabled || !installation.installer)
		return skipped(`auto-update off (${policy?.blocker ?? "not native"})`);
	const record = readInstallerRecord(installation.installer.root);
	if (!record) return skipped("installer record unreadable");
	const windows = process.platform === "win32";
	const args = windows
		? [
				"-NoProfile",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				join(installation.root, "scripts", "install.ps1"),
				"-InstallDir",
				record.root,
				"-BinDir",
				dirname(record.launcher),
				"-Channel",
				record.channel,
				"-Version",
				version,
				"-NoPostInstall",
				"-NoModifyPath",
			]
		: [
				join(installation.root, "scripts", "install.sh"),
				"--install-dir",
				record.root,
				"--bin-dir",
				dirname(record.launcher),
				"--channel",
				record.channel,
				"--version",
				version,
				"--no-post-install",
				"--no-modify-path",
			];
	const env = Object.fromEntries(
		Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
	);
	// The exact download target is not an operator pin; the installer preserves the recorded policy.
	env.PANCODE_BACKGROUND_UPDATE = "1";
	env.PANCODE_BACKGROUND_CURRENT = record.current;
	delete env.PANCODE_BUNDLE;
	delete env.PANCODE_VERSION;
	// A GUI server pins its own package root; the installer and the restarted app must not inherit it.
	delete env.PANCODE_PACKAGE_ROOT;
	// Inside the macOS LaunchAgent a restart would boot out the very job that runs this wrapper.
	const restartBackground = !(process.platform === "darwin" && process.argv.includes("--persistent"));
	signal.throwIfAborted();
	const { spawn } = await import("node:child_process");
	// A session that quit while the module loaded starts no wrapper; its caller releases the lease.
	signal.throwIfAborted();
	try {
		const payload = [
			windows ? "powershell.exe" : "sh",
			args,
			outcome.resultPath,
			outcome.from,
			version,
			outcome.attempt,
			record.root,
			resolvePancodeDirs().state,
			restartBackground,
		];
		const child = spawn(process.execPath, ["-e", WRAPPER, JSON.stringify(payload)], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
			env,
		});
		child.on("error", () => undefined);
		child.unref();
		if (child.pid === undefined) return skipped("could not start the installer");
		return { ok: true, exitCode: null, detail: "", pid: child.pid };
	} catch (error) {
		return skipped(errorText(error));
	}
}
