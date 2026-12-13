// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { expandHome } from "./expand-home.js";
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
		if (stat?.isSymbolicLink() && file === path.join(root, "config"))
			throw new Error("~/.ssh/config is a symbolic link. PanCode does not follow it.");
		if (!stat?.isFile() || stat.size > 256 * 1024 || !isStrictDescendant(realpathSync(file), realpathSync(root))) return;
		const gitHost = /^(?:ssh\.)?(?:github\.com|gitlab\.com|bitbucket\.org|dev\.azure\.com|codeberg\.org)\.?$/iu;
		let aliases: string[] = [];
		for (const line of readFileSync(file, "utf8").split(/\r?\n/u)) {
			const match = /^\s*(host|include|hostname|match)(?:\s*=\s*|\s+)([^#]+)/iu.exec(line);
			if (!match?.[2]) continue;
			const directive = match[1]?.toLowerCase();
			if (directive === "host" || directive === "match") aliases = [];
			if (directive === "match") continue;
			for (const word of match[2].match(/"[^"]*"|[^\s]+/gu) ?? []) {
				const value = word.replace(/^"(.*)"$/u, "$1");
				if (directive === "hostname") {
					if (gitHost.test(value)) for (const alias of aliases) hosts.delete(alias);
				} else if (directive === "host") {
					if (/^[a-z0-9_][a-z0-9_.-]{0,252}$/iu.test(value) && !gitHost.test(value)) {
						aliases.push(value);
						hosts.add(value);
					}
					if (hosts.size >= 128) return;
				} else if (!/[*?[\]%$]/u.test(value)) {
					const expanded = expandHome(value, home);
					read(expanded !== value ? path.resolve(expanded) : path.resolve(root, value));
				}
			}
		}
	};
	read(path.join(root, "config"));
	return [...hosts];
}
