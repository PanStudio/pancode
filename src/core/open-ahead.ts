// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { close, open, readdirSync } from "node:fs";
import { join } from "node:path";
import { resolvePackageRoot } from "./package-root.js";

/** What a start reads from the package, the first screen first: the chunks, their packages, the texts. */
const START_FILES: ReadonlyArray<readonly [directory: string, files: RegExp]> = [
	["dist", /^boot-(?:launch|shell)/],
	["dist", /^(?:boot-(?!launch|shell)|shared-)/],
	["node_modules/@earendil-works", /\.js$/],
	["node_modules/smol-toml/dist", /\.js$/],
	["src/domains/prompts/fragments", /\.md$/],
	["src/domains/agents", /\.md$/],
	["hub/packs/skills", /SKILL\.md$/],
];

/** Enough to keep the thread pool busy while a module holds the event loop, and far from the limit of open files. */
const OPEN_AT_ONCE = 2048;

/**
 * Open every file of a start ahead of its use, on Windows only. The virus scanner there reads a file when it is first
 * opened, about 25 ms each, and the loader opens some 450 one after the other: 8 of the 9 seconds of the first start of
 * a new version. The compile cache that start writes cost the second one 2 to 4 seconds the same way. Sixteen
 * threads open them side by side, and files opened before cost nothing that could be measured.
 */
export function openStartFilesAhead(compileCache: string | null): void {
	if (process.platform !== "win32") return;
	const root = resolvePackageRoot();
	const paths: string[] = [];
	const collect = (directory: string, files: RegExp): void => {
		try {
			for (const name of readdirSync(directory, { recursive: true, encoding: "utf8" }))
				if (files.test(name)) paths.push(join(directory, name));
		} catch {
			// This install does not have the directory; the start reads its files as it always did.
		}
	};
	// The package first: loading holds the event loop from here on, so only the first OPEN_AT_ONCE are opened in time, and
	// a compile cache that several versions wrote to holds more files than that.
	for (const [directory, files] of START_FILES) collect(join(root, directory), files);
	if (compileCache !== null) collect(compileCache, /./);
	let next = 0;
	const openNext = (): void => {
		const path = paths[next++];
		if (path === undefined) return;
		open(path, "r", (error, fd) => {
			if (error) openNext();
			else close(fd, openNext);
		});
	};
	// libuv reads the size of its pool once, at the first use, which is here. Tool commands must not inherit it.
	const operatorSize = process.env.UV_THREADPOOL_SIZE;
	if (!operatorSize) process.env.UV_THREADPOOL_SIZE = "16";
	for (let started = 0; started < OPEN_AT_ONCE; started += 1) openNext();
	if (!operatorSize) Reflect.deleteProperty(process.env, "UV_THREADPOOL_SIZE");
}
