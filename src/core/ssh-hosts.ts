// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isStrictDescendant } from "./path-containment.js";

/** Read literal aliases only. Asking ssh to expand the config could run Match exec. */
export function sshHostAliases(home: string): string[] {
	const root = path.join(home, ".ssh");
	const seen = new Set<string>();
	const hosts = new Set<string>();
	const read = (file: string): void => {
		if (seen.size >= 32 || hosts.size >= 128 || seen.has(file) || !isStrictDescendant(file, root)) return;
		seen.add(file);
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (!stat?.isFile() || stat.size > 256 * 1024 || !isStrictDescendant(realpathSync(file), realpathSync(root))) return;
		for (const line of readFileSync(file, "utf8").split(/\r?\n/u)) {
			const match = /^\s*(host|include)(?:\s*=\s*|\s+)([^#]+)/iu.exec(line);
			if (!match?.[2]) continue;
			for (const word of match[2].match(/"[^"]*"|[^\s]+/gu) ?? []) {
				const value = word.replace(/^"(.*)"$/u, "$1");
				if (match[1]?.toLowerCase() === "host") {
					if (/^[a-z0-9_][a-z0-9_.-]{0,252}$/iu.test(value)) hosts.add(value);
					if (hosts.size >= 128) return;
				} else if (!/[*?[\]%$]/u.test(value)) {
					read(value.startsWith("~/") ? path.resolve(home, value.slice(2)) : path.resolve(root, value));
				}
			}
		}
	};
	read(path.join(root, "config"));
	return [...hosts];
}
