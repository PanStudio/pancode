// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { canOpenBrowser, openBrowser } from "../core/open-browser.js";
import { resolvePackageRoot } from "../core/package-root.js";
import { getTerminationCoordinator } from "../core/termination.js";
import type { NoticeLevel } from "../session-control/notice-source.js";

export function createWebOpener(deps: {
	currentSessionId(): string | null;
	notice(level: NoticeLevel, text: string): void;
	printUrl(text: string): void;
}): () => Promise<void> {
	let closeOwned: (() => void) | null = null;
	let pending: Promise<void> | null = null;
	getTerminationCoordinator().onDrain(() => closeOwned?.());
	return () => {
		pending ??= (async () => {
			const root = resolvePackageRoot();
			const entry = join(root, "dist/gui/server.js");
			if (!existsSync(entry))
				throw new Error("The web interface is not built here. Run `pnpm run build` in this checkout.");
			process.env.PANCODE_PACKAGE_ROOT = root;
			const gui = (await import(pathToFileURL(entry).href)) as {
				resolveGuiSessionLink(pagePath: string, mintTicket?: boolean): Promise<{ url: string | null; plainUrl: string }>;
				closeOwnedGuiServer(): void;
			};
			closeOwned = gui.closeOwnedGuiServer;
			const id = deps.currentSessionId();
			const pagePath = id && id !== "." && id !== ".." ? `/sessions/${encodeURIComponent(id)}` : "/";
			const { url, plainUrl } = await gui.resolveGuiSessionLink(pagePath, canOpenBrowser());
			if (url && openBrowser(url)) deps.notice("info", `Handed session link to the browser: ${plainUrl}`);
			else
				deps.printUrl(
					`${plainUrl}\nNo local browser was opened; run \`pancode gui --no-open --path ${pagePath}\` in a terminal for a fresh authenticated link.`,
				);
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
