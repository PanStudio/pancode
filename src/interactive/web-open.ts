// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { openBrowser } from "../core/open-browser.js";
import { resolvePackageRoot } from "../core/package-root.js";
import type { NoticeLevel } from "../session-control/notice-source.js";

const READY_TIMEOUT_MS = 20_000;
const GUI_URL = /^\[pancode:gui\]\s+(https?:\/\/\S+)\r?\n/mu;

export function createWebOpener(deps: {
	currentSessionId(): string | null;
	notice(level: NoticeLevel, text: string): void;
	printUrl(url: string): void;
}): () => Promise<void> {
	let liveOrigin: string | null = null;
	let pending: Promise<void> | null = null;
	return () => {
		pending ??= (async () => {
			const id = deps.currentSessionId();
			const pagePath = id && id !== "." && id !== ".." ? `/sessions/${encodeURIComponent(id)}` : "/";
			let url = liveOrigin ? `${liveOrigin}${pagePath}` : "";
			if (!url) {
				const root = resolvePackageRoot();
				const entry = join(root, "dist/gui/server.js");
				if (!existsSync(entry))
					throw new Error("The web interface is not built here. Run `pnpm run build` in this checkout.");
				const child = spawn(process.execPath, [entry, "--no-open", "--path", pagePath], {
					env: { ...process.env, PANCODE_PACKAGE_ROOT: root },
					detached: true,
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				});
				url = await new Promise<string>((resolve, reject) => {
					let stdout = "";
					let stderr = "";
					const finish = (outcome: string | Error) => {
						clearTimeout(timer);
						for (const stream of [child.stdout, child.stderr]) stream.removeAllListeners("data");
						child.removeAllListeners("error").removeAllListeners("close");
						if (typeof outcome === "string") resolve(outcome);
						else reject(outcome);
					};
					const timer = setTimeout(() => {
						child.kill("SIGTERM");
						finish(new Error("Timed out waiting for the local web server to start."));
					}, READY_TIMEOUT_MS);
					child.stdout.on("data", (chunk: Buffer) => {
						stdout += chunk.toString("utf8");
						const matched = GUI_URL.exec(stdout)?.[1];
						if (!matched) return;
						for (const stream of [child.stdout, child.stderr]) stream.resume();
						for (const handle of [child.stdout, child.stderr, child]) (handle as { unref?: () => void }).unref?.();
						finish(matched);
					});
					child.stderr.on("data", (chunk: Buffer) => {
						stderr = (stderr + chunk.toString("utf8")).slice(-4096);
					});
					child.once("error", finish);
					child.once("close", (code) => {
						const matched = GUI_URL.exec(`${stdout}\n`)?.[1];
						if (matched) return finish(matched);
						const detail = stderr
							.split(/\r?\n/u)
							.map((line) => line.trim().replace(/^\[pancode:gui\]\s+/u, ""))
							.filter(Boolean)
							.at(-1);
						finish(new Error(detail ?? `Web server exited before ready (code ${code ?? "signal"}).`));
					});
				});
				if (child.exitCode === null && child.signalCode === null) {
					liveOrigin = new URL(url).origin;
					child.once("exit", () => {
						liveOrigin = null;
					});
				}
			}
			if (openBrowser(url)) deps.notice("info", `Opened on the web: ${url.split("#")[0]}`);
			else deps.printUrl(url);
		})()
			.catch((error: unknown) => {
				deps.notice("error", error instanceof Error ? error.message : "Could not open on the web.");
			})
			.finally(() => {
				pending = null;
			});
		return pending;
	};
}
